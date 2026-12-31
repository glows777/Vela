/**
 * Pure DTO projections, watcher event formatters, notification builders, and
 * `ProjectMcpRuntimePorts` adapter factory for `ProjectV3Harness`.
 */

import { existsSync } from 'node:fs'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import {
  PROJECT_THREAD_LABEL_KEY,
  type ProjectAttachedOutput,
  type ProjectEngineTarget,
  type ProjectMessage,
  type ProjectNotificationEvent,
  type ProjectRecord,
  type ProjectSubscriptionSummary,
} from '../../shared/projects.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import {
  type BlockedWakeRecoveryManager,
  buildAutoRecoveringStartupBlockedError,
  maybeRecordStartupBlockedWake,
} from './blocked-wake-recovery.ts'
import type { ProjectChannelStore } from './channel-store.ts'
import type {
  ProjectEventWatcher,
  ProjectSubscriptionRecord,
  ProjectWatcherEvent,
} from './event-watcher.ts'
import type {
  LaunchMainResult,
  LaunchWorkerThreadInput,
  LaunchWorkerThreadResult,
} from './launcher.ts'
import type { ProjectLibraryService } from './library-service.ts'
import { resolveProjectPrRepo } from './mcp-resource-handlers.ts'
import type {
  ProjectMcpRuntimePorts,
  ProjectMcpTurnCloseEvent,
} from './mcp-server.ts'
import type { ProjectMemoryService } from './memory-service.ts'
import type {
  ProjectOrchestrator,
  ProposeThreadItemInput,
  ProposeThreadsOptions,
} from './orchestrator.ts'
import type { ProjectP2PGateway } from './p2p-gateway.ts'
import type { ProjectPresenceTracker } from './presence.ts'
import type { ReconcileWakeEvent } from './reconciler.ts'
import type { ProjectScopedTokenClaims } from './rpc-auth-store.ts'
import {
  deliverViaProjectHerdrHost,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
} from './runtime-helpers.ts'
import { projectTurnStateLocation } from './session-bundle.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'
import { openWakeTurnStateLocked } from './turn-status.ts'
import type { ProjectWakeScheduler } from './wake-scheduler.ts'
import type {
  ProjectWakePacket,
  ProjectWakeTarget,
  QueuedWakeItem,
} from './wake-scheduler-helpers.ts'

