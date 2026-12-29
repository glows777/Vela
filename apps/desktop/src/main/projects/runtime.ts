/**
 * Electron-free `ProjectRuntime` facade for Vela Projects v3.
 * Composes `ProjectStore`, OCC `ProjectMemoryService`, `ProjectLibraryService`,
 * `GitWorktreeService`, PID lock, `ProjectLauncher`, `ProjectOrchestrator`,
 * `ProjectHandoffService`, `ProjectV3Harness` (MCP/ChannelStore/WakeScheduler/EventWatcher),
 * `ProjectRoutinesService`, `ProjectP2PGateway`, and `ProjectSleepPolicy`.
 */

import type { HerdrConnectionState, HerdrSnapshot } from '../../shared/herdr.ts'
import type {
  P2PApprovalDecision,
  ProjectGitHubWebhookEvent,
  ProjectRecord,
} from '../../shared/projects.ts'
import type { HerdrProjectTerminalReplacer } from '../herdr/project-relaunch.ts'
import type { GitWorktreeService } from '../herdr/worktree-service.ts'
import type { ProjectChannelStore } from './channel-store.ts'
import type { ProjectEventWatcher } from './event-watcher.ts'
import type { HandoffMainOptions, ProjectHandoffService } from './handoff.ts'
import type {
  AdoptTerminalOptions,
  LaunchMainOptions,
  LaunchWorkerThreadInput,
  ProjectLauncher,
  ProjectRemoteApiProvider,
} from './launcher.ts'
import type { ProjectLibraryService } from './library-service.ts'
import type { ProjectMcpRuntimePorts } from './mcp-server.ts'
import type { ProjectMemoryService } from './memory-service.ts'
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
import type { ProjectPresenceTracker } from './presence.ts'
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
import { acquireAndInitRuntimeLock } from './rpc-auth-reconcile.ts'
import {
  buildReconcileTriggerSignature,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
  type ProjectRuntimeOptions,
  type ProjectRuntimeState,
  type ProjectTodoSource,
  ProjectTodoTracker,
} from './runtime-helpers.ts'
import {
  createProjectRuntimeSubsystems,
  disposeRuntimeSubsystems,
  executeDeleteProject,
  executeRuntimeReconcilePass,
  killProjectThread,
  type ProjectRuntimeSubsystems,
  readProjectThreadView,
  steerProjectThread,
} from './runtime-wiring.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectsControllerLock } from './socket-lock.ts'
import type {
  CreateProjectInput,
  ProjectStore,
  UpdateProjectInput,
} from './store.ts'
import type { ProjectV3Harness } from './v3-harness.ts'
import type { ProjectWakeScheduler } from './wake-scheduler.ts'
import type {
  CleanupThreadWorktreeOptions,
  ProjectWorktreeGcService,
} from './worktree-gc.ts'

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
  readonly sleepPolicy: ProjectSleepPolicy
  readonly worktreeGc: ProjectWorktreeGcService
  readonly orchestrator: ProjectOrchestrator
  readonly channelStore: ProjectChannelStore
  readonly presence: ProjectPresenceTracker
  readonly eventWatcher: ProjectEventWatcher
  readonly wakeScheduler: ProjectWakeScheduler
  readonly routines: ProjectRoutinesService
  readonly p2pGateway: ProjectP2PGateway

  private readonly v3: ProjectV3Harness
  private readonly remoteApiCtrl: Pick<
    ProjectRuntimeSubsystems,
    | 'tokenTracker'
    | 'prepareReconcileSnapshot'
    | 'clearPendingDetach'
    | 'setRemoteApiProvider'
    | 'setRemoteApiBaseUrl'
    | 'getRemoteApiBaseUrl'
  >

  private readonly controllerOwner: string
  private readonly lockOptions?: ProjectRuntimeOptions['lockOptions']
  private readonly onError?: (error: Error) => void
  private readonly now: () => number
  private readonly listeners = new Set<(event: ProjectRuntimeEvent) => void>()
  private readonly activeWakeKeyByThread = new Map<string, string>()
  private readonly persistedSessionLabels = new Set<string>()
  private readonly pendingAuthMutations = new Set<Promise<unknown>>()
  private readonly todoTracker: ProjectTodoTracker
  private readonly sleepWakeDelegate: ProjectRuntimeSubsystems['sleepWakeDelegate']
  private readonly terminalReplacer: HerdrProjectTerminalReplacer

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
      isDisposed: () => this.disposed,
      now: this.now,
      persistedSessionLabels: this.persistedSessionLabels,
      launchMain: (slug, opts) => this.launchMain(slug, opts),
      spawnThread: (slug, input) => this.launchWorkerThread(slug, input),
      proposeThreads: (slug, proposals, opts) =>
        this.proposeThreads(slug, proposals, opts),
      resolveThread: (slug, threadId) => this.resolveThread(slug, threadId),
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
    this.handoff = s.handoff
    this.sleepPolicy = s.sleepPolicy
    this.worktreeGc = s.worktreeGc
    this.orchestrator = s.orchestrator
    this.v3 = s.v3
    this.channelStore = s.v3.channelStore
    this.presence = s.v3.presence
    this.eventWatcher = s.v3.eventWatcher
    this.wakeScheduler = s.v3.wakeScheduler
    this.routines = s.routines
    this.p2pGateway = s.p2pGateway
    this.remoteApiCtrl = s
    this.sleepWakeDelegate = s.sleepWakeDelegate
    this.terminalReplacer = s.terminalReplacer
    this.todoTracker = new ProjectTodoTracker({
      store: this.store,
      herdr: this.herdr,
      emit: (event) => this.emit(event),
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

  getMcpServerUrl = (): string | null => this.v3.getMcpServerUrl()
  getMcpPorts = (): ProjectMcpRuntimePorts => this.v3.getMcpPorts()

  setRemoteApiProvider = (provider: ProjectRemoteApiProvider | null) =>
    this.remoteApiCtrl.setRemoteApiProvider(provider)
  setRemoteApiBaseUrl = (url: string | null) =>
    this.remoteApiCtrl.setRemoteApiBaseUrl(url)
  getRemoteApiBaseUrl = () => this.remoteApiCtrl.getRemoteApiBaseUrl()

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
    const acquiredLock = await acquireAndInitRuntimeLock({
      store: this.store,
      rpcAuth: this.rpcAuth,
      tokenTracker: this.remoteApiCtrl.tokenTracker,
      lockOptions: this.lockOptions,
      controllerOwner: this.controllerOwner,
      isDisposed: () => this.disposed,
      onLockAcquired: (lock) => {
        this.lock = lock
      },
    })
    this.started = true
    await this.v3.start()
    this.herdr.sleepService?.setWakeDelegate?.(this.sleepWakeDelegate)
    this.herdr.setProjectTerminalReplacer?.(this.terminalReplacer)
    this.emit({ type: 'started', lock: { ...acquiredLock.info } })

    const initialSnapshot = this.herdr.client.getSnapshot()
    this.lastConnection = initialSnapshot.connection
    this.sleepPolicy.observeSnapshot(initialSnapshot)
    this.v3.observeSnapshot(initialSnapshot)
    this.sleepPolicy.start()
    this.worktreeGc.start()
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
    return await this.enqueueReconcile(undefined, { catchUpAttention: true })
  }

  private async drainAndReleaseRuntime(): Promise<void> {
    this.disposed = true
    this.started = false
    this.herdr.sleepService?.setWakeDelegate?.(null)
    this.herdr.setProjectTerminalReplacer?.(null)
    this.unsubscribeSnapshot?.()
    this.unsubscribeSnapshot = null
    this.unsubscribeTranscript?.()
    this.unsubscribeTranscript = null
    await disposeRuntimeSubsystems({ ...this, v3: this.v3 })
    await this.startPromise?.catch(() => {})
    await this.opQueue.catch(() => {})
    await Promise.allSettled([...this.pendingAuthMutations])
    await this.rpcAuth.close().catch(() => {})
    const heldLock = this.lock
    this.lock = null
    if (heldLock) await heldLock.release()
    this.emit({ type: 'disposed' })
    this.listeners.clear()
    this.todoTracker.clear()
    this.remoteApiCtrl.clearPendingDetach()
    this.activeWakeKeyByThread.clear()
    this.persistedSessionLabels.clear()
  }

  async dispose(): Promise<void> {
    this.disposePromise ??= this.drainAndReleaseRuntime()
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
    this.v3.observeSnapshot(snapshot)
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
        prepareReconcileSnapshot: this.remoteApiCtrl.prepareReconcileSnapshot,
        options,
        throwOnProjectErrors,
        isDisposed: () => this.disposed,
        store: this.store,
        herdr: this.herdr,
        handoff: this.handoff,
        rpcAuth: this.rpcAuth,
        now: this.now,
        resolveSessionIdentity: this.resolveSessionIdentity,
        persistedSessionLabels: this.persistedSessionLabels,
        isThreadTurnStalled: (slug, threadId, term) =>
          this.v3.isThreadTurnStalled(slug, threadId, term),
        activeWakeKeyByThread: this.activeWakeKeyByThread,
        onReconciled: (result) => {
          this.lastReconcile = result
        },
        onFreshReconcileWakes: (events) =>
          this.v3.handleRemoteReconcileWakes(events),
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

  private usable<T>(fn: () => T): T {
    this.assertUsable()
    return fn()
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

  getProject = (slug: string) => this.usable(() => this.store.getProject(slug))
  listProjects = (options?: { includeArchived?: boolean }) =>
    this.usable(() => this.store.listProjects(options))
  listThreads = (slug: string) =>
    this.usable(() => this.store.listThreads(slug))
  unarchiveProject = (slug: string) =>
    this.mutateProject(this.store.unarchiveProject(slug))

  private async cleanupDeactivatedProject(slug: string): Promise<void> {
    await this.v3.clearProjectState(slug)
    this.rpcAuth.revokeProjectTokens(slug)
    await this.rpcAuth.flush()
    await this.p2pGateway.onProjectP2PDisabled(slug)
  }

  updateProject(slug: string, patch: UpdateProjectInput) {
    return this.trackAuthMutation(async () => {
      const project = await this.mutateProject(
        this.store.updateProject(slug, patch),
      )
      if (patch.archived === true) {
        await this.cleanupDeactivatedProject(project.slug)
      } else if (patch.p2pEnabled === false) {
        await this.p2pGateway.onProjectP2PDisabled(project.slug)
      }
      return project
    })
  }

  archiveProject(slug: string) {
    return this.trackAuthMutation(async () => {
      const project = await this.mutateProject(this.store.archiveProject(slug))
      await this.cleanupDeactivatedProject(project.slug)
      return project
    })
  }

  deleteProjectDetailed(slug: string, opts?: { cleanupWorktrees?: boolean }) {
    return this.runSerializedWithAuthFlush(() =>
      executeDeleteProject({
        store: this.store,
        worktreeGc: this.worktreeGc,
        cleanupDeactivatedProject: (s) => this.cleanupDeactivatedProject(s),
        emit: (event) => this.emit(event),
        slug,
        cleanupWorktrees: opts?.cleanupWorktrees,
      }),
    )
  }

  deleteProject = async (slug: string, opts?: { cleanupWorktrees?: boolean }) =>
    (await this.deleteProjectDetailed(slug, opts)).deleted

  // --- Launch, adoption, orchestration, handoff, routines & sleep ---

  async launchMain(slug: string, opts?: LaunchMainOptions) {
    const result = await this.runSerializedWithAuthFlush(async () => {
      const launched = await this.launcher.launchMain(slug, opts)
      this.rpcAuth.revokeProjectRoleTokens(slug, 'main', launched.threadId)
      this.emit({ type: 'main_launched', result: launched })
      return launched
    })
    await this.v3.onMainSessionChanged(slug)
    return result
  }

  async handoffMain(slug: string, opts?: HandoffMainOptions) {
    const result = await this.runSerializedWithAuthFlush(async () => {
      const handedOff = await this.handoff.handoffMain(slug, opts)
      this.rpcAuth.revokeProjectRoleTokens(
        slug,
        'main',
        handedOff.launched.threadId,
      )
      this.emit({ type: 'main_handed_off', result: handedOff })
      return handedOff
    })
    await this.v3.onMainSessionChanged(slug)
    return result
  }

  launchWorkerThread(slug: string, input: LaunchWorkerThreadInput) {
    return this.runSerializedWithAuthFlush(async () => {
      const result = await this.orchestrator.spawnThread(slug, input)
      this.emit({ type: 'thread_launched', result })
      return result
    })
  }

  spawnThread = (slug: string, input: LaunchWorkerThreadInput) =>
    this.launchWorkerThread(slug, input)
  proposeThreads = (
    slug: string,
    proposals: readonly ProposeThreadItemInput[],
    opts?: ProposeThreadsOptions,
  ) =>
    this.usable(() => this.orchestrator.proposeThreads(slug, proposals, opts))
  listProposals = (slug: string, opts?: { pendingOnly?: boolean }) =>
    this.usable(() => this.orchestrator.listProposals(slug, opts))
  dismissProposedThread = (slug: string, proposalId: string, itemId?: string) =>
    this.usable(() =>
      this.orchestrator.dismissProposedThread(slug, proposalId, itemId),
    )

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

  resolveThread = (slug: string, threadId: string) =>
    this.runSerialized(() => this.orchestrator.resolveThread(slug, threadId))

  reopenThread = (slug: string, threadId: string) =>
    this.runSerializedWithAuthFlush(() =>
      this.orchestrator.reopenThread(slug, threadId),
    )
  cleanupThreadWorktree = (
    slug: string,
    threadId: string,
    opts?: CleanupThreadWorktreeOptions,
  ) =>
    this.runSerializedWithAuthFlush(() =>
      this.worktreeGc.cleanupThreadWorktree(slug, threadId, opts),
    )
  sweepCleanableWorktrees = () =>
    this.usable(() => this.worktreeGc.sweepCleanableWorktrees())
  listMessages: ProjectV3Harness['listMessages'] = (slug, target, opts) =>
    this.usable(() => this.v3.listMessages(slug, target, opts))
  sendChannelMessage: ProjectV3Harness['sendChannelMessage'] = (
    slug,
    content,
    opts,
  ) => this.usable(() => this.v3.sendChannelMessage(slug, content, opts))
  sendThreadMessage: ProjectV3Harness['sendThreadMessage'] = (
    slug,
    threadId,
    content,
    opts,
  ) =>
    this.usable(() => this.v3.sendThreadMessage(slug, threadId, content, opts))
  listSubscriptions: ProjectV3Harness['listSubscriptions'] = (slug, threadId) =>
    this.usable(() => this.v3.listSubscriptions(slug, threadId))
  setPresenceView: ProjectV3Harness['setPresenceView'] = (slug, input) =>
    this.usable(() => this.v3.setPresenceView(slug, input))
  isFocusedViewingChannel = (slug: string): boolean =>
    this.v3.isFocusedViewingChannel(slug)
  dispatchRoutineWake: ProjectV3Harness['dispatchRoutineWake'] = (params) =>
    this.usable(() => this.v3.dispatchRoutineWake(params))
  syncActiveWork = (slug: string) =>
    this.usable(() => this.handoff.syncActiveWork(slug))
  handleGitHubWebhook = (event: ProjectGitHubWebhookEvent) =>
    this.usable(() => this.routines.handleGitHubWebhook(event))
  projectThreadTodo = (source: ProjectTodoSource) =>
    this.todoTracker.project(source)

  getThreadApproval = (
    slug: string,
    threadId: string,
    opts?: { probeUnreported?: boolean },
  ) =>
    this.usable(() => this.orchestrator.getThreadApproval(slug, threadId, opts))
  resolveThreadApproval = (
    slug: string,
    threadId: string,
    input: ResolveThreadApprovalInput,
  ) =>
    this.usable(() =>
      this.orchestrator.resolveThreadApproval(slug, threadId, input),
    )
  wakeThread = (slug: string, threadId: string) =>
    this.runSerializedWithAuthFlush(() =>
      this.sleepPolicy.wakeThread(slug, threadId),
    )
  getThreadTodoSummary = (
    slug: string,
    threadId: string,
    opts?: { fresh?: boolean },
  ) => this.usable(() => this.todoTracker.getForThread(slug, threadId, opts))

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
    input: {
      text: string
      force?: boolean
      wakeIfSleeping?: boolean
    },
  ) {
    this.assertUsable()
    return steerProjectThread({
      store: this.store,
      herdr: this.herdr,
      sleepPolicy: this.sleepPolicy,
      wakeThread: (s, id) => this.wakeThread(s, id),
      reopenThread: (s, id) => this.reopenThread(s, id),
      slug,
      threadId,
      ...input,
    })
  }

  killThread = (slug: string, threadId: string): Promise<boolean> =>
    this.runSerialized(async () => {
      const killed = await killProjectThread({
        store: this.store,
        herdr: this.herdr,
        rpcAuth: this.rpcAuth,
        slug,
        threadId,
      })
      if (killed) {
        await this.v3.clearThreadState(slug, threadId, { disposeBundle: true })
      }
      return killed
    })

  // --- Cross-Project P2P Gateway ---

  sendP2PMessage = (input: SendP2PMessageInput) =>
    this.usable(() => this.p2pGateway.sendMessage(input))
  replyP2PMessage = (input: ReplyP2PMessageInput) =>
    this.usable(() => this.p2pGateway.replyMessage(input))
  listPendingP2PApprovals = (projectSlug?: string) =>
    this.usable(() => this.p2pGateway.listPendingApprovals(projectSlug))
  resolveP2PApproval = (approvalId: string, decision: P2PApprovalDecision) =>
    this.usable(() => this.p2pGateway.resolveApproval(approvalId, decision))
  listP2PGrants = (projectSlug?: string) =>
    this.usable(() => this.p2pGateway.listGrants(projectSlug))
  revokeP2PGrant = (slugA: string, slugB: string) =>
    this.usable(() => this.p2pGateway.revokeGrant(slugA, slugB))
}
