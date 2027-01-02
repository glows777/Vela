/**
 * Electron-free `ProjectRuntime` facade for Vela Projects v3: manages the
 * single-controller PID lock, snapshot reconciliation, serialized project CRUD,
 * and delegates domain operations to composed controllers.
 */

import type { HerdrConnectionState, HerdrSnapshot } from '../../shared/herdr.ts'
import type { ProjectRecord, ProjectThreadRef } from '../../shared/projects.ts'
import type { ManagedTerminalLifecycle } from '../herdr/terminal-lifecycle/index.ts'
import type { GitWorktreeService } from '../herdr/worktree-service.ts'
import type { ProjectChannelStore } from './channel-store.ts'
import type { ProjectEventWatcher } from './event-watcher.ts'
import type { HandoffMainOptions, ProjectHandoffService } from './handoff.ts'
import type {
  LaunchMainOptions,
  LaunchWorkerThreadInput,
  ProjectLauncher,
} from './launcher.ts'
import type { ProjectLibraryService } from './library-service.ts'
import { readProjectActiveWorkProjection } from './maintenance.ts'
import type { ProjectMcpRuntimePorts } from './mcp-server.ts'
import type { ProjectMemoryService } from './memory-service.ts'
import type { ProjectOrchestrator } from './orchestrator.ts'
import type { ProjectP2PGateway } from './p2p-gateway.ts'
import type { VelaProjectsRootLayout } from './paths.ts'
import type { ProjectPresenceTracker } from './presence.ts'
import type {
  ProjectRuntimeEvent,
  ProjectRuntimeHerdrHost,
  ProjectRuntimeOptions,
  ProjectRuntimeState,
} from './project-context.ts'
import {
  buildReconcileTriggerSignature,
  type ProjectSessionIdentityResolver,
  type ReconcileProjectsOptions,
  type ReconcileResult,
} from './reconciler.ts'
import type {
  ProjectRoutineExecutor,
  ProjectRoutinesService,
} from './routines-service.ts'
import type { ProjectRpcAuthService } from './rpc-auth.ts'
import {
  acquireAndInitRuntimeLock,
  type ProjectThreadTokenTracker,
  runProjectReconcilePass,
} from './rpc-auth-reconcile.ts'
import {
  composeProjectRuntimeServices,
  killProjectThread,
  readProjectThreadView,
  steerProjectThread,
} from './runtime-compose.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectsControllerLock } from './socket-lock.ts'
import type { ProjectStore, UpdateProjectInput } from './store.ts'
import { stopOwnedProjectTerminals } from './thread-status.ts'
import type { ProjectTodoSource, ProjectTodoTracker } from './todo-projector.ts'
import type { ProjectV3Harness } from './v3-harness.ts'
import type { ProjectWakeScheduler } from './wake-scheduler.ts'
import type { ProjectWorktreeGcService } from './worktree-gc.ts'

export type {
  ProjectRuntimeEvent,
  ProjectRuntimeHerdrHost,
  ProjectRuntimeOptions,
  ProjectRuntimeState,
}