export async function deliverProjectWakePacket(params: {
  packet: ProjectWakePacket
  herdr: ProjectRuntimeHerdrHost
  store: ProjectStore
  channelStore?: ProjectChannelStore
  emit?: (event: ProjectRuntimeEvent) => void
  sleepPolicy: ProjectSleepPolicy
  launchMainAuto: (
    slug: string,
    engineOverride?: Partial<ProjectEngineTarget>,
  ) => Promise<LaunchMainResult>
  onThreadWakeAttempt: (slug: string, threadId: string) => void
  onWakeSendDispatched?: () => void
  blockedWakeRecovery?: BlockedWakeRecoveryManager
  now: () => number
}): Promise<{
  terminalAddress: string
  baselineTurn: number
  startedWorking: boolean
}> {
  const { packet, herdr, store, sleepPolicy } = params
  if (!herdr.client.send) {
    throw new Error(
      'Cannot deliver project wake: herdrClient.send is unavailable.',
    )
  }
  let targetAddress: string
  let targetTerminal: HerdrTerminal | undefined
  let sessionThreadId: string

  if (packet.target.role === 'coordinator') {
    const project = await store.getProject(packet.projectSlug)
    if (!project) {
      throw new Error(`Project "${packet.projectSlug}" does not exist.`)
    }
    if (project.archived) {
      throw new Error(
        `Project "${project.slug}" is archived; skipping coordinator wake.`,
      )
    }
    let addr = project.mainTerminalAddress
    if (addr && sleepPolicy.isTerminalSleeping(addr)) {
      addr = await sleepPolicy.ensureMainAwake(project.slug)
    }
    const snap = herdr.client.getSnapshot()
    const liveMain = addr
      ? snap.terminals.find((t) => t.address === addr && t.state === 'live')
      : undefined
    if (!liveMain) {
      const override = packet.items.find(
        (it) => it.engineOverride,
      )?.engineOverride
      const launched = await params.launchMainAuto(project.slug, override)
      targetAddress = launched.terminal.address
      targetTerminal = launched.terminal
      sessionThreadId = launched.threadId
    } else {
      targetAddress = liveMain.address
      targetTerminal = liveMain
      sessionThreadId =
        liveMain.labels[PROJECT_THREAD_LABEL_KEY]?.trim() || 'main'
    }
  } else {
    const threadId = packet.target.threadId
    params.onThreadWakeAttempt(packet.projectSlug, threadId)
    const woken = await sleepPolicy.wakeThread(packet.projectSlug, threadId)
    if (!woken.woken) {
      throw new Error(
        `Cannot deliver wake to thread "${threadId}" in "${packet.projectSlug}": ${woken.reason}`,
      )
    }
    targetAddress = woken.terminal.address
    targetTerminal = woken.terminal
    sessionThreadId = threadId
  }

  const uploadedPaths: string[] = []
  const uploadedPathsByItem = new Map<QueuedWakeItem, string[]>()
  if (packet.reason !== 'turn_unclosed_nudge') {
    for (const item of packet.items) {
      const pendingAttachments = item.attachments
      if (!pendingAttachments?.length) continue
      if (!herdr.client.put) {
        throw new Error(
          'Cannot upload project message attachments: herdrClient.put is unavailable.',
        )
      }
      const itemUploads: Array<{ label: string; path: string }> = []
      const itemPaths: string[] = []
      for (const att of pendingAttachments) {
        const uploaded = await herdr.client.put(
          targetAddress,
          att.name,
          att.dataBase64,
        )
        uploadedPaths.push(uploaded.path)
        itemPaths.push(uploaded.path)
        itemUploads.push({ label: att.name, path: uploaded.path })
      }
      if (itemPaths.length > 0) uploadedPathsByItem.set(item, itemPaths)
      item.attachments = undefined
      if (item.messageId && params.channelStore && itemUploads.length > 0) {
        const targetId =
          packet.target.role === 'coordinator'
            ? 'channel'
            : packet.target.threadId
        const updated = await params.channelStore.resolveMessageAttachmentPaths(
          packet.projectSlug,
          targetId,
          item.messageId,
          itemUploads,
        )
        if (updated) {
          params.emit?.({
            type: 'project_message_appended',
            projectSlug: packet.projectSlug,
            target: targetId,
            message: updated,
          })
        }
      }
    }
  }
  const wakeText =
    uploadedPaths.length > 0
      ? `${packet.text}\n\nattached_files:\n${uploadedPaths.join('\n')}`
      : packet.text

  const turnState = await openWakeTurnStateLocked({
    agentDir: store.root.agentDir,
    projectSlug: packet.projectSlug,
    sessionThreadId,
    wakeId: packet.wakeId,
    now: params.now,
  })
  let res: Awaited<ReturnType<typeof deliverViaProjectHerdrHost>> | undefined
  let caught: unknown
  try {
    res = await deliverViaProjectHerdrHost(herdr, {
      address: targetAddress,
      text: wakeText,
      onBeforeSend: (addr) => {
        params.onWakeSendDispatched?.()
        for (const item of packet.items) item.onBeforeSend?.(addr)
      },
      onSendFailed: () => {
        for (const item of packet.items) item.onSendFailed?.()
      },
      hardenedOptions: targetTerminal
        ? { terminal: targetTerminal }
        : undefined,
      touchActivity: false,
    })
  } catch (error) {
    caught = error
  }
  if (caught !== undefined || !res || !res.ok) {
    await turnState.rollback()
    const failedRes = res && !res.ok ? res : undefined
    const err = caught !== undefined ? caught : failedRes!.error
    const recorded = await maybeRecordStartupBlockedWake({
      recovery: params.blockedWakeRecovery,
      herdr,
      packet,
      terminalAddress: targetAddress,
      targetTerminal,
      cause: err,
      ...(failedRes ? { deliveryResult: failedRes } : {}),
      uploadedPathsByItem,
      now: params.now,
    })
    if (recorded) throw buildAutoRecoveringStartupBlockedError(recorded)
    throw err
  }
  params.blockedWakeRecovery?.cancelTarget(packet.projectSlug, packet.target)
  sleepPolicy.touchActivity(targetAddress)
  const latestTerm = herdr.client
    .getSnapshot()
    .terminals.find((t) => t.address === targetAddress)
  const baselineTurn = Math.max(latestTerm?.turn ?? 0, res.result.turn ?? 0)
  const startedWorking =
    latestTerm?.status?.state === 'working' || res.result.status === 'working'
  return { terminalAddress: targetAddress, baselineTurn, startedWorking }
}

