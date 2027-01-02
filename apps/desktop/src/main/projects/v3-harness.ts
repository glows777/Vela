/**
 * Projects v3 Single-Core Harness Coordinator (`ProjectV3Harness`):
 *
 * Composes `ProjectChannelStore`, `ProjectPresenceTracker`, `ProjectEventWatcher`,
 * `ProjectWakeScheduler`, `BlockedWakeRecoveryManager`, and loopback
 * `ProjectMcpServer` around a shared typed `ProjectContext`.
 */

import type {
  HerdrRewindMode,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import type {
  ProjectDecisionSelection,
  ProjectMessage,
  ProjectPresenceView,
  ProjectRecord,
  ProjectRoutine,
  ProjectRoutineRunRecord,
  ProjectThreadProposal,
  ProjectThreadProposalItem,
} from '../../shared/projects.ts'
import { BlockedWakeRecoveryManager } from './blocked-wake-recovery.ts'
import {
  ProjectChannelStore,
  type ReadProjectMessagesOptions,
} from './channel-store.ts'
import {
  ProjectEventWatcher,
  type ProjectWatcherEvent,
} from './event-watcher.ts'
import type {
  LaunchWorkerThreadResult,
  ProjectMcpSessionProvider,
} from './launcher.ts'
import type { ProjectLibraryService } from './library-service.ts'
import { flushProjectMemoryAndCompact } from './maintenance.ts'
import type {
  ProjectMcpRuntimePorts,
  ProjectMcpServerHandle,
} from './mcp-server.ts'
import type { ProjectMemoryService } from './memory-service.ts'
import {
  appendProposalAnchorMessage,
  buildProjectChannelNotification,
  formatWatcherEventSummary,
  projectHostProjectMessages,
  toProjectSubscriptionSummary,
  toQuotedSnapshot,
  wrapProjectMessageEmitter,
} from './message-projection.ts'
import type { ProjectOrchestrator } from './orchestrator.ts'
import {
  createSerializedP2PWakeDeliverer,
  type P2PWakeDeliveryFn,
} from './p2p-delivery.ts'
import type { ProjectP2PGateway } from './p2p-gateway.ts'
import { ProjectPresenceTracker } from './presence.ts'
import {
  createProjectContextHelpers,
  type ProjectContext,
  type ProjectHarnessCallbacks,
  type ProjectRuntimeEvent,
  type ProjectRuntimeHerdrHost,
  type ProjectV3HarnessOptions,
  toProjectWakeTarget,
} from './project-context.ts'
import type { ReconcileWakeEvent } from './reconciler.ts'
import type { ProjectRpcAuthService } from './rpc-auth.ts'
import {
  disposeProjectSessionBundle,
  projectSessionIdFor,
} from './session-bundle.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'
import {
  createV3WakeWatchdogHooks,
  recordStalledThreadFailure,
} from './turn-status.ts'
import {
  buildV3McpRuntimePorts,
  ProjectRoutineWakeCoordinator,
  startPersistedProjectMcpServer,
} from './v3-mcp-bridge.ts'
import {
  executeProjectRewind,
  listProjectRewindPoints,
  previewProjectRewind,
} from './v3-rewind.ts'
import {
  cancelQueuedProjectMessage,
  type HumanProjectMessageOptions,
  type ProjectTurnContext,
  promoteQueuedProjectMessage,
  sendOrSteerHumanProjectMessage,
  stopProjectTurn,
  submitProjectDecision,
} from './v3-turn-control.ts'
import {
  deliverProjectWakePacket,
  forwardRemoteReconcileWakes,
  observeV3LifecycleEvent,
  observeV3Snapshot,
  type PrevTerminalStateEntry,
  syncV3FromLifecycle,
  type V3WakeDeliveryState,
} from './v3-wake-delivery.ts'
import {
  ProjectWakeScheduler,
  type UnrecoverableTurnFailure,
} from './wake-scheduler.ts'

export type ProjectV3HarnessDeps = ProjectHarnessCallbacks & {
  store: ProjectStore
  memoryService: ProjectMemoryService
  libraryService?: ProjectLibraryService
  getP2PGateway?: () => ProjectP2PGateway | undefined
  rpcAuth: ProjectRpcAuthService
  herdr: ProjectRuntimeHerdrHost
  sleepPolicy: ProjectSleepPolicy
  getOrchestrator: () => ProjectOrchestrator
  mintAndFlushToken: (ctx: {
    project: { id: string; slug: string }
    threadId: string
    role: 'main' | 'thread'
  }) => Promise<string>
  getRemoteApiBaseUrl: () => string | null
  isDisposed: () => boolean
  emit: (event: ProjectRuntimeEvent) => void
  reportBackgroundError: (cause: unknown) => void
  idGenerator: () => string
  now: () => number
  v3Options?: ProjectV3HarnessOptions
}

export class ProjectV3Harness {
  readonly channelStore: ProjectChannelStore
  readonly presence: ProjectPresenceTracker
  readonly eventWatcher: ProjectEventWatcher
  readonly wakeScheduler: ProjectWakeScheduler
  readonly blockedWakeRecovery: BlockedWakeRecoveryManager
  readonly context: ProjectContext
  readonly mcpSessionProvider: ProjectMcpSessionProvider
  readonly deliverP2PToMain: P2PWakeDeliveryFn

  private readonly turnContext: ProjectTurnContext
  private readonly deliveryState: V3WakeDeliveryState
  private readonly routineCoordinator: ProjectRoutineWakeCoordinator
  private readonly activeChannelViews = new Set<string>()
  private readonly autoLaunchingMainSlugs = new Set<string>()
  private readonly stalledThreads = new Map<
    string,
    { terminalAddress: string; turn: number }
  >()
  private readonly prevTermStateByAddr = new Map<
    string,
    PrevTerminalStateEntry
  >()
  private readonly seenLifecycleAddresses = new Set<string>()
  private mcpServer: ProjectMcpServerHandle | null = null
  private mcpPorts: ProjectMcpRuntimePorts | null = null
  private unsubscribeLifecycle: (() => void) | null = null
  private sawLifecycleReconcile = false

  constructor(deps: ProjectV3HarnessDeps) {
    const emit = wrapProjectMessageEmitter(deps.emit)
    const v3 = deps.v3Options

    this.channelStore = new ProjectChannelStore({
      store: deps.store,
      idGenerator: deps.idGenerator,
      now: deps.now,
    })

    this.presence = new ProjectPresenceTracker({
      channelStore: this.channelStore,
      clientPresence: deps.herdr.clientPresence ?? null,
      isWindowFocused: () =>
        deps.herdr.isMainWindowFocused
          ? deps.herdr.isMainWindowFocused()
          : true,
      resolveProjectBindings: async (slug) => {
        const [project, threads] = await Promise.all([
          deps.store.getProject(slug).catch(() => null),
          deps.store.listThreads(slug).catch(() => []),
        ])
        return project
          ? {
              mainTerminalAddress: project.mainTerminalAddress,
              threads: threads.map((t) => ({
                id: t.id,
                terminalAddress: t.terminalAddress,
              })),
            }
          : null
      },
      ...v3?.presence,
      now: deps.now,
    })

    this.eventWatcher = new ProjectEventWatcher({
      root: deps.store.root,
      ...v3?.eventWatcher,
      now: deps.now,
      onEvent: (ev) => this.handleWatcherEvent(ev),
      onChanged: (slug, subs) => {
        if (!deps.isDisposed()) {
          emit({
            type: 'project_subscriptions_changed',
            projectSlug: slug,
            subscriptions: subs.map(toProjectSubscriptionSummary),
          })
        }
      },
      onError: (err) => deps.reportBackgroundError(err),
    })

    this.wakeScheduler = new ProjectWakeScheduler({
      presenceTracker: this.presence,
      deliverWake: (packet) =>
        deliverProjectWakePacket(this.context, this.deliveryState, packet),
      onUnrecoverableTurnFailure: (f) => this.handleUnrecoverableTurnFailure(f),
      ...createV3WakeWatchdogHooks({
        agentDir: deps.store.root.agentDir,
        getSnapshot: () => deps.herdr.client.getSnapshot(),
        terminalLifecycle: deps.herdr.terminalLifecycle,
        now: deps.now,
      }),
      onTurnStatus: (status) => {
        if (!deps.isDisposed()) {
          emit({
            type: 'project_turn_state_changed',
            projectSlug: status.projectSlug,
            target: status.target,
            status,
          })
        }
      },
      onQueueChanged: (projectSlug, target, queue) => {
        if (!deps.isDisposed()) {
          emit({
            type: 'project_queue_changed',
            projectSlug,
            target: target.role === 'coordinator' ? 'channel' : target.threadId,
            queue,
          })
        }
      },
      onError: (err) => deps.reportBackgroundError(err),
      ...v3?.wakeScheduler,
      idGenerator: deps.idGenerator,
      now: deps.now,
    })

    this.context = {
      ...deps,
      emit,
      channelStore: this.channelStore,
      presence: this.presence,
      eventWatcher: this.eventWatcher,
      wakeScheduler: this.wakeScheduler,
      ...createProjectContextHelpers({
        store: deps.store,
        herdr: deps.herdr,
        sleepPolicy: deps.sleepPolicy,
        channelStore: this.channelStore,
        emit,
      }),
    }

    this.blockedWakeRecovery = new BlockedWakeRecoveryManager(this.context)
    this.routineCoordinator = new ProjectRoutineWakeCoordinator({
      wakeScheduler: this.wakeScheduler,
      idGenerator: deps.idGenerator,
      now: deps.now,
    })
    this.turnContext = {
      ...this.context,
      blockedWakeRecovery: this.blockedWakeRecovery,
      routineCoordinator: this.routineCoordinator,
    }
    this.deliveryState = {
      blockedWakeRecovery: this.blockedWakeRecovery,
      autoLaunchingMainSlugs: this.autoLaunchingMainSlugs,
      stalledThreads: this.stalledThreads,
      prevTermStateByAddr: this.prevTermStateByAddr,
      seenLifecycleAddresses: this.seenLifecycleAddresses,
    }
    this.deliverP2PToMain = createSerializedP2PWakeDeliverer({
      store: deps.store,
      client: deps.herdr.client,
      terminalLifecycle: deps.herdr.terminalLifecycle,
      wakeScheduler: this.wakeScheduler,
      isTerminalSleeping: (addr) => this.context.isTerminalSleeping(addr),
      onDelivered: (slug) =>
        this.blockedWakeRecovery.cancelTarget(slug, { role: 'coordinator' }),
      now: deps.now,
    })

    this.mcpSessionProvider = async (ctx) => {
      let url: string | null
      if (ctx.machine !== null) {
        const base = deps.getRemoteApiBaseUrl()?.trim().replace(/\/+$/, '')
        if (!base) {
          throw new Error(
            `Cannot launch remote SSH project session on "${ctx.machine}" without a reachable Host Bridge URL. Enable Settings → Devices & Mobile → Tailscale HTTPS (or run the headless Host Bridge on a non-loopback Tailnet address) so the remote agent can connect to /v1/projects/mcp.`,
          )
        }
        url = `${base}/v1/projects/mcp`
      } else {
        url = this.mcpServer?.url ?? null
      }
      if (!url) return null
      const token = await deps.mintAndFlushToken({
        project: ctx.project,
        threadId: ctx.threadId,
        role: ctx.role,
      })
      return {
        url,
        token,
        sessionId: projectSessionIdFor(ctx.project.slug, ctx.threadId),
      }
    }
  }

  getMcpServerUrl(): string | null {
    return this.mcpServer?.url ?? null
  }

  getMcpPorts(): ProjectMcpRuntimePorts {
    this.mcpPorts ??= buildV3McpRuntimePorts(this.context, {
      deliverInitialThreadRelay: (input) =>
        this.deliverInitialThreadRelay(input),
      onMessagePostedHook: (claims, message) => {
        this.blockedWakeRecovery.cancelForMcpMessage(claims)
        this.routineCoordinator.observeMessagePosted(claims, message)
      },
      onTurnClosedHook: (event) => {
        this.blockedWakeRecovery.cancelForMcpTurnClose(event)
        this.routineCoordinator.observeTurnClosed(event)
      },
    })
    return this.mcpPorts
  }

  async start(): Promise<void> {
    if (this.context.isDisposed()) return
    let startedHere: ProjectMcpServerHandle | null = null
    if (
      this.context.v3Options?.mcpServer?.enabled !== false &&
      !this.mcpServer
    ) {
      const srv = await startPersistedProjectMcpServer({
        agentDir: this.context.store.root.agentDir,
        rpcAuth: this.context.rpcAuth,
        ports: this.getMcpPorts(),
        explicitPort: this.context.v3Options?.mcpServer?.port,
        onError: this.context.reportBackgroundError,
      })
      if (this.context.isDisposed() || this.mcpServer) {
        await srv.close().catch(() => {})
        return
      }
      this.mcpServer = srv
      startedHere = srv
    }
    try {
      await this.eventWatcher.start()
    } catch (error) {
      if (startedHere && this.mcpServer === startedHere) {
        this.mcpServer = null
        await startedHere.close().catch(() => {})
      }
      throw error
    }
    if (
      this.context.isDisposed() &&
      startedHere &&
      this.mcpServer === startedHere
    ) {
      this.mcpServer = null
      await startedHere.close().catch(() => {})
      return
    }
    const lifecycle = this.context.herdr.terminalLifecycle
    if (
      lifecycle &&
      typeof lifecycle.subscribe === 'function' &&
      !this.unsubscribeLifecycle
    ) {
      this.unsubscribeLifecycle = lifecycle.subscribe((event) => {
        if (event.type === 'snapshot_reconciled') {
          this.sawLifecycleReconcile = true
        }
        observeV3LifecycleEvent(
          this.context,
          this.deliveryState,
          event,
          lifecycle,
        )
      }, 'broadcast')
    }
  }

  async onMainSessionChanged(slug: string): Promise<void> {
    if (this.context.isDisposed() || this.autoLaunchingMainSlugs.has(slug)) {
      return
    }
    this.blockedWakeRecovery.cancelTarget(slug, { role: 'coordinator' })
    this.routineCoordinator.cancelTargetWaiters(
      slug,
      { role: 'coordinator' },
      'Main Coordinator session changed before routine concluded.',
    )
    await this.wakeScheduler.resetSession(
      slug,
      { role: 'coordinator' },
      { drainPending: true },
    )
  }

  syncFromLifecycle(
    lifecycle: NonNullable<ProjectRuntimeHerdrHost['terminalLifecycle']>,
    snapshot: HerdrSnapshot,
  ): void {
    syncV3FromLifecycle(
      this.context,
      this.deliveryState,
      lifecycle,
      snapshot,
      !this.sawLifecycleReconcile,
    )
    this.sawLifecycleReconcile = true
  }

  handleRemoteReconcileWakes = (events: readonly ReconcileWakeEvent[]) =>
    forwardRemoteReconcileWakes(this.context, events)

  async dispose(): Promise<void> {
    this.unsubscribeLifecycle?.()
    this.unsubscribeLifecycle = null
    this.sawLifecycleReconcile = false
    this.seenLifecycleAddresses.clear()
    this.blockedWakeRecovery.dispose()
    this.routineCoordinator.dispose()
    this.wakeScheduler.dispose()
    this.eventWatcher.dispose()
    const srv = this.mcpServer
    this.mcpServer = null
    if (srv) await srv.close().catch(() => {})
    this.activeChannelViews.clear()
    this.stalledThreads.clear()
    this.prevTermStateByAddr.clear()
  }

  isThreadTurnStalled(
    slug: string,
    threadId: string,
    terminal: HerdrTerminal,
  ): boolean {
    const stalled = this.stalledThreads.get(`${slug}:${threadId}`)
    return Boolean(
      stalled &&
        terminal.state === 'live' &&
        terminal.address === stalled.terminalAddress &&
        terminal.turn <= stalled.turn,
    )
  }

  isFocusedViewingChannel(slug: string): boolean {
    if (!this.activeChannelViews.has(slug)) return false
    return this.context.herdr.isMainWindowFocused
      ? this.context.herdr.isMainWindowFocused()
      : true
  }

  dispatchRoutineWake: ProjectRoutineWakeCoordinator['dispatchRoutineWake'] = (
    params,
  ) => this.routineCoordinator.dispatchRoutineWake(params)

  private async deliverInitialThreadRelay(input: {
    projectSlug: string
    threadId: string
    coordinatorThreadId?: string
    prompt: string
    quoteMessageId?: string
    quoted?: ProjectMessage | null
  }): Promise<void> {
    const quoted =
      input.quoted !== undefined
        ? input.quoted
        : input.quoteMessageId
          ? await this.channelStore.getMessageById(
              input.projectSlug,
              input.quoteMessageId,
            )
          : null
    const relayMsg = await this.channelStore.appendMessage(input.projectSlug, {
      target: input.threadId,
      author: {
        kind: 'coordinator',
        ...(input.coordinatorThreadId
          ? { threadId: input.coordinatorThreadId }
          : {}),
      },
      content: input.prompt,
      quotedMessageId: input.quoteMessageId,
    })
    this.context.emit({
      type: 'project_message_appended',
      projectSlug: input.projectSlug,
      target: input.threadId,
      message: relayMsg,
    })
    await this.wakeScheduler.enqueueRelayWake({
      projectSlug: input.projectSlug,
      threadId: input.threadId,
      messageId: relayMsg.id,
      content: input.prompt,
      quotedMessageId: input.quoteMessageId,
      quotedMessage: quoted ? toQuotedSnapshot(quoted) : undefined,
      timestamp: relayMsg.timestamp,
    })
  }

  async handleProposalCreated(slug: string, proposal: ProjectThreadProposal) {
    await appendProposalAnchorMessage(
      this.channelStore,
      this.context.emit,
      slug,
      proposal,
      this.context.reportBackgroundError,
    )
  }

  async handleProposedThreadStarted(info: {
    projectSlug: string
    proposal: ProjectThreadProposal
    item: ProjectThreadProposalItem
    launched: LaunchWorkerThreadResult
  }): Promise<void> {
    const quoteMessageId =
      info.item.quoteMessageId?.trim() ||
      info.proposal.quoteMessageId?.trim() ||
      undefined
    await this.deliverInitialThreadRelay({
      projectSlug: info.projectSlug,
      threadId: info.launched.thread.id,
      coordinatorThreadId: info.proposal.createdByThreadId,
      prompt: info.item.prompt?.trim() || info.item.title,
      ...(quoteMessageId ? { quoteMessageId } : {}),
    })
  }

  private async handleWatcherEvent(event: ProjectWatcherEvent): Promise<void> {
    if (this.context.isDisposed()) return
    const { summary, details } = formatWatcherEventSummary(event)
    await this.wakeScheduler.enqueueEventWake({
      projectSlug: event.projectSlug,
      threadId: event.threadId,
      eventKind: event.kind,
      summary,
      timestamp: event.timestamp,
      details,
    })
  }

  private async handleUnrecoverableTurnFailure(
    failure: UnrecoverableTurnFailure,
  ): Promise<void> {
    this.routineCoordinator.observeUnrecoverableTurnFailure(failure)
    await recordStalledThreadFailure({
      failure,
      getSnapshot: () => this.context.herdr.client.getSnapshot(),
      stalledThreads: this.stalledThreads,
      store: this.context.store,
      now: this.context.now,
      onError: this.context.reportBackgroundError,
    })
  }

  observeSnapshot = (snapshot: HerdrSnapshot) => {
    const lifecycle = this.context.herdr.terminalLifecycle
    if (lifecycle && this.unsubscribeLifecycle) {
      lifecycle.observeSnapshot(snapshot)
      return
    }
    observeV3Snapshot(this.context, this.deliveryState, snapshot)
  }

  handleTerminalForgotten(address: string): void {
    for (const [key, entry] of [...this.stalledThreads.entries()]) {
      if (entry.terminalAddress === address) this.stalledThreads.delete(key)
    }
  }

  async handleRoutineNonSilentRun(
    project: ProjectRecord,
    routine: ProjectRoutine,
    record: ProjectRoutineRunRecord,
  ): Promise<void> {
    if (this.context.isDisposed() || project.archived) return
    const body = record.error?.trim() || record.output?.trim()
    if (!body) return
    this.context.emit({
      type: 'project_notification',
      notification: buildProjectChannelNotification(
        project,
        this.context.idGenerator,
        {
          kind: record.status === 'error' ? 'failed' : 'routine',
          body: `${routine.name}: ${body}`,
          routineId: routine.id,
          routineName: routine.name,
          threadId: record.threadId,
          terminalAddress: record.terminalAddress,
          engine: routine.engine?.engine,
          observedAt: record.finishedAt,
        },
      ),
    })
  }

  async listMessages(
    slug: string,
    target: 'channel' | string = 'channel',
    opts?: ReadProjectMessagesOptions,
  ) {
    const res = await this.channelStore.readMessages(slug, target, {
      ...opts,
      ...(target === 'channel' ? { includePendingDecisions: true } : {}),
    })
    const messages = await projectHostProjectMessages(res.messages, () =>
      this.context.store.listProposals(slug),
    )
    const pendingDecisionMessages =
      res.pendingDecisionMessages !== undefined
        ? await projectHostProjectMessages(res.pendingDecisionMessages, () =>
            this.context.store.listProposals(slug),
          )
        : undefined
    const wakeTarget = toProjectWakeTarget(target)
    const turnStatus = this.wakeScheduler.getTurnStatus(slug, wakeTarget)
    return {
      projectSlug: slug,
      target,
      messages,
      hasMore: res.hasMore,
      ...(pendingDecisionMessages !== undefined
        ? { pendingDecisionMessages }
        : {}),
      ...(turnStatus ? { turnStatus } : {}),
      queue: this.wakeScheduler.getQueueState(slug, wakeTarget),
    }
  }

  sendChannelMessage = (s: string, c: string, o?: HumanProjectMessageOptions) =>
    sendOrSteerHumanProjectMessage(this.turnContext, s, 'channel', c, o)
  sendThreadMessage = (
    s: string,
    id: string,
    c: string,
    o?: HumanProjectMessageOptions,
  ) => sendOrSteerHumanProjectMessage(this.turnContext, s, id, c, o)
  submitDecision = (
    s: string,
    messageId: string,
    selections: readonly ProjectDecisionSelection[],
  ) => submitProjectDecision(this.turnContext, s, messageId, selections)
  stopTurn = (s: string, t: 'channel' | string = 'channel') =>
    stopProjectTurn(this.turnContext, s, t)
  promoteQueuedMessage = (
    s: string,
    t: 'channel' | string = 'channel',
    id?: string,
  ) => promoteQueuedProjectMessage(this.turnContext, s, t, id)
  cancelQueuedMessage = (
    s: string,
    t: 'channel' | string = 'channel',
    id?: string,
  ) => cancelQueuedProjectMessage(this.turnContext, s, t, id)
  listRewindPoints = (s: string, t: 'channel' | string = 'channel') =>
    listProjectRewindPoints(this.turnContext, s, t)
  previewRewind = (s: string, t: 'channel' | string, id: string) =>
    previewProjectRewind(this.turnContext, s, t, id)
  rewindMessage = (
    s: string,
    t: 'channel' | string,
    id: string,
    mode: HerdrRewindMode = 'conversation',
  ) => executeProjectRewind(this.turnContext, s, t, id, mode)
  flushMemoryAndCompact = (
    s: string,
    opts?: { requestCoordinatorFlush?: boolean },
  ) =>
    flushProjectMemoryAndCompact(
      {
        store: this.context.store,
        memoryService: this.context.memoryService,
        wakeScheduler: this.wakeScheduler,
        resolveTarget: this.context.resolveTarget,
        now: this.context.now,
      },
      s,
      opts,
    )

  async listSubscriptions(slug: string, threadId?: string) {
    const subs = await this.eventWatcher.listSubscriptions(slug, threadId)
    return {
      projectSlug: slug,
      subscriptions: subs.map(toProjectSubscriptionSummary),
    }
  }

  async setPresenceView(
    slug: string,
    input: {
      view: ProjectPresenceView
      threadId?: string | null
      hasMainDraft?: boolean
    },
  ): Promise<{ projectSlug: string; ok: true }> {
    if (input.view === 'channel') this.activeChannelViews.add(slug)
    else this.activeChannelViews.delete(slug)
    this.presence.setUserActiveThread(
      slug,
      input.view === 'thread' ? input.threadId?.trim() || null : null,
    )
    if (input.hasMainDraft !== undefined) {
      await this.wakeScheduler.onMainDraftChanged(slug, input.hasMainDraft)
    }
    if (input.view !== 'none') {
      await this.wakeScheduler.onUserReturnedToProject(slug)
    }
    return { projectSlug: slug, ok: true }
  }

  async clearThreadState(
    slug: string,
    threadId: string,
    opts?: { disposeBundle?: boolean },
  ): Promise<void> {
    const target = { role: 'thread' as const, threadId }
    this.stalledThreads.delete(`${slug}:${threadId}`)
    this.blockedWakeRecovery.cancelTarget(slug, target)
    this.routineCoordinator.cancelTargetWaiters(
      slug,
      target,
      'Thread closed before routine concluded.',
    )
    await this.wakeScheduler
      .resetSession(slug, target, { clearPending: true })
      .catch(() => {})
    await this.eventWatcher
      .clearThreadSubscriptions(slug, threadId)
      .catch(() => 0)
    if (opts?.disposeBundle) {
      await disposeProjectSessionBundle(
        this.context.store.root.agentDir,
        projectSessionIdFor(slug, threadId),
      ).catch(() => false)
    }
  }

  async clearProjectState(slug: string): Promise<void> {
    this.activeChannelViews.delete(slug)
    this.blockedWakeRecovery.cancelProject(slug)
    for (const key of this.stalledThreads.keys()) {
      if (key.startsWith(`${slug}:`)) this.stalledThreads.delete(key)
    }
    this.routineCoordinator.cancelProjectWaiters(
      slug,
      'Project was archived or deleted before routine concluded.',
    )
    this.wakeScheduler.clearProject(slug)
    await this.eventWatcher.clearProjectSubscriptions(slug).catch(() => 0)
  }
}
