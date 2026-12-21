import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { VelaDatabase } from '../db/index.ts'
import { silentLogger, type VelaLogger } from '../shared/logger.ts'
import {
  type ApprovalRecord,
  createApprovalRequest,
  listRuntimePendingApprovals,
  type ResolveApprovalInput,
  resolveRuntimeApproval,
} from './approvals.ts'
import { BackgroundJobManager } from './background-jobs.ts'
import { BlobStore } from './blobs.ts'
import {
  type ChannelStatusTracker,
  createChannelStatusTracker,
  getChannelToolsForSessionInDb,
  ingestWebhookEventInRuntime,
  isChannelAdapterReady,
  isChannelEnabledInDb,
  listChannelStatusesInRuntime,
  listRuntimeOrChannelMessages,
  registerChannelInRuntime,
  setChannelEnabledInDb,
  steerSessionInRuntime,
  submitChannelHostMessageInRuntime,
} from './channel-control.ts'
import { notifyChannelRecoveryComplete } from './channel-state.ts'
import type {
  ChannelAdapter,
  ChannelBinding,
  ChannelChatInfo,
  ChannelHostSubmitInput,
  ChannelHostSubmitResult,
  ChannelStatusInfo,
  ChannelToolSpec,
} from './channels.ts'
import {
  type SubmitRuntimePromptInput,
  submitPromptInRuntime,
} from './control-inbox.ts'
import {
  ChannelBindingStore,
  ProjectStore,
  type SessionRecord,
  SessionStoreControl,
} from './domain.ts'
import {
  type AgentDriver,
  PROCESS_OWNER_PREFIX,
  registerLiveOwner,
  unregisterLiveOwner,
} from './driver.ts'
import { EnvironmentRegistry } from './environments.ts'
import {
  type ChannelRuntimeEventListener,
  type ListEventsOptions,
  RuntimeEventBus,
  type RuntimeEventListener,
  type StreamDeltaListener,
} from './event-bus.ts'
import type { RuntimeEvent, StreamDeltaEvent } from './events.ts'
import { type InboxEventRecord, listDeferredWakeSessionIds } from './inbox.ts'
import type {
  LiveTurnPatchListener,
  LiveTurnState,
} from './live-turn-projector.ts'
import { registerMainResetHost, restartSessionInRuntime } from './main-reset.ts'
import { OutboxDispatcher } from './outbox.ts'
import { isSessionInChannels, scheduleRuntimeWakeTimer } from './recovery.ts'
import type { ActiveWorker, VelaRuntimeEngineOptions } from './runtime-types.ts'
import { type ControlShortcut, executeRuntimeShortcut } from './shortcuts.ts'
import { SubscriptionManager } from './subscriptions.ts'
import { TimerScheduler } from './timers.ts'
import { TurnAdmission } from './turn-admission.ts'
import { executeRuntimeClaimedTurn } from './turn-runner.ts'
import {
  canWakeSessionInDb,
  claimNextTurnInDb,
  disposeRuntimeResources,
  recoverRuntimeState,
  stopSessionInRuntime,
} from './worker.ts'
import { WorktreeManager } from './worktrees/manager.ts'

export type { VelaRuntimeEngineOptions }

export class VelaRuntimeEngine {
  readonly db: VelaDatabase
  readonly agentDir: string
  readonly blobs: BlobStore
  readonly environments: EnvironmentRegistry
  readonly worktrees: WorktreeManager
  readonly projects: ProjectStore
  readonly sessions: SessionStoreControl
  readonly bindings: ChannelBindingStore
  readonly eventBus: RuntimeEventBus
  readonly outbox: OutboxDispatcher
  readonly timers: TimerScheduler
  readonly subscriptions: SubscriptionManager
  readonly backgroundJobs: BackgroundJobManager

  private readonly logger: VelaLogger
  private readonly ignoredChannels: ReadonlySet<string>
  private readonly drivers = new Map<string, AgentDriver>()
  private readonly channels = new Map<string, ChannelAdapter>()
  private readonly channelStatuses: ChannelStatusTracker
  private readonly activeWorkers = new Map<string, ActiveWorker>()
  readonly admission = new TurnAdmission(
    (id) => this.sessions.get(id)?.location?.environment ?? 'local',
    (id) => {
      if (!this.disposed && this.db.open && this.canWakeSessionNow(id))
        this.scheduleSession(id)
    },
    () => this.syncWakeTimer(),
  )
  private readonly inFlightDeliveries = new Set<string>()
  private readonly activeOwners = new Set<string>()
  private transientBlobDir?: string
  private nextWakeTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false