export function formatTerminalExitDetail(term: {
  exit_code: number | null
  signal: number | string | null
  reason: string | null
}): string {
  if (term.exit_code !== null) return `exit code ${term.exit_code}`
  if (term.signal) return `signal ${term.signal}`
  return term.reason?.trim() || 'process exited'
}

/**
 * Forwards completion/error/disappeared reconcile wakes for remote SSH workers
 * (`machine !== null`) to the Coordinator via `ProjectWakeScheduler` (catching
 * errors/disappearances and non-MCP fallback completions).
 */
export async function forwardRemoteReconcileWakes(params: {
  events: readonly ReconcileWakeEvent[]
  wakeScheduler: ProjectWakeScheduler
  idGenerator: () => string
}): Promise<void> {
  for (const ev of params.events) {
    if (ev.machine === null) continue
    if (
      ev.kind !== 'completed' &&
      ev.kind !== 'error' &&
      ev.kind !== 'disappeared'
    ) {
      continue
    }
    const detail =
      ev.kind === 'completed'
        ? 'completed its turn and is ready for review'
        : ev.kind === 'disappeared'
          ? `terminal disappeared (${ev.reason || 'terminal_not_found'})`
          : `exited with error (${ev.statusMessage || formatTerminalExitDetail({ exit_code: ev.exitCode ?? null, signal: ev.signal ?? null, reason: ev.reason ?? null })})`
    await params.wakeScheduler.enqueueThreadMessageWake({
      projectSlug: ev.projectSlug,
      threadId: ev.threadId,
      threadTitle: ev.threadTitle,
      messageId: `remote_${ev.kind}_${params.idGenerator()}`,
      content: `[Remote SSH thread "${ev.threadTitle}" on ${ev.machine} ${detail}. Inspect via read_thread_messages or check the worktree.]`,
      timestamp: ev.observedAt,
    })
  }
}

export async function notifyPhysicalThreadBlocked(params: {
  slug: string
  threadId: string
  term: HerdrTerminal
  store: ProjectStore
  getOrchestrator: () => ProjectOrchestrator
  wakeScheduler: ProjectWakeScheduler
  idGenerator: () => string
  now: () => number
  emitChannelNotification: (
    project: ProjectRecord,
    input: ProjectChannelNotificationInput,
  ) => void
}): Promise<void> {
  const [project, threads, approval] = await Promise.all([
    params.store.getProject(params.slug).catch(() => null),
    params.store.listThreads(params.slug).catch(() => []),
    params
      .getOrchestrator()
      .getThreadApproval(params.slug, params.threadId)
      .catch(() => null),
  ])
  if (!project || project.archived) return
  const thread = threads.find((t) => t.id === params.threadId)
  const threadTitle = thread?.title ?? params.threadId
  const promptDetail =
    approval?.snapshot.parsed.title ||
    approval?.snapshot.parsed.context?.command ||
    params.term.status?.msg?.trim() ||
    'CLI permission approval required'
  const fingerprint = approval?.promptFingerprint
    ? ` (approval fingerprint: ${approval.promptFingerprint})`
    : ''
  const summary = `[System: Thread "${threadTitle}" hit a physical CLI permission approval prompt and is blocked: ${promptDetail}${fingerprint}]`
  const ts = params.now()

  await params.wakeScheduler.enqueueThreadMessageWake({
    projectSlug: params.slug,
    threadId: params.threadId,
    threadTitle,
    messageId: `sys_blocked_${params.idGenerator()}`,
    content: summary,
    timestamp: ts,
  })
  params.emitChannelNotification(project, {
    kind: 'waiting_human',
    body: `${threadTitle}: ${promptDetail}`,
    threadId: params.threadId,
    threadTitle,
    terminalAddress: params.term.address,
    engine: thread?.engine,
    observedAt: ts,
  })
}

