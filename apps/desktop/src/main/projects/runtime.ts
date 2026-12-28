/**
 * Electron-free `ProjectRuntime` facade for Vela Projects v2.
 *
 * Composes `ProjectStore`, `ProjectMemoryService`, `ProjectLibraryService`,
 * `GitWorktreeService`, single-controller PID lock, `ProjectLauncher`,
 * H2 `session-identity.ts` reconciler, passive Todo projector, `ProjectOrchestrator`,
 * `ProjectHandoffService`, `ProjectRoutinesService`, `ProjectNotificationCoalescer`,
 * and `ProjectSleepPolicy`.
 */

import type { HerdrConnectionState, HerdrSnapshot } from '../../shared/herdr.ts'
import type {
  P2PApprovalDecision,
  ProjectGitHubWebhookEvent,
  ProjectRecord,
} from '../../shared/projects.ts'
import type { GitWorktreeService } from '../herdr/worktree-service.ts'
import type { HandoffMainOptions, ProjectHandoffService } from './handoff.ts'
import type {
  AdoptTerminalOptions,
  LaunchMainOptions,
  LaunchWorkerThreadInput,
  ProjectLauncher,
  ProjectRemoteApiProvider,
} from './launcher.ts'
import type { ProjectLibraryService } from './library-service.ts'
import type { ProjectMemoryService } from './memory-service.ts'
import type { ProjectNotificationCoalescer } from './notifications.ts'
import type {
  ProjectOrchestrator,
  ProposeThreadItemInput,
  ProposeThreadsOptions,
  ResolveThreadApprovalInput,
  StartProposedThreadOverrides,
} from './orchestrator.ts'
import type {
  ProjectP2PGateway,
  ReplyP2PMessageInput,
  SendP2PMessageInput,
} from './p2p-gateway.ts'
import type { VelaProjectsRootLayout } from './paths.ts'
import type {
  ProjectSessionIdentityResolver,
  ReconcileProjectsOptions,
  ReconcileResult,
} from './reconciler.ts'
import type {
  ProjectRoutineExecutor,
  ProjectRoutinesService,
} from './routines-service.ts'
import type { ProjectRpcAuthService } from './rpc-auth.ts'
import {
  createProjectSleepWakeDelegate,
  pruneOfflineInvalidStartupTokens,
} from './rpc-auth-reconcile.ts'
import {
  buildReconcileTriggerSignature,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
  type ProjectRuntimeOptions,
  type ProjectRuntimeState,
  type ProjectTodoSource,
} from './runtime-helpers.ts'
import {
  createProjectRuntimeSubsystems,
  disposeRuntimeSubsystems,
  executeRuntimeReconcilePass,
  ProjectTodoTracker,
  readProjectThreadView,
  steerProjectThread,
} from './runtime-wiring.ts'
import { isTerminalNotFoundError } from './send-retry.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import {
  acquireProjectsControllerLock,
  type ProjectsControllerLock,
} from './socket-lock.ts'
import type {
  CreateProjectInput,
  ProjectStore,
  UpdateProjectInput,
} from './store.ts'

export type {
  ProjectRuntimeEvent,
  ProjectRuntimeHerdrHost,
  ProjectRuntimeOptions,
  ProjectRuntimeState,
}

export class ProjectRuntime {
  readonly root: VelaProjectsRootLayout
  readonly store: ProjectStore
  readonly memoryService: ProjectMemoryService
  readonly libraryService: ProjectLibraryService
  readonly worktreeService: GitWorktreeService
  readonly herdr: ProjectRuntimeHerdrHost
  readonly rpcAuth: ProjectRpcAuthService
  readonly launcher: ProjectLauncher
  readonly handoff: ProjectHandoffService
  readonly notifications: ProjectNotificationCoalescer
  readonly sleepPolicy: ProjectSleepPolicy
  readonly orchestrator: ProjectOrchestrator
  readonly routines: ProjectRoutinesService
  readonly p2pGateway: ProjectP2PGateway

