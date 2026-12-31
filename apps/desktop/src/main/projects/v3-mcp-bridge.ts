/**
 * Projects v3 MCP runtime ports bridge, loopback port persistence, Routine wake
 * coordinator, and physical-blocked thread notifier built on `ProjectContext`.
 */

import { existsSync } from 'node:fs'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import type {
  ProjectEngineTarget,
  ProjectMessage,
  ProjectRole,
} from '../../shared/projects.ts'
import {
  PRIVATE_FILE_MODE,
  readFileNoFollow,
  writeFileAtomic,
} from './atomic-fs.ts'
import { resolveProjectPrRepo } from './mcp-resource-handlers.ts'
import {
  type ProjectMcpRuntimePorts,
  type ProjectMcpServerHandle,
  type ProjectMcpTurnCloseEvent,
  startProjectMcpServer,
} from './mcp-server.ts'
import {
  buildProjectChannelNotification,
  toQuotedSnapshot,
} from './message-projection.ts'
import { physicalPath, resolveContainedPath } from './paths.ts'
import type { ProjectContext } from './project-context.ts'
import type { ProjectRpcAuthService } from './rpc-auth.ts'
import type { ProjectScopedTokenClaims } from './rpc-auth-store.ts'
import { projectTurnStateLocation } from './session-bundle.ts'
import type {
  ProjectWakeScheduler,
  ProjectWakeTarget,
  UnrecoverableTurnFailure,
} from './wake-scheduler.ts'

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

/** Starts loopback `ProjectMcpServer`, rebinding `<agentDir>/projects-mcp.port` (`0600`). */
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
    }).catch((cause) => params.onError?.(cause))
  }
  return srv
}

export type RoutineWakeOutcome = {
  output: string
  alreadyPostedToChannel: boolean
  terminalAddress?: string
}

export type RoutineWakeSettledOutcome =
  | { ok: true; value: RoutineWakeOutcome }
  | { ok: false; error: Error }

type ActiveRoutineWaiter = {
  routineRunId: string
  routineId: string
  projectSlug: string
  targetKind: 'main' | 'thread'
  targetKey: 'channel' | string
  wakeId: string | null
  terminalAddress?: string
  postedMessages: string[]
  postedToChannel: boolean
  settled: boolean
  settledOutcome?: RoutineWakeSettledOutcome
  resolve: (outcome: RoutineWakeOutcome) => void
  reject: (error: Error) => void
}

/** Coordinates v3 routine triggers delivered through `ProjectWakeScheduler`. */
export class ProjectRoutineWakeCoordinator {
  private readonly waiters = new Map<string, ActiveRoutineWaiter>()

  constructor(
    private readonly deps: {
      wakeScheduler: ProjectWakeScheduler
      idGenerator: () => string
      now: () => number
    },
  ) {}