  constructor(private readonly options: VelaRuntimeEngineOptions) {
    this.db = options.db
    this.agentDir = resolve(options.agentDir)
    this.logger = options.logger ?? silentLogger
    this.ignoredChannels = new Set(options.ignoredChannels ?? [])
    if (options.db.path === ':memory:') {
      this.blobs = new BlobStore(this.db, () => this.transientBlobsRoot())
    } else {
      this.blobs = new BlobStore(this.db, join(this.agentDir, 'blobs'))
    }
    this.environments =
      options.environments ??
      new EnvironmentRegistry({ dataDir: this.agentDir })
    this.environments.setSkillAgentDir(this.agentDir)
    this.worktrees = new WorktreeManager(this.db, undefined, {
      settings: options.ownerWorktreeSettings,
      trustScope: this.environments.dataDir,
    })
    const storeArgs = [
      this.db,
      () => this.syncWakeTimer(),
      options.resolveDriver,
    ] as const
    this.projects = new ProjectStore(...storeArgs)
    this.sessions = new SessionStoreControl(...storeArgs)
    this.bindings = new ChannelBindingStore(this.db)
    this.eventBus = new RuntimeEventBus(this.db)
    this.channelStatuses = createChannelStatusTracker(this.eventBus)
    this.outbox = new OutboxDispatcher(
      this.db,
      (name) =>
        this.isChannelEnabled(name) ? this.readyChannel(name) : undefined,
      () => this.syncWakeTimer(),
      (sessionId) => this.scheduleSession(sessionId),
      (info) =>
        this.eventBus.emitChannelEvent({
          type: 'channel_history_changed',
          channel: info.channel,
          chatId: info.externalChatId,
          ...(info.threadId ? { sessionId: info.sessionId } : {}),
        }),
      this.logger,
    )
    this.timers = new TimerScheduler(
      this.db,
      (sessionId) => this.scheduleSession(sessionId),
      () => this.syncWakeTimer(),
      this.sessions,
    )
    this.subscriptions = new SubscriptionManager(this.db, (sessionId) =>
      this.scheduleSession(sessionId),
    )
    this.backgroundJobs = new BackgroundJobManager(this.db, (sessionId) =>
      this.scheduleSession(sessionId),
    )
    for (const driver of options.drivers ?? []) this.registerDriver(driver)
    registerMainResetHost(this, this.activeOwners, (sid) =>
      this.options.onRestartSession?.(sid),
    )
  }

  registerDriver(driver: AgentDriver): void {
    this.drivers.set(driver.name, driver)
  }

  registeredDrivers() {
    return this.drivers.values()
  }

  getDriver(name: string): AgentDriver | undefined {
    return this.drivers.get(name)
  }

  async registerChannel(adapter: ChannelAdapter): Promise<void> {
    if (this.disposed) throw new Error('Runtime has been disposed')
    await registerChannelInRuntime(
      this.channels,
      {
        db: this.db,
        blobs: this.blobs,
        projects: this.projects,
        sessions: this.sessions,
        bindings: this.bindings,
        eventBus: this.eventBus,
        inFlightDeliveries: this.inFlightDeliveries,
        createChild: this.options.createChild,
        adapter,
        resolveApproval: (input) => this.resolveApproval(input),
        executeShortcut: (s) => this.executeShortcut(s),
        scheduleSession: (sid) => this.scheduleSession(sid),
        isRestartingSession: (sid) => this.admission.isRestarting(sid),
        stopSession: (sid, r, expectedRunId) =>
          this.stopSession(sid, r, { expectedRunId }),
        steerSession: async (sid, t) => {
          await this.steerSession(sid, t)
        },
        trySteerSession: (sid, t, images) =>
          this.steerSession(sid, t, images, true),
        trySteerInboxEvent: this.options.trySteerInboxEvent,
      },
      this.channelStatuses,
    )
    void this.wakeDeferredAndFlushOutbox()
  }

