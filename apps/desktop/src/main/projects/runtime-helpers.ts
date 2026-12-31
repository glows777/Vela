/**
 * Pure snapshot signature, wake deduplication, Todo comparison, and shared
 * `ProjectRuntime` type declarations so `runtime.ts` stays concise (< 550 lines).
 */

import type { Message } from '../../shared/bridge-messages.ts'
import { normalizeUserTurnDisplay } from '../../shared/display-projection/plain-preview.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
  HerdrWakeTerminalResult,
} from '../../shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  type ProjectRecord,
  type ProjectThreadRef,
  type ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import type { ProjectsBridgeEvent } from '../../shared/projects-bridge.ts'
import type { HerdrClientPresence } from '../herdr/client-presence.ts'
import type { HerdrLaunchOptions } from '../herdr/launch.ts'
import type { SessionBinding } from '../herdr/parsers/types.ts'
import type { HerdrProjectTerminalReplacer } from '../herdr/project-relaunch.ts'
import type { HerdrQueueService } from '../herdr/queue-service.ts'
import type { HerdrRewindService } from '../herdr/rewind.ts'
import {
  deliverManagedTerminalText,
  type HubDeliverTextInput,
  isTerminalNotFoundError,
  type ManagedTerminalDeliverTextResult,
  type ManagedTerminalLifecycle,
} from '../herdr/terminal-lifecycle/index.ts'
import type { HerdrTranscriptService } from '../herdr/transcript-service.ts'
import type { GitWorktreeService } from '../herdr/worktree-service.ts'
import type { BlockedWakeRecoveryOptions } from './blocked-wake-recovery.ts'
import type { ProjectEventWatcherOptions } from './event-watcher.ts'
import type { HandoffMainResult } from './handoff.ts'
import type {
  AdoptTerminalResult,
  LaunchMainResult,
  LaunchWorkerThreadInput,
  LaunchWorkerThreadResult,
  ProjectHerdrClient,
} from './launcher.ts'
import type {
  ProjectLibraryService,
  ProjectLibraryServiceOptions,
} from './library-service.ts'
import type {
  ProjectMemoryService,
  ProjectMemoryServiceOptions,
} from './memory-service.ts'
import type {
  ProjectApprovalAdapter,
  ProjectOrchestrator,
  ProjectOrchestratorEvent,
  ProposeThreadItemInput,
  ProposeThreadsOptions,
} from './orchestrator.ts'
import type {
  ProjectP2PGatewayEvent,
  ProjectP2PGatewayOptions,
} from './p2p-gateway.ts'
import type { ProjectPathsOptions } from './paths.ts'
import type {
  ProjectSessionIdentityResolver,
  ReconcileResult,
  ReconcileWakeEvent,
} from './reconciler.ts'
import type { ProjectRoutineExecutor } from './routines-service.ts'
import type { ProjectRpcAuthService } from './rpc-auth.ts'
import type {
  ProjectSleepPolicyEvent,
  ProjectSleepServiceAdapter,
} from './sleep-policy.ts'
import type {
  ProjectsControllerLockInfo,
  ProjectsControllerLockOptions,
} from './socket-lock.ts'
import type { ProjectStore } from './store.ts'
import { isErroredFinishedTerminal } from './thread-status.ts'
import {
  projectThreadTodoSummary,
  projectTranscriptTodoSummary,
} from './todo-projector.ts'
import type {
  ProjectWakeScheduler,
  ProjectWakeSchedulerOptions,
} from './wake-scheduler.ts'
import type { ProjectWorktreeGcEvent } from './worktree-gc.ts'