  async dispatchRoutineWake(params: {
    projectSlug: string
    target: 'main' | 'thread'
    threadId?: string
    routineId: string
    prompt: string
    engineOverride?: Partial<ProjectEngineTarget>
    onBeforeSend?: (terminalAddress: string) => void
  }): Promise<{
    routineRunId: string
    promise: Promise<RoutineWakeOutcome>
    getWakeId: () => string | null
    getTerminalAddress: () => string | undefined
    getSettledOutcome: () => RoutineWakeSettledOutcome | undefined
    cancel: () => void
  }> {
    const routineRunId = `rrwake_${this.deps.idGenerator()}`
    const wakeTarget: ProjectWakeTarget =
      params.target === 'main'
        ? { role: 'coordinator' }
        : { role: 'thread', threadId: params.threadId! }

    let resolvePromise!: (outcome: RoutineWakeOutcome) => void
    let rejectPromise!: (error: Error) => void
    const promise = new Promise<RoutineWakeOutcome>((res, rej) => {
      resolvePromise = res
      rejectPromise = rej
    })
    promise.catch(() => {})

    const waiter: ActiveRoutineWaiter = {
      routineRunId,
      routineId: params.routineId,
      projectSlug: params.projectSlug,
      targetKind: params.target,
      targetKey: params.target === 'main' ? 'channel' : params.threadId!,
      wakeId: null,
      postedMessages: [],
      postedToChannel: false,
      settled: false,
      resolve: resolvePromise,
      reject: rejectPromise,
    }
    this.waiters.set(routineRunId, waiter)

    const cancel = () => {
      waiter.settled = true
      this.waiters.delete(routineRunId)
    }

    try {
      await this.deps.wakeScheduler.enqueueWake(
        params.projectSlug,
        wakeTarget,
        {
          reason: 'routine',
          timestamp: this.deps.now(),
          ...(params.threadId ? { threadId: params.threadId } : {}),
          content: params.prompt,
          routineRunId,
          ...(params.engineOverride
            ? { engineOverride: params.engineOverride }
            : {}),
          beforeDeliver: async () => !waiter.settled,
          onDispatchStart: ({ wakeId }) => {
            waiter.wakeId = wakeId
          },
          onBeforeSend: (addr) => {
            waiter.terminalAddress = addr
            params.onBeforeSend?.(addr)
          },
          onDispatched: ({ wakeId, terminalAddress }) => {
            waiter.wakeId = wakeId
            if (terminalAddress) waiter.terminalAddress = terminalAddress
          },
          onDeliveryError: (err) => {
            waiter.wakeId = null
            this.rejectWaiter(waiter, err)
          },
        },
      )
    } catch (error) {
      cancel()
      throw error
    }

    return {
      routineRunId,
      promise,
      getWakeId: () => waiter.wakeId,
      getTerminalAddress: () => waiter.terminalAddress,
      getSettledOutcome: () => waiter.settledOutcome,
      cancel,
    }
  }

  private resolveWaiter(w: ActiveRoutineWaiter, outcome: RoutineWakeOutcome) {
    if (w.settled) return
    w.settled = true
    w.settledOutcome = { ok: true, value: outcome }
    this.waiters.delete(w.routineRunId)
    w.resolve(outcome)
  }

  private rejectWaiter(w: ActiveRoutineWaiter, error: Error) {
    if (w.settled) return
    w.settled = true
    w.settledOutcome = { ok: false, error }
    this.waiters.delete(w.routineRunId)
    w.reject(error)
  }

  private matchesTarget(w: ActiveRoutineWaiter, target: ProjectWakeTarget) {
    return target.role === 'coordinator'
      ? w.targetKind === 'main'
      : w.targetKind === 'thread' && w.targetKey === target.threadId
  }

  private findMatchingWaiters(
    projectSlug: string,
    role: ProjectRole,
    threadId: string,
  ): ActiveRoutineWaiter[] {
    const target: ProjectWakeTarget =
      role === 'main' ? { role: 'coordinator' } : { role: 'thread', threadId }
    const activeWakeId =
      this.deps.wakeScheduler.getInFlightWake(projectSlug, target)?.wakeId ??
      null
    if (!activeWakeId) return []
    return [...this.waiters.values()].filter(
      (w) =>
        !w.settled &&
        w.projectSlug === projectSlug &&
        w.wakeId === activeWakeId &&
        this.matchesTarget(w, target),
    )
  }

  observeMessagePosted(
    claims: ProjectScopedTokenClaims,
    message: ProjectMessage,
  ): void {
    for (const w of this.findMatchingWaiters(
      claims.projectSlug,
      claims.role,
      claims.threadId,
    )) {
      if (claims.role === 'main' && message.target === 'channel') {
        w.postedMessages.push(message.content)
        w.postedToChannel = true
      } else if (
        claims.role === 'thread' &&
        message.target === claims.threadId
      ) {
        w.postedMessages.push(message.content)
      }
    }
  }

  observeTurnClosed(event: ProjectMcpTurnCloseEvent): void {
    for (const w of this.findMatchingWaiters(
      event.projectSlug,
      event.role,
      event.threadId,
    )) {
      this.resolveWaiter(w, {
        output: w.postedMessages.join('\n\n').trim(),
        alreadyPostedToChannel: w.postedToChannel,
        ...(w.terminalAddress ? { terminalAddress: w.terminalAddress } : {}),
      })
    }
  }

  observeUnrecoverableTurnFailure(failure: UnrecoverableTurnFailure): void {
    for (const w of [...this.waiters.values()]) {
      if (
        w.settled ||
        w.projectSlug !== failure.projectSlug ||
        w.wakeId !== failure.wakeId ||
        !this.matchesTarget(w, failure.target)
      ) {
        continue
      }
      this.rejectWaiter(
        w,
        new Error(
          `Routine turn ended without concluding via post_message or no_reply_needed (${failure.reason}).`,
        ),
      )
    }
  }