  async unregisterChannel(name: string): Promise<void> {
    const existing = this.channels.get(name)
    if (!existing) return
    this.channels.delete(name)
    try {
      await existing.stop()
    } finally {
      this.channelStatuses.markStopped(name)
      this.syncWakeTimer()
    }
    await this.outbox.drainChannel(name).catch(() => {})
  }

  private readyChannel(name: string): ChannelAdapter | undefined {
    const adapter = this.channels.get(name)
    return isChannelAdapterReady(adapter) ? adapter : undefined
  }

  channelAdapter(name: string): ChannelAdapter | undefined {
    return this.readyChannel(name)
  }

  listSessionMessages(
    input: Parameters<typeof listRuntimeOrChannelMessages>[4],
  ) {
    return listRuntimeOrChannelMessages(
      this.db,
      this.sessions,
      this.bindings,
      this.channels,
      input,
    )
  }

  listChannelStatuses(
    knownNames?: readonly string[],
    lastErrors?: ReadonlyMap<string, string>,
  ): ChannelStatusInfo[] {
    return listChannelStatusesInRuntime(
      this.db,
      this.channels,
      knownNames,
      lastErrors,
    )
  }

  isChannelEnabled = (name: string): boolean =>
    isChannelEnabledInDb(this.db, name)
  setChannelEnabled = (name: string, enabled: boolean): void => {
    setChannelEnabledInDb(this.db, name, enabled)
    if (enabled && !this.disposed) {
      void this.wakeDeferredAndFlushOutbox()
    }
  }
  listChannelChats(channel: string): Promise<ChannelChatInfo[]> {
    if (!this.isChannelEnabled(channel)) return Promise.resolve([])
    return this.readyChannel(channel)?.listChats?.() ?? Promise.resolve([])
  }

  submitChannelHostMessage(
    channel: string,
    input: ChannelHostSubmitInput,
  ): Promise<ChannelHostSubmitResult> {
    return submitChannelHostMessageInRuntime(
      this.db,
      this.channels,
      channel,
      input,
    )
  }

  getChannelToolsForSession(
    sessionId: string,
    runId?: string,
  ):
    | { binding: ChannelBinding; tools: readonly ChannelToolSpec[] }
    | undefined {
    return getChannelToolsForSessionInDb(
      this.db,
      this.sessions,
      this.bindings,
      this.channels,
      sessionId,
      runId,
    )
  }

  ingestWebhookEvent(
    event: import('./webhooks/github-events.ts').RuntimeWebhookEvent,
    defaultTarget?: { channel: string; chatId: string },
  ) {
    return ingestWebhookEventInRuntime({
      db: this.db,
      projects: this.projects,
      sessions: this.sessions,
      bindings: this.bindings,
      subscriptions: this.subscriptions,
      channels: this.channels,
      scheduleSession: (sid) => this.scheduleSession(sid),
      logger: this.logger,
      event,
      defaultTarget,
    })
  }

  /** Submits a user prompt (or queued steering/handoff/note) into `inbox_events` and wakes the worker. */
  submitPrompt(input: SubmitRuntimePromptInput): {
    event: InboxEventRecord
    inserted: boolean
  } {
    this.admission.assertNotBranching(input.sessionId)
    return submitPromptInRuntime({
      disposed: this.disposed,
      db: this.db,
      sessions: this.sessions,
      eventBus: this.eventBus,
      scheduleSession: (sid) => this.scheduleSession(sid),
      isRestartingSession: (sid) => this.admission.isRestarting(sid),
      input,
    })
  }

  steerSession(
    sessionId: string,
    text: string,
    images?: import('./steer-input.ts').SteeringImage[],
    noQueueFallback = false,
    clientMessageId?: string,
  ): Promise<boolean> {
    return steerSessionInRuntime({
      disposed: this.disposed,
      db: this.db,
      sessions: this.sessions,
      blobs: this.blobs,
      drivers: this.drivers,
      activeWorkers: this.activeWorkers,
      isStoppingSession: (sid) => this.admission.isStopping(sid),
      isRestartingSession: (sid) => this.admission.isRestarting(sid),
      submitPrompt: (input) => this.submitPrompt(input),
      sessionId,
      text,
      images,
      clientMessageId,
      noQueueFallback,
    })
  }

  requestApproval(input: {
    sessionId: string
    runId: string
    toolCallRowId?: string | null
    toolCallId?: string | null
    toolName: string
    summary: string
    input?: unknown
  }): ApprovalRecord {
    const session = this.sessions.get(input.sessionId)
    if (!session) throw new Error(`Session ${input.sessionId} not found`)
    return createApprovalRequest(this.db, this.eventBus, {
      ...input,
      projectId: session.projectId,
    })
  }

