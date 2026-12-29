/**
 * Pure DTO projections, watcher event formatters, notification builders, and
 * `ProjectMcpRuntimePorts` adapter factory for `ProjectV3Harness`.
 */

import { existsSync } from 'node:fs'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import {
  PROJECT_THREAD_LABEL_KEY,
  type ProjectAttachedOutput,
  type ProjectMessage,
  type ProjectNotificationEvent,
  type ProjectRecord,
  type ProjectSubscriptionSummary,
} from '../../shared/projects.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import {
  PRIVATE_FILE_MODE,
  readFileNoFollow,
  writeFileAtomic,
} from './atomic-fs.ts'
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
import {
  type ProjectMcpRuntimePorts,
  type ProjectMcpServerHandle,
  startProjectMcpServer,
} from './mcp-server.ts'
import { mutateProjectTurnState } from './mcp-tools.ts'
import type { ProjectMemoryService } from './memory-service.ts'
import type {
  ProjectOrchestrator,
  ProposeThreadItemInput,
  ProposeThreadsOptions,
} from './orchestrator.ts'
import { physicalPath, resolveContainedPath } from './paths.ts'
import type { ProjectPresenceTracker } from './presence.ts'
import type { ReconcileWakeEvent } from './reconciler.ts'
import type { ProjectRpcAuthService } from './rpc-auth.ts'
import type {
  ProjectRuntimeEvent,
  ProjectRuntimeHerdrHost,
} from './runtime-helpers.ts'
import { sendWithSettlingRetry } from './send-retry.ts'
import { projectTurnStateLocation } from './session-bundle.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'
import type {
  ProjectWakePacket,
  ProjectWakeScheduler,
  ProjectWakeTarget,
} from './wake-scheduler.ts'

async function openWakeTurnStateLocked(params: {
  agentDir: string
  projectSlug: string
  sessionThreadId: string
  wakeId: string
  now: () => number
}): Promise<{ rollback: () => Promise<void> }> {
  const loc = projectTurnStateLocation(
    params.agentDir,
    params.projectSlug,
    params.sessionThreadId,
  )
  if (!existsSync(loc.rootBoundary)) {
    return { rollback: async () => {} }
  }
  await mutateProjectTurnState(loc.filePath, loc.rootBoundary, () => ({
    wakeId: params.wakeId,
    closed: false,
    terminated: false,
    reason: null,
    updatedAt: params.now(),
  }))
  return {
    rollback: async () => {
      if (!existsSync(loc.rootBoundary)) return
      await mutateProjectTurnState(loc.filePath, loc.rootBoundary, (cur) => {
        if (cur?.wakeId !== params.wakeId) return null
        return {
          wakeId: null,
          closed: true,
          terminated: false,
          reason: null,
          updatedAt: params.now(),
        }
      }).catch(() => {})
    },
  }
}

export async function deliverProjectWakePacket(params: {
  packet: ProjectWakePacket
  herdr: ProjectRuntimeHerdrHost
  store: ProjectStore
  sleepPolicy: ProjectSleepPolicy
  launchMainAuto: (slug: string) => Promise<LaunchMainResult>
  onThreadWakeAttempt: (slug: string, threadId: string) => void
  now: () => number
}): Promise<void> {
  const { packet, herdr, store, sleepPolicy } = params
  if (!herdr.client.send) {
    throw new Error(
      'Cannot deliver project wake: herdrClient.send is unavailable.',
    )
  }
  let targetAddress: string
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
      const launched = await params.launchMainAuto(project.slug)
      targetAddress = launched.terminal.address
      sessionThreadId = launched.threadId
    } else {
      targetAddress = liveMain.address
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
    sessionThreadId = threadId
  }

  const turnState = await openWakeTurnStateLocked({
    agentDir: store.root.agentDir,
    projectSlug: packet.projectSlug,
    sessionThreadId,
    wakeId: packet.wakeId,
    now: params.now,
  })
  let res: Awaited<ReturnType<typeof sendWithSettlingRetry>>
  try {
    res = await sendWithSettlingRetry({
      send: (addr, text, opts) => herdr.client.send!(addr, text, opts),
      address: targetAddress,
      text: packet.text,
    })
  } catch (error) {
    await turnState.rollback()
    throw error
  }
  if (!res.ok) {
    await turnState.rollback()
    throw res.error
  }
  sleepPolicy.touchActivity(targetAddress)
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

const MCP_PORT_FILENAME = 'projects-mcp.port'

async function readPersistedMcpPort(agentDir: string): Promise<number | null> {
  const canonicalDir = physicalPath(agentDir)
  const portFile = resolveContainedPath(canonicalDir, MCP_PORT_FILENAME)
  const raw = await readFileNoFollow(portFile, {
    rootBoundary: canonicalDir,
    maxBytes: 64,
  }).catch(() => null)
  if (!raw) return null
  const parsed = Number.parseInt(raw.trim(), 10)
  return Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535
    ? parsed
    : null
}

/**
 * Starts loopback `ProjectMcpServer`, rebinding the last persisted port under
 * `<agentDir>/projects-mcp.port` (`0600`) across Desktop restarts so surviving
 * `herdr-core` agents keep a working MCP endpoint without relaunching.
 */
export async function startPersistedProjectMcpServer(params: {
  agentDir: string
  rpcAuth: ProjectRpcAuthService
  ports: ProjectMcpRuntimePorts
  explicitPort?: number
  onError?: (cause: unknown) => void
}): Promise<ProjectMcpServerHandle> {
  const base = {
    rpcAuth: params.rpcAuth,
    ports: params.ports,
    onError: params.onError,
  }
  if (params.explicitPort !== undefined) {
    return await startProjectMcpServer({ ...base, port: params.explicitPort })
  }
  const savedPort = await readPersistedMcpPort(params.agentDir)
  let srv: ProjectMcpServerHandle
  if (savedPort !== null) {
    try {
      srv = await startProjectMcpServer({ ...base, port: savedPort })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error
      srv = await startProjectMcpServer(base)
    }
  } else {
    srv = await startProjectMcpServer(base)
  }
  if (srv.port !== savedPort) {
    const canonicalDir = physicalPath(params.agentDir)
    const portFile = resolveContainedPath(canonicalDir, MCP_PORT_FILENAME)
    await writeFileAtomic(portFile, `${srv.port}\n`, {
      rootBoundary: canonicalDir,
      mode: PRIVATE_FILE_MODE,
    }).catch(() => {})
  }
  return srv
}

/**
 * Forwards completion/error/disappeared reconcile wakes for remote SSH workers
 * (`machine !== null`, which do not mount local loopback MCP bundles) to the
 * Coordinator via `ProjectWakeScheduler`. Local threads use v3 MCP tool wakes.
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
      content: `[Remote SSH thread "${ev.threadTitle}" on ${ev.machine} ${detail}. Inspect via read_thread or check the worktree.]`,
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
  isFocusedViewingChannel: (slug: string) => boolean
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
    eventWatcher: ctx.eventWatcher,
    now: ctx.now,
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
    resolveThread: async (input) =>
      await ctx.resolveThread(input.projectSlug, input.threadId),
    onMessagePosted: async ({ claims, message, lastMessage }) => {
      ctx.emit({
        type: 'project_message_appended',
        projectSlug: claims.projectSlug,
        target: message.target,
        message,
      })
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
        if (
          message.notify !== false &&
          !ctx.isFocusedViewingChannel(claims.projectSlug)
        ) {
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