export async function appendAndEmitHumanProjectMessage(params: {
  store: ProjectStore
  channelStore: ProjectChannelStore
  emit: (event: ProjectRuntimeEvent) => void
  slug: string
  target: 'channel' | string
  content: string
  opts?: {
    quoteMessageId?: string
    attachedOutputs?: ProjectAttachedOutput[]
  }
}): Promise<{ project: ProjectRecord; message: ProjectMessage }> {
  const project = await params.store.getProject(params.slug)
  if (!project) {
    throw new BridgeRpcError(
      'invalid_request',
      `Project "${params.slug}" does not exist.`,
    )
  }
  if (project.archived) {
    throw new BridgeRpcError(
      'invalid_request',
      `Project "${project.slug}" is archived. Unarchive it before sending messages.`,
    )
  }
  if (params.target !== 'channel') {
    const thread = (await params.store.listThreads(project.slug)).find(
      (t) => t.id === params.target,
    )
    if (!thread) {
      throw new BridgeRpcError(
        'invalid_request',
        `Thread "${params.target}" does not exist in project "${project.slug}".`,
      )
    }
  }
  const message = await params.channelStore.appendMessage(project.slug, {
    target: params.target,
    author: { kind: 'human' },
    content: params.content,
    quotedMessageId: params.opts?.quoteMessageId,
    attachedOutputs: params.opts?.attachedOutputs,
  })
  params.emit({
    type: 'project_message_appended',
    projectSlug: project.slug,
    target: params.target,
    message,
  })
  return { project, message }
}

export function toProjectSubscriptionSummary(
  sub: ProjectSubscriptionRecord,
): ProjectSubscriptionSummary {
  if (sub.kind === 'pr') {
    return {
      id: sub.id,
      kind: 'pr',
      projectSlug: sub.projectSlug,
      threadId: sub.threadId,
      repo: sub.repo,
      prNumber: sub.prNumber,
      events: [...sub.events],
      intervalSec: sub.intervalSec,
      createdAt: sub.createdAt,
      lastPolledAt: sub.lastPolledAt,
      state: sub.snapshot.state,
      merged: sub.snapshot.merged,
      title: sub.snapshot.title,
      ciStatus: sub.snapshot.ciStatus,
      reviewState: sub.snapshot.reviewState,
    }
  }
  return {
    id: sub.id,
    kind: 'url',
    projectSlug: sub.projectSlug,
    threadId: sub.threadId,
    url: sub.url,
    intervalSec: sub.intervalSec,
    ...(sub.matchHint ? { matchHint: sub.matchHint } : {}),
    createdAt: sub.createdAt,
    lastPolledAt: sub.lastPolledAt,
    lastStatus: sub.lastStatus,
    lastHash: sub.lastHash,
  }
}

export function toQuotedSnapshot(
  msg: ProjectMessage,
): ProjectMessage['quotedMessage'] {
  return {
    id: msg.id,
    authorKind: msg.author.kind,
    content: msg.content,
    timestamp: msg.timestamp,
  }
}

export function formatWatcherEventSummary(event: ProjectWatcherEvent): {
  summary: string
  details: Record<string, unknown>
} {
  if (event.kind === 'pr_activity') {
    const changeLines = event.changes.map((c) => `${c.kind}: ${c.summary}`)
    return {
      summary: `PR ${event.repo}#${event.prNumber} updated — ${changeLines.join('; ')}`,
      details: {
        subscription_id: event.subscriptionId,
        repo: event.repo,
        pr_number: event.prNumber,
        state: event.snapshot.state,
        merged: event.snapshot.merged,
        ci_status: event.snapshot.ciStatus,
        review_state: event.snapshot.reviewState,
        changes: event.changes,
      },
    }
  }
  return {
    summary: `Watched URL changed (${event.previousStatus} -> ${event.status}): ${event.url}${event.matchHint ? ` [hint: ${event.matchHint}]` : ''}`,
    details: {
      watch_id: event.subscriptionId,
      url: event.url,
      previous_status: event.previousStatus,
      status: event.status,
      previous_hash: event.previousHash,
      hash: event.hash,
      ...(event.etag ? { etag: event.etag } : {}),
      ...(event.matchHint ? { match_hint: event.matchHint } : {}),
    },
  }
}

export type ProjectChannelNotificationInput = {
  kind: ProjectNotificationEvent['kind']
  body: string
  threadId?: string
  threadTitle?: string
  terminalAddress?: string
  routineId?: string
  routineName?: string
  engine?: ProjectRecord['engineDefaults']['coordinator']['engine']
  observedAt: number
}

