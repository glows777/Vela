/**
 * Projects v3 turn cancellation (`stopTurn`), mid-turn live `Steer`, and
 * visible deferred-persist Queue management (`promoteQueuedMessage`,
 * `cancelQueuedMessage`) built on the shared `ProjectContext`.
 */

import type { HerdrQueueAttachmentInput } from '../../shared/herdr.ts'
import {
  PROJECT_THREAD_LABEL_KEY,
  type ProjectAttachedOutput,
  type ProjectCancelQueuedResult,
  type ProjectDecisionSelection,
  type ProjectMessage,
  type ProjectMessageDeliveryMode,
  type ProjectMessageDeliveryOutcome,
  type ProjectPromoteQueuedResult,
  type ProjectQueuedMessageSummary,
  type ProjectStopTurnResult,
} from '../../shared/projects.ts'
import type { ProjectSubmitDecisionResult } from '../../shared/projects-bridge.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import { validatePutPayload } from '../herdr/commands.ts'
import {
  dispatchHerdrQueuePayload,
  type HerdrQueueDispatchClient,
} from '../herdr/queue-dispatch.ts'
import { classifyHerdrSendError } from '../herdr/terminal-lifecycle/deliver-text.ts'
import { isTerminalNotFoundError } from '../herdr/terminal-lifecycle/index.ts'
import type { BlockedWakeRecoveryManager } from './blocked-wake-recovery.ts'
import { projectHostProjectMessage } from './message-projection.ts'
import {
  type ProjectContext,
  type ProjectRuntimeHerdrHost,
  type ProjectTargetContext,
  toProjectWakeTarget,
} from './project-context.ts'
import { requireProject } from './thread-status.ts'
import {
  disarmProjectTurnStateLocked,
  openWakeTurnStateLocked,
} from './turn-status.ts'
import type { ProjectRoutineWakeCoordinator } from './v3-mcp-bridge.ts'
import { type QueuedWakeItem, summarizeQueuedHumanItem } from './wake-fsm.ts'

export type HumanProjectMessageOptions = {
  quoteMessageId?: string
  attachedOutputs?: ProjectAttachedOutput[]
  attachments?: HerdrQueueAttachmentInput[]
  deliveryMode?: ProjectMessageDeliveryMode
}

export type ProjectSendHumanResult = {
  projectSlug: string
  target: string
  message?: ProjectMessage
  delivery: ProjectMessageDeliveryOutcome
  queuedItem?: ProjectQueuedMessageSummary
}

export type ProjectTurnContext = Pick<
  ProjectContext,
  | 'store'
  | 'channelStore'
  | 'presence'
  | 'wakeScheduler'
  | 'herdr'
  | 'sleepPolicy'
  | 'emit'
  | 'idGenerator'
  | 'now'
  | 'resolveTarget'
  | 'deliverText'
  | 'appendAndEmitHumanMessage'
  | 'prepareHumanAttachments'
> & {
  readonly blockedWakeRecovery: BlockedWakeRecoveryManager
  readonly routineCoordinator: ProjectRoutineWakeCoordinator
}

function asQueueDispatchClient(
  client: ProjectRuntimeHerdrHost['client'],
): HerdrQueueDispatchClient | null {
  if (
    typeof client.send !== 'function' ||
    typeof client.get !== 'function' ||
    typeof client.keys !== 'function' ||
    typeof client.attach !== 'function'
  ) {
    return null
  }
  return {
    getSnapshot: () => client.getSnapshot(),
    get: (addr) => client.get(addr),
    send: async (addr, text, opts) => {
      try {
        return await client.send!(addr, text, opts)
      } catch (cause) {
        if (
          opts?.force ||
          classifyHerdrSendError(cause).kind !== 'unavailable'
        ) {
          throw cause
        }
        const live = await client.get!(addr).catch(() => null)
        if (live?.state === 'live' && live.status?.state === 'working') {
          return await client.send!(addr, text, { ...opts, force: true })
        }
        throw cause
      }
    },
    keys: (addr, keys) => client.keys!(addr, keys),
    attach: (opts, callbacks) => client.attach!(opts, callbacks),
    put: client.put
      ? (addr, name, data) => client.put!(addr, name, data)
      : async () => {
          throw new Error('herdrClient.put is unavailable.')
        },
    ...(client.readScreen
      ? { readScreen: (addr) => client.readScreen!(addr) }
      : {}),
  }
}

