/**
 * Projects v3 Single-Core Harness Coordinator (`ProjectV3Harness`):
 *
 * Composes `ProjectChannelStore`, `ProjectPresenceTracker`, `ProjectEventWatcher`,
 * `ProjectWakeScheduler`, and loopback `ProjectMcpServer` (`vela-project-mcp`)
 * for `ProjectRuntime`, wiring all 25 MCP tools, Wake delivery (`turn-state.json`
 * reset before `lifecycle.deliverText`), P2P/Routine wake serialization, Unclosed Turn Guard,
 * physical `blocked` approval fallback, and human Channel/Thread messaging.
 */

import type {
  HerdrQueueAttachmentInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import type {
  ProjectAttachedOutput,
  ProjectMessage,
  ProjectPresenceView,
  ProjectRecord,
  ProjectRoutine,
  ProjectRoutineRunRecord,
  ProjectThreadProposal,
  ProjectThreadProposalItem,
} from '../../shared/projects.ts'
import {
  type BlockedWakeRecoveryManager,
  createV3BlockedWakeRecovery,
} from './blocked-wake-recovery.ts'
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
import type {
  ProjectMcpRuntimePorts,
  ProjectMcpServerHandle,
} from './mcp-server.ts'
import type { ProjectMemoryService } from './memory-service.ts'
import type { ProjectOrchestrator } from './orchestrator.ts'
import type { P2PWakeDeliveryFn, ProjectP2PGateway } from './p2p-gateway.ts'
import { ProjectPresenceTracker } from './presence.ts'
import type { ReconcileWakeEvent } from './reconciler.ts'
import type { ProjectRpcAuthService } from './rpc-auth.ts'
import type {
  ProjectHarnessCallbacks,
  ProjectRuntimeEvent,
  ProjectRuntimeHerdrHost,
  ProjectV3HarnessOptions,
} from './runtime-helpers.ts'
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
  appendProposalAnchorMessage,
  createSerializedP2PWakeDeliverer,
  observeV3HarnessSnapshot,
  type PrevTerminalStateEntry,
  ProjectRoutineWakeCoordinator,
  prepareProjectHumanAttachments,
  projectHostProjectMessages,
  startPersistedProjectMcpServer,
  wrapProjectMessageEmitter,
} from './v3-harness-extensions.ts'
import {
  appendAndEmitHumanProjectMessage,
  buildProjectChannelNotification,
  buildV3McpRuntimePorts,
  deliverProjectWakePacket,
  formatTerminalExitDetail,
  formatWatcherEventSummary,
  forwardRemoteReconcileWakes,
  notifyPhysicalThreadBlocked,
  type ProjectChannelNotificationInput,
  toProjectSubscriptionSummary,
  toQuotedSnapshot,
} from './v3-harness-helpers.ts'
import {
  type ProjectWakePacket,
  ProjectWakeScheduler,
  type ProjectWakeTarget,
  type UnrecoverableTurnFailure,
} from './wake-scheduler.ts'