export type ProjectV3HarnessOptions = {
  mcpServer?: { enabled?: boolean; port?: number }
  eventWatcher?: Omit<
    ProjectEventWatcherOptions,
    'root' | 'onEvent' | 'onChanged' | 'onError' | 'now'
  >
  wakeScheduler?: Pick<
    ProjectWakeSchedulerOptions,
    | 'timeLimitMs'
    | 'quietWindowMs'
    | 'quietDraftPollMs'
    | 'catchUpMs'
    | 'maxUnclosedTurnNudges'
    | 'unstartedWakeGraceMs'
    | 'timers'
  >
  presence?: {
    activeWindowMs?: number
    awayThresholdMs?: number
    recentWindowMs?: number
  }
  blockedWakeRecovery?: BlockedWakeRecoveryOptions
}

export type ProjectHarnessCallbacks = {
  launchMain: (
    slug: string,
    opts?: {
      engineOverride?: Partial<ProjectRecord['engineDefaults']['coordinator']>
    },
  ) => Promise<LaunchMainResult>
  spawnThread: (
    slug: string,
    input: LaunchWorkerThreadInput,
  ) => Promise<LaunchWorkerThreadResult>
  proposeThreads: (
    slug: string,
    proposals: readonly ProposeThreadItemInput[],
    opts?: ProposeThreadsOptions,
  ) => ReturnType<ProjectOrchestrator['proposeThreads']>
  resolveThread: (slug: string, threadId: string) => Promise<ProjectThreadRef>
}

export type ProjectRuntimeHerdrHost = {
  readonly client: ProjectHerdrClient
  readonly worktreeService: GitWorktreeService
  readonly terminalLifecycle?: ManagedTerminalLifecycle | null
  readonly clientPresence?: Pick<
    HerdrClientPresence,
    'activeTerminals' | 'hasGuiDraft'
  > | null
  readonly isMainWindowFocused?: () => boolean
  readonly transcriptService?: Pick<
    HerdrTranscriptService,
    'getTranscript' | 'onUpdate'
  > & {
    resolveActiveBinding?(
      address: string,
    ): Promise<{ binding: SessionBinding } | null>
    notifySent?(address: string): void
  }
  readonly rewindService?: Pick<
    HerdrRewindService,
    'listRewindPoints' | 'previewRewind' | 'executeRewind'
  > | null
  readonly queueService?: Pick<HerdrQueueService, 'pauseOnInterrupt'> | null
  readonly sleepService?:
    | (ProjectSleepServiceAdapter & {
        setWakeDelegate?(
          delegate:
            | ((address: string) => Promise<HerdrWakeTerminalResult | null>)
            | null,
        ): void
      })
    | null
  readonly ongoingService?: {
    checkIsOngoingFresh(address: string): Promise<boolean>
  } | null
  readonly activeSubagentsService?: {
    checkHasActiveSubagentsFresh(address: string): Promise<boolean>
  } | null
  readonly approval?: ProjectApprovalAdapter | null
  setProjectTerminalReplacer?(
    replacer: HerdrProjectTerminalReplacer | null,
  ): void
  subscribeSnapshot(listener: (snapshot: HerdrSnapshot) => void): () => void
}

/**
 * Routes all Project terminal text deliveries through `ManagedTerminalLifecycle.deliverText`
 * when mounted on `herdr`, or through the shared `deliverManagedTerminalText` engine for
 * minimal test hosts — guaranteeing zero raw `herdrClient.send` bypasses in `main/projects/`.
 */
export function deliverViaProjectHerdrHost(
  herdr: Pick<ProjectRuntimeHerdrHost, 'client' | 'terminalLifecycle'>,
  input: HubDeliverTextInput,
): Promise<ManagedTerminalDeliverTextResult> {
  if (herdr.terminalLifecycle) {
    return herdr.terminalLifecycle.deliverText({
      ...input,
      client: input.client ?? herdr.client,
    })
  }
  return deliverManagedTerminalText({
    ...input,
    client: input.client ?? herdr.client,
  })
}