  private readonly setCustomRemoteApiProvider: (
    provider: ProjectRemoteApiProvider | null,
  ) => void
  private readonly updateRemoteApiBaseUrl: (url: string | null) => void
  private readonly readRemoteApiBaseUrl: () => string | null

  private readonly controllerOwner: string
  private readonly lockOptions?: ProjectRuntimeOptions['lockOptions']
  private readonly onError?: (error: Error) => void
  private readonly now: () => number
  private readonly listeners = new Set<(event: ProjectRuntimeEvent) => void>()
  private readonly activeWakeKeyByThread = new Map<string, string>()
  private readonly persistedSessionLabels = new Set<string>()
  private readonly pendingAuthMutations = new Set<Promise<unknown>>()
  private readonly todoTracker: ProjectTodoTracker
  private readonly sleepWakeDelegate: ReturnType<
    typeof createProjectSleepWakeDelegate
  >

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
    this.controllerOwner = options.controllerOwner?.trim() || 'vela-projects'
    this.lockOptions = options.lockOptions
    this.onError = options.onError
    this.now = options.now ?? Date.now
    this.resolveSessionIdentity = options.resolveSessionIdentity ?? null

    const s = createProjectRuntimeSubsystems({
      options,
      now: this.now,
      persistedSessionLabels: this.persistedSessionLabels,
      launchMain: (slug) => this.launchMain(slug),
      serializeMainWake: (fn) => this.runSerializedWithAuthFlush(fn),
      emit: (event) => this.emit(event),
      reportBackgroundError: (cause) => this.reportBackgroundError(cause),
    })
    this.store = s.store
    this.root = s.store.root
    this.memoryService = s.memoryService
    this.libraryService = s.libraryService
    this.rpcAuth = s.rpcAuth
    this.launcher = s.launcher
    this.notifications = s.notifications
    this.handoff = s.handoff
    this.sleepPolicy = s.sleepPolicy
    this.orchestrator = s.orchestrator
    this.routines = s.routines
    this.p2pGateway = s.p2pGateway
    this.setCustomRemoteApiProvider = s.setRemoteApiProvider
    this.updateRemoteApiBaseUrl = s.setRemoteApiBaseUrl
    this.readRemoteApiBaseUrl = s.getRemoteApiBaseUrl
    this.todoTracker = new ProjectTodoTracker({
      store: this.store,
      herdr: this.herdr,
      emit: (event) => this.emit(event),
    })
    this.sleepWakeDelegate = createProjectSleepWakeDelegate({
      isDisposed: () => this.disposed,
      store: this.store,
      herdr: this.herdr,
      sleepPolicy: this.sleepPolicy,
      wakeThread: (slug, threadId) => this.wakeThread(slug, threadId),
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

  subscribe(listener: (event: ProjectRuntimeEvent) => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  setRemoteApiProvider(provider: ProjectRemoteApiProvider | null): void {
    this.setCustomRemoteApiProvider(provider)
  }

  setRemoteApiBaseUrl(url: string | null): void {
    this.updateRemoteApiBaseUrl(url)
  }

  getRemoteApiBaseUrl(): string | null {
    return this.readRemoteApiBaseUrl()
  }

  setSessionIdentityResolver(
    resolver: ProjectSessionIdentityResolver | null,
  ): void {
    this.resolveSessionIdentity = resolver
    this.launcher.setSessionIdentityResolver(resolver)
    this.handoff.setSessionIdentityResolver(resolver)
    this.sleepPolicy.setSessionIdentityResolver(resolver)
  }

  setRoutineExecutor(executor: ProjectRoutineExecutor | null): void {
    this.routines.setExecutor(executor)
  }

  async start(): Promise<ReconcileResult | null> {
    if (this.disposed) {
      throw new Error('ProjectRuntime is disposed and cannot be started.')
    }
    if (this.started) return this.lastReconcile
    if (this.startPromise) return await this.startPromise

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
    try {
      await this.rpcAuth.load()
      await pruneOfflineInvalidStartupTokens(this.store, this.rpcAuth)
    } catch (error) {
      this.lock = null
      await acquiredLock.release().catch(() => {})
      throw error
    }
    if (this.disposed) {
      this.lock = null
      await this.rpcAuth.close().catch(() => {})
      await acquiredLock.release().catch(() => {})
      throw new Error('ProjectRuntime was disposed during start().')
    }
    this.started = true
    this.herdr.sleepService?.setWakeDelegate?.(this.sleepWakeDelegate)
    this.emit({ type: 'started', lock: { ...acquiredLock.info } })

    const initialSnapshot = this.herdr.client.getSnapshot()
    this.lastConnection = initialSnapshot.connection
    this.sleepPolicy.observeSnapshot(initialSnapshot)
    this.sleepPolicy.start()
    this.routines.start()
    this.unsubscribeSnapshot = this.herdr.subscribeSnapshot((snap) =>
      this.handleSnapshot(snap),
    )
    if (this.herdr.transcriptService) {
      this.unsubscribeTranscript = this.herdr.transcriptService.onUpdate(
        (state) => {
          if (!this.disposed) this.todoTracker.handleTranscriptUpdate(state)
        },
      )
    }
    if (initialSnapshot.connection !== 'connected') return null
    this.lastTriggerSig = buildReconcileTriggerSignature(initialSnapshot)
    return await this.enqueueReconcile(undefined, {
      catchUpAttention: true,
    })
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) return await this.disposePromise
    this.disposePromise = (async () => {
      this.disposed = true
      this.started = false
      this.herdr.sleepService?.setWakeDelegate?.(null)
      this.unsubscribeSnapshot?.()
      this.unsubscribeSnapshot = null
      this.unsubscribeTranscript?.()
      this.unsubscribeTranscript = null
      await disposeRuntimeSubsystems(this)
      await this.startPromise?.catch(() => {})
      await this.opQueue.catch(() => {})
      await Promise.allSettled([...this.pendingAuthMutations])
      // Close rpcAuth ONLY after startPromise, opQueue, and tracked mutations drain
      // so in-flight revocations (killThread, archiveProject, handoffMain, sleepThread) persist.
      await this.rpcAuth.close().catch(() => {})
      const heldLock = this.lock
      this.lock = null
      if (heldLock) await heldLock.release()
      this.emit({ type: 'disposed' })
      this.listeners.clear()
      this.todoTracker.clear()
      this.activeWakeKeyByThread.clear()
      this.persistedSessionLabels.clear()
    })()
    return await this.disposePromise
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

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    this.assertUsable()
    return this.enqueueOp(async () => {
      this.assertUsable()
      const result = await fn()
      const snapshot = this.herdr.client.getSnapshot()
      this.lastConnection = snapshot.connection
      this.lastTriggerSig =
        snapshot.connection === 'connected'
          ? buildReconcileTriggerSignature(snapshot)
          : null
      return result
    })
  }

  private runSerializedWithAuthFlush<T>(fn: () => Promise<T>): Promise<T> {
    return this.runSerialized(async () => {
      try {
        return await fn()
      } finally {
        await this.rpcAuth
          .flush()
          .catch((cause) => this.reportBackgroundError(cause))
      }
    })
  }

  private trackAuthMutation<T>(fn: () => Promise<T>): Promise<T> {
    this.assertUsable()
    let tracked!: Promise<T>
    tracked = fn().finally(() => {
      this.pendingAuthMutations.delete(tracked)
    })
    this.pendingAuthMutations.add(tracked)
    return tracked
  }

  private assertUsable(): void {
    if (this.disposed) throw new Error('ProjectRuntime is disposed.')
  }

  private emit(event: ProjectRuntimeEvent): void {
    for (const listener of [...this.listeners]) listener(event)
  }

  private handleSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed) return
    this.sleepPolicy.observeSnapshot(snapshot)
    this.orchestrator.observeSnapshot(snapshot)
    const prevConnection = this.lastConnection
    this.lastConnection = snapshot.connection
    if (snapshot.connection !== 'connected') {
      this.lastTriggerSig = null
      return
    }
    const reconnected = prevConnection !== 'connected'
    const nextSig = buildReconcileTriggerSignature(snapshot)
    if (!reconnected && nextSig === this.lastTriggerSig) return
    this.lastTriggerSig = nextSig
    if (reconnected) this.activeWakeKeyByThread.clear()
    this.enqueueReconcile(
      undefined,
      { catchUpAttention: reconnected },
      false,
    ).catch((error) => this.reportBackgroundError(error))
  }

