/**
 * Projects v3 Single-Core Harness Coordinator (`ProjectV3Harness`):
 *
 * Composes `ProjectChannelStore`, `ProjectPresenceTracker`, `ProjectEventWatcher`,
 * `ProjectWakeScheduler`, and loopback `ProjectMcpServer` (`vela-project-mcp`)
 * for `ProjectRuntime`, wiring all 18 MCP tools, Wake delivery (`turn-state.json`
 * reset before `hc send`), Unclosed Turn Guard (`onSessionIdle`), physical
 * `blocked` approval fallback, and human Channel/Thread messaging.
 */

import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectAttachedOutput,
  type ProjectMessage,
  type ProjectPresenceView,
  type ProjectRecord,
  type ProjectRoutine,
  type ProjectRoutineRunRecord,
  type ProjectThreadProposal,
  type ProjectThreadProposalItem,
} from '../../shared/projects.ts'
import { ProjectChannelStore } from './channel-store.ts'
import {
  ProjectEventWatcher,
  type ProjectWatcherEvent,
} from './event-watcher.ts'
import type { ProjectHandoffService } from './handoff.ts'
import type {
  LaunchWorkerThreadResult,
  ProjectMcpSessionProvider,
} from './launcher.ts'
import type {
  ProjectMcpRuntimePorts,
  ProjectMcpServerHandle,
} from './mcp-server.ts'
import type { ProjectMemoryService } from './memory-service.ts'
import type { ProjectOrchestrator } from './orchestrator.ts'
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
import { mutateProjectThreadById } from './thread-status.ts'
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
  startPersistedProjectMcpServer,
  toProjectSubscriptionSummary,
  toQuotedSnapshot,
} from './v3-harness-helpers.ts'
import {
  type ProjectWakePacket,
  ProjectWakeScheduler,
  type ProjectWakeTarget,
  type UnrecoverableTurnFailure,
} from './wake-scheduler.ts'