export async function stopProjectTurn(
  ctx: ProjectTurnContext,
  slug: string,
  target: 'channel' | string = 'channel',
): Promise<ProjectStopTurnResult> {
  const resolved = await ctx.resolveTarget(slug, target, {
    allowArchived: true,
  })
  const { project, wakeTarget } = resolved

  ctx.blockedWakeRecovery.cancelTarget(project.slug, wakeTarget)
  ctx.routineCoordinator.cancelTargetWaiters(
    project.slug,
    wakeTarget,
    'Turn stopped by user.',
  )
  const stopped = ctx.wakeScheduler.stopInFlightTurn(project.slug, wakeTarget)

  const targetAddr = resolved.terminalAddress ?? stopped.terminalAddress ?? null
  const term =
    resolved.terminal ??
    (targetAddr
      ? (ctx.herdr.client
          .getSnapshot()
          .terminals.find((t) => t.address === targetAddr) ?? null)
      : null)
  const sessionThreadId =
    target === 'channel'
      ? term?.labels[PROJECT_THREAD_LABEL_KEY]?.trim() ||
        resolved.sessionThreadId
      : target
  const disarm = () =>
    disarmProjectTurnStateLocked({
      agentDir: ctx.store.root.agentDir,
      projectSlug: project.slug,
      sessionThreadId,
      reason: 'user_stopped',
      now: ctx.now,
    })

  await disarm()
  if (targetAddr) ctx.herdr.queueService?.pauseOnInterrupt(targetAddr)

  let interruptedTerminal = false
  if (
    targetAddr &&
    term?.state === 'live' &&
    typeof ctx.herdr.client.interrupt === 'function'
  ) {
    try {
      await ctx.herdr.client.interrupt(targetAddr)
      interruptedTerminal = true
    } catch (cause) {
      if (!isTerminalNotFoundError(cause)) throw cause
    }
    await disarm()
  }

  return {
    projectSlug: project.slug,
    target,
    stopped: true,
    hadInFlightTurn: stopped.hadInFlightTurn,
    interruptedTerminal,
    ...(targetAddr ? { terminalAddress: targetAddr } : {}),
    turnStatus: stopped.turnStatus,
  }
}

async function persistHumanMessage(
  ctx: ProjectTurnContext,
  projectSlug: string,
  target: 'channel' | string,
  content: string,
  opts?: Omit<HumanProjectMessageOptions, 'deliveryMode'>,
  recordPresence = false,
) {
  const staged = await ctx.prepareHumanAttachments(
    projectSlug,
    target,
    content,
    {
      attachedOutputs: opts?.attachedOutputs,
      attachments: opts?.attachments,
    },
  )
  const { project, message } = await ctx.appendAndEmitHumanMessage(
    projectSlug,
    target,
    content,
    {
      quoteMessageId: opts?.quoteMessageId,
      attachedOutputs: staged.attachedOutputs,
    },
  )
  if (target !== 'channel')
    ctx.presence.setUserActiveThread(project.slug, target)
  if (recordPresence) {
    ctx.presence.recordHumanMessage(project.slug, {
      target,
      messageId: message.id,
      timestamp: message.timestamp,
    })
  }
  return { project, message, staged }
}

