/**
 * Projects v3 turn cancellation (`stopTurn`), mid-turn live `Steer`, and
 * visible deferred-persist Queue management (`promoteQueuedMessage`,
 * `cancelQueuedMessage`) across local and remote hosts.
 */

import type {
  HerdrQueueAttachmentInput,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import {
  PROJECT_THREAD_LABEL_KEY,
  type ProjectAttachedOutput,
  type ProjectCancelQueuedResult,
  type ProjectMessage,
  type ProjectMessageDeliveryMode,
  type ProjectMessageDeliveryOutcome,
  type ProjectPromoteQueuedResult,
  type ProjectQueuedMessageSummary,
  type ProjectRecord,
  type ProjectStopTurnResult,
  type ProjectThreadRef,
} from '../../shared/projects.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import { validatePutPayload } from '../herdr/commands.ts'
import {
  dispatchHerdrQueuePayload,
  type HerdrQueueDispatchClient,
} from '../herdr/queue-dispatch.ts'
import { classifyHerdrSendError } from '../herdr/terminal-lifecycle/deliver-text.ts'
import { isTerminalNotFoundError } from '../herdr/terminal-lifecycle/index.ts'
import type { BlockedWakeRecoveryManager } from './blocked-wake-recovery.ts'
import type { ProjectChannelStore } from './channel-store.ts'
import type { ProjectPresenceTracker } from './presence.ts'
import {
  deliverViaProjectHerdrHost,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
} from './runtime-helpers.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'
import {
  disarmProjectTurnStateLocked,
  openWakeTurnStateLocked,
} from './turn-status.ts'
import {
  type ProjectRoutineWakeCoordinator,
  prepareProjectHumanAttachments,
} from './v3-harness-extensions.ts'
import { appendAndEmitHumanProjectMessage } from './v3-harness-helpers.ts'
import type {
  ProjectWakeScheduler,
  ProjectWakeTarget,
} from './wake-scheduler.ts'
import { summarizeQueuedHumanItem } from './wake-scheduler-control.ts'
import type { QueuedWakeItem } from './wake-scheduler-helpers.ts'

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

export type ProjectTurnControlDeps = {
  store: ProjectStore
  channelStore: ProjectChannelStore
  presence: ProjectPresenceTracker
  wakeScheduler: ProjectWakeScheduler
  blockedWakeRecovery: BlockedWakeRecoveryManager
  routineCoordinator: ProjectRoutineWakeCoordinator
  herdr: ProjectRuntimeHerdrHost
  sleepPolicy: ProjectSleepPolicy
  emit: (event: ProjectRuntimeEvent) => void
  idGenerator: () => string
  now: () => number
}

export function toProjectWakeTarget(
  target: 'channel' | string,
): ProjectWakeTarget {
  return target === 'channel'
    ? { role: 'coordinator' }
    : { role: 'thread', threadId: target }
}

export async function resolveProjectTargetContext(
  store: ProjectStore,
  herdr: ProjectRuntimeHerdrHost,
  sleepPolicy: ProjectSleepPolicy,
  slug: string,
  target: 'channel' | string,
  opts?: { allowArchived?: boolean },
): Promise<{
  project: ProjectRecord
  thread: ProjectThreadRef | null
  terminalAddress: string | null
  terminal: HerdrTerminal | null
  isLiveAwake: boolean
  sessionThreadId: string
}> {
  const project = await store.getProject(slug)
  if (!project) {
    throw new BridgeRpcError(
      'invalid_request',
      `Project "${slug}" does not exist.`,
    )
  }
  if (!opts?.allowArchived && project.archived) {
    throw new BridgeRpcError(
      'invalid_request',
      `Project "${project.slug}" is archived. Unarchive it first.`,
    )
  }
  let thread: ProjectThreadRef | null = null
  let terminalAddress: string | null = project.mainTerminalAddress ?? null
  if (target !== 'channel') {
    thread =
      (await store.listThreads(project.slug)).find((t) => t.id === target) ??
      null
    if (!thread) {
      throw new BridgeRpcError(
        'invalid_request',
        `Thread "${target}" does not exist in project "${project.slug}".`,
      )
    }
    terminalAddress = thread.terminalAddress || null
  }
  const snap = herdr.client.getSnapshot()
  const terminal = terminalAddress
    ? (snap.terminals.find((t) => t.address === terminalAddress) ?? null)
    : null
  const isSleeping = Boolean(
    terminalAddress &&
      (sleepPolicy.isTerminalSleeping(terminalAddress) ||
        snap.sleeping?.[terminalAddress]),
  )
  const isLiveAwake = Boolean(
    terminal && terminal.state === 'live' && !isSleeping,
  )
  const sessionThreadId =
    target === 'channel'
      ? terminal?.labels[PROJECT_THREAD_LABEL_KEY]?.trim() || 'main'
      : target
  return {
    project,
    thread,
    terminalAddress,
    terminal,
    isLiveAwake,
    sessionThreadId,
  }
}

function asQueueDispatchClient(
  client: ProjectRuntimeHerdrHost['client'],
): HerdrQueueDispatchClient | null {
  if (
    typeof client.send === 'function' &&
    typeof client.get === 'function' &&
    typeof client.keys === 'function' &&
    typeof client.attach === 'function'
  ) {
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
          // Live working CLIs (e.g. Codex spinners/streams) continuously emit PTY
          // frames so `herdr-core` output-settle checks reject plain `send` with
          // `unavailable: output has not settled`. Re-verify the terminal is still
          // actively `working` (never `blocked`) before forcing the mid-turn write.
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
  return null
}

/**
 * Cancels an active Coordinator or Thread turn cleanly:
 * 1. Cancels blocked-wake recovery & routine waiters.
 * 2. Marks `slot.inFlight` closed (`turnClosed = true`), clears unstarted watchdog,
 *    pauses any queued human items, and emits `phase: 'stopped'`.
 * 3. Disarms `turn-state.json` BEFORE interrupting the terminal so Stop Hooks
 *    (`claude`/`agy` local & remote) cannot block human cancellation.
 * 4. Interrupts the live terminal and re-disarms `turn-state.json`.
 */
export async function stopProjectTurn(
  deps: ProjectTurnControlDeps,
  slug: string,
  target: 'channel' | string = 'channel',
): Promise<ProjectStopTurnResult> {
  const ctx = await resolveProjectTargetContext(
    deps.store,
    deps.herdr,
    deps.sleepPolicy,
    slug,
    target,
    { allowArchived: true },
  )
  const wakeTarget = toProjectWakeTarget(target)

  deps.blockedWakeRecovery.cancelTarget(ctx.project.slug, wakeTarget)
  deps.routineCoordinator.cancelTargetWaiters(
    ctx.project.slug,
    wakeTarget,
    'Turn stopped by user.',
  )
  const stopped = deps.wakeScheduler.stopInFlightTurn(
    ctx.project.slug,
    wakeTarget,
  )

  const targetAddr = ctx.terminalAddress ?? stopped.terminalAddress ?? null
  const snap = deps.herdr.client.getSnapshot()
  const resolvedTerm =
    ctx.terminal ??
    (targetAddr
      ? (snap.terminals.find((t) => t.address === targetAddr) ?? null)
      : null)
  const sessionThreadId =
    target === 'channel'
      ? resolvedTerm?.labels[PROJECT_THREAD_LABEL_KEY]?.trim() ||
        ctx.sessionThreadId
      : target

  await disarmProjectTurnStateLocked({
    agentDir: deps.store.root.agentDir,
    projectSlug: ctx.project.slug,
    sessionThreadId,
    reason: 'user_stopped',
    now: deps.now,
  })

  if (targetAddr) {
    deps.herdr.queueService?.pauseOnInterrupt(targetAddr)
  }

  let interruptedTerminal = false
  if (
    targetAddr &&
    resolvedTerm?.state === 'live' &&
    typeof deps.herdr.client.interrupt === 'function'
  ) {
    try {
      await deps.herdr.client.interrupt(targetAddr)
      interruptedTerminal = true
    } catch (cause) {
      if (!isTerminalNotFoundError(cause)) throw cause
    }
    await disarmProjectTurnStateLocked({
      agentDir: deps.store.root.agentDir,
      projectSlug: ctx.project.slug,
      sessionThreadId,
      reason: 'user_stopped',
      now: deps.now,
    })
  }

  return {
    projectSlug: ctx.project.slug,
    target,
    stopped: true,
    hadInFlightTurn: stopped.hadInFlightTurn,
    interruptedTerminal,
    ...(targetAddr ? { terminalAddress: targetAddr } : {}),
    turnStatus: stopped.turnStatus,
  }
}

async function persistHumanProjectMessage(
  deps: ProjectTurnControlDeps,
  projectSlug: string,
  target: 'channel' | string,
  content: string,
  opts?: Omit<HumanProjectMessageOptions, 'deliveryMode'>,
  recordPresence = false,
) {
  const staged = await prepareProjectHumanAttachments({
    herdr: deps.herdr,
    store: deps.store,
    sleepPolicy: deps.sleepPolicy,
    projectSlug,
    target,
    content,
    attachedOutputs: opts?.attachedOutputs,
    attachments: opts?.attachments,
  })
  const { project, message } = await appendAndEmitHumanProjectMessage({
    store: deps.store,
    channelStore: deps.channelStore,
    emit: deps.emit,
    slug: projectSlug,
    target,
    content,
    opts: {
      quoteMessageId: opts?.quoteMessageId,
      attachedOutputs: staged.attachedOutputs,
    },
  })
  if (target !== 'channel') {
    deps.presence.setUserActiveThread(project.slug, target)
  }
  if (recordPresence) {
    deps.presence.recordHumanMessage(project.slug, {
      target,
      messageId: message.id,
      timestamp: message.timestamp,
    })
  }
  return { project, message, staged }
}

async function executeLiveSteerMessage(
  deps: ProjectTurnControlDeps,
  ctx: Awaited<ReturnType<typeof resolveProjectTargetContext>>,
  target: 'channel' | string,
  content: string,
  opts?: Omit<HumanProjectMessageOptions, 'deliveryMode'>,
): Promise<ProjectMessage> {
  const liveTerm = ctx.terminal!
  const wakeTarget = toProjectWakeTarget(target)

  const { message, staged } = await persistHumanProjectMessage(
    deps,
    ctx.project.slug,
    target,
    content,
    opts,
    true,
  )

  const steerItem: QueuedWakeItem = {
    reason: 'user_message',
    timestamp: message.timestamp,
    messageId: message.id,
    content: staged.wakeContent,
    ...(message.quotedMessageId
      ? { quotedMessageId: message.quotedMessageId }
      : {}),
  }
  const { active, packet } = await deps.wakeScheduler.prepareSteerActiveTurn({
    projectSlug: ctx.project.slug,
    target: wakeTarget,
    item: steerItem,
    terminalAddress: liveTerm.address,
  })

  const turnState = await openWakeTurnStateLocked({
    agentDir: deps.store.root.agentDir,
    projectSlug: ctx.project.slug,
    sessionThreadId: ctx.sessionThreadId,
    wakeId: active.wakeId,
    now: deps.now,
  })

  const dispatchClient = asQueueDispatchClient(deps.herdr.client)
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
          notifySent: (addr) =>
            deps.herdr.transcriptService?.notifySent?.(addr),
        },
      )
      if (!outcome.dispatched) {
        throw new Error('Failed to inject steered message into live terminal.')
      }
      const latestTerm = deps.herdr.client
        .getSnapshot()
        .terminals.find((t) => t.address === liveTerm.address)
      baselineTurn = Math.max(
        latestTerm?.turn ?? 0,
        outcome.sendResult?.turn ?? liveTerm.turn,
      )
      startedWorking =
        outcome.wasWorking === true ||
        latestTerm?.status?.state === 'working' ||
        outcome.sendResult?.status === 'working'
    } else {
      const delivered = await deliverViaProjectHerdrHost(deps.herdr, {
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
    deps.sleepPolicy.touchActivity(liveTerm.address)
    deps.wakeScheduler.finishSteerDelivery(
      ctx.project.slug,
      wakeTarget,
      active,
      {
        terminalAddress: liveTerm.address,
        baselineTurn,
        startedWorking,
      },
    )
    return message
  } catch (error) {
    await turnState.rollback()
    throw error
  }
}

function buildDeferredQueuedHumanItem(
  deps: ProjectTurnControlDeps,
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
  const queuedAttachmentsMeta = (attachments ?? []).map((att) => ({
    name: att.name,
    isImage: Boolean(att.isImage),
    size: att.size,
  }))
  const queuedHumanId = `pq_${deps.idGenerator()}`
  const timestamp = deps.now()

  const item: QueuedWakeItem = {
    reason: 'user_message',
    timestamp,
    queuedHumanId,
    rawContent: content,
    content,
    ...(opts?.quoteMessageId ? { quotedMessageId: opts.quoteMessageId } : {}),
    ...(opts?.attachedOutputs?.length
      ? { attachedOutputs: opts.attachedOutputs }
      : {}),
    ...(attachments?.length ? { attachments } : {}),
    queuedAttachmentsMeta,
    beforeDeliver: async () => {
      const { message, staged } = await persistHumanProjectMessage(
        deps,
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
  deps: ProjectTurnControlDeps,
  projectSlug: string,
  target: 'channel' | string,
  content: string,
  opts?: Omit<HumanProjectMessageOptions, 'deliveryMode'>,
): Promise<ProjectMessage> {
  const { project, message, staged } = await persistHumanProjectMessage(
    deps,
    projectSlug,
    target,
    content,
    opts,
  )
  await deps.wakeScheduler.enqueueUserMessageWake({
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
  deps: ProjectTurnControlDeps,
  slug: string,
  target: 'channel' | string,
  content: string,
  opts?: HumanProjectMessageOptions,
): Promise<ProjectSendHumanResult> {
  const ctx = await resolveProjectTargetContext(
    deps.store,
    deps.herdr,
    deps.sleepPolicy,
    slug,
    target,
  )
  const wakeTarget = toProjectWakeTarget(target)
  const inFlight = deps.wakeScheduler.getInFlightWake(
    ctx.project.slug,
    wakeTarget,
  )
  const queueState = deps.wakeScheduler.getQueueState(
    ctx.project.slug,
    wakeTarget,
  )
  const isTerminalWorking =
    ctx.isLiveAwake && ctx.terminal?.status?.state === 'working'
  const isTerminalBlocked =
    ctx.isLiveAwake && ctx.terminal?.status?.state === 'blocked'
  const isBusy =
    Boolean(inFlight) ||
    queueState.paused ||
    queueState.items.length > 0 ||
    isTerminalWorking

  const canLiveSteer =
    ctx.isLiveAwake &&
    ctx.terminal !== null &&
    !isTerminalBlocked &&
    (Boolean(inFlight?.delivered) || (inFlight === null && isTerminalWorking))

  if (opts?.deliveryMode === 'steer' && canLiveSteer) {
    const message = await executeLiveSteerMessage(
      deps,
      ctx,
      target,
      content,
      opts,
    )
    return {
      projectSlug: ctx.project.slug,
      target,
      message,
      delivery: 'steered',
    }
  }

  if (isBusy) {
    const item = buildDeferredQueuedHumanItem(
      deps,
      ctx.project.slug,
      target,
      content,
      opts,
    )
    deps.wakeScheduler.enqueueQueuedHumanWake(
      ctx.project.slug,
      wakeTarget,
      item,
    )
    const queuedItem = summarizeQueuedHumanItem(item)!
    return {
      projectSlug: ctx.project.slug,
      target,
      delivery: 'queued',
      queuedItem,
    }
  }

  const message = await sendImmediateHumanMessage(
    deps,
    ctx.project.slug,
    target,
    content,
    opts,
  )
  return {
    projectSlug: ctx.project.slug,
    target,
    message,
    delivery: 'delivered',
  }
}

export async function promoteQueuedProjectMessage(
  deps: ProjectTurnControlDeps,
  slug: string,
  target: 'channel' | string = 'channel',
  itemId?: string,
): Promise<ProjectPromoteQueuedResult> {
  const ctx = await resolveProjectTargetContext(
    deps.store,
    deps.herdr,
    deps.sleepPolicy,
    slug,
    target,
  )
  const wakeTarget = toProjectWakeTarget(target)
  const popped = deps.wakeScheduler.popQueuedHumanMessage(
    ctx.project.slug,
    wakeTarget,
    itemId,
  )
  if (!popped) {
    return {
      projectSlug: ctx.project.slug,
      target,
      promoted: false,
      queue: deps.wakeScheduler.getQueueState(ctx.project.slug, wakeTarget),
    }
  }

  if (ctx.isLiveAwake && ctx.terminal?.status?.state === 'blocked') {
    deps.wakeScheduler.restoreQueuedHumanMessage(
      ctx.project.slug,
      wakeTarget,
      popped,
      { reason: 'blocked' },
    )
    throw new BridgeRpcError(
      'invalid_request',
      'Resolve the pending approval before sending queued messages.',
    )
  }

  const inFlight = deps.wakeScheduler.getInFlightWake(
    ctx.project.slug,
    wakeTarget,
  )
  const isTerminalWorking =
    ctx.isLiveAwake && ctx.terminal?.status?.state === 'working'
  const canLiveSteer =
    ctx.isLiveAwake &&
    ctx.terminal !== null &&
    (Boolean(inFlight?.delivered) || (inFlight === null && isTerminalWorking))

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

  if (inFlight && !inFlight.delivered) {
    deps.wakeScheduler.restoreQueuedHumanMessage(
      ctx.project.slug,
      wakeTarget,
      popped,
    )
    throw new BridgeRpcError(
      'invalid_request',
      'Wait for the session to finish starting before steering this message.',
    )
  }

  try {
    if (canLiveSteer) {
      const message = await executeLiveSteerMessage(
        deps,
        ctx,
        target,
        rawContent,
        messageOpts,
      )
      return {
        projectSlug: ctx.project.slug,
        target,
        promoted: true,
        delivery: 'steered',
        message,
        queue: deps.wakeScheduler.getQueueState(ctx.project.slug, wakeTarget),
      }
    }
    const message = await sendImmediateHumanMessage(
      deps,
      ctx.project.slug,
      target,
      rawContent,
      messageOpts,
    )
    return {
      projectSlug: ctx.project.slug,
      target,
      promoted: true,
      delivery: 'delivered',
      message,
      queue: deps.wakeScheduler.getQueueState(ctx.project.slug, wakeTarget),
    }
  } catch (cause) {
    deps.wakeScheduler.restoreQueuedHumanMessage(
      ctx.project.slug,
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
  deps: ProjectTurnControlDeps,
  slug: string,
  target: 'channel' | string = 'channel',
  itemId?: string,
): Promise<ProjectCancelQueuedResult> {
  const project = await deps.store.getProject(slug)
  if (!project) {
    throw new BridgeRpcError(
      'invalid_request',
      `Project "${slug}" does not exist.`,
    )
  }
  const wakeTarget = toProjectWakeTarget(target)
  const result = deps.wakeScheduler.cancelQueuedHumanMessage(
    project.slug,
    wakeTarget,
    itemId,
  )
  return {
    projectSlug: project.slug,
    target,
    removedCount: result.removedCount,
    ...(result.cancelledItem ? { cancelledItem: result.cancelledItem } : {}),
    queue: result.queue,
  }
}