  cancelTargetWaiters(
    projectSlug: string,
    target: ProjectWakeTarget,
    reason: string,
  ): void {
    const err = new Error(reason)
    for (const w of [...this.waiters.values()]) {
      if (
        !w.settled &&
        w.projectSlug === projectSlug &&
        this.matchesTarget(w, target)
      ) {
        this.rejectWaiter(w, err)
      }
    }
  }

  cancelProjectWaiters(projectSlug: string, reason: string): void {
    const err = new Error(reason)
    for (const w of [...this.waiters.values()]) {
      if (!w.settled && w.projectSlug === projectSlug) this.rejectWaiter(w, err)
    }
  }

  dispose(): void {
    const err = new Error('ProjectV3Harness disposed during routine run.')
    for (const w of [...this.waiters.values()]) this.rejectWaiter(w, err)
    this.waiters.clear()
  }
}

export async function notifyPhysicalThreadBlocked(
  ctx: Pick<
    ProjectContext,
    | 'store'
    | 'getOrchestrator'
    | 'wakeScheduler'
    | 'idGenerator'
    | 'now'
    | 'emit'
  >,
  slug: string,
  threadId: string,
  term: HerdrTerminal,
): Promise<void> {
  const [project, threads, approval] = await Promise.all([
    ctx.store.getProject(slug).catch(() => null),
    ctx.store.listThreads(slug).catch(() => []),
    ctx
      .getOrchestrator()
      .getThreadApproval(slug, threadId)
      .catch(() => null),
  ])
  if (!project || project.archived) return
  const thread = threads.find((t) => t.id === threadId)
  const threadTitle = thread?.title ?? threadId
  const detail =
    approval?.snapshot.parsed.title ||
    approval?.snapshot.parsed.context?.command ||
    term.status?.msg?.trim() ||
    'CLI permission approval required'
  const fp = approval?.promptFingerprint
    ? ` (approval fingerprint: ${approval.promptFingerprint})`
    : ''
  const ts = ctx.now()
  await ctx.wakeScheduler.enqueueThreadMessageWake({
    projectSlug: slug,
    threadId,
    threadTitle,
    messageId: `sys_blocked_${ctx.idGenerator()}`,
    content: `[System: Thread "${threadTitle}" hit a physical CLI permission approval prompt and is blocked: ${detail}${fp}]`,
    timestamp: ts,
  })
  ctx.emit({
    type: 'project_notification',
    notification: buildProjectChannelNotification(project, ctx.idGenerator, {
      kind: 'waiting_human',
      body: `${threadTitle}: ${detail}`,
      threadId,
      threadTitle,
      terminalAddress: term.address,
      engine: thread?.engine,
      observedAt: ts,
    }),
  })
}

export function buildV3McpRuntimePorts(
  ctx: ProjectContext,
  hooks: {
    deliverInitialThreadRelay: (input: {
      projectSlug: string
      threadId: string
      coordinatorThreadId?: string
      prompt: string
      quoteMessageId?: string
      quoted?: ProjectMessage | null
    }) => Promise<void>
    onMessagePostedHook: (
      claims: ProjectScopedTokenClaims,
      message: ProjectMessage,
    ) => void
    onTurnClosedHook: (event: ProjectMcpTurnCloseEvent) => void
  },
): ProjectMcpRuntimePorts {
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
        machineExec: ctx.herdr.client.machineExec
          ? (opts) => ctx.herdr.client.machineExec!(opts)
          : undefined,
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
      await hooks.deliverInitialThreadRelay({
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
      hooks.onMessagePostedHook(claims, message)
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
        if (message.notify !== false) {
          const project = await ctx.store.getProject(claims.projectSlug)
          if (project) {
            ctx.emit({
              type: 'project_notification',
              notification: buildProjectChannelNotification(
                project,
                ctx.idGenerator,
                {
                  kind: 'completed',
                  body: message.content,
                  observedAt: message.timestamp,
                },
              ),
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
      hooks.onTurnClosedHook(event)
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