  private enqueueReconcile(
    explicitSnapshot: HerdrSnapshot | undefined,
    options?: ReconcileProjectsOptions,
    throwOnProjectErrors = true,
  ) {
    return this.enqueueOp(() =>
      executeRuntimeReconcilePass({
        // Always read the freshest live snapshot when queued behind launches so a stale
        // mid-launch snapshot can never falsely flag a just-spawned thread as disappeared.
        snapshot: explicitSnapshot ?? this.herdr.client.getSnapshot(),
        options,
        throwOnProjectErrors,
        isDisposed: () => this.disposed,
        store: this.store,
        herdr: this.herdr,
        handoff: this.handoff,
        orchestrator: this.orchestrator,
        rpcAuth: this.rpcAuth,
        now: this.now,
        resolveSessionIdentity: this.resolveSessionIdentity,
        persistedSessionLabels: this.persistedSessionLabels,
        activeWakeKeyByThread: this.activeWakeKeyByThread,
        onReconciled: (result) => {
          this.lastReconcile = result
        },
        emit: (event) => this.emit(event),
        reportBackgroundError: (cause) => this.reportBackgroundError(cause),
      }),
    )
  }

  async reconcileNow(
    options?: ReconcileProjectsOptions & { snapshot?: HerdrSnapshot },
  ): Promise<ReconcileResult> {
    this.assertUsable()
    const result = await this.enqueueReconcile(options?.snapshot, options)
    if (!result) {
      throw new Error(
        'ProjectRuntime was disposed before reconciliation completed.',
      )
    }
    return result
  }