export type ProjectV3HarnessDeps = ProjectHarnessCallbacks & {
  store: ProjectStore
  memoryService: ProjectMemoryService
  rpcAuth: ProjectRpcAuthService
  herdr: ProjectRuntimeHerdrHost
  sleepPolicy: ProjectSleepPolicy
  handoff: ProjectHandoffService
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
  readonly mcpSessionProvider: ProjectMcpSessionProvider

  private readonly deps: ProjectV3HarnessDeps
  private readonly activeChannelViews = new Set<string>()
  private readonly autoLaunchingMainSlugs = new Set<string>()
  private readonly stalledThreads = new Map<
    string,
    { terminalAddress: string; turn: number }
  >()
  private readonly prevTermStateByAddr = new Map<
    string,
    {
      state: string
      turn: number
      slug: string
      target: ProjectWakeTarget | null
    }
  >()
  private mcpServer: ProjectMcpServerHandle | null = null
  private mcpPorts: ProjectMcpRuntimePorts | null = null

  constructor(deps: ProjectV3HarnessDeps) {
    this.deps = deps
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
      onUnrecoverableTurnFailure: (failure) =>
        this.handleUnrecoverableTurnFailure(failure),
      onError: (err) => deps.reportBackgroundError(err),
      ...v3?.wakeScheduler,
      idGenerator: deps.idGenerator,
      now: deps.now,
    })

    this.mcpSessionProvider = async (ctx) => {
      const url =
        ctx.machine === null
          ? (this.mcpServer?.url ?? null)
          : (() => {
              const base = deps
                .getRemoteApiBaseUrl()
                ?.trim()
                .replace(/\/v1\/projects\/rpc\/?$/, '')
                .replace(/\/+$/, '')
              return base ? `${base}/v1/projects/mcp` : null
            })()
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
      eventWatcher: this.eventWatcher,
      presence: this.presence,
      wakeScheduler: this.wakeScheduler,
      now: this.deps.now,
      spawnThread: this.deps.spawnThread,
      proposeThreads: this.deps.proposeThreads,
      resolveThread: this.deps.resolveThread,
      deliverInitialThreadRelay: (input) =>
        this.deliverInitialThreadRelay(input),
      isFocusedViewingChannel: (slug) => this.isFocusedViewingChannel(slug),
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
    const key = `${slug}:${threadId}`
    const stalled = this.stalledThreads.get(key)
    if (!stalled) return false
    if (
      terminal.state !== 'live' ||
      terminal.status?.state === 'working' ||
      terminal.address !== stalled.terminalAddress ||
      terminal.turn > stalled.turn
    ) {
      this.stalledThreads.delete(key)
      return false
    }
    return true
  }

  private isFocusedViewingChannel(slug: string): boolean {
    if (!this.activeChannelViews.has(slug)) return false
    return this.deps.herdr.isMainWindowFocused
      ? this.deps.herdr.isMainWindowFocused()
      : true
  }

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

  async handleProposedThreadStarted(info: {
    projectSlug: string
    proposal: ProjectThreadProposal
    item: ProjectThreadProposalItem
    launched: LaunchWorkerThreadResult
  }): Promise<void> {
    const quoteMessageId =
      info.item.quoteMessageId?.trim() || info.proposal.quoteMessageId?.trim()
    if (!quoteMessageId) return
    await this.deliverInitialThreadRelay({
      projectSlug: info.projectSlug,
      threadId: info.launched.thread.id,
      coordinatorThreadId: info.proposal.createdByThreadId,
      prompt: info.item.prompt?.trim() || info.item.title,
      quoteMessageId,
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

  private async deliverWake(packet: ProjectWakePacket): Promise<void> {
    if (this.deps.isDisposed()) return
    await deliverProjectWakePacket({
      packet,
      herdr: this.deps.herdr,
      store: this.deps.store,
      sleepPolicy: this.deps.sleepPolicy,
      launchMainAuto: async (slug) => {
        this.autoLaunchingMainSlugs.add(slug)
        try {
          return await this.deps.launchMain(slug)
        } finally {
          this.autoLaunchingMainSlugs.delete(slug)
        }
      },
      onThreadWakeAttempt: (slug, threadId) => {
        this.stalledThreads.delete(`${slug}:${threadId}`)
      },
      now: this.deps.now,
    })
  }

  private async handleSessionExited(
    slug: string,
    target: ProjectWakeTarget,
    term: Pick<HerdrTerminal, 'address' | 'exit_code' | 'signal' | 'reason'>,
  ): Promise<void> {
    if (this.deps.isDisposed()) return
    if (this.deps.sleepPolicy.isTerminalSleeping(term.address)) return
    if (target.role === 'coordinator') {
      const project = await this.deps.store.getProject(slug).catch(() => null)
      if (!project || project.mainTerminalAddress !== term.address) return
      await this.wakeScheduler.resetSession(slug, target, {
        drainPending: true,
      })
      return
    }
    const threads = await this.deps.store.listThreads(slug).catch(() => [])
    const thread = threads.find((t) => t.id === target.threadId)
    if (!thread || thread.terminalAddress !== term.address) return
    await this.wakeScheduler.resetSession(slug, target, {
      drainPending: false,
      notifyCoordinatorReason: formatTerminalExitDetail(term),
    })
  }

  private async handleUnrecoverableTurnFailure(
    failure: UnrecoverableTurnFailure,
  ): Promise<void> {
    if (failure.target.role !== 'thread') return
    const { projectSlug, target } = failure
    const liveTerm = this.deps.herdr.client
      .getSnapshot()
      .terminals.find(
        (t) =>
          t.labels[PROJECT_LABEL_KEY]?.trim() === projectSlug &&
          t.labels[PROJECT_THREAD_LABEL_KEY]?.trim() === target.threadId,
      )
    if (liveTerm) {
      this.stalledThreads.set(`${projectSlug}:${target.threadId}`, {
        terminalAddress: liveTerm.address,
        turn: liveTerm.turn,
      })
    }
    const ts = this.deps.now()
    await mutateProjectThreadById(
      this.deps.store,
      projectSlug,
      target.threadId,
      (cur) => ({
        ...cur,
        status: 'waiting_human',
        updatedAt: Math.max(ts, cur.updatedAt + 1),
      }),
    ).catch(() => {})
    await this.deps.handoff.syncActiveWork(projectSlug).catch(() => {})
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
    if (snapshot.connection !== 'connected') {
      this.prevTermStateByAddr.clear()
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
      const prev = this.prevTermStateByAddr.get(term.address)
      this.prevTermStateByAddr.set(term.address, {
        state: curState,
        turn: term.turn,
        slug,
        target,
      })
      if (term.state !== 'live') {
        if (
          target &&
          (prev === undefined || prev.state !== 'finished') &&
          !this.deps.sleepPolicy.isTerminalSleeping(term.address) &&
          !snapshot.sleeping?.[term.address]
        ) {
          const inFlight = this.wakeScheduler.getInFlightWake(slug, target)
          if (inFlight && !inFlight.turnClosed) {
            void this.handleSessionExited(slug, target, term).catch((err) =>
              this.deps.reportBackgroundError(err),
            )
          }
        }
        continue
      }

      if (role === 'thread' && threadId && curState === 'working') {
        this.stalledThreads.delete(`${slug}:${threadId}`)
      }

      const becameIdle =
        prev !== undefined &&
        (curState === 'done' || curState === 'idle') &&
        (prev.state === 'working' || term.turn > prev.turn)
      if (becameIdle && target) {
        const inFlight = this.wakeScheduler.getInFlightWake(slug, target)
        if (inFlight && !inFlight.turnClosed) {
          void this.wakeScheduler
            .onSessionIdle(slug, target)
            .catch((err) => this.deps.reportBackgroundError(err))
        }
      }

      if (
        role === 'thread' &&
        threadId &&
        curState === 'blocked' &&
        prev?.state !== 'blocked'
      ) {
        void this.handlePhysicalThreadBlocked(slug, threadId, term).catch(
          (err) => this.deps.reportBackgroundError(err),
        )
      }
    }
    for (const [addr, prev] of [...this.prevTermStateByAddr.entries()]) {
      if (seen.has(addr)) continue
      this.prevTermStateByAddr.delete(addr)
      if (
        prev.state !== 'finished' &&
        prev.target &&
        !this.deps.sleepPolicy.isTerminalSleeping(addr) &&
        !snapshot.sleeping?.[addr]
      ) {
        const inFlight = this.wakeScheduler.getInFlightWake(
          prev.slug,
          prev.target,
        )
        if (inFlight && !inFlight.turnClosed) {
          void this.handleSessionExited(prev.slug, prev.target, {
            address: addr,
            exit_code: null,
            signal: null,
            reason: 'terminal_removed',
          }).catch((err) => this.deps.reportBackgroundError(err))
        }
      }
    }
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
    opts?: {
      limit?: number
      beforeMessageId?: string
      aroundMessageId?: string
    },
  ) {
    const res = await this.channelStore.readMessages(slug, target, opts)
    return {
      projectSlug: slug,
      target,
      messages: res.messages,
      hasMore: res.hasMore,
    }
  }

  private appendAndEmitHumanMessage(
    slug: string,
    target: 'channel' | string,
    content: string,
    opts?: {
      quoteMessageId?: string
      attachedOutputs?: ProjectAttachedOutput[]
    },
  ): Promise<{ project: ProjectRecord; message: ProjectMessage }> {
    return appendAndEmitHumanProjectMessage({
      store: this.deps.store,
      channelStore: this.channelStore,
      emit: this.deps.emit,
      slug,
      target,
      content,
      opts,
    })
  }

  async sendChannelMessage(
    slug: string,
    content: string,
    opts?: {
      quoteMessageId?: string
      attachedOutputs?: ProjectAttachedOutput[]
    },
  ) {
    const { project, message } = await this.appendAndEmitHumanMessage(
      slug,
      'channel',
      content,
      opts,
    )
    await this.wakeScheduler.enqueueUserMessageWake({
      projectSlug: project.slug,
      target: { role: 'coordinator' },
      messageId: message.id,
      timestamp: message.timestamp,
      content: message.content,
      quotedMessageId: message.quotedMessageId,
    })
    return { projectSlug: project.slug, target: 'channel', message }
  }

  async sendThreadMessage(
    slug: string,
    threadId: string,
    content: string,
    opts?: {
      quoteMessageId?: string
      attachedOutputs?: ProjectAttachedOutput[]
    },
  ) {
    const { project, message } = await this.appendAndEmitHumanMessage(
      slug,
      threadId,
      content,
      opts,
    )
    this.presence.setUserActiveThread(project.slug, threadId)
    await this.wakeScheduler.enqueueUserMessageWake({
      projectSlug: project.slug,
      target: { role: 'thread', threadId },
      messageId: message.id,
      timestamp: message.timestamp,
      content: message.content,
      quotedMessageId: message.quotedMessageId,
    })
    return { projectSlug: project.slug, target: threadId, message }
  }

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
    if (input.view === 'channel') {
      this.activeChannelViews.add(slug)
      this.presence.setUserActiveThread(slug, null)
    } else if (input.view === 'thread') {
      this.activeChannelViews.delete(slug)
      this.presence.setUserActiveThread(slug, input.threadId?.trim() || null)
    } else {
      this.activeChannelViews.delete(slug)
      this.presence.setUserActiveThread(slug, null)
    }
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
    const prefix = `${slug}:`
    for (const key of [...this.stalledThreads.keys()]) {
      if (key.startsWith(prefix)) this.stalledThreads.delete(key)
    }
    this.wakeScheduler.clearProject(slug)
    await this.eventWatcher.clearProjectSubscriptions(slug).catch(() => 0)
  }
}