export type ProjectRuntimeEvent =
  | { type: 'started'; lock: ProjectsControllerLockInfo }
  | { type: 'disposed' }
  | { type: 'project_created'; project: ProjectRecord }
  | { type: 'project_updated'; project: ProjectRecord }
  | { type: 'project_deleted'; slug: string }
  | { type: 'main_launched'; result: LaunchMainResult }
  | { type: 'main_handed_off'; result: HandoffMainResult }
  | { type: 'thread_adopted'; result: AdoptTerminalResult }
  | { type: 'reconciled'; result: ReconcileResult }
  | { type: 'reconcile_error'; error: Error }
  | { type: 'wake_events'; events: ReconcileWakeEvent[] }
  | Extract<
      ProjectsBridgeEvent,
      {
        type:
          | 'routine_run'
          | 'project_notification'
          | 'project_message_appended'
          | 'project_messages_replaced'
          | 'project_queue_changed'
          | 'project_subscriptions_changed'
          | 'project_turn_state_changed'
      }
    >
  | ProjectOrchestratorEvent
  | ProjectSleepPolicyEvent
  | ProjectWorktreeGcEvent
  | ProjectP2PGatewayEvent
  | {
      type: 'thread_todo_updated'
      projectSlug: string
      threadId: string
      terminalAddress: string
      todo: ProjectThreadTodoSummary | null
    }

export type ProjectRuntimeState = {
  started: boolean
  disposed: boolean
  lock: ProjectsControllerLockInfo | null
  lastReconcile: ReconcileResult | null
}

export type ProjectRuntimeOptions = {
  herdr: ProjectRuntimeHerdrHost
  paths?: ProjectPathsOptions
  store?: ProjectStore
  memoryService?: ProjectMemoryService
  libraryService?: ProjectLibraryService
  memoryOptions?: Omit<ProjectMemoryServiceOptions, 'store'>
  libraryOptions?: Omit<ProjectLibraryServiceOptions, 'store'>
  controllerOwner?: string
  lockOptions?: Omit<ProjectsControllerLockOptions, 'owner'>
  launchOptions?: Omit<HerdrLaunchOptions, 'worktreeService'>
  /** Default permission bypass policy (inherited from `HerdrSettings.bypassPermissionsByDefault`). */
  getDefaultBypassPermissions?: () => boolean
  /** Default host-context injection policy (inherited from `HerdrSettings.injectHostContext`). */
  getDefaultInjectHostContext?: () => boolean
  remoteApiBaseUrl?: string | null
  rpcAuth?: ProjectRpcAuthService
  p2pOptions?: Pick<
    ProjectP2PGatewayOptions,
    'defaultAskTimeoutMs' | 'sendRetryDelaysMs'
  >
  resolveSessionIdentity?: ProjectSessionIdentityResolver | null
  v3Options?: ProjectV3HarnessOptions
  routineExecutor?: ProjectRoutineExecutor | null
  routinePollIntervalMs?: number
  sleepPolicyOptions?: {
    doneIdleMs?: number
    idleThreadMs?: number
    sweepIntervalMs?: number
    maxSleepPerSweep?: number
    isTerminalViewed?: (address: string) => boolean
  }
  worktreeGcOptions?: {
    graceMs?: number
    sweepIntervalMs?: number
  }
  onError?: (error: Error) => void
  idGenerator?: () => string
  now?: () => number
}

function projectTerminalSignature(terminal: HerdrTerminal): string {
  return [
    terminal.address,
    terminal.state,
    terminal.status?.state ?? '',
    terminal.status?.msg ?? '',
    terminal.exit_code ?? '',
    terminal.signal ?? '',
    terminal.turn,
    terminal.labels[PROJECT_LABEL_KEY] ?? '',
    terminal.labels[PROJECT_ROLE_LABEL_KEY] ?? '',
    terminal.labels['vela.thread'] ?? '',
    terminal.labels['git.branch'] ?? '',
    terminal.labels['herdr.pinned'] ?? '',
    terminal.labels['vela.session'] ?? '',
  ].join('\x1f')
}