  // --- Project CRUD ---

  private async mutateProject(op: Promise<ProjectRecord>) {
    this.assertUsable()
    const project = await op
    this.emit({ type: 'project_updated', project })
    return project
  }

  async createProject(input: CreateProjectInput) {
    this.assertUsable()
    const project = await this.store.createProject(input)
    this.emit({ type: 'project_created', project })
    return project
  }

  getProject(slug: string) {
    this.assertUsable()
    return this.store.getProject(slug)
  }

  listProjects(options?: { includeArchived?: boolean }) {
    this.assertUsable()
    return this.store.listProjects(options)
  }

  updateProject(slug: string, patch: UpdateProjectInput) {
    return this.trackAuthMutation(async () => {
      const project = await this.mutateProject(
        this.store.updateProject(slug, patch),
      )
      if (patch.p2pEnabled === false || patch.archived === true) {
        await this.p2pGateway.onProjectP2PDisabled(project.slug)
      }
      if (patch.archived === true) {
        this.rpcAuth.revokeProjectTokens(project.slug)
        await this.rpcAuth.flush()
      }
      return project
    })
  }

  archiveProject(slug: string) {
    return this.trackAuthMutation(async () => {
      const project = await this.mutateProject(this.store.archiveProject(slug))
      this.rpcAuth.revokeProjectTokens(project.slug)
      await this.rpcAuth.flush()
      await this.p2pGateway.onProjectP2PDisabled(project.slug)
      return project
    })
  }

  unarchiveProject(slug: string) {
    return this.mutateProject(this.store.unarchiveProject(slug))
  }

  deleteProject(slug: string) {
    return this.trackAuthMutation(async () => {
      const deleted = await this.store.deleteProject(slug)
      if (deleted) {
        this.rpcAuth.revokeProjectTokens(slug)
        await this.rpcAuth.flush()
        await this.p2pGateway.onProjectP2PDisabled(slug)
        this.emit({ type: 'project_deleted', slug })
      }
      return deleted
    })
  }