type HumanProjectMessageOptions = {
  quoteMessageId?: string
  attachedOutputs?: ProjectAttachedOutput[]
  attachments?: HerdrQueueAttachmentInput[]
}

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
  readonly mcpSessionProvider: ProjectMcpSessionProvider
  readonly deliverP2PToMain: P2PWakeDeliveryFn

  private readonly deps: ProjectV3HarnessDeps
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
  private mcpServer: ProjectMcpServerHandle | null = null
  private mcpPorts: ProjectMcpRuntimePorts | null = null

  constructor(deps: ProjectV3HarnessDeps) {
    const emit = wrapProjectMessageEmitter(deps.emit)
    this.deps = { ...deps, emit }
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
        if (!project) return null
        return {
          mainTerminalAddress: project.mainTerminalAddress,
          threads: threads.map((t) => ({
            id: t.id,
            terminalAddress: t.terminalAddress,
          })),
        }
      },
      activeWindowMs: v3?.presence?.activeWindowMs,
      awayThresholdMs: v3?.presence?.awayThresholdMs,
      recentWindowMs: v3?.presence?.recentWindowMs,
      now: deps.now,
    })

    this.eventWatcher = new ProjectEventWatcher({
      root: deps.store.root,
      ...v3?.eventWatcher,
      now: deps.now,
      onEvent: (ev) => this.handleWatcherEvent(ev),
      onChanged: (slug, subs) => {
        if (!deps.isDisposed()) {
          deps.emit({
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
      deliverWake: (packet) => this.deliverWake(packet),
      onUnrecoverableTurnFailure: (f) => this.handleUnrecoverableTurnFailure(f),
      ...createV3WakeWatchdogHooks({
        agentDir: deps.store.root.agentDir,
        getSnapshot: () => deps.herdr.client.getSnapshot(),
        now: deps.now,
      }),
      onTurnStatus: (status) => {
        if (deps.isDisposed()) return
        deps.emit({
          type: 'project_turn_state_changed',
          projectSlug: status.projectSlug,
          target: status.target,
          status,
        })
      },
      onError: (err) => deps.reportBackgroundError(err),
      ...v3?.wakeScheduler,
      idGenerator: deps.idGenerator,
      now: deps.now,
    })

    this.blockedWakeRecovery = createV3BlockedWakeRecovery(
      this.deps,
      this.wakeScheduler,
    )

    this.routineCoordinator = new ProjectRoutineWakeCoordinator({
      wakeScheduler: this.wakeScheduler,
      idGenerator: deps.idGenerator,
      now: deps.now,
    })

    this.deliverP2PToMain = createSerializedP2PWakeDeliverer({
      store: deps.store,
      herdr: deps.herdr,
      sleepPolicy: deps.sleepPolicy,
      wakeScheduler: this.wakeScheduler,
      blockedWakeRecovery: this.blockedWakeRecovery,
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
    this.mcpPorts ??= buildV3McpRuntimePorts({
      store: this.deps.store,
      channelStore: this.channelStore,
      memoryService: this.deps.memoryService,
      libraryService: this.deps.libraryService,
      getP2PGateway: this.deps.getP2PGateway,
      machineExec: this.deps.herdr.client.machineExec
        ? (opts) => this.deps.herdr.client.machineExec!(opts)
        : undefined,
      eventWatcher: this.eventWatcher,
      presence: this.presence,
      wakeScheduler: this.wakeScheduler,
      now: this.deps.now,
      spawnThread: this.deps.spawnThread,
      proposeThreads: this.deps.proposeThreads,
      resolveThread: this.deps.resolveThread,
      deliverInitialThreadRelay: (input) =>
        this.deliverInitialThreadRelay(input),
      onRoutineMessagePosted: (claims, message) => {
        this.blockedWakeRecovery.cancelForMcpMessage(claims)
        this.routineCoordinator.observeMessagePosted(claims, message)
      },
      onRoutineTurnClosed: (event) => {
        this.blockedWakeRecovery.cancelForMcpTurnClose(event)
        this.routineCoordinator.observeTurnClosed(event)
      },
      emitNotification: (project, input) =>
        this.emitChannelNotification(project, input),
      emit: this.deps.emit,
    })
    return this.mcpPorts
  }

  async start(): Promise<void> {
    if (this.deps.isDisposed()) return
    let startedHere: ProjectMcpServerHandle | null = null
    if (this.deps.v3Options?.mcpServer?.enabled !== false && !this.mcpServer) {
      const srv = await startPersistedProjectMcpServer({
        agentDir: this.deps.store.root.agentDir,
        rpcAuth: this.deps.rpcAuth,
        ports: this.getMcpPorts(),
        explicitPort: this.deps.v3Options?.mcpServer?.port,
        onError: this.deps.reportBackgroundError,
      })
      if (this.deps.isDisposed() || this.mcpServer) {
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
      this.deps.isDisposed() &&
      startedHere &&
      this.mcpServer === startedHere
    ) {
      this.mcpServer = null
      await startedHere.close().catch(() => {})
    }
  }

  async onMainSessionChanged(slug: string): Promise<void> {
    if (this.deps.isDisposed() || this.autoLaunchingMainSlugs.has(slug)) return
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

  async handleRemoteReconcileWakes(
    events: readonly ReconcileWakeEvent[],
  ): Promise<void> {
    if (this.deps.isDisposed() || events.length === 0) return
    await forwardRemoteReconcileWakes({
      events,
      wakeScheduler: this.wakeScheduler,
      idGenerator: this.deps.idGenerator,
    })
  }

  async dispose(): Promise<void> {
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
    if (!stalled) return false
    return (
      terminal.state === 'live' &&
      terminal.address === stalled.terminalAddress &&
      terminal.turn <= stalled.turn
    )
  }

  isFocusedViewingChannel(slug: string): boolean {
    if (!this.activeChannelViews.has(slug)) return false
    return this.deps.herdr.isMainWindowFocused
      ? this.deps.herdr.isMainWindowFocused()
      : true
  }

  dispatchRoutineWake: ProjectRoutineWakeCoordinator['dispatchRoutineWake'] = (
    params,
  ) => this.routineCoordinator.dispatchRoutineWake(params)

  private emitChannelNotification(
    project: ProjectRecord,
    input: ProjectChannelNotificationInput,
  ): void {
    const notification = buildProjectChannelNotification(
      project,
      this.deps.idGenerator,
      input,
    )
    this.deps.emit({ type: 'project_notification', notification })
  }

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
    this.deps.emit({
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
      this.deps.emit,
      slug,
      proposal,
      this.deps.reportBackgroundError,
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
    if (this.deps.isDisposed()) return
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

  private async deliverWake(packet: ProjectWakePacket) {
    if (this.deps.isDisposed()) return undefined
    return await deliverProjectWakePacket({
      packet,
      herdr: this.deps.herdr,
      store: this.deps.store,
      channelStore: this.channelStore,
      emit: this.deps.emit,
      sleepPolicy: this.deps.sleepPolicy,
      launchMainAuto: async (slug, engineOverride) => {
        this.autoLaunchingMainSlugs.add(slug)
        try {
          return await this.deps.launchMain(
            slug,
            engineOverride ? { engineOverride } : undefined,
          )
        } finally {
          this.autoLaunchingMainSlugs.delete(slug)
        }
      },
      onThreadWakeAttempt: (slug, id) =>
        this.stalledThreads.delete(`${slug}:${id}`),
      onWakeSendDispatched: () =>
        this.wakeScheduler.markWakeSendDispatched(
          packet.projectSlug,
          packet.target,
        ),
      blockedWakeRecovery: this.blockedWakeRecovery,
      now: this.deps.now,
    })
  }

  private async handleSessionExited(
    slug: string,
    target: ProjectWakeTarget,
    term: Pick<HerdrTerminal, 'address' | 'exit_code' | 'signal' | 'reason'>,
  ): Promise<void> {
    if (this.deps.isDisposed()) return
    this.blockedWakeRecovery.cancelTerminal(slug, target, term.address)
    if (this.deps.sleepPolicy.isTerminalSleeping(term.address)) return
    if (target.role === 'coordinator') {
      const project = await this.deps.store.getProject(slug).catch(() => null)
      if (!project || project.mainTerminalAddress !== term.address) return
      await this.wakeScheduler.resetSession(slug, target, {
        drainPending: true,
        errorReason: `Coordinator session exited mid-turn (${formatTerminalExitDetail(term)}).`,
      })
      return
    }
    const threads = await this.deps.store.listThreads(slug).catch(() => [])
    const thread = threads.find((t) => t.id === target.threadId)
    if (!thread || thread.terminalAddress !== term.address) return
    const exitDetail = formatTerminalExitDetail(term)
    await this.wakeScheduler.resetSession(slug, target, {
      drainPending: false,
      notifyCoordinatorReason: exitDetail,
      errorReason: `Thread session exited mid-turn (${exitDetail}).`,
    })
  }

  private async handleUnrecoverableTurnFailure(
    failure: UnrecoverableTurnFailure,
  ): Promise<void> {
    this.routineCoordinator.observeUnrecoverableTurnFailure(failure)
    await recordStalledThreadFailure({
      failure,
      getSnapshot: () => this.deps.herdr.client.getSnapshot(),
      stalledThreads: this.stalledThreads,
      store: this.deps.store,
      now: this.deps.now,
    })
  }

  private async handlePhysicalThreadBlocked(
    slug: string,
    threadId: string,
    term: HerdrTerminal,
  ): Promise<void> {
    if (this.deps.isDisposed()) return
    await notifyPhysicalThreadBlocked({
      slug,
      threadId,
      term,
      store: this.deps.store,
      getOrchestrator: this.deps.getOrchestrator,
      wakeScheduler: this.wakeScheduler,
      idGenerator: this.deps.idGenerator,
      now: this.deps.now,
      emitChannelNotification: (project, input) =>
        this.emitChannelNotification(project, input),
    })
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.deps.isDisposed()) return
    observeV3HarnessSnapshot({
      snapshot,
      prevTermStateByAddr: this.prevTermStateByAddr,
      stalledThreads: this.stalledThreads,
      sleepPolicy: this.deps.sleepPolicy,
      wakeScheduler: this.wakeScheduler,
      onSessionExited: (slug, target, term) =>
        this.handleSessionExited(slug, target, term),
      onPhysicalThreadBlocked: (slug, threadId, term) =>
        this.handlePhysicalThreadBlocked(slug, threadId, term),
      reportBackgroundError: this.deps.reportBackgroundError,
    })
    this.blockedWakeRecovery.observeSnapshot(snapshot)
  }

  async handleRoutineNonSilentRun(
    project: ProjectRecord,
    routine: ProjectRoutine,
    record: ProjectRoutineRunRecord,
  ): Promise<void> {
    if (this.deps.isDisposed() || project.archived) return
    const body = record.error?.trim() || record.output?.trim()
    if (!body) return
    this.emitChannelNotification(project, {
      kind: record.status === 'error' ? 'failed' : 'routine',
      body: `${routine.name}: ${body}`,
      routineId: routine.id,
      routineName: routine.name,
      threadId: record.threadId,
      terminalAddress: record.terminalAddress,
      engine: routine.engine?.engine,
      observedAt: record.finishedAt,
    })
  }

  async listMessages(
    slug: string,
    target: 'channel' | string = 'channel',
    opts?: ReadProjectMessagesOptions,
  ) {
    const res = await this.channelStore.readMessages(slug, target, opts)
    const messages = await projectHostProjectMessages(res.messages, () =>
      this.deps.store.listProposals(slug),
    )
    const wakeTarget: ProjectWakeTarget =
      target === 'channel'
        ? { role: 'coordinator' }
        : { role: 'thread', threadId: target }
    const turnStatus = this.wakeScheduler.getTurnStatus(slug, wakeTarget)
    return {
      projectSlug: slug,
      target,
      messages,
      hasMore: res.hasMore,
      ...(turnStatus ? { turnStatus } : {}),
    }
  }

  private async sendHumanMessage(
    slug: string,
    target: 'channel' | string,
    content: string,
    opts?: HumanProjectMessageOptions,
  ) {
    const staged = await prepareProjectHumanAttachments({
      herdr: this.deps.herdr,
      store: this.deps.store,
      sleepPolicy: this.deps.sleepPolicy,
      projectSlug: slug,
      target,
      content,
      attachedOutputs: opts?.attachedOutputs,
      attachments: opts?.attachments,
    })
    const { project, message } = await appendAndEmitHumanProjectMessage({
      store: this.deps.store,
      channelStore: this.channelStore,
      emit: this.deps.emit,
      slug,
      target,
      content,
      opts: {
        quoteMessageId: opts?.quoteMessageId,
        attachedOutputs: staged.attachedOutputs,
      },
    })
    if (target !== 'channel') {
      this.presence.setUserActiveThread(project.slug, target)
    }
    await this.wakeScheduler.enqueueUserMessageWake({
      projectSlug: project.slug,
      target:
        target === 'channel'
          ? { role: 'coordinator' }
          : { role: 'thread', threadId: target },
      messageId: message.id,
      timestamp: message.timestamp,
      content: staged.wakeContent,
      quotedMessageId: message.quotedMessageId,
      attachments: staged.deferredAttachments,
    })
    return { projectSlug: project.slug, target, message }
  }

  sendChannelMessage = (
    slug: string,
    content: string,
    opts?: HumanProjectMessageOptions,
  ) => this.sendHumanMessage(slug, 'channel', content, opts)

  sendThreadMessage = (
    slug: string,
    threadId: string,
    content: string,
    opts?: HumanProjectMessageOptions,
  ) => this.sendHumanMessage(slug, threadId, content, opts)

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
    this.stalledThreads.delete(`${slug}:${threadId}`)
    this.blockedWakeRecovery.cancelTarget(slug, { role: 'thread', threadId })
    this.routineCoordinator.cancelTargetWaiters(
      slug,
      { role: 'thread', threadId },
      'Thread closed before routine concluded.',
    )
    await this.wakeScheduler
      .resetSession(slug, { role: 'thread', threadId }, { clearPending: true })
      .catch(() => {})
    await this.eventWatcher
      .clearThreadSubscriptions(slug, threadId)
      .catch(() => 0)
    if (opts?.disposeBundle) {
      await disposeProjectSessionBundle(
        this.deps.store.root.agentDir,
        projectSessionIdFor(slug, threadId),
      ).catch(() => false)
    }
  }

  async clearProjectState(slug: string): Promise<void> {
    this.activeChannelViews.delete(slug)
    this.blockedWakeRecovery.cancelProject(slug)
    const prefix = `${slug}:`
    for (const key of [...this.stalledThreads.keys()]) {
      if (key.startsWith(prefix)) this.stalledThreads.delete(key)
    }
    this.routineCoordinator.cancelProjectWaiters(
      slug,
      'Project was archived or deleted before routine concluded.',
    )
    this.wakeScheduler.clearProject(slug)
    await this.eventWatcher.clearProjectSubscriptions(slug).catch(() => 0)
  }
}