  listPendingApprovals(sessionId?: string): ApprovalRecord[] {
    return listRuntimePendingApprovals(this.db, sessionId)
  }

  resolveApproval(input: ResolveApprovalInput): {
    approval: ApprovalRecord
    shouldWake: boolean
  } {
    const result = resolveRuntimeApproval(this.db, this.eventBus, input)
    if (result.shouldWake && !this.disposed)
      this.scheduleSession(result.approval.sessionId)
    this.syncWakeTimer()
    return result
  }

  async stopSession(
    sessionId: string,
    reason = 'Stopped by user',
    options?: { expectedRunId?: string },
    preserveBackgroundJobs = false,
  ): Promise<boolean> {
    this.admission.enterStop(sessionId)
    try {
      return await stopSessionInRuntime({
        db: this.db,
        sessions: this.sessions,
        drivers: this.drivers,
        eventBus: this.eventBus,
        backgroundJobs: this.backgroundJobs,
        activeWorkers: this.activeWorkers,
        activeOwners: this.activeOwners,
        isDisposed: () => this.disposed,
        sessionId,
        reason,
        expectedRunId: options?.expectedRunId,
        preserveBackgroundJobs,
      })
    } finally {
      this.admission.leaveStop(sessionId)
    }
  }

  restartSession(sessionId: string): Promise<SessionRecord> {
    return restartSessionInRuntime(
      this,
      this.activeOwners,
      this.options.onRestartSession,
      sessionId,
    )
  }

  async executeShortcut(input: {
    command: ControlShortcut
    sessionId: string
    projectId?: string | null
    channel?: string
  }): Promise<{ text: string; stopped?: boolean }> {
    return executeRuntimeShortcut(
      {
        projects: this.projects,
        sessions: this.sessions,
        bindings: this.bindings,
        channels: this.channels,
        timers: this.timers,
        stopSession: (sid) => this.stopSession(sid),
        restartSession: async (sid) => {
          await this.restartSession(sid)
        },
      },
      input,
    )
  }

  listEvents(options: ListEventsOptions = {}): RuntimeEvent[] {
    return this.eventBus.list(options)
  }

  bufferedDeltas(sessionId: string, afterSeq?: number): StreamDeltaEvent[] {
    return this.eventBus.bufferedDeltas(sessionId, afterSeq)
  }
  getLiveState(sessionId: string): LiveTurnState {
    return this.eventBus.getLiveState(sessionId)
  }
  subscribeLiveState(listener: LiveTurnPatchListener): () => void {
    return this.eventBus.subscribeLiveState(listener)
  }

  isSessionBusy(sessionId: string): boolean {
    return (
      this.activeWorkers.has(sessionId) || this.admission.isStopping(sessionId)
    )
  }

  subscribeEvents(listener: RuntimeEventListener): () => void {
    return this.eventBus.subscribeEvents(listener)
  }

  subscribeDeltas(listener: StreamDeltaListener): () => void {
    return this.eventBus.subscribeDeltas(listener)
  }

  subscribeChannelEvents(listener: ChannelRuntimeEventListener): () => void {
    return this.eventBus.subscribeChannelEvents(listener)
  }

  /** Single-DB deterministic crash recovery run on startup. */
  async recover(nowMs = Date.now()): Promise<{
    interruptedJobs: string[]
    recoveredRuns: string[]
    requeuedInboxRuns: string[]
    wokenSessions: string[]
  }> {
    if (this.disposed) throw new Error('Runtime has been disposed')
    const {
      interruptedJobs,
      recoveredRuns,
      requeuedInboxRuns,
      sessionsToWake,
    } = recoverRuntimeState({
      db: this.db,
      backgroundJobs: this.backgroundJobs,
      outbox: this.outbox,
      timers: this.timers,
      activeOwners: this.activeOwners,
      nowMs,
      ignoredChannels: this.ignoredChannels,
    })
    for (const sessionId of sessionsToWake) {
      this.scheduleSession(sessionId)
    }
    await this.outbox.flushOnce(nowMs)
    notifyChannelRecoveryComplete(this.db)
    this.syncWakeTimer()
    return {
      interruptedJobs,
      recoveredRuns,
      requeuedInboxRuns,
      wokenSessions: [...sessionsToWake],
    }
  }