  listThreads(slug: string) {
    this.assertUsable()
    return this.store.listThreads(slug)
  }

  // --- Launch, adoption, orchestration, handoff, routines & sleep ---

  launchMain(slug: string, opts?: LaunchMainOptions) {
    return this.runSerializedWithAuthFlush(async () => {
      const result = await this.launcher.launchMain(slug, opts)
      this.rpcAuth.revokeProjectRoleTokens(slug, 'main', result.threadId)
      this.emit({ type: 'main_launched', result })
      return result
    })
  }

  handoffMain(slug: string, opts?: HandoffMainOptions) {
    return this.runSerializedWithAuthFlush(async () => {
      const result = await this.handoff.handoffMain(slug, opts)
      this.rpcAuth.revokeProjectRoleTokens(
        slug,
        'main',
        result.launched.threadId,
      )
      this.emit({ type: 'main_handed_off', result })
      return result
    })
  }

  launchWorkerThread(slug: string, input: LaunchWorkerThreadInput) {
    return this.runSerializedWithAuthFlush(async () => {
      const result = await this.orchestrator.spawnThread(slug, input)
      this.emit({ type: 'thread_launched', result })
      return result
    })
  }

  spawnThread(slug: string, input: LaunchWorkerThreadInput) {
    return this.launchWorkerThread(slug, input)
  }

  proposeThreads(
    slug: string,
    proposals: readonly ProposeThreadItemInput[],
    opts?: ProposeThreadsOptions,
  ) {
    this.assertUsable()
    return this.orchestrator.proposeThreads(slug, proposals, opts)
  }

  listProposals(slug: string, opts?: { pendingOnly?: boolean }) {
    this.assertUsable()
    return this.orchestrator.listProposals(slug, opts)
  }

  startProposedThread(
    slug: string,
    proposalId: string,
    itemId: string,
    overrides?: StartProposedThreadOverrides,
  ) {
    return this.runSerializedWithAuthFlush(async () => {
      const res = await this.orchestrator.startProposedThread(
        slug,
        proposalId,
        itemId,
        overrides,
      )
      this.emit({ type: 'thread_launched', result: res.launched })
      return res
    })
  }

  dismissProposedThread(slug: string, proposalId: string, itemId?: string) {
    this.assertUsable()
    return this.orchestrator.dismissProposedThread(slug, proposalId, itemId)
  }

  startAllProposedThreads(
    slug: string,
    proposalId: string,
    overrides?: StartProposedThreadOverrides,
  ) {
    return this.runSerializedWithAuthFlush(async () => {
      const res = await this.orchestrator.startAllProposedThreads(
        slug,
        proposalId,
        overrides,
      )
      for (const launched of res.started) {
        this.emit({ type: 'thread_launched', result: launched })
      }
      return res
    })
  }

  resolveThread(slug: string, threadId: string) {
    return this.runSerialized(() =>
      this.orchestrator.resolveThread(slug, threadId),
    )
  }

  getThreadApproval(
    slug: string,
    threadId: string,
    opts?: { probeUnreported?: boolean },
  ) {
    this.assertUsable()
    return this.orchestrator.getThreadApproval(slug, threadId, opts)
  }

  resolveThreadApproval(
    slug: string,
    threadId: string,
    input: ResolveThreadApprovalInput,
  ) {
    this.assertUsable()
    return this.orchestrator.resolveThreadApproval(slug, threadId, input)
  }

  flushPendingWakes(projectSlug?: string) {
    this.assertUsable()
    return this.orchestrator.flushPendingWakes(projectSlug)
  }

  syncActiveWork(slug: string) {
    this.assertUsable()
    return this.handoff.syncActiveWork(slug)
  }

  handleGitHubWebhook(event: ProjectGitHubWebhookEvent) {
    this.assertUsable()
    return this.routines.handleGitHubWebhook(event)
  }