async function executeLiveSteerMessage(
  ctx: ProjectTurnContext,
  resolved: ProjectTargetContext,
  target: 'channel' | string,
  content: string,
  opts?: Omit<HumanProjectMessageOptions, 'deliveryMode'>,
): Promise<ProjectMessage> {
  const liveTerm = resolved.terminal!
  const { project, wakeTarget, sessionThreadId } = resolved

  const { message, staged } = await persistHumanMessage(
    ctx,
    project.slug,
    target,
    content,
    opts,
    true,
  )
  const { active, packet } = await ctx.wakeScheduler.prepareSteerActiveTurn({
    projectSlug: project.slug,
    target: wakeTarget,
    item: {
      reason: 'user_message',
      timestamp: message.timestamp,
      messageId: message.id,
      content: staged.wakeContent,
      ...(message.quotedMessageId
        ? { quotedMessageId: message.quotedMessageId }
        : {}),
    },
    terminalAddress: liveTerm.address,
  })

  const turnState = await openWakeTurnStateLocked({
    agentDir: ctx.store.root.agentDir,
    projectSlug: project.slug,
    sessionThreadId,
    wakeId: active.wakeId,
    now: ctx.now,
  })

  const dispatchClient = asQueueDispatchClient(ctx.herdr.client)
  try {
    let baselineTurn = liveTerm.turn
    let startedWorking = liveTerm.status?.state === 'working'
    if (dispatchClient) {
      const outcome = await dispatchHerdrQueuePayload(
        dispatchClient,
        liveTerm.address,
        { text: packet.text, attachments: [] },
        {
          steerIfWorking: true,
          beforeTerminal: liveTerm,
          notifySent: (addr) => ctx.herdr.transcriptService?.notifySent?.(addr),
        },
      )
      if (!outcome.dispatched) {
        throw new Error('Failed to inject steered message into live terminal.')
      }
      const latest = ctx.herdr.client
        .getSnapshot()
        .terminals.find((t) => t.address === liveTerm.address)
      baselineTurn = Math.max(
        latest?.turn ?? 0,
        outcome.sendResult?.turn ?? liveTerm.turn,
      )
      startedWorking =
        outcome.wasWorking === true ||
        latest?.status?.state === 'working' ||
        outcome.sendResult?.status === 'working'
    } else {
      const delivered = await ctx.deliverText({
        address: liveTerm.address,
        text: packet.text,
        hardenedOptions: { terminal: liveTerm },
        touchActivity: false,
      })
      if (!delivered.ok) throw delivered.error
      baselineTurn = Math.max(liveTerm.turn, delivered.result.turn ?? 0)
      startedWorking =
        liveTerm.status?.state === 'working' ||
        delivered.result.status === 'working'
    }
    ctx.sleepPolicy.touchActivity(liveTerm.address)
    ctx.wakeScheduler.finishSteerDelivery(project.slug, wakeTarget, active, {
      terminalAddress: liveTerm.address,
      baselineTurn,
      startedWorking,
    })
    return message
  } catch (error) {
    await turnState.rollback()
    throw error
  }
}

function buildDeferredQueuedHumanItem(
  ctx: ProjectTurnContext,
  projectSlug: string,
  target: 'channel' | string,
  content: string,
  opts?: Omit<HumanProjectMessageOptions, 'deliveryMode'>,
): QueuedWakeItem {
  const attachments = opts?.attachments?.map((att) => {
    const bytes = validatePutPayload(att.dataBase64)
    return {
      ...att,
      size:
        typeof att.size === 'number' && Number.isFinite(att.size)
          ? att.size
          : bytes,
    }
  })
  const item: QueuedWakeItem = {
    reason: 'user_message',
    timestamp: ctx.now(),
    queuedHumanId: `pq_${ctx.idGenerator()}`,
    rawContent: content,
    content,
    ...(opts?.quoteMessageId ? { quotedMessageId: opts.quoteMessageId } : {}),
    ...(opts?.attachedOutputs?.length
      ? { attachedOutputs: opts.attachedOutputs }
      : {}),
    ...(attachments?.length ? { attachments } : {}),
    queuedAttachmentsMeta: (attachments ?? []).map((att) => ({
      name: att.name,
      isImage: Boolean(att.isImage),
      size: att.size,
    })),
    beforeDeliver: async () => {
      const { message, staged } = await persistHumanMessage(
        ctx,
        projectSlug,
        target,
        content,
        {
          quoteMessageId: opts?.quoteMessageId,
          attachedOutputs: opts?.attachedOutputs,
          attachments: item.attachments,
        },
        true,
      )
      item.messageId = message.id
      item.timestamp = message.timestamp
      item.content = staged.wakeContent
      item.attachments = staged.deferredAttachments
      return true
    },
  }
  return item
}

