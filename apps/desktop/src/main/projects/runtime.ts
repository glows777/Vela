/**
 * Electron-free `ProjectRuntime` core lifecycle facade for Vela Projects v2.
 *
 * Composes `ProjectStore`, `ProjectMemoryService`, `ProjectLibraryService`,
 * `GitWorktreeService`, single-controller PID lock (`socket-lock.ts`),
 * isolated Main/Worker launcher & adoption (`launcher.ts`), startup & `hc`
 * reconnect reconciler (`reconciler.ts`), and passive native Todo/Plan
 * projector (`todo-projector.ts`) with clean extension hooks for Slices C2 & C3.
 */

import type { Message } from '../../shared/bridge-messages.ts'
import type {
  HerdrConnectionState,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  type ProjectRecord,
  type ProjectThreadRef,
  type ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import type { HerdrLaunchOptions } from '../herdr/launch.ts'
import type { HerdrTranscriptService } from '../herdr/transcript-service.ts'
import type { GitWorktreeService } from '../herdr/worktree-service.ts'
import {
  type AdoptTerminalOptions,
  type AdoptTerminalResult,
  type LaunchMainOptions,
  type LaunchMainResult,
  type LaunchWorkerThreadInput,
  type LaunchWorkerThreadResult,
  type ProjectHerdrClient,
  ProjectLauncher,
  type ProjectRemoteApiProvider,
} from './launcher.ts'
import {
  ProjectLibraryService,
  type ProjectLibraryServiceOptions,
} from './library-service.ts'
import {
  ProjectMemoryService,
  type ProjectMemoryServiceOptions,
} from './memory-service.ts'
import type { ProjectPathsOptions, VelaProjectsRootLayout } from './paths.ts'
import {
  type ProjectSessionIdentityResolver,
  type ReconcileProjectsOptions,
  type ReconcileResult,
  type ReconcileWakeEvent,
  reconcileProjects,
} from './reconciler.ts'
import {
  acquireProjectsControllerLock,
  type ProjectsControllerLock,
  type ProjectsControllerLockInfo,
  type ProjectsControllerLockOptions,
} from './socket-lock.ts'
import {
  type CreateProjectInput,
  ProjectStore,
  type UpdateProjectInput,
} from './store.ts'
import {
  projectThreadTodoSummary,
  projectTranscriptTodoSummary,
} from './todo-projector.ts'

export type ProjectRuntimeHerdrHost = {
  readonly client: ProjectHerdrClient
  readonly worktreeService: GitWorktreeService
  readonly transcriptService?: Pick<
    HerdrTranscriptService,
    'getTranscript' | 'onUpdate'
  >
  subscribeSnapshot(listener: (snapshot: HerdrSnapshot) => void): () => void
}

export type ProjectRuntimeEvent =
  | { type: 'started'; lock: ProjectsControllerLockInfo }
  | { type: 'disposed' }
  | { type: 'project_created'; project: ProjectRecord }
  | { type: 'project_updated'; project: ProjectRecord }
  | { type: 'project_deleted'; slug: string }
  | { type: 'main_launched'; result: LaunchMainResult }
  | { type: 'thread_launched'; result: LaunchWorkerThreadResult }
  | { type: 'thread_adopted'; result: AdoptTerminalResult }
  | { type: 'reconciled'; result: ReconcileResult }
  | { type: 'reconcile_error'; error: Error }
  | { type: 'wake_events'; events: ReconcileWakeEvent[] }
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
  remoteApiProvider?: ProjectRemoteApiProvider | null
  resolveSessionIdentity?: ProjectSessionIdentityResolver | null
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

function buildReconcileTriggerSignature(snapshot: HerdrSnapshot): string {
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

function wakeDedupKey(
  event: ReconcileWakeEvent,
  terminal: HerdrTerminal | undefined,
): string {
  return [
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

/**
 * Electron-free single-core `ProjectRuntime` managing lifecycle, single-controller
 * PID locking, isolated Main/Worker launching, standalone adoption, reconnect
 * reconciliation, and passive native Todo/Plan projection.
 */
export class ProjectRuntime {
  readonly root: VelaProjectsRootLayout
  readonly store: ProjectStore
  readonly memoryService: ProjectMemoryService
  readonly libraryService: ProjectLibraryService
  readonly worktreeService: GitWorktreeService
  readonly herdr: ProjectRuntimeHerdrHost
  readonly launcher: ProjectLauncher

  private readonly controllerOwner: string
  private readonly lockOptions?: Omit<ProjectsControllerLockOptions, 'owner'>
  private readonly onError?: (error: Error) => void
  private readonly now: () => number
  private readonly listeners = new Set<(event: ProjectRuntimeEvent) => void>()
  private readonly todoByAddress = new Map<
    string,
    ProjectThreadTodoSummary | null
  >()
  private readonly activeWakeKeyByThread = new Map<string, string>()

  private resolveSessionIdentity: ProjectSessionIdentityResolver | null
  private lock: ProjectsControllerLock | null = null
  private unsubscribeSnapshot: (() => void) | null = null
  private unsubscribeTranscript: (() => void) | null = null
  private lastConnection: HerdrConnectionState = 'disconnected'
  private lastTriggerSig: string | null = null
  private lastReconcile: ReconcileResult | null = null
  private opQueue: Promise<unknown> = Promise.resolve()
  private startPromise: Promise<ReconcileResult | null> | null = null
  private disposePromise: Promise<void> | null = null
  private started = false
  private disposed = false

  constructor(options: ProjectRuntimeOptions) {
    this.herdr = options.herdr
    this.worktreeService = options.herdr.worktreeService
    this.store = options.store ?? new ProjectStore(options.paths)
    this.root = this.store.root
    this.memoryService =
      options.memoryService ??
      new ProjectMemoryService({
        ...options.paths,
        ...options.memoryOptions,
        store: this.store,
      })
    this.libraryService =
      options.libraryService ??
      new ProjectLibraryService({
        ...options.paths,
        ...options.libraryOptions,
        store: this.store,
      })
    this.controllerOwner = options.controllerOwner?.trim() || 'vela-projects'
    this.lockOptions = options.lockOptions
    this.onError = options.onError
    this.now = options.now ?? Date.now
    this.resolveSessionIdentity = options.resolveSessionIdentity ?? null
    this.launcher = new ProjectLauncher({
      store: this.store,
      libraryService: this.libraryService,
      worktreeService: this.worktreeService,
      herdrClient: this.herdr.client,
      launchOptions: options.launchOptions,
      remoteApiProvider: options.remoteApiProvider ?? null,
      resolveSessionIdentity: this.resolveSessionIdentity,
      idGenerator: options.idGenerator,
      now: this.now,
    })
  }

  getState(): ProjectRuntimeState {
    return {
      started: this.started,
      disposed: this.disposed,
      lock: this.lock ? { ...this.lock.info } : null,
      lastReconcile: this.lastReconcile,
    }
  }

  /** Subscribes to `ProjectRuntimeEvent` updates (for UI, C2 orchestrator, and C3 bridge/RPC). */
  subscribe(listener: (event: ProjectRuntimeEvent) => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Plugs in C3's remote API URL + scoped Bearer token provider at runtime. */
  setRemoteApiProvider(provider: ProjectRemoteApiProvider | null): void {
    this.launcher.setRemoteApiProvider(provider)
  }

  /** Plugs in H2's authoritative `session-identity.ts` resolver at runtime. */
  setSessionIdentityResolver(
    resolver: ProjectSessionIdentityResolver | null,
  ): void {
    this.resolveSessionIdentity = resolver
    this.launcher.setSessionIdentityResolver(resolver)
  }

  /**
   * Acquires the single-controller PID lock beside `projects.sock`, wires `HerdrRuntime`
   * snapshot/transcript subscriptions, and performs initial reconciliation when connected.
   */
  async start(): Promise<ReconcileResult | null> {
    if (this.disposed) {
      throw new Error('ProjectRuntime is disposed and cannot be started.')
    }
    if (this.started) {
      return this.lastReconcile
    }
    if (this.startPromise) {
      return await this.startPromise
    }

    this.startPromise = this.performStart()
    try {
      return await this.startPromise
    } finally {
      this.startPromise = null
    }
  }

  private async performStart(): Promise<ReconcileResult | null> {
    const acquiredLock = await acquireProjectsControllerLock(this.root, {
      ...this.lockOptions,
      owner: this.controllerOwner,
    })

    if (this.disposed) {
      await acquiredLock.release().catch(() => {})
      throw new Error('ProjectRuntime was disposed during start().')
    }

    this.lock = acquiredLock
    this.started = true
    this.emit({ type: 'started', lock: { ...acquiredLock.info } })

    const initialSnapshot = this.herdr.client.getSnapshot()
    this.lastConnection = initialSnapshot.connection

    this.unsubscribeSnapshot = this.herdr.subscribeSnapshot((snapshot) => {
      this.handleSnapshot(snapshot)
    })

    if (this.herdr.transcriptService) {
      this.unsubscribeTranscript = this.herdr.transcriptService.onUpdate(
        (state) => {
          void this.handleTranscriptUpdate(state).catch(() => {})
        },
      )
    }

    if (initialSnapshot.connection === 'connected') {
      this.lastTriggerSig = buildReconcileTriggerSignature(initialSnapshot)
      return await this.enqueueReconcile(initialSnapshot, {
        catchUpAttention: true,
      })
    }

    return null
  }

  /** Stops subscriptions, awaits in-flight start/operations, and releases the controller PID lock. */
  async dispose(): Promise<void> {
    if (this.disposePromise) {
      return await this.disposePromise
    }
    this.disposePromise = this.performDispose()
    return await this.disposePromise
  }

  private async performDispose(): Promise<void> {
    this.disposed = true
    this.started = false
    this.unsubscribeSnapshot?.()
    this.unsubscribeSnapshot = null
    this.unsubscribeTranscript?.()
    this.unsubscribeTranscript = null

    await this.startPromise?.catch(() => {})
    await this.opQueue.catch(() => {})

    const heldLock = this.lock
    this.lock = null
    if (heldLock) {
      await heldLock.release()
    }

    this.emit({ type: 'disposed' })
    this.listeners.clear()
    this.todoByAddress.clear()
    this.activeWakeKeyByThread.clear()
  }

  private reportBackgroundError(cause: unknown): void {
    if (this.disposed) return
    const error = cause instanceof Error ? cause : new Error(String(cause))
    this.onError?.(error)
    this.emit({ type: 'reconcile_error', error })
  }

  private enqueueOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(fn)
    this.opQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private syncTriggerSignatureFromCurrentSnapshot(): void {
    const snapshot = this.herdr.client.getSnapshot()
    this.lastConnection = snapshot.connection
    this.lastTriggerSig =
      snapshot.connection === 'connected'
        ? buildReconcileTriggerSignature(snapshot)
        : null
  }

  private assertUsable(): void {
    if (this.disposed) {
      throw new Error('ProjectRuntime is disposed.')
    }
  }

  private emit(event: ProjectRuntimeEvent): void {
    for (const listener of [...this.listeners]) {
      listener(event)
    }
  }

  private handleSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed) return
    const prevConnection = this.lastConnection
    this.lastConnection = snapshot.connection

    if (snapshot.connection !== 'connected') {
      this.lastTriggerSig = null
      return
    }

    const reconnected = prevConnection !== 'connected'
    const nextSig = buildReconcileTriggerSignature(snapshot)
    if (!reconnected && nextSig === this.lastTriggerSig) {
      return
    }
    this.lastTriggerSig = nextSig
    if (reconnected) {
      // Allow offline catch-up wake events after an `hc` restart or reconnect.
      this.activeWakeKeyByThread.clear()
    }
    this.enqueueReconcile(
      snapshot,
      { catchUpAttention: reconnected },
      false,
    ).catch((error) => this.reportBackgroundError(error))
  }

  private enqueueReconcile(
    snapshot: HerdrSnapshot,
    options?: ReconcileProjectsOptions,
    throwOnProjectErrors = true,
  ): Promise<ReconcileResult | null> {
    return this.enqueueOp(async () => {
      if (this.disposed) return null
      const result = await reconcileProjects(this.store, snapshot, {
        now: this.now,
        resolveSessionIdentity: this.resolveSessionIdentity ?? undefined,
        labelTerminal: (addr, labels) => this.herdr.client.label(addr, labels),
        ...options,
      })
      if (this.disposed) return result
      this.lastReconcile = result
      this.emit({ type: 'reconciled', result })

      // Clear wake dedup entries whenever a thread resumes working or is resolved,
      // so repeated waiting_human -> working -> waiting_human cycles within the same turn always wake Main.
      for (const diff of result.projects) {
        for (const change of diff.updatedThreads) {
          if (
            change.next.status === 'working' ||
            change.next.status === 'done'
          ) {
            this.activeWakeKeyByThread.delete(
              `${diff.projectSlug}:${change.next.id}`,
            )
          }
        }
      }
      for (const terminal of snapshot.terminals) {
        if (terminal.state === 'live' && terminal.status?.state === 'working') {
          const slug = terminal.labels[PROJECT_LABEL_KEY]?.trim()
          const threadId = terminal.labels['vela.thread']?.trim()
          if (slug && threadId) {
            this.activeWakeKeyByThread.delete(`${slug}:${threadId}`)
          }
        }
      }

      const terminalByAddr = new Map(
        snapshot.terminals.map((t) => [t.address, t]),
      )
      const freshWakes: ReconcileWakeEvent[] = []
      for (const event of result.wakeEvents) {
        const threadKey = `${event.projectSlug}:${event.threadId}`
        const key = wakeDedupKey(
          event,
          terminalByAddr.get(event.terminalAddress),
        )
        if (this.activeWakeKeyByThread.get(threadKey) === key) continue
        this.activeWakeKeyByThread.set(threadKey, key)
        freshWakes.push(event)
      }
      if (freshWakes.length > 0) {
        this.emit({ type: 'wake_events', events: freshWakes })
      }

      if (result.errors.length > 0) {
        const summary = result.errors
          .map((entry) => `${entry.projectSlug}: ${entry.message}`)
          .join('; ')
        const err = new Error(`Failed to reconcile project(s): ${summary}`)
        if (throwOnProjectErrors) {
          throw err
        }
        this.reportBackgroundError(err)
      }
      return result
    })
  }

  /** Explicitly runs reconciliation against `snapshot` (or the current `HerdrClient` snapshot). */
  async reconcileNow(
    options?: ReconcileProjectsOptions & { snapshot?: HerdrSnapshot },
  ): Promise<ReconcileResult> {
    this.assertUsable()
    const snapshot = options?.snapshot ?? this.herdr.client.getSnapshot()
    const result = await this.enqueueReconcile(snapshot, options)
    if (!result) {
      throw new Error(
        'ProjectRuntime was disposed before reconciliation completed.',
      )
    }
    return result
  }

  // --- Project CRUD facade ---

  async createProject(input: CreateProjectInput): Promise<ProjectRecord> {
    this.assertUsable()
    const project = await this.store.createProject(input)
    this.emit({ type: 'project_created', project })
    return project
  }

  async getProject(slug: string): Promise<ProjectRecord | null> {
    this.assertUsable()
    return await this.store.getProject(slug)
  }

  async listProjects(options?: {
    includeArchived?: boolean
  }): Promise<ProjectRecord[]> {
    this.assertUsable()
    return await this.store.listProjects(options)
  }

  async updateProject(
    slug: string,
    patch: UpdateProjectInput,
  ): Promise<ProjectRecord> {
    this.assertUsable()
    const project = await this.store.updateProject(slug, patch)
    this.emit({ type: 'project_updated', project })
    return project
  }

  async archiveProject(slug: string): Promise<ProjectRecord> {
    this.assertUsable()
    const project = await this.store.archiveProject(slug)
    this.emit({ type: 'project_updated', project })
    return project
  }

  async unarchiveProject(slug: string): Promise<ProjectRecord> {
    this.assertUsable()
    const project = await this.store.unarchiveProject(slug)
    this.emit({ type: 'project_updated', project })
    return project
  }

  async deleteProject(slug: string): Promise<boolean> {
    this.assertUsable()
    const deleted = await this.store.deleteProject(slug)
    if (deleted) {
      this.emit({ type: 'project_deleted', slug })
    }
    return deleted
  }

  async listThreads(slug: string): Promise<ProjectThreadRef[]> {
    this.assertUsable()
    return await this.store.listThreads(slug)
  }

  // --- Launch & adoption ---

  async launchMain(
    slug: string,
    options?: LaunchMainOptions,
  ): Promise<LaunchMainResult> {
    this.assertUsable()
    return await this.enqueueOp(async () => {
      this.assertUsable()
      const result = await this.launcher.launchMain(slug, options)
      this.syncTriggerSignatureFromCurrentSnapshot()
      this.emit({ type: 'main_launched', result })
      return result
    })
  }

  async launchWorkerThread(
    slug: string,
    input: LaunchWorkerThreadInput,
  ): Promise<LaunchWorkerThreadResult> {
    this.assertUsable()
    return await this.enqueueOp(async () => {
      this.assertUsable()
      const result = await this.launcher.launchWorkerThread(slug, input)
      this.syncTriggerSignatureFromCurrentSnapshot()
      this.emit({ type: 'thread_launched', result })
      return result
    })
  }

  async adoptTerminal(
    slug: string,
    terminalAddress: string,
    options?: AdoptTerminalOptions,
  ): Promise<AdoptTerminalResult> {
    this.assertUsable()
    return await this.enqueueOp(async () => {
      this.assertUsable()
      const result = await this.launcher.adoptTerminal(
        slug,
        terminalAddress,
        options,
      )
      this.syncTriggerSignatureFromCurrentSnapshot()
      this.emit({ type: 'thread_adopted', result })
      return result
    })
  }

  // --- Passive native Todo/Plan projection (ZERO custom Todo) ---

  projectThreadTodo(
    source:
      | Pick<HerdrTranscriptState<Message>, 'messages'>
      | readonly Pick<Message, 'tools'>[]
      | null
      | undefined,
  ): ProjectThreadTodoSummary | null {
    if (!source) return null
    if (Array.isArray(source)) {
      return projectThreadTodoSummary(source)
    }
    return projectTranscriptTodoSummary(
      source as Pick<HerdrTranscriptState<Message>, 'messages'>,
    )
  }

  async getThreadTodoSummary(
    slug: string,
    threadId: string,
    options?: { fresh?: boolean },
  ): Promise<ProjectThreadTodoSummary | null> {
    this.assertUsable()
    const threads = await this.store.listThreads(slug)
    const thread = threads.find((t) => t.id === threadId)
    if (!thread) {
      throw new Error(
        `Thread "${threadId}" does not exist in project "${slug}".`,
      )
    }
    if (!options?.fresh && this.todoByAddress.has(thread.terminalAddress)) {
      return this.todoByAddress.get(thread.terminalAddress) ?? null
    }
    if (!this.herdr.transcriptService) {
      return null
    }
    const transcript = await this.herdr.transcriptService.getTranscript(
      thread.terminalAddress,
      false,
      options?.fresh ?? false,
    )
    const summary = projectTranscriptTodoSummary(transcript)
    this.todoByAddress.set(thread.terminalAddress, summary)
    return summary
  }

  private async handleTranscriptUpdate(
    state: HerdrTranscriptState<Message>,
  ): Promise<void> {
    if (this.disposed) return
    const snapshot = this.herdr.client.getSnapshot()
    const terminal = snapshot.terminals.find(
      (t) => t.address === state.terminal,
    )
    const slug = terminal?.labels[PROJECT_LABEL_KEY]?.trim()
    if (!slug) return
    const role = terminal?.labels[PROJECT_ROLE_LABEL_KEY]?.trim()
    if (role === 'main') return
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
}