  sleepThread(
    slug: string,
    threadId: string,
    opts?: { manual?: boolean; reclaimZeroPty?: boolean },
  ) {
    return this.runSerialized(async () => {
      const result = await this.sleepPolicy.sleepThread(slug, threadId, opts)
      if (result.slept) await this.rpcAuth.flush()
      return result
    })
  }

  async sweepIdleThreads() {
    this.assertUsable()
    const result = await this.sleepPolicy.sweepIdleThreads()
    if (result.slept.length > 0) {
      await this.rpcAuth
        .flush()
        .catch((cause) => this.reportBackgroundError(cause))
    }
    return result
  }

  wakeThread(slug: string, threadId: string) {
    return this.runSerializedWithAuthFlush(() =>
      this.sleepPolicy.wakeThread(slug, threadId),
    )
  }

  adoptTerminal(
    slug: string,
    terminalAddress: string,
    opts?: AdoptTerminalOptions,
  ) {
    return this.runSerialized(async () => {
      const result = await this.launcher.adoptTerminal(
        slug,
        terminalAddress,
        opts,
      )
      await this.handoff.syncActiveWork(slug).catch(() => {})
      this.emit({ type: 'thread_adopted', result })
      return result
    })
  }

  projectThreadTodo(source: ProjectTodoSource) {
    return this.todoTracker.project(source)
  }

  getThreadTodoSummary(
    slug: string,
    threadId: string,
    opts?: { fresh?: boolean },
  ) {
    this.assertUsable()
    return this.todoTracker.getForThread(slug, threadId, opts)
  }

  readThread(
    slug: string,
    threadId: string,
    opts?: { limit?: number; includeScreen?: boolean; fresh?: boolean },
  ) {
    this.assertUsable()
    return readProjectThreadView({
      store: this.store,
      herdr: this.herdr,
      todoTracker: this.todoTracker,
      slug,
      threadId,
      ...opts,
    })
  }

  steerThread(
    slug: string,
    threadId: string,
    input: { text: string; force?: boolean; wakeIfSleeping?: boolean },
  ) {
    this.assertUsable()
    return steerProjectThread({
      store: this.store,
      herdr: this.herdr,
      sleepPolicy: this.sleepPolicy,
      wakeThread: (s, id) => this.wakeThread(s, id),
      slug,
      threadId,
      ...input,
    })
  }

  killThread(slug: string, threadId: string): Promise<boolean> {
    return this.runSerialized(async () => {
      const thread = (await this.store.listThreads(slug)).find(
        (t) => t.id === threadId,
      )
      if (!thread) return false
      if (this.herdr.client.kill) {
        try {
          await this.herdr.client.kill(thread.terminalAddress)
        } catch (cause) {
          if (!isTerminalNotFoundError(cause)) throw cause
        }
      }
      this.rpcAuth.revokeThreadTokens(slug, threadId)
      await this.rpcAuth.flush()
      return true
    })
  }

  // --- Cross-Project P2P Gateway ---

  sendP2PMessage(input: SendP2PMessageInput) {
    this.assertUsable()
    return this.p2pGateway.sendMessage(input)
  }

  replyP2PMessage(input: ReplyP2PMessageInput) {
    this.assertUsable()
    return this.p2pGateway.replyMessage(input)
  }

  listPendingP2PApprovals(projectSlug?: string) {
    this.assertUsable()
    return this.p2pGateway.listPendingApprovals(projectSlug)
  }

  resolveP2PApproval(approvalId: string, decision: P2PApprovalDecision) {
    this.assertUsable()
    return this.p2pGateway.resolveApproval(approvalId, decision)
  }

  listP2PGrants(projectSlug?: string) {
    this.assertUsable()
    return this.p2pGateway.listGrants(projectSlug)
  }

  revokeP2PGrant(slugA: string, slugB: string) {
    this.assertUsable()
    return this.p2pGateway.revokeGrant(slugA, slugB)
  }
}