async function sendImmediateHumanMessage(
  ctx: ProjectTurnContext,
  projectSlug: string,
  target: 'channel' | string,
  content: string,
  opts?: Omit<HumanProjectMessageOptions, 'deliveryMode'>,
): Promise<ProjectMessage> {
  const { project, message, staged } = await persistHumanMessage(
    ctx,
    projectSlug,
    target,
    content,
    opts,
  )
  await ctx.wakeScheduler.enqueueUserMessageWake({
    projectSlug: project.slug,
    target: toProjectWakeTarget(target),
    messageId: message.id,
    timestamp: message.timestamp,
    content: staged.wakeContent,
    quotedMessageId: message.quotedMessageId,
    attachments: staged.deferredAttachments,
  })
  return message
}

export async function sendOrSteerHumanProjectMessage(
  ctx: ProjectTurnContext,
  slug: string,
  target: 'channel' | string,
  content: string,
  opts?: HumanProjectMessageOptions,
): Promise<ProjectSendHumanResult> {
  const resolved = await ctx.resolveTarget(slug, target)
  const { project, wakeTarget } = resolved
  const inFlight = ctx.wakeScheduler.getInFlightWake(project.slug, wakeTarget)
  const queueState = ctx.wakeScheduler.getQueueState(project.slug, wakeTarget)
  const isWorking =
    resolved.isLiveAwake && resolved.terminal?.status?.state === 'working'
  const isBlocked =
    resolved.isLiveAwake && resolved.terminal?.status?.state === 'blocked'
  const canSteer =
    resolved.isLiveAwake &&
    resolved.terminal !== null &&
    !isBlocked &&
    (Boolean(inFlight?.delivered) || (inFlight === null && isWorking))

  if (opts?.deliveryMode === 'steer' && canSteer) {
    const message = await executeLiveSteerMessage(
      ctx,
      resolved,
      target,
      content,
      opts,
    )
    return { projectSlug: project.slug, target, message, delivery: 'steered' }
  }

  if (
    inFlight ||
    queueState.paused ||
    queueState.items.length > 0 ||
    isWorking
  ) {
    const item = buildDeferredQueuedHumanItem(
      ctx,
      project.slug,
      target,
      content,
      opts,
    )
    ctx.wakeScheduler.enqueueQueuedHumanWake(project.slug, wakeTarget, item)
    return {
      projectSlug: project.slug,
      target,
      delivery: 'queued',
      queuedItem: summarizeQueuedHumanItem(item)!,
    }
  }

  const message = await sendImmediateHumanMessage(
    ctx,
    project.slug,
    target,
    content,
    opts,
  )
  return { projectSlug: project.slug, target, message, delivery: 'delivered' }
}

export async function promoteQueuedProjectMessage(
  ctx: ProjectTurnContext,
  slug: string,
  target: 'channel' | string = 'channel',
  itemId?: string,
): Promise<ProjectPromoteQueuedResult> {
  const resolved = await ctx.resolveTarget(slug, target)
  const { project, wakeTarget } = resolved
  const popped = ctx.wakeScheduler.popQueuedHumanMessage(
    project.slug,
    wakeTarget,
    itemId,
  )
  if (!popped) {
    return {
      projectSlug: project.slug,
      target,
      promoted: false,
      queue: ctx.wakeScheduler.getQueueState(project.slug, wakeTarget),
    }
  }
  if (resolved.isLiveAwake && resolved.terminal?.status?.state === 'blocked') {
    ctx.wakeScheduler.restoreQueuedHumanMessage(
      project.slug,
      wakeTarget,
      popped,
      {
        reason: 'blocked',
      },
    )
    throw new BridgeRpcError(
      'invalid_request',
      'Resolve the pending approval before sending queued messages.',
    )
  }

  const inFlight = ctx.wakeScheduler.getInFlightWake(project.slug, wakeTarget)
  if (inFlight && !inFlight.delivered) {
    ctx.wakeScheduler.restoreQueuedHumanMessage(
      project.slug,
      wakeTarget,
      popped,
    )
    throw new BridgeRpcError(
      'invalid_request',
      'Wait for the session to finish starting before steering this message.',
    )
  }

  const isWorking =
    resolved.isLiveAwake && resolved.terminal?.status?.state === 'working'
  const canSteer =
    resolved.isLiveAwake &&
    resolved.terminal !== null &&
    (Boolean(inFlight?.delivered) || (inFlight === null && isWorking))
  const rawContent = popped.rawContent ?? popped.content ?? ''
  const messageOpts: Omit<HumanProjectMessageOptions, 'deliveryMode'> = {
    ...(popped.quotedMessageId
      ? { quoteMessageId: popped.quotedMessageId }
      : {}),
    ...(popped.attachedOutputs?.length
      ? { attachedOutputs: popped.attachedOutputs }
      : {}),
    ...(popped.attachments?.length ? { attachments: popped.attachments } : {}),
  }

  try {
    const message = canSteer
      ? await executeLiveSteerMessage(
          ctx,
          resolved,
          target,
          rawContent,
          messageOpts,
        )
      : await sendImmediateHumanMessage(
          ctx,
          project.slug,
          target,
          rawContent,
          messageOpts,
        )
    return {
      projectSlug: project.slug,
      target,
      promoted: true,
      delivery: canSteer ? 'steered' : 'delivered',
      message,
      queue: ctx.wakeScheduler.getQueueState(project.slug, wakeTarget),
    }
  } catch (cause) {
    ctx.wakeScheduler.restoreQueuedHumanMessage(
      project.slug,
      wakeTarget,
      popped,
      {
        reason: 'error',
        error: cause instanceof Error ? cause.message : String(cause),
      },
    )
    throw cause
  }
}