  scheduleSession(sessionId: string): void {
    if (
      this.disposed ||
      this.admission.deferWake(sessionId) ||
      this.activeWorkers.has(sessionId) ||
      this.admission.isStopping(sessionId) ||
      (this.ignoredChannels.size > 0 &&
        isSessionInChannels(this.db, sessionId, this.ignoredChannels))
    ) {
      return
    }
    this.syncWakeTimer()
    const controller = new AbortController()
    const worker: ActiveWorker = {
      runId: '',
      ownerToken: '',
      controller,
      promise: Promise.resolve(),
    }
    this.activeWorkers.set(sessionId, worker)
    worker.promise = this.runSessionLoop(sessionId, worker)
      .catch((error) => {
        this.logger.error(
          `[runtime] session loop error for ${sessionId}: ${error}`,
        )
      })
      .finally(() => {
        if (this.activeWorkers.get(sessionId) === worker) {
          this.activeWorkers.delete(sessionId)
        }
        if (
          !this.disposed &&
          !worker.controller.signal.aborted &&
          !this.admission.isStopping(sessionId) &&
          this.canWakeSessionNow(sessionId, worker.suppressedInterruptedIds)
        ) {
          this.scheduleSession(sessionId)
        }
      })
  }

  private canWakeSessionNow(
    sessionId: string,
    excludeInboxIds?: ReadonlySet<string>,
  ): boolean {
    if (
      this.ignoredChannels.size > 0 &&
      isSessionInChannels(this.db, sessionId, this.ignoredChannels)
    ) {
      return false
    }
    return canWakeSessionInDb(
      this.db,
      this.sessions,
      sessionId,
      excludeInboxIds,
    )
  }

  private syncWakeTimer(): void {
    if (this.nextWakeTimer) {
      clearTimeout(this.nextWakeTimer)
      this.nextWakeTimer = undefined
    }
    if (this.disposed || !this.db.open || this.admission.updating) return
    const registeredChannels = [...this.channels.keys()].filter(
      (name) =>
        this.readyChannel(name) !== undefined &&
        this.isChannelEnabled(name) &&
        !this.ignoredChannels.has(name),
    )
    this.nextWakeTimer = scheduleRuntimeWakeTimer({
      db: this.db,
      timers: this.timers,
      outbox: this.outbox,
      registeredChannels,
      ignoredChannels: this.ignoredChannels,
      hasChannels: registeredChannels.length > 0,
      onFire: () => {
        this.nextWakeTimer = undefined
        return !this.disposed && this.db.open
      },
      onSync: () => this.syncWakeTimer(),
      onFlushError: (error) =>
        this.logger.error(`[runtime] outbox flush failed: ${error}`),
    })
  }

  async waitForIdle(sessionId?: string): Promise<void> {
    const workers = this.activeWorkers
    if (sessionId) {
      while (workers.has(sessionId)) await workers.get(sessionId)?.promise
      return
    }
    do {
      while (workers.size)
        await Promise.allSettled([...workers.values()].map((w) => w.promise))
      for (const driver of this.drivers.values())
        if (driver.waitForBackground) await driver.waitForBackground()
    } while (workers.size)
  }

  updateBusy() {
    if (this.disposed) throw Error('Runtime is closing')
    if (this.activeWorkers.size || this.activeOwners.size)
      return 'active or starting turn'
    if (this.inFlightDeliveries.size || this.outbox.busy)
      return 'channel delivery'
    if (this.admission.busy) return 'session change in progress'
  }