type Orch = ProjectOrchestrator
type V3 = ProjectV3Harness
type P2P = ProjectP2PGateway
type Gc = ProjectWorktreeGcService
type Sleep = ProjectSleepPolicy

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
  private readonly todoTracker: ProjectTodoTracker
  private readonly tokenTracker: ProjectThreadTokenTracker
  private readonly terminalLifecycle: ManagedTerminalLifecycle
  private readonly disposeOwnedLifecycle: () => void
  private readonly attachHerdrLifecycle: () => () => void
  private readonly prepareReconcileSnapshot: (
    s: HerdrSnapshot,
  ) => Promise<HerdrSnapshot>
  private readonly clearPendingDetach: () => void
  private readonly controllerOwner: string
  private readonly lockOptions?: ProjectRuntimeOptions['lockOptions']
  private readonly onError?: (error: Error) => void
  private readonly now: () => number
  private readonly listeners = new Set<(event: ProjectRuntimeEvent) => void>()
  private readonly activeWakeKeyByThread = new Map<string, string>()
  private readonly persistedSessionLabels = new Set<string>()
  private readonly pendingAuthMutations = new Set<Promise<unknown>>()

  private remoteApiBaseUrl: string | null
  private releaseHerdrLease: (() => void) | null = null
  private unsubscribeOrchestratorLifecycle: (() => void) | null = null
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
    this.remoteApiBaseUrl = options.remoteApiBaseUrl?.trim() || null

    const s = composeProjectRuntimeServices({
      options,
      now: this.now,
      persistedSessionLabels: this.persistedSessionLabels,
      isDisposed: () => this.disposed,
      getRemoteApiBaseUrl: () => this.remoteApiBaseUrl,
      emit: (e) => this.emit(e),
      onError: (c) => this.reportBackgroundError(c),
      serializeAuth: (fn) => this.sAuth(fn),
      launchMain: (slug, o) => this.launchMain(slug, o),
      spawnThread: (slug, i) => this.launchWorkerThread(slug, i),
      proposeThreads: (...a) => this.proposeThreads(...a),
      resolveThread: (slug, id) => this.resolveThread(slug, id),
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
    this.todoTracker = s.todoTracker
    this.tokenTracker = s.tokenTracker
    this.terminalLifecycle = s.terminalLifecycle
    this.disposeOwnedLifecycle = s.disposeOwnedLifecycle
    this.attachHerdrLifecycle = s.attachHerdrLifecycle
    this.prepareReconcileSnapshot = s.prepareReconcileSnapshot
    this.clearPendingDetach = s.clearPendingDetach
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
    return () => this.listeners.delete(listener)
  }

  getMcpServerUrl = (): string | null => this.v3.getMcpServerUrl()
  getMcpPorts = (): ProjectMcpRuntimePorts => this.v3.getMcpPorts()
  setRemoteApiBaseUrl = (url: string | null) => {
    this.remoteApiBaseUrl = url?.trim() || null
  }
  getRemoteApiBaseUrl = () => this.remoteApiBaseUrl
  setRoutineExecutor = (executor: ProjectRoutineExecutor | null) =>
    this.routines.setExecutor(executor)

  setSessionIdentityResolver(resolver: ProjectSessionIdentityResolver | null) {
    this.resolveSessionIdentity = resolver
    this.launcher.setSessionIdentityResolver(resolver)
    this.handoff.setSessionIdentityResolver(resolver)
    this.sleepPolicy.setSessionIdentityResolver(resolver)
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
      tokenTracker: this.tokenTracker,
      lockOptions: this.lockOptions,
      controllerOwner: this.controllerOwner,
      isDisposed: () => this.disposed,
      onLockAcquired: (l) => {
        this.lock = l
      },
    })
    this.started = true
    await this.v3.start()
    this.releaseHerdrLease = this.attachHerdrLifecycle()
    this.unsubscribeOrchestratorLifecycle = this.terminalLifecycle.subscribe(
      (event) =>
        this.orchestrator.observeLifecycleEvent(event, this.terminalLifecycle),
      'broadcast',
    )
    this.emit({ type: 'started', lock: { ...acquiredLock.info } })

    const snap = this.herdr.client.getSnapshot()
    this.lastConnection = snap.connection
    this.terminalLifecycle.observeSnapshot(snap)
    this.orchestrator.syncApprovalLocksFromLifecycle(this.terminalLifecycle)
    this.v3.syncFromLifecycle(this.terminalLifecycle, snap)
    this.sleepPolicy.observeSnapshot(snap)
    this.sleepPolicy.start()
    this.worktreeGc.start()
    this.routines.start()
    this.unsubscribeSnapshot = this.herdr.subscribeSnapshot((s) =>
      this.handleSnapshot(s),
    )
    if (this.herdr.transcriptService) {
      this.unsubscribeTranscript = this.herdr.transcriptService.onUpdate(
        (st) => {
          if (!this.disposed) this.todoTracker.handleTranscriptUpdate(st)
        },
      )
    }
    if (snap.connection !== 'connected') return null
    this.lastTriggerSig = buildReconcileTriggerSignature(snap)
    return await this.enqueueReconcile(undefined, { catchUpAttention: true })
  }

  async dispose(): Promise<void> {
    this.disposePromise ??= (async () => {
      this.disposed = true
      this.started = false
      this.releaseHerdrLease?.()
      this.releaseHerdrLease = null
      this.unsubscribeOrchestratorLifecycle?.()
      this.unsubscribeOrchestratorLifecycle = null
      this.unsubscribeSnapshot?.()
      this.unsubscribeSnapshot = null
      this.unsubscribeTranscript?.()
      this.unsubscribeTranscript = null
      await this.p2pGateway.dispose()
      await this.routines.dispose()
      await this.orchestrator.dispose()
      await this.v3.dispose()
      this.worktreeGc.dispose()
      this.sleepPolicy.dispose()
      this.disposeOwnedLifecycle()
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
      this.clearPendingDetach()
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

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    this.assertUsable()
    return this.enqueueOp(async () => {
      this.assertUsable()
      const res = await fn()
      const snap = this.herdr.client.getSnapshot()
      this.lastConnection = snap.connection
      this.lastTriggerSig =
        snap.connection === 'connected'
          ? buildReconcileTriggerSignature(snap)
          : null
      return res
    })
  }

  private sAuth<T>(fn: () => Promise<T>): Promise<T> {
    return this.serial(async () => {
      try {
        return await fn()
      } finally {
        await this.rpcAuth.flush().catch((c) => this.reportBackgroundError(c))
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

  private ok<T>(fn: () => T): T {
    this.assertUsable()
    return fn()
  }

  private emit(event: ProjectRuntimeEvent): void {
    for (const listener of [...this.listeners]) listener(event)
  }

  private handleSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed) return
    this.terminalLifecycle.observeSnapshot(snapshot)
    this.sleepPolicy.observeSnapshot(snapshot)
    const prev = this.lastConnection
    this.lastConnection = snapshot.connection
    if (snapshot.connection !== 'connected') {
      this.lastTriggerSig = null
      return
    }
    const reconnected = prev !== 'connected'
    const nextSig = buildReconcileTriggerSignature(snapshot)
    if (!reconnected && nextSig === this.lastTriggerSig) return
    this.lastTriggerSig = nextSig
    if (reconnected) this.activeWakeKeyByThread.clear()
    this.enqueueReconcile(
      undefined,
      { catchUpAttention: reconnected },
      false,
    ).catch((e) => this.reportBackgroundError(e))
  }

  private enqueueReconcile(
    explicitSnapshot: HerdrSnapshot | undefined,
    options?: ReconcileProjectsOptions,
    throwOnProjectErrors = true,
  ): Promise<ReconcileResult | null> {
    return this.enqueueOp(async () => {
      if (this.disposed) return null
      const snapshot = await this.prepareReconcileSnapshot(
        explicitSnapshot ?? this.herdr.client.getSnapshot(),
      )
      return await runProjectReconcilePass({
        snapshot,
        options,
        throwOnProjectErrors,
        isDisposed: () => this.disposed,
        store: this.store,
        herdr: this.herdr,
        rpcAuth: this.rpcAuth,
        now: this.now,
        resolveSessionIdentity: this.resolveSessionIdentity,
        persistedSessionLabels: this.persistedSessionLabels,
        isThreadTurnStalled: (s, id, t) =>
          this.v3.isThreadTurnStalled(s, id, t),
        activeWakeKeyByThread: this.activeWakeKeyByThread,
        onReconciled: (r) => {
          this.lastReconcile = r
        },
        onFreshReconcileWakes: (ev) => this.v3.handleRemoteReconcileWakes(ev),
        emit: (e) => this.emit(e),
        reportBackgroundError: (c) => this.reportBackgroundError(c),
      })
    })
  }

  async reconcileNow(
    options?: ReconcileProjectsOptions & { snapshot?: HerdrSnapshot },
  ): Promise<ReconcileResult> {
    this.assertUsable()
    const res = await this.enqueueReconcile(options?.snapshot, options)
    if (!res) {
      throw new Error(
        'ProjectRuntime was disposed before reconciliation completed.',
      )
    }
    return res
  }

  private async mutateProject(op: Promise<ProjectRecord>) {
    this.assertUsable()
    const project = await op
    this.emit({ type: 'project_updated', project })
    return project
  }

  private async cleanupDeactivatedProject(
    slug: string,
    opts: {
      mode: 'archive' | 'delete'
      capturedProject?: ProjectRecord | null
      capturedThreads?: readonly ProjectThreadRef[]
    },
  ): Promise<Set<string>> {
    await this.v3.clearProjectState(slug)
    this.orchestrator.clearProject(slug)
    const stopped = await stopOwnedProjectTerminals({
      slug,
      mode: opts.mode,
      client: this.herdr.client,
      sleepPolicy: this.sleepPolicy,
      capturedProject: opts.capturedProject,
      capturedThreads: opts.capturedThreads,
      includeLabeledFromSnapshot: true,
      onError: (c) => this.reportBackgroundError(c),
    })
    this.rpcAuth.revokeProjectTokens(slug)
    await this.rpcAuth.flush()
    await this.p2pGateway.onProjectP2PDisabled(slug)
    return stopped
  }

  createProject: ProjectStore['createProject'] = async (...a) => {
    this.assertUsable()
    const project = await this.store.createProject(...a)
    this.emit({ type: 'project_created', project })
    return project
  }

  getProject: ProjectStore['getProject'] = (...a) =>
    this.ok(() => this.store.getProject(...a))
  listProjects: ProjectStore['listProjects'] = (...a) =>
    this.ok(() => this.store.listProjects(...a))
  listThreads: ProjectStore['listThreads'] = (...a) =>
    this.ok(() => this.store.listThreads(...a))
  listPendingDecisions = (slug: string) =>
    this.ok(() => this.channelStore.listPendingDecisions(slug))
  unarchiveProject: ProjectStore['unarchiveProject'] = (s) =>
    this.serial(() => this.mutateProject(this.store.unarchiveProject(s)))

  updateProject(slug: string, patch: UpdateProjectInput) {
    const apply = async () => {
      const project = await this.mutateProject(
        this.store.updateProject(slug, patch),
      )
      if (patch.archived === true) {
        const threads = await this.store
          .listThreads(project.slug)
          .catch(() => [])
        await this.cleanupDeactivatedProject(project.slug, {
          mode: 'archive',
          capturedProject: project,
          capturedThreads: threads,
        })
      } else if (patch.p2pEnabled === false) {
        await this.p2pGateway.onProjectP2PDisabled(project.slug)
      }
      return project
    }
    return patch.archived !== undefined
      ? this.sAuth(apply)
      : this.trackAuthMutation(apply)
  }

  archiveProject = (slug: string) =>
    this.sAuth(async () => {
      const project = await this.mutateProject(this.store.archiveProject(slug))
      const threads = await this.store.listThreads(project.slug).catch(() => [])
      await this.cleanupDeactivatedProject(project.slug, {
        mode: 'archive',
        capturedProject: project,
        capturedThreads: threads,
      })
      return project
    })

  deleteProjectDetailed = (
    slug: string,
    opts?: { cleanupWorktrees?: boolean },
  ) =>
    this.sAuth(async () => {
      const capturedProject = await this.store.getProject(slug)
      const capturedThreads = capturedProject
        ? await this.store.listThreads(capturedProject.slug).catch(() => [])
        : []
      if (!(await this.store.deleteProject(slug))) return { deleted: false }
      const stopped = await this.cleanupDeactivatedProject(slug, {
        mode: 'delete',
        capturedProject,
        capturedThreads,
      })
      this.emit({ type: 'project_deleted', slug })
      const cleanup =
        capturedProject && opts?.cleanupWorktrees === true
          ? await this.worktreeGc.cleanupCapturedProjectWorktreesOnDelete(
              capturedProject,
              capturedThreads,
              { preStoppedAddresses: stopped, skipTerminalStop: true },
            )
          : undefined
      return { deleted: true, ...(cleanup ?? {}) }
    })

  deleteProject = async (slug: string, opts?: { cleanupWorktrees?: boolean }) =>
    (await this.deleteProjectDetailed(slug, opts)).deleted

  async launchMain(slug: string, opts?: LaunchMainOptions) {
    const res = await this.sAuth(async () => {
      const launched = await this.launcher.launchMain(slug, opts)
      this.rpcAuth.revokeProjectRoleTokens(slug, 'main', launched.threadId)
      this.emit({ type: 'main_launched', result: launched })
      return launched
    })
    await this.v3.onMainSessionChanged(slug)
    return res
  }

  async handoffMain(slug: string, opts?: HandoffMainOptions) {
    const res = await this.sAuth(async () => {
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
    return res
  }

  launchWorkerThread = (s: string, i: LaunchWorkerThreadInput) =>
    this.sAuth(() => this.orchestrator.spawnThread(s, i))
  spawnThread = (s: string, i: LaunchWorkerThreadInput) =>
    this.launchWorkerThread(s, i)
  proposeThreads: Orch['proposeThreads'] = (...a) =>
    this.ok(() => this.orchestrator.proposeThreads(...a))
  listProposals: Orch['listProposals'] = (...a) =>
    this.ok(() => this.orchestrator.listProposals(...a))
  dismissProposedThread: Orch['dismissProposedThread'] = (...a) =>
    this.ok(() => this.orchestrator.dismissProposedThread(...a))
  startProposedThread: Orch['startProposedThread'] = (...a) =>
    this.sAuth(() => this.orchestrator.startProposedThread(...a))
  startAllProposedThreads: Orch['startAllProposedThreads'] = (...a) =>
    this.sAuth(() => this.orchestrator.startAllProposedThreads(...a))
  resolveThread: Orch['resolveThread'] = (...a) =>
    this.serial(() => this.orchestrator.resolveThread(...a))
  reopenThread: Orch['reopenThread'] = (...a) =>
    this.sAuth(() => this.orchestrator.reopenThread(...a))
  getThreadApproval: Orch['getThreadApproval'] = (...a) =>
    this.ok(() => this.orchestrator.getThreadApproval(...a))
  resolveThreadApproval: Orch['resolveThreadApproval'] = (...a) =>
    this.ok(() => this.orchestrator.resolveThreadApproval(...a))
  cleanupThreadWorktree: Gc['cleanupThreadWorktree'] = (...a) =>
    this.sAuth(() => this.worktreeGc.cleanupThreadWorktree(...a))
  inspectCleanableLandedWorktrees: Gc['inspectCleanableLandedWorktrees'] = (
    ...a
  ) => this.ok(() => this.worktreeGc.inspectCleanableLandedWorktrees(...a))
  cleanupLandedWorktrees: Gc['cleanupLandedWorktrees'] = (...a) =>
    this.ok(() => this.worktreeGc.cleanupLandedWorktrees(...a))
  flushMemoryAndCompact: V3['flushMemoryAndCompact'] = (...a) =>
    this.ok(() => this.v3.flushMemoryAndCompact(...a))
  readActiveWorkProjection = (slug: string) =>
    this.ok(() => readProjectActiveWorkProjection(this.memoryService, slug))
  sweepCleanableWorktrees: Gc['sweepCleanableWorktrees'] = () =>
    this.ok(() => this.worktreeGc.sweepCleanableWorktrees())
  listMessages: V3['listMessages'] = (...a) =>
    this.ok(() => this.v3.listMessages(...a))
  sendChannelMessage: V3['sendChannelMessage'] = (...a) =>
    this.ok(() => this.v3.sendChannelMessage(...a))
  sendThreadMessage: V3['sendThreadMessage'] = (...a) =>
    this.ok(() => this.v3.sendThreadMessage(...a))
  submitDecision: V3['submitDecision'] = (...a) =>
    this.ok(() => this.v3.submitDecision(...a))
  stopTurn: V3['stopTurn'] = (...a) => this.ok(() => this.v3.stopTurn(...a))
  promoteQueuedMessage: V3['promoteQueuedMessage'] = (...a) =>
    this.ok(() => this.v3.promoteQueuedMessage(...a))
  cancelQueuedMessage: V3['cancelQueuedMessage'] = (...a) =>
    this.ok(() => this.v3.cancelQueuedMessage(...a))
  listRewindPoints: V3['listRewindPoints'] = (...a) =>
    this.ok(() => this.v3.listRewindPoints(...a))
  previewRewind: V3['previewRewind'] = (...a) =>
    this.ok(() => this.v3.previewRewind(...a))
  rewindMessage: V3['rewindMessage'] = (...a) =>
    this.ok(() => this.v3.rewindMessage(...a))
  listSubscriptions: V3['listSubscriptions'] = (...a) =>
    this.ok(() => this.v3.listSubscriptions(...a))
  setPresenceView: V3['setPresenceView'] = (...a) =>
    this.ok(() => this.v3.setPresenceView(...a))
  isFocusedViewingChannel = (slug: string) =>
    this.v3.isFocusedViewingChannel(slug)
  dispatchRoutineWake: V3['dispatchRoutineWake'] = (...a) =>
    this.ok(() => this.v3.dispatchRoutineWake(...a))
  handleGitHubWebhook: ProjectRoutinesService['handleGitHubWebhook'] = (...a) =>
    this.ok(() => this.routines.handleGitHubWebhook(...a))
  projectThreadTodo = (src: ProjectTodoSource) => this.todoTracker.project(src)
  getThreadTodoSummary: ProjectTodoTracker['getForThread'] = (...a) =>
    this.ok(() => this.todoTracker.getForThread(...a))
  wakeThread: Sleep['wakeThread'] = (...a) =>
    this.sAuth(() => this.sleepPolicy.wakeThread(...a))
  sleepThread: Sleep['sleepThread'] = (...a) =>
    this.serial(async () => {
      const res = await this.sleepPolicy.sleepThread(...a)
      if (res.slept) await this.rpcAuth.flush()
      return res
    })
  sweepIdleThreads = () =>
    this.ok(async () => {
      const res = await this.sleepPolicy.sweepIdleThreads()
      if (res.slept.length > 0) {
        await this.rpcAuth.flush().catch((c) => this.reportBackgroundError(c))
      }
      return res
    })
  adoptTerminal: ProjectLauncher['adoptTerminal'] = (...a) =>
    this.serial(async () => {
      const result = await this.launcher.adoptTerminal(...a)
      this.emit({ type: 'thread_adopted', result })
      return result
    })
  readThread = (
    slug: string,
    threadId: string,
    opts?: { limit?: number; includeScreen?: boolean; fresh?: boolean },
  ) =>
    this.ok(() =>
      readProjectThreadView({
        store: this.store,
        herdr: this.herdr,
        todoTracker: this.todoTracker,
        slug,
        threadId,
        ...opts,
      }),
    )
  steerThread = (
    slug: string,
    threadId: string,
    input: { text: string; force?: boolean; wakeIfSleeping?: boolean },
  ) =>
    this.ok(() =>
      steerProjectThread({
        store: this.store,
        herdr: this.herdr,
        sleepPolicy: this.sleepPolicy,
        wakeThread: (s, id) => this.wakeThread(s, id),
        reopenThread: (s, id) => this.reopenThread(s, id),
        slug,
        threadId,
        ...input,
      }),
    )
  killThread = (slug: string, threadId: string): Promise<boolean> =>
    this.serial(async () => {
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
  sendP2PMessage: P2P['sendMessage'] = (...a) =>
    this.ok(() => this.p2pGateway.sendMessage(...a))
  replyP2PMessage: P2P['replyMessage'] = (...a) =>
    this.ok(() => this.p2pGateway.replyMessage(...a))
  listPendingP2PApprovals: P2P['listPendingApprovals'] = (...a) =>
    this.ok(() => this.p2pGateway.listPendingApprovals(...a))
  resolveP2PApproval: P2P['resolveApproval'] = (...a) =>
    this.ok(() => this.p2pGateway.resolveApproval(...a))
  listP2PGrants: P2P['listGrants'] = (...a) =>
    this.ok(() => this.p2pGateway.listGrants(...a))
  revokeP2PGrant: P2P['revokeGrant'] = (...a) =>
    this.ok(() => this.p2pGateway.revokeGrant(...a))
}