export async function cancelQueuedProjectMessage(
  ctx: ProjectTurnContext,
  slug: string,
  target: 'channel' | string = 'channel',
  itemId?: string,
): Promise<ProjectCancelQueuedResult> {
  const project = await requireProject(ctx.store, slug, {
    allowArchived: true,
    rpcError: true,
  })
  const res = ctx.wakeScheduler.cancelQueuedHumanMessage(
    project.slug,
    toProjectWakeTarget(target),
    itemId,
  )
  return {
    projectSlug: project.slug,
    target,
    removedCount: res.removedCount,
    ...(res.cancelledItem ? { cancelledItem: res.cancelledItem } : {}),
    queue: res.queue,
  }
}

/**
 * Atomically resolves a structured channel decision card, emits live updates
 * for both the settled original message and the clean human channel reply, and
 * wakes the Coordinator immediately with the verbatim chosen options.
 */
export async function submitProjectDecision(
  ctx: ProjectTurnContext,
  slug: string,
  messageId: string,
  selections: readonly ProjectDecisionSelection[],
): Promise<ProjectSubmitDecisionResult> {
  const resolved = await ctx.resolveTarget(slug, 'channel')
  const { project, wakeTarget } = resolved
  if (resolved.isLiveAwake && resolved.terminal?.status?.state === 'blocked') {
    throw new BridgeRpcError(
      'invalid_request',
      'Resolve the pending approval before submitting this decision.',
    )
  }
  const queueState = ctx.wakeScheduler.getQueueState(project.slug, wakeTarget)
  if (queueState.paused) {
    throw new BridgeRpcError(
      'invalid_request',
      'Resume or clear the paused message queue before submitting this decision.',
    )
  }
  const inFlight = ctx.wakeScheduler.getInFlightWake(project.slug, wakeTarget)
  const deferDrain =
    inFlight === null &&
    resolved.isLiveAwake &&
    resolved.terminal?.status?.state === 'working'

  const { message, replyMessage } =
    await ctx.channelStore.resolveMessageDecisions(
      project.slug,
      messageId,
      selections,
    )
  const projectedOriginal = projectHostProjectMessage(message)
  ctx.emit({
    type: 'project_message_appended',
    projectSlug: project.slug,
    target: 'channel',
    message: projectedOriginal,
  })
  ctx.emit({
    type: 'project_message_appended',
    projectSlug: project.slug,
    target: 'channel',
    message: replyMessage,
  })
  await ctx.wakeScheduler.enqueueUserMessageWake({
    projectSlug: project.slug,
    target: wakeTarget,
    messageId: replyMessage.id,
    timestamp: replyMessage.timestamp,
    content: replyMessage.content,
    quotedMessageId: replyMessage.quotedMessageId,
    ...(deferDrain ? { deferDrain: true } : {}),
  })
  return {
    projectSlug: project.slug,
    message: projectedOriginal,
    replyMessage,
  }
}