  private transientBlobsRoot(): string {
    this.transientBlobDir ??= mkdtempSync(join(tmpdir(), 'vela-blobs-'))
    return join(this.transientBlobDir, 'blobs')
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.nextWakeTimer) {
      clearTimeout(this.nextWakeTimer)
      this.nextWakeTimer = undefined
    }
    const channels = [...this.channels.entries()]
    this.channels.clear()
    for (const worker of this.activeWorkers.values()) {
      worker.controller.abort(
        new DOMException('Runtime disposed', 'AbortError'),
      )
    }
    try {
      this.eventBus.dispose()
      await disposeRuntimeResources({
        channels,
        workerPromises: [...this.activeWorkers.values()].map((w) => w.promise),
        drainOutbox: () => this.outbox.drain(),
        drivers: this.drivers.values(),
        disposeEnvironments: () => this.environments.dispose(),
        logError: (msg) => this.logger.error(msg),
      })
    } finally {
      if (this.transientBlobDir) {
        rmSync(this.transientBlobDir, { recursive: true, force: true })
      }
    }
  }

  private flushOutboxBestEffort(): Promise<void> {
    return this.outbox
      .flushOnce()
      .catch((error) =>
        this.logger.error(`[runtime] outbox flush failed: ${error}`),
      )
      .then(() => {})
  }

  private wakeDeferredAndFlushOutbox(): Promise<void> {
    return this.flushOutboxBestEffort().finally(() => {
      for (const sid of listDeferredWakeSessionIds(this.db)) {
        this.scheduleSession(sid)
      }
      this.syncWakeTimer()
    })
  }

  private async runSessionLoop(
    sessionId: string,
    worker: ActiveWorker,
  ): Promise<void> {
    while (!this.disposed && !worker.controller.signal.aborted) {
      if (this.admission.deferWake(sessionId)) break
      if (this.sessions.get(sessionId)?.archived)
        await this.options.ensureWorktreeWake?.(sessionId)
      if (
        worker.controller.signal.aborted ||
        this.admission.isStopping(sessionId)
      )
        break
      const preOwnerToken = `${PROCESS_OWNER_PREFIX}:${process.pid}:${randomUUID()}`
      let stopWaitResolve: (() => void) | undefined
      const stoppedDone = new Promise<void>((resolve) => {
        stopWaitResolve = resolve
      })
      this.activeOwners.add(preOwnerToken)
      registerLiveOwner(preOwnerToken, {
        abort: async (abortReason) => {
          worker.controller.abort(new DOMException(abortReason, 'AbortError'))
          const session = this.sessions.get(sessionId)
          const driver = session ? this.drivers.get(session.driver) : undefined
          await driver?.abort?.(sessionId)
          await stoppedDone
        },
      })

      let claimed: ReturnType<typeof claimNextTurnInDb>
      try {
        claimed = claimNextTurnInDb({
          db: this.db,
          sessions: this.sessions,
          eventBus: this.eventBus,
          activeOwners: this.activeOwners,
          sessionId,
          ownerToken: preOwnerToken,
        })
      } catch (error) {
        unregisterLiveOwner(preOwnerToken)
        this.activeOwners.delete(preOwnerToken)
        stopWaitResolve?.()
        throw error
      }
      if (!claimed) {
        unregisterLiveOwner(preOwnerToken)
        this.activeOwners.delete(preOwnerToken)
        stopWaitResolve?.()
        break
      }

      worker.runId = claimed.runId
      worker.ownerToken = claimed.ownerToken

      let outcome: { lostOwnership: boolean; status?: string } | undefined
      try {
        outcome = await executeRuntimeClaimedTurn({
          db: this.db,
          eventBus: this.eventBus,
          driver: this.drivers.get(claimed.session.driver),
          claimed,
          abortController: worker.controller,
          isDisposed: () => this.disposed,
          wakeSession: (sid) => this.scheduleSession(sid),
          flushOutbox: () => {
            if (this.channels.size > 0) void this.flushOutboxBestEffort()
          },
          getChannelAdapter: (name) => this.readyChannel(name),
          isChannelEnabled: (name) => this.isChannelEnabled(name),
          logger: this.logger,
        })
      } finally {
        unregisterLiveOwner(claimed.ownerToken)
        this.activeOwners.delete(claimed.ownerToken)
        const parked =
          outcome &&
          !outcome.lostOwnership &&
          this.db.open &&
          this.sessions.get(sessionId)?.state === 'waiting_human'
        if (!parked) this.eventBus.clearDeltas(sessionId)
        stopWaitResolve?.()
      }
      if (outcome.lostOwnership) break
      if (outcome.status === 'interrupted') {
        worker.suppressedInterruptedIds = new Set(
          claimed.inputs.map((item) => item.id),
        )
        break
      }

      if (this.channels.size > 0) await this.flushOutboxBestEffort()
      this.syncWakeTimer()
      if (
        outcome.status === 'waiting_human' ||
        this.sessions.get(sessionId)?.state === 'waiting_human'
      )
        break
    }
  }
}