export function buildProjectChannelNotification(
  project: ProjectRecord,
  idGenerator: () => string,
  input: ProjectChannelNotificationInput,
): ProjectNotificationEvent {
  return {
    id: `pnot_${idGenerator()}`,
    projectSlug: project.slug,
    projectId: project.id,
    projectName: project.name,
    kind: input.kind,
    title: project.name,
    body: input.body,
    count: 1,
    waitingCount: input.kind === 'waiting_human' ? 1 : 0,
    completedCount: input.kind === 'completed' ? 1 : 0,
    failedCount: input.kind === 'failed' ? 1 : 0,
    items: [
      {
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(input.threadTitle ? { threadTitle: input.threadTitle } : {}),
        ...(input.terminalAddress
          ? { terminalAddress: input.terminalAddress }
          : {}),
        ...(input.routineId ? { routineId: input.routineId } : {}),
        ...(input.routineName ? { routineName: input.routineName } : {}),
        engine: input.engine ?? project.engineDefaults.coordinator.engine,
        kind: input.kind,
        summary: input.body,
        observedAt: input.observedAt,
      },
    ],
    createdAt: input.observedAt,
  }
}

export function buildV3McpRuntimePorts(ctx: {
  store: ProjectStore
  channelStore: ProjectChannelStore
  memoryService: ProjectMemoryService
  libraryService?: ProjectLibraryService
  getP2PGateway?: () => ProjectP2PGateway | undefined
  machineExec?: ProjectRuntimeHerdrHost['client']['machineExec']
  eventWatcher: ProjectEventWatcher
  presence: ProjectPresenceTracker
  wakeScheduler: ProjectWakeScheduler
  now: () => number
  spawnThread: (
    slug: string,
    input: LaunchWorkerThreadInput,
  ) => Promise<LaunchWorkerThreadResult>
  proposeThreads: (
    slug: string,
    proposals: readonly ProposeThreadItemInput[],
    opts?: ProposeThreadsOptions,
  ) => Promise<unknown>
  resolveThread: (slug: string, threadId: string) => Promise<unknown>
  deliverInitialThreadRelay: (input: {
    projectSlug: string
    threadId: string
    coordinatorThreadId?: string
    prompt: string
    quoteMessageId?: string
    quoted?: ProjectMessage | null
  }) => Promise<void>
  onRoutineMessagePosted?: (
    claims: ProjectScopedTokenClaims,
    message: ProjectMessage,
  ) => void
  onRoutineTurnClosed?: (event: ProjectMcpTurnCloseEvent) => void
  emitNotification: (
    project: ProjectRecord,
    input: {
      kind: ProjectNotificationEvent['kind']
      body: string
      observedAt: number
    },
  ) => void
  emit: (event: ProjectRuntimeEvent) => void
}): ProjectMcpRuntimePorts {
  return {
    store: ctx.store,
    channelStore: ctx.channelStore,
    memoryService: ctx.memoryService,
    ...(ctx.libraryService ? { libraryService: ctx.libraryService } : {}),
    get p2pGateway() {
      return ctx.getP2PGateway?.()
    },
    eventWatcher: ctx.eventWatcher,
    now: ctx.now,
    resolvePrRepo: (projectSlug, repoOrId) =>
      resolveProjectPrRepo({
        store: ctx.store,
        projectSlug,
        repoOrId,
        machineExec: ctx.machineExec,
      }),
    resolveTurnStateFile: (claims) => {
      const loc = projectTurnStateLocation(
        ctx.store.root.agentDir,
        claims.projectSlug,
        claims.threadId,
      )
      return existsSync(loc.rootBoundary)
        ? { filePath: loc.filePath, rootBoundary: loc.rootBoundary }
        : null
    },
    createThread: async (input) => {
      const quoted = input.quoteMessageId
        ? await ctx.channelStore.getMessageById(
            input.projectSlug,
            input.quoteMessageId,
          )
        : null
      const launched = await ctx.spawnThread(input.projectSlug, {
        title: input.title,
        rootMessageId: input.quoteMessageId,
        repoId: input.repoId,
        machine: input.machine,
        baseRef: input.baseRef,
        origin: 'main_spawn',
        ...(input.engine || input.model || input.effort
          ? {
              engineOverride: {
                ...(input.engine ? { engine: input.engine } : {}),
                ...(input.model ? { model: input.model } : {}),
                ...(input.effort ? { effort: input.effort } : {}),
              },
            }
          : {}),
      })
      await ctx.deliverInitialThreadRelay({
        projectSlug: input.projectSlug,
        threadId: launched.thread.id,
        coordinatorThreadId: input.createdByThreadId,
        prompt: input.prompt,
        quoteMessageId: input.quoteMessageId,
        quoted,
      })
      return {
        id: launched.thread.id,
        title: launched.thread.title,
        status: launched.thread.status,
        terminalAddress: launched.terminal.address,
        rootMessageId: launched.thread.rootMessageId ?? null,
      }
    },
    proposeThreads: async (input) =>
      await ctx.proposeThreads(
        input.projectSlug,
        input.proposals.map((item) => ({
          title: item.title,
          description: item.description,
          prompt: item.prompt,
          quoteMessageId: input.quoteMessageId,
          repoId: item.repoId,
          machine: item.machine,
          branchName: item.branchName,
          baseRef: item.baseRef,
          ...(item.engine
            ? {
                engine: {
                  engine: item.engine,
                  ...(item.model ? { model: item.model } : {}),
                  ...(item.effort ? { effort: item.effort } : {}),
                },
              }
            : {}),
        })),
        {
          summary: input.summary,
          createdByThreadId: input.createdByThreadId,
          quoteMessageId: input.quoteMessageId,
        },
      ),
    resolveThread: async (input) => {
      const resolved = await ctx.resolveThread(
        input.projectSlug,
        input.threadId,
      )
      const summary = input.summary?.trim()
      if (summary) {
        const msg = await ctx.channelStore.appendMessage(input.projectSlug, {
          target: input.threadId,
          author: {
            kind: 'coordinator',
            ...(input.resolvedByThreadId
              ? { threadId: input.resolvedByThreadId }
              : {}),
          },
          content: `[Resolved] ${summary}`,
        })
        ctx.emit({
          type: 'project_message_appended',
          projectSlug: input.projectSlug,
          target: input.threadId,
          message: msg,
        })
      }
      return resolved
    },
    onMessagePosted: async ({ claims, message, lastMessage }) => {
      ctx.emit({
        type: 'project_message_appended',
        projectSlug: claims.projectSlug,
        target: message.target,
        message,
      })
      ctx.onRoutineMessagePosted?.(claims, message)
      ctx.presence.recordNonHumanMessage(claims.projectSlug, {
        target: message.target,
        messageId: message.id,
        timestamp: message.timestamp,
      })
      if (claims.role === 'main' && message.target === 'channel') {
        if (!lastMessage) {
          await ctx.wakeScheduler.recordToolTurnClose(
            claims.projectSlug,
            { role: 'coordinator' },
            {
              kind: 'post_message',
              target: 'channel',
              lastMessage: false,
              notify: message.notify,
              messageId: message.id,
            },
          )
        }
        // Always emit `project_notification` when `notify !== false` so Mobile
        // Bridge iOS receives alerts even if Mac Desktop is focused on the channel;
        // Desktop HUD presentation suppresses locally in `projects/ipc.ts`.
        if (message.notify !== false) {
          const project = await ctx.store.getProject(claims.projectSlug)
          if (project) {
            ctx.emitNotification(project, {
              kind: 'completed',
              body: message.content,
              observedAt: message.timestamp,
            })
          }
        }
        return
      }
      if (claims.role === 'thread') {
        await ctx.wakeScheduler.enqueueThreadMessageWake({
          projectSlug: claims.projectSlug,
          threadId: claims.threadId,
          threadTitle:
            message.author.kind === 'thread'
              ? message.author.threadTitle
              : undefined,
          messageId: message.id,
          content: message.content,
          attachedOutputs: message.attachedOutputs,
          timestamp: message.timestamp,
        })
        return
      }
      const quoted = message.quotedMessageId
        ? await ctx.channelStore.getMessageById(
            claims.projectSlug,
            message.quotedMessageId,
          )
        : null
      await ctx.wakeScheduler.enqueueRelayWake({
        projectSlug: claims.projectSlug,
        threadId: message.target,
        messageId: message.id,
        content: message.content,
        quotedMessageId: message.quotedMessageId,
        quotedMessage: quoted ? toQuotedSnapshot(quoted) : undefined,
        attachedOutputs: message.attachedOutputs,
        timestamp: message.timestamp,
      })
    },
    onTurnClosed: async (event) => {
      ctx.onRoutineTurnClosed?.(event)
      const target: ProjectWakeTarget =
        event.role === 'main'
          ? { role: 'coordinator' }
          : { role: 'thread', threadId: event.threadId }
      await ctx.wakeScheduler.recordToolTurnClose(
        event.projectSlug,
        target,
        event.kind === 'post_message'
          ? {
              kind: 'post_message',
              target: event.target ?? event.threadId,
              lastMessage: event.lastMessage,
              notify: event.message?.notify,
              messageId: event.message?.id,
            }
          : { kind: 'no_reply_needed', reason: event.reason! },
      )
    },
  }
}
