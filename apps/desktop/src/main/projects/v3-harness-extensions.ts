/**
 * Serialized P2P-to-Main wake bridge and Projects v3 Routine wake coordinator
 * extracted from `ProjectV3Harness` to keep every module cleanly under 800L.
 */

import { projectMarkdownDisplaySegments } from '../../shared/display-projection/projector.ts'
import type {
  HerdrQueueAttachmentInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import {
  type P2PDeliveryReceipt,
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectAttachedOutput,
  type ProjectEngineTarget,
  type ProjectMessage,
  type ProjectRole,
} from '../../shared/projects.ts'
import {
  PRIVATE_FILE_MODE,
  readFileNoFollow,
  writeFileAtomic,
} from './atomic-fs.ts'
import type { BlockedWakeRecoveryManager } from './blocked-wake-recovery.ts'
import {
  type ProjectMcpRuntimePorts,
  type ProjectMcpServerHandle,
  startProjectMcpServer,
} from './mcp-server.ts'
import type { ProjectMcpTurnCloseEvent } from './mcp-tools.ts'
import {
  deliverP2PMessageToMain,
  formatP2PDeliveryMessage,
  ProjectP2PError,
  validateP2PProjectsPair,
} from './p2p-delivery.ts'
import type { P2PWakeDeliveryFn } from './p2p-gateway.ts'
import { physicalPath, resolveContainedPath } from './paths.ts'
import type { ProjectRpcAuthService } from './rpc-auth.ts'
import type { ProjectScopedTokenClaims } from './rpc-auth-store.ts'
import type {
  ProjectRuntimeEvent,
  ProjectRuntimeHerdrHost,
} from './runtime-helpers.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'
import { openWakeTurnStateLocked } from './turn-status.ts'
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
    }).catch(() => {})
  }
  return srv
}

export type PrevTerminalStateEntry = {
  state: string
  turn: number
  slug: string
  target: ProjectWakeTarget | null
}