export function buildReconcileTriggerSignature(
  snapshot: HerdrSnapshot,
): string {
  const connectedMachines = snapshot.machines
    .filter((m) => m.state === 'connected')
    .map((m) => m.name)
    .sort()
  const projectTerminals = snapshot.terminals
    .filter((t) => Boolean(t.labels[PROJECT_LABEL_KEY]?.trim()))
    .map(projectTerminalSignature)
    .sort()
  const sleepingKeys = Object.keys(snapshot.sleeping ?? {}).sort()
  return [
    snapshot.connection,
    connectedMachines.join(','),
    projectTerminals.join('\x1e'),
    sleepingKeys.join(','),
  ].join('|')
}

export async function collectWaitingHumanFailureWakes(ctx: {
  result: ReconcileResult
  snapshot: HerdrSnapshot
  store: ProjectStore
  activeWakeKeyByThread: ReadonlyMap<string, string>
  now: number
}): Promise<ReconcileWakeEvent[]> {
  if (ctx.result.projects.length === 0) return []
  const emittedKeys = new Set(
    ctx.result.wakeEvents.map((e) => `${e.projectSlug}:${e.threadId}`),
  )
  const terminalByAddr = new Map(
    ctx.snapshot.terminals.map((t) => [t.address, t]),
  )
  const synthesized: ReconcileWakeEvent[] = []

  for (const diff of ctx.result.projects) {
    const disappearedIds = new Set(diff.disappearedThreads.map((t) => t.id))
    const threads = await ctx.store
      .listThreads(diff.projectSlug)
      .catch(() => [])
    for (const thread of threads) {
      if (thread.status !== 'waiting_human') continue
      const threadKey = `${diff.projectSlug}:${thread.id}`
      if (emittedKeys.has(threadKey)) continue
      const prevKind = ctx.activeWakeKeyByThread.get(threadKey)?.split('|')[3]
      if (prevKind === 'error' || prevKind === 'disappeared') continue

      if (disappearedIds.has(thread.id)) {
        synthesized.push({
          projectSlug: diff.projectSlug,
          projectId: diff.projectId,
          threadId: thread.id,
          threadTitle: thread.title,
          terminalAddress: thread.terminalAddress,
          machine: thread.machine,
          engine: thread.engine,
          kind: 'disappeared',
          previousStatus: 'waiting_human',
          nextStatus: 'waiting_human',
          reason: 'terminal_not_found',
          observedAt: ctx.now,
        })
        continue
      }

      if (ctx.snapshot.sleeping?.[thread.terminalAddress]) continue
      const terminal = terminalByAddr.get(thread.terminalAddress)
      if (!terminal) continue
      const isErrored =
        (terminal.state === 'finished' &&
          isErroredFinishedTerminal(terminal)) ||
        (terminal.state === 'live' && terminal.status?.state === 'error')
      if (!isErrored) continue

      const statusMessage = terminal.status?.msg?.trim()
      synthesized.push({
        projectSlug: diff.projectSlug,
        projectId: diff.projectId,
        threadId: thread.id,
        threadTitle: thread.title,
        terminalAddress: thread.terminalAddress,
        machine: thread.machine,
        engine: thread.engine,
        kind: 'error',
        previousStatus: 'waiting_human',
        nextStatus: 'waiting_human',
        ...(terminal.exit_code !== null
          ? { exitCode: terminal.exit_code }
          : {}),
        ...(terminal.signal !== null ? { signal: terminal.signal } : {}),
        ...(terminal.reason ? { reason: terminal.reason } : {}),
        ...(statusMessage ? { statusMessage } : {}),
        observedAt: ctx.now,
      })
    }
  }
  return synthesized
}

export function filterFreshReconcileWakes(
  result: ReconcileResult,
  snapshot: HerdrSnapshot,
  activeWakeKeyByThread: Map<string, string>,
  extraWakes: readonly ReconcileWakeEvent[] = [],
): ReconcileWakeEvent[] {
  for (const diff of result.projects) {
    for (const change of diff.updatedThreads) {
      if (change.next.status === 'working' || change.next.status === 'done') {
        activeWakeKeyByThread.delete(`${diff.projectSlug}:${change.next.id}`)
      }
    }
  }
  for (const terminal of snapshot.terminals) {
    if (terminal.state === 'live' && terminal.status?.state === 'working') {
      const slug = terminal.labels[PROJECT_LABEL_KEY]?.trim()
      const threadId = terminal.labels['vela.thread']?.trim()
      if (slug && threadId) {
        activeWakeKeyByThread.delete(`${slug}:${threadId}`)
      }
    }
  }

  const terminalByAddr = new Map(snapshot.terminals.map((t) => [t.address, t]))
  const freshWakes: ReconcileWakeEvent[] = []
  for (const event of [...result.wakeEvents, ...extraWakes]) {
    const threadKey = `${event.projectSlug}:${event.threadId}`
    const terminal = terminalByAddr.get(event.terminalAddress)
    const key = [
      event.projectSlug,
      event.threadId,
      event.terminalAddress,
      event.kind,
      event.nextStatus,
      terminal?.state ?? 'missing',
      terminal?.turn ?? -1,
      terminal?.exit_code ?? '',
      terminal?.signal ?? '',
    ].join('|')
    if (activeWakeKeyByThread.get(threadKey) === key) continue
    activeWakeKeyByThread.set(threadKey, key)
    freshWakes.push(event)
  }
  return freshWakes
}

function todoSummariesEqual(
  a: ProjectThreadTodoSummary | null | undefined,
  b: ProjectThreadTodoSummary | null | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (
    a.completed !== b.completed ||
    a.total !== b.total ||
    a.items.length !== b.items.length
  ) {
    return false
  }
  for (let i = 0; i < a.items.length; i++) {
    const left = a.items[i]!
    const right = b.items[i]!
    if (
      left.id !== right.id ||
      left.text !== right.text ||
      left.status !== right.status ||
      left.activeForm !== right.activeForm
    ) {
      return false
    }
  }
  return true
}

export type ProjectTodoSource =
  | Pick<{ messages: Message[] }, 'messages'>
  | readonly Pick<Message, 'tools'>[]
  | null
  | undefined

export class ProjectTodoTracker {
  private readonly store: ProjectStore
  private readonly herdr: ProjectRuntimeHerdrHost
  private readonly emit: (event: ProjectRuntimeEvent) => void
  private readonly todoByAddress = new Map<
    string,
    ProjectThreadTodoSummary | null
  >()

  constructor(deps: {
    store: ProjectStore
    herdr: ProjectRuntimeHerdrHost
    emit: (event: ProjectRuntimeEvent) => void
  }) {
    this.store = deps.store
    this.herdr = deps.herdr
    this.emit = deps.emit
  }

  project(source: ProjectTodoSource): ProjectThreadTodoSummary | null {
    if (!source) return null
    if (Array.isArray(source)) return projectThreadTodoSummary(source)
    return projectTranscriptTodoSummary(
      source as Pick<HerdrTranscriptState<Message>, 'messages'>,
    )
  }

  async getForThread(
    slug: string,
    threadId: string,
    options?: { fresh?: boolean },
  ): Promise<ProjectThreadTodoSummary | null> {
    const thread = (await this.store.listThreads(slug)).find(
      (t) => t.id === threadId,
    )
    if (!thread) {
      throw new Error(
        `Thread "${threadId}" does not exist in project "${slug}".`,
      )
    }
    if (!options?.fresh && this.todoByAddress.has(thread.terminalAddress)) {
      return this.todoByAddress.get(thread.terminalAddress) ?? null
    }
    if (!this.herdr.transcriptService) return null
    const transcript = await this.herdr.transcriptService.getTranscript(
      thread.terminalAddress,
      false,
      options?.fresh ?? false,
    )
    const summary = projectTranscriptTodoSummary(transcript)
    this.todoByAddress.set(thread.terminalAddress, summary)
    return summary
  }