/** Observes Herdr snapshot state transitions for idle guard, exit reset, and blocked fallback. */
export function observeV3HarnessSnapshot(params: {
  snapshot: HerdrSnapshot
  prevTermStateByAddr: Map<string, PrevTerminalStateEntry>
  stalledThreads: Map<string, { terminalAddress: string; turn: number }>
  sleepPolicy: ProjectSleepPolicy
  wakeScheduler: ProjectWakeScheduler
  onSessionExited: (
    slug: string,
    target: ProjectWakeTarget,
    term: Pick<HerdrTerminal, 'address' | 'exit_code' | 'signal' | 'reason'>,
  ) => Promise<void>
  onPhysicalThreadBlocked: (
    slug: string,
    threadId: string,
    term: HerdrTerminal,
  ) => Promise<void>
  reportBackgroundError: (cause: unknown) => void
}): void {
  const { snapshot, prevTermStateByAddr, stalledThreads, wakeScheduler } =
    params
  if (snapshot.connection !== 'connected') {
    prevTermStateByAddr.clear()
    return
  }
  const seen = new Set<string>()
  for (const term of snapshot.terminals) {
    const slug = term.labels[PROJECT_LABEL_KEY]?.trim()
    const role = term.labels[PROJECT_ROLE_LABEL_KEY]?.trim()
    if (!slug || (role !== 'main' && role !== 'thread')) continue
    seen.add(term.address)
    const threadId = term.labels[PROJECT_THREAD_LABEL_KEY]?.trim()
    const target: ProjectWakeTarget | null =
      role === 'main'
        ? { role: 'coordinator' }
        : threadId
          ? { role: 'thread', threadId }
          : null
    const curState =
      term.state === 'live' ? (term.status?.state ?? '') : 'finished'
    const prev = prevTermStateByAddr.get(term.address)
    prevTermStateByAddr.set(term.address, {
      state: curState,
      turn: term.turn,
      slug,
      target,
    })
    if (term.state !== 'live') {
      if (
        target &&
        (prev === undefined || prev.state !== 'finished') &&
        !params.sleepPolicy.isTerminalSleeping(term.address) &&
        !snapshot.sleeping?.[term.address]
      ) {
        const inFlight = wakeScheduler.getInFlightWake(slug, target)
        if (inFlight && !inFlight.turnClosed) {
          void params
            .onSessionExited(slug, target, term)
            .catch(params.reportBackgroundError)
        }
      }
      continue
    }
    if (target && curState === 'working') {
      wakeScheduler.observeSessionWorking(slug, target)
    }
    if (role === 'thread' && threadId && curState === 'working') {
      stalledThreads.delete(`${slug}:${threadId}`)
    }
    const becameIdle =
      prev !== undefined &&
      (curState === 'done' || curState === 'idle') &&
      (prev.state === 'working' || term.turn > prev.turn)
    if (becameIdle && target) {
      const inFlight = wakeScheduler.getInFlightWake(slug, target)
      if (inFlight && !inFlight.turnClosed) {
        void wakeScheduler
          .onSessionIdle(slug, target, {
            terminalTurn: term.turn,
            prevWasWorking: prev.state === 'working',
            isDone: curState === 'done',
          })
          .catch(params.reportBackgroundError)
      }
    }
    if (
      role === 'thread' &&
      threadId &&
      curState === 'blocked' &&
      prev?.state !== 'blocked'
    ) {
      void params
        .onPhysicalThreadBlocked(slug, threadId, term)
        .catch(params.reportBackgroundError)
    }
  }
  for (const [addr, prev] of [...prevTermStateByAddr.entries()]) {
    if (seen.has(addr)) continue
    prevTermStateByAddr.delete(addr)
    if (
      prev.state !== 'finished' &&
      prev.target &&
      !params.sleepPolicy.isTerminalSleeping(addr) &&
      !snapshot.sleeping?.[addr]
    ) {
      const inFlight = wakeScheduler.getInFlightWake(prev.slug, prev.target)
      if (inFlight && !inFlight.turnClosed) {
        void params
          .onSessionExited(prev.slug, prev.target, {
            address: addr,
            exit_code: null,
            signal: null,
            reason: 'terminal_removed',
          })
          .catch(params.reportBackgroundError)
      }
    }
  }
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

/**
 * Coordinates v3 routine triggers delivered through `ProjectWakeScheduler`,
 * capturing `ChannelStore` messages posted via `post_message` and resolving
 * immediately on `post_message(last_message=true)` or `no_reply_needed(...)`
 * without scraping raw transcripts on 0-trailing-text engines.
 */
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
    const targetKey = params.target === 'main' ? 'channel' : params.threadId!

    let resolvePromise!: (outcome: RoutineWakeOutcome) => void
    let rejectPromise!: (error: Error) => void
    const promise = new Promise<RoutineWakeOutcome>((res, rej) => {
      resolvePromise = res
      rejectPromise = rej
    })
    // Prevent unhandled rejection noise if settlement occurs synchronously before caller awaits.
    promise.catch(() => {})

    const waiter: ActiveRoutineWaiter = {
      routineRunId,
      routineId: params.routineId,
      projectSlug: params.projectSlug,
      targetKind: params.target,
      targetKey,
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
          onBeforeSend: (terminalAddress) => {
            waiter.terminalAddress = terminalAddress
            params.onBeforeSend?.(terminalAddress)
          },
          onDispatched: ({ wakeId, terminalAddress }) => {
            waiter.wakeId = wakeId
            if (terminalAddress) waiter.terminalAddress = terminalAddress
          },
          onDeliveryError: (error) => {
            waiter.wakeId = null
            this.rejectWaiter(waiter, error)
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

  private resolveWaiter(
    waiter: ActiveRoutineWaiter,
    outcome: RoutineWakeOutcome,
  ): void {
    if (waiter.settled) return
    waiter.settled = true
    waiter.settledOutcome = { ok: true, value: outcome }
    this.waiters.delete(waiter.routineRunId)
    waiter.resolve(outcome)
  }

  private rejectWaiter(waiter: ActiveRoutineWaiter, error: Error): void {
    if (waiter.settled) return
    waiter.settled = true
    waiter.settledOutcome = { ok: false, error }
    this.waiters.delete(waiter.routineRunId)
    waiter.reject(error)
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
    const matched: ActiveRoutineWaiter[] = []
    for (const waiter of this.waiters.values()) {
      if (waiter.settled || waiter.projectSlug !== projectSlug) continue
      if (waiter.wakeId !== activeWakeId) continue
      if (role === 'main' && waiter.targetKind === 'main') matched.push(waiter)
      else if (role === 'thread' && waiter.targetKey === threadId)
        matched.push(waiter)
    }
    return matched
  }

  observeMessagePosted(
    claims: ProjectScopedTokenClaims,
    message: ProjectMessage,
  ): void {
    const waiters = this.findMatchingWaiters(
      claims.projectSlug,
      claims.role,
      claims.threadId,
    )
    for (const waiter of waiters) {
      if (claims.role === 'main' && message.target === 'channel') {
        waiter.postedMessages.push(message.content)
        waiter.postedToChannel = true
      } else if (
        claims.role === 'thread' &&
        message.target === claims.threadId
      ) {
        waiter.postedMessages.push(message.content)
      }
    }
  }

  observeTurnClosed(event: ProjectMcpTurnCloseEvent): void {
    const waiters = this.findMatchingWaiters(
      event.projectSlug,
      event.role,
      event.threadId,
    )
    for (const waiter of waiters) {
      this.resolveWaiter(waiter, {
        output: waiter.postedMessages.join('\n\n').trim(),
        alreadyPostedToChannel: waiter.postedToChannel,
        ...(waiter.terminalAddress
          ? { terminalAddress: waiter.terminalAddress }
          : {}),
      })
    }
  }

  observeUnrecoverableTurnFailure(failure: UnrecoverableTurnFailure): void {
    for (const waiter of [...this.waiters.values()]) {
      if (waiter.settled || waiter.projectSlug !== failure.projectSlug) continue
      if (waiter.wakeId !== failure.wakeId) continue
      const targetMatches =
        failure.target.role === 'coordinator'
          ? waiter.targetKind === 'main'
          : waiter.targetKind === 'thread' &&
            waiter.targetKey === failure.target.threadId
      if (!targetMatches) continue
      this.rejectWaiter(
        waiter,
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
    for (const waiter of [...this.waiters.values()]) {
      if (waiter.settled || waiter.projectSlug !== projectSlug) continue
      const targetMatches =
        target.role === 'coordinator'
          ? waiter.targetKind === 'main'
          : waiter.targetKind === 'thread' &&
            waiter.targetKey === target.threadId
      if (targetMatches) this.rejectWaiter(waiter, err)
    }
  }

  cancelProjectWaiters(projectSlug: string, reason: string): void {
    const err = new Error(reason)
    for (const waiter of [...this.waiters.values()]) {
      if (waiter.settled || waiter.projectSlug !== projectSlug) continue
      this.rejectWaiter(waiter, err)
    }
  }

  dispose(): void {
    const err = new Error('ProjectV3Harness disposed during routine run.')
    for (const waiter of [...this.waiters.values()]) {
      this.rejectWaiter(waiter, err)
    }
    this.waiters.clear()
  }
}

/**
 * Routes cross-project P2P deliveries through `ProjectWakeScheduler` so they
 * respect single-flight Coordinator serialization and open `turn-state.json`
 * before `lifecycle.deliverText` (avoiding A<->B deadlocks when target Main is busy).
 */
export function createSerializedP2PWakeDeliverer(ctx: {
  store: ProjectStore
  herdr: ProjectRuntimeHerdrHost
  sleepPolicy: ProjectSleepPolicy
  wakeScheduler: ProjectWakeScheduler
  blockedWakeRecovery?: BlockedWakeRecoveryManager
  now: () => number
}): P2PWakeDeliveryFn {
  return async (deps) => {
    const toSlug = deps.input.toProject.slug
    const currentProject = await ctx.store.getProject(toSlug).catch(() => null)
    const mainAddr = currentProject?.mainTerminalAddress ?? null
    const snap = ctx.herdr.client.getSnapshot()
    const liveMain = mainAddr
      ? snap.terminals.find((t) => t.address === mainAddr && t.state === 'live')
      : undefined
    const mainSleeping = Boolean(
      mainAddr &&
        (ctx.sleepPolicy.isTerminalSleeping(mainAddr) ||
          snap.sleeping?.[mainAddr]),
    )
    if (
      (!liveMain || mainSleeping) &&
      ctx.wakeScheduler.getInFlightWake(toSlug, { role: 'coordinator' })
    ) {
      await ctx.wakeScheduler.resetSession(toSlug, { role: 'coordinator' })
    }

    const formattedBody = formatP2PDeliveryMessage(deps.input)
    const outcome = await ctx.wakeScheduler.runSerializedCoordinatorDelivery(
      toSlug,
      {
        reason: 'p2p_message',
        timestamp: deps.now(),
        content: formattedBody,
        beforeDeliver: async () => {
          if (deps.isDisposed()) {
            throw new ProjectP2PError(
              'disposed',
              'ProjectP2PGateway is disposed.',
              { correlationId: deps.input.correlationId },
            )
          }
          await validateP2PProjectsPair(
            deps.store,
            deps.input.fromProject.slug,
            deps.input.toProject.slug,
          )
          if (deps.assertCanStillDeliverWhenQueued) {
            await deps.assertCanStillDeliverWhenQueued()
          }
          return true
        },
        onBeforeSend: (terminalAddress) => {
          deps.onSendDispatch?.({
            terminalAddress,
            wokeTargetMain: false,
            launchedTargetMain: false,
            dispatchedAt: ctx.now(),
          })
        },
        onSendFailed: () => {
          deps.onSendAttemptFailed?.()
        },
        onDeliveryError: (error) => {
          const p2pErr =
            error instanceof ProjectP2PError
              ? error
              : new ProjectP2PError(
                  'delivery_failed',
                  `Failed to deliver queued cross-project message from "${deps.input.fromProject.slug}" to "${deps.input.toProject.slug}": ${error.message}`,
                  { correlationId: deps.input.correlationId },
                )
          deps.onQueuedDeliveryFailed?.(p2pErr)
        },
      },
      async (packet): Promise<P2PDeliveryReceipt> => {
        return await deliverP2PMessageToMain({
          ...deps,
          terminalLifecycle: ctx.herdr.terminalLifecycle ?? null,
          onSendDispatch: (meta) => {
            ctx.wakeScheduler.markWakeSendDispatched(toSlug, {
              role: 'coordinator',
            })
            deps.onSendDispatch?.(meta)
          },
          formattedTextOverride: packet.text,
          openTurnState: async (terminalAddress) => {
            const latestSnap = ctx.herdr.client.getSnapshot()
            const term = latestSnap.terminals.find(
              (t) => t.address === terminalAddress,
            )
            const sessionThreadId =
              term?.labels[PROJECT_THREAD_LABEL_KEY]?.trim() || 'main'
            return await openWakeTurnStateLocked({
              agentDir: ctx.store.root.agentDir,
              projectSlug: toSlug,
              sessionThreadId,
              wakeId: packet.wakeId,
              now: ctx.now,
            })
          },
        })
      },
    )

    if (outcome.mode === 'delivered') {
      ctx.blockedWakeRecovery?.cancelTarget(toSlug, { role: 'coordinator' })
      return outcome.result
    }
    return {
      status: 'delivered',
      mode: deps.input.mode,
      fromProjectSlug: deps.input.fromProject.slug,
      toProjectSlug: toSlug,
      correlationId: deps.input.correlationId,
      hop: deps.input.hop,
      deliveredAt: ctx.now(),
      targetMainTerminalAddress: liveMain?.address ?? mainAddr ?? undefined,
      wokeTargetMain: false,
      launchedTargetMain: false,
      queuedForTurn: true,
    }
  }
}

/**
 * Stages human composer attachments for a Projects v3 message:
 * - When the target terminal is already live and `herdr.client.put` is available,
 *   uploads immediately so `attachedOutputs` carry real clickable paths and the
 *   wake packet references them without retaining base64 in memory.
 * - Otherwise keeps `attachments` on the wake item so `deliverProjectWakePacket`
 *   uploads them once the terminal launches or wakes.
 */
export async function prepareProjectHumanAttachments(params: {
  herdr: ProjectRuntimeHerdrHost
  store: ProjectStore
  sleepPolicy?: ProjectSleepPolicy
  projectSlug: string
  target: 'channel' | string
  content: string
  attachedOutputs?: ProjectAttachedOutput[]
  attachments?: HerdrQueueAttachmentInput[]
}): Promise<{
  attachedOutputs?: ProjectAttachedOutput[]
  wakeContent: string
  deferredAttachments?: HerdrQueueAttachmentInput[]
}> {
  const { attachments, content, attachedOutputs } = params
  if (!attachments || attachments.length === 0) {
    return {
      attachedOutputs,
      wakeContent: content,
    }
  }
  if (!params.herdr.client.put) {
    throw new Error(
      'Cannot upload project message attachments: herdrClient.put is unavailable.',
    )
  }
  const normalized = attachments.map((att) => {
    const trimmedName = att.name.trim()
    if (!trimmedName) {
      throw new Error('Attachment name cannot be empty.')
    }
    return trimmedName === att.name ? att : { ...att, name: trimmedName }
  })

  const project = await params.store.getProject(params.projectSlug)
  if (!project) {
    throw new Error(`Project "${params.projectSlug}" does not exist.`)
  }
  if (project.archived) {
    throw new Error(
      `Project "${project.slug}" is archived; cannot send messages.`,
    )
  }

  const snap = params.herdr.client.getSnapshot()
  let liveAddr: string | null = null
  const isLiveAwake = (addr: string | null | undefined): addr is string =>
    Boolean(
      addr &&
        !snap.sleeping?.[addr] &&
        !params.sleepPolicy?.isTerminalSleeping(addr) &&
        snap.terminals.some((t) => t.address === addr && t.state === 'live'),
    )
  if (params.target === 'channel') {
    if (isLiveAwake(project.mainTerminalAddress)) {
      liveAddr = project.mainTerminalAddress
    }
  } else {
    const threads = await params.store.listThreads(project.slug)
    const thread = threads.find((t) => t.id === params.target)
    if (!thread) {
      throw new Error(
        `Thread "${params.target}" not found in project "${project.slug}".`,
      )
    }
    if (isLiveAwake(thread.terminalAddress)) {
      liveAddr = thread.terminalAddress
    }
  }

  const nextOutputs: ProjectAttachedOutput[] = attachedOutputs
    ? [...attachedOutputs]
    : []
  if (liveAddr) {
    const uploadedPaths: string[] = []
    for (const att of normalized) {
      const uploaded = await params.herdr.client.put(
        liveAddr,
        att.name,
        att.dataBase64,
      )
      uploadedPaths.push(uploaded.path)
      nextOutputs.push({
        kind: 'file',
        label: att.name,
        pathOrUrl: uploaded.path,
      })
    }
    const wakeContent = content.trim()
      ? `${content}\n\nattached_files:\n${uploadedPaths.join('\n')}`
      : `attached_files:\n${uploadedPaths.join('\n')}`
    return {
      attachedOutputs: nextOutputs,
      wakeContent,
    }
  }

  for (const att of normalized) {
    nextOutputs.push({
      kind: 'file',
      label: att.name,
      pathOrUrl: att.name,
    })
  }
  return {
    attachedOutputs: nextOutputs,
    wakeContent: content,
    deferredAttachments: normalized,
  }
}

/**
 * Projects host-canonical `displaySegments` onto non-human, non-system
 * `ProjectMessage`s at read/emit time (never persisted into `messages.jsonl`).
 */
export function projectHostProjectMessage(
  message: ProjectMessage,
): ProjectMessage {
  if (message.author.kind === 'human' || message.author.kind === 'system') {
    return message
  }
  const { displaySegments } = projectMarkdownDisplaySegments(message.content, {
    baseId: `proj-msg:${message.id}`,
    streaming: false,
  })
  return { ...message, displaySegments }
}

/** Wraps a `ProjectRuntimeEvent` emitter so live `project_message_appended` events carry host-projected `displaySegments`. */
export function wrapProjectMessageEmitter(
  emit: (event: ProjectRuntimeEvent) => void,
): (event: ProjectRuntimeEvent) => void {
  return (event) => {
    emit(
      event.type === 'project_message_appended'
        ? { ...event, message: projectHostProjectMessage(event.message) }
        : event,
    )
  }
}