  handleTranscriptUpdate(state: HerdrTranscriptState<Message>): void {
    const terminal = this.herdr.client
      .getSnapshot()
      .terminals.find((t) => t.address === state.terminal)
    const slug = terminal?.labels[PROJECT_LABEL_KEY]?.trim()
    if (!slug) return
    if (terminal?.labels[PROJECT_ROLE_LABEL_KEY]?.trim() === 'main') return
    const threadId = terminal?.labels['vela.thread']?.trim()
    if (!threadId) return

    const nextTodo = projectTranscriptTodoSummary(state)
    const prevTodo = this.todoByAddress.get(state.terminal)
    if (
      this.todoByAddress.has(state.terminal) &&
      todoSummariesEqual(prevTodo, nextTodo)
    ) {
      return
    }
    this.todoByAddress.set(state.terminal, nextTodo)
    this.emit({
      type: 'thread_todo_updated',
      projectSlug: slug,
      threadId,
      terminalAddress: state.terminal,
      todo: nextTodo,
    })
  }

  clear(): void {
    this.todoByAddress.clear()
  }
}

export async function killProjectThread(input: {
  store: ProjectStore
  herdr: ProjectRuntimeHerdrHost
  rpcAuth: ProjectRpcAuthService
  slug: string
  threadId: string
}): Promise<boolean> {
  const thread = (await input.store.listThreads(input.slug)).find(
    (t) => t.id === input.threadId,
  )
  if (!thread) return false
  if (input.herdr.client.kill) {
    try {
      await input.herdr.client.kill(thread.terminalAddress)
    } catch (cause) {
      if (!isTerminalNotFoundError(cause)) throw cause
    }
  }
  input.rpcAuth.revokeThreadTokens(input.slug, input.threadId)
  await input.rpcAuth.flush()
  return true
}

export async function readProjectThreadView(input: {
  store: ProjectStore
  herdr: ProjectRuntimeHerdrHost
  todoTracker: ProjectTodoTracker
  slug: string
  threadId: string
  limit?: number
  includeScreen?: boolean
  fresh?: boolean
}) {
  const thread = (await input.store.listThreads(input.slug)).find(
    (t) => t.id === input.threadId,
  )
  if (!thread) {
    throw new Error(
      `Thread "${input.threadId}" does not exist in project "${input.slug}".`,
    )
  }
  const snap = input.herdr.client.getSnapshot()
  const terminal =
    snap.terminals.find((t) => t.address === thread.terminalAddress) ??
    (await input.herdr.client.get(thread.terminalAddress).catch(() => null))

  const limit = Math.min(200, Math.max(1, input.limit ?? 20))
  let messages: Message[] = []
  let todo: ProjectThreadTodoSummary | null = null
  if (input.herdr.transcriptService) {
    const transcript = await input.herdr.transcriptService
      .getTranscript(thread.terminalAddress, false, input.fresh ?? false)
      .catch(() => null)
    if (transcript) {
      messages = transcript.messages
        .slice(-limit)
        .map((m) =>
          m.role === 'user'
            ? { ...m, text: normalizeUserTurnDisplay(m.text).displayText }
            : m,
        )
      todo = input.todoTracker.project(transcript)
    }
  }

  let screen: string | null = null
  if (
    (input.includeScreen || messages.length === 0) &&
    terminal?.state === 'live' &&
    input.herdr.client.readScreen
  ) {
    const read = await input.herdr.client
      .readScreen(thread.terminalAddress)
      .catch(() => null)
    screen = read?.text ?? null
  }

  return {
    projectSlug: input.slug,
    thread,
    terminal: terminal
      ? {
          address: terminal.address,
          state: terminal.state,
          status: terminal.status,
          turn: terminal.turn,
          exitCode: terminal.exit_code,
          signal: terminal.signal,
        }
      : null,
    todo,
    messages,
    ...(screen !== null ? { screen } : {}),
  }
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
