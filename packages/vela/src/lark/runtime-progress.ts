import { PROVIDER_SAFETY_HINT } from '../driver/agent/retry.ts'
import {
  type ChannelAdapterStateStore,
  getChannelAdapterStateStore,
} from '../runtime/channel-state.ts'
import type {
  ChannelAdapterContext,
  ChannelBinding,
} from '../runtime/channels.ts'
import type { RuntimeEvent, StreamDeltaEvent } from '../runtime/events.ts'
import type { VelaLogger } from '../shared/logger.ts'
import { LarkApprovalCards } from './approval-cards.ts'
import {
  type LarkCardAction,
  type LarkCardResponse,
  topicRunCard,
} from './cards.ts'
import { errorMessage } from './log.ts'
import { LarkProgress, type LarkRunOutcome } from './progress.ts'
import { LarkRunControls } from './run-controls.ts'
import {
  buildTerminalProgressCard,
  cancelRunFeedback,
  finalizeRunFeedback,
  loadProgressCard,
  type PersistedProgressCard,
  persistProgressCard,
  reconcilePersistedProgressCards,
  registerAwaitingOutboxFeedback,
  resolveActiveLarkBinding,
} from './runtime-progress-recovery.ts'
import type { LarkTransport } from './transport.ts'

interface PendingAck {
  messageId?: string
  replyToId?: string
  passive?: boolean
}

interface ActiveRunFeedback {
  sessionId: string
  runId: string
  inboxEventIds?: readonly string[]
  externalChatId: string
  threadId?: string
  messageId?: string
  isGroup: boolean
  isPassive: boolean
  sawTextDelta: boolean
  cancelled: boolean
  finalized: boolean
  silent?: boolean
  startedAt: number
  reactionStarted: boolean
  reactionRemoved: boolean
  reactionId?: string
  reactionPromise?: Promise<string | undefined>
  progress?: LarkProgress
  progressCardMessageId?: string
  progressPromise?: Promise<void>
  sawSkipReply: boolean
}

function mapRunEndOutcome(
  status: Extract<RuntimeEvent, { type: 'run_finished' }>['status'],
  silent: boolean,
): LarkRunOutcome {
  if (status === 'stopped') return 'stopped'
  if (status === 'failed' || status === 'interrupted') return 'failed'
  return silent ? 'silent' : 'done'
}

/**
 * Coordinates Lark `OnIt`/`DONE`/`CrossMark` reactions and live progress / run-control cards
 * for Runtime-hosted Lark sessions using `ChannelAdapterContext` event streams.
 */
export class LarkRuntimeProgressManager {
  private readonly pendingAcks = new Map<string, PendingAck>()
  private readonly activeRuns = new Map<string, ActiveRunFeedback>()
  private readonly controls: LarkRunControls
  readonly approvalCards: LarkApprovalCards
  private readonly awaitingOutbox = new Map<
    string,
    { settle: (ok: boolean) => void; cancel: () => Promise<void> }
  >()
  private readonly inflightFinish = new Set<Promise<void>>()
  private readonly reconcilingRuns = new Set<string>()
  private readonly stateStore: ChannelAdapterStateStore | undefined
  private unsubEvents?: () => void
  private unsubDeltas?: () => void
  private unsubRecovery?: () => void
  private reconcileRetryTimer?: ReturnType<typeof setTimeout>
  private reconcileRetryAt?: number
  private stopped = false

  constructor(
    private readonly ctx: ChannelAdapterContext,
    private readonly transport: LarkTransport,
    private readonly options: {
      isChatEnabled: (chatId: string) => boolean
      isOwner: (senderId: string) => boolean
      logger: VelaLogger
    },
  ) {
    this.stateStore = getChannelAdapterStateStore(ctx)
    const binding = this.resolveLarkBinding.bind(this)
    this.approvalCards = new LarkApprovalCards(
      ctx,
      this.stateStore,
      transport,
      binding,
      options.isOwner,
      (at) => this.scheduleReconcileRetry(at),
      options.logger,
    )
    this.controls = new LarkRunControls(
      ctx,
      this.stateStore,
      transport,
      binding,
      options.isOwner,
      (sid, rid) => this.activeRuns.get(sid)?.runId === rid,
      () => this.stopped,
      (task) => this.trackInflight(task),
    )
  }

  start(): void {
    this.stopped = false
    this.unsubEvents = this.ctx.subscribeEvents?.((event) => {
      this.onRuntimeEvent(event)
    })
    this.unsubDeltas = this.ctx.subscribeDeltas?.((delta) => {
      this.onStreamDelta(delta)
    })
    this.unsubRecovery = this.stateStore?.onRecoveryComplete(() => {
      this.recoverCards()
    })
  }

  noteAdmittedInbound(input: {
    inboxEventId: string
    externalChatId: string
    threadId?: string
    messageId?: string
    replyToId?: string
    text: string
    isDirect: boolean
    passive?: boolean
  }): void {
    if (this.stopped) return
    const ownActive = this.findActiveRunByInboxEventId(input.inboxEventId)
    if (ownActive) {
      // `scheduleSession()` may fire `run_started` synchronously before `ingestWithReceipt()` returns.
      const msgId = input.replyToId ?? input.messageId
      if (msgId && !ownActive.messageId) {
        ownActive.messageId = msgId
      }
      ownActive.isPassive = Boolean(input.passive)
      if (
        !ownActive.reactionRemoved &&
        ownActive.isGroup &&
        ownActive.messageId &&
        (!ownActive.isPassive || ownActive.sawTextDelta)
      ) {
        this.ensureReaction(ownActive)
      }
      if (
        ownActive.threadId &&
        ownActive.messageId &&
        !ownActive.progressPromise
      ) {
        this.startTopicProgressCard(ownActive, ownActive.messageId)
      }
      return
    }
    const active = this.findActiveRunByRoute(
      input.externalChatId,
      input.threadId,
    )
    if (active && input.threadId && !input.passive) {
      void Promise.resolve(
        this.ctx.steerInboxEvent?.(
          active.sessionId,
          input.inboxEventId,
          input.text,
        ),
      )
        .then((steered) => {
          if (steered) {
            this.pendingAcks.delete(input.inboxEventId)
          }
        })
        .catch((error) => {
          this.options.logger.warn(
            `[lark] Failed to auto-steer topic session ${active.sessionId}: ${errorMessage(error)}`,
          )
        })
    } else if (
      active &&
      !active.isPassive &&
      !input.threadId &&
      !input.passive
    ) {
      this.trackInflight(
        this.controls.send({
          ...input,
          sessionId: active.sessionId,
          runId: active.runId,
          replyToId: input.isDirect
            ? input.replyToId
            : (input.replyToId ?? input.messageId),
        }),
      )
    }
    this.pendingAcks.set(input.inboxEventId, {
      messageId: input.messageId,
      replyToId: input.replyToId,
      passive: input.passive,
    })
    if (this.pendingAcks.size > 256) {
      this.pendingAcks.delete(this.pendingAcks.keys().next().value as string)
    }
  }

  noteOutboxOutcome(runId: string, delivered: boolean): void {
    const entry = this.awaitingOutbox.get(runId)
    if (entry) {
      this.awaitingOutbox.delete(runId)
      entry.settle(delivered)
      return
    }
    this.reconcilePersistedCards({
      runId,
      outcome: delivered ? 'done' : 'failed',
    })
  }

  recoverCards(): void {
    this.approvalCards.reconcile()
    this.controls.expire()
    this.reconcilePersistedCards()
  }

  private reconcilePersistedCards(overrideOutcome?: {
    runId: string
    outcome: 'done' | 'failed' | 'stopped' | 'silent'
  }): void {
    reconcilePersistedProgressCards({
      transport: this.transport,
      stateStore: this.stateStore,
      reconcilingRuns: this.reconcilingRuns,
      isRunLive: (card) =>
        this.awaitingOutbox.has(card.runId) ||
        this.activeRuns.get(card.sessionId)?.runId === card.runId,
      isTargetActive: (card) =>
        this.options.isChatEnabled(card.externalChatId) ||
        Boolean(
          this.ctx
            .listBindings?.({ channel: 'lark', enabledOnly: true })
            ?.some(
              (b) =>
                b.externalId === card.externalChatId &&
                b.sessionId === card.sessionId &&
                b.kind === 'direct',
            ),
        ),
      isStopped: () => this.stopped,
      trackInflight: (task) => this.trackInflight(task),
      logger: this.options.logger,
      onAttachRunning: (card) => this.attachRunningCard(card),
      onScheduleRetry: (nextRetryAt) =>
        this.scheduleReconcileRetry(nextRetryAt),
      overrideOutcome,
    })
  }

  private scheduleReconcileRetry(atMs: number): void {
    if (this.stopped) return
    if (
      this.reconcileRetryTimer &&
      this.reconcileRetryAt !== undefined &&
      this.reconcileRetryAt <= atMs
    ) {
      return
    }
    if (this.reconcileRetryTimer) clearTimeout(this.reconcileRetryTimer)
    this.reconcileRetryAt = atMs
    const delay = Math.min(2_147_483_647, Math.max(0, atMs - Date.now()))
    const timer = setTimeout(() => {
      if (this.reconcileRetryTimer === timer) {
        this.reconcileRetryTimer = undefined
        this.reconcileRetryAt = undefined
      }
      if (!this.stopped) this.recoverCards()
    }, delay)
    timer.unref?.()
    this.reconcileRetryTimer = timer
  }

  private attachRunningCard(card: PersistedProgressCard): void {
    if (this.stopped) return
    if (this.activeRuns.get(card.sessionId)?.runId === card.runId) return
    const binding = this.resolveLarkBinding(card.sessionId)
    if (!binding) return
    const active: ActiveRunFeedback = {
      sessionId: card.sessionId,
      runId: card.runId,
      externalChatId: binding.externalId,
      threadId: binding.threadId ?? undefined,
      messageId: card.triggerMessageId,
      isGroup: binding.kind === 'group',
      isPassive: false,
      sawTextDelta: false,
      cancelled: false,
      finalized: false,
      startedAt: card.startedAt,
      reactionStarted: Boolean(card.reactionId),
      reactionRemoved: Boolean(card.reactionRemoved),
      ...(card.reactionId
        ? {
            reactionId: card.reactionId,
            reactionPromise: Promise.resolve(card.reactionId),
          }
        : {}),
      sawSkipReply: false,
    }
    this.activeRuns.set(card.sessionId, active)
    this.startTopicProgressCard(active, active.messageId ?? '', card)
  }

  private trackInflight<T>(task: Promise<T>): Promise<T> {
    const tracked = Promise.resolve(task)
      .catch((error) => {
        this.options.logger.warn(
          `[lark] Detached feedback task failed: ${errorMessage(error)}`,
        )
        return undefined as T
      })
      .finally(() => {
        this.inflightFinish.delete(tracked as Promise<void>)
      })
    this.inflightFinish.add(tracked as Promise<void>)
    return tracked
  }

  private persistActiveCard(
    active: ActiveRunFeedback,
    options?: { force?: boolean },
  ): void {
    if (
      !active.progressCardMessageId ||
      (!options?.force && (active.cancelled || active.finalized))
    ) {
      return
    }
    try {
      persistProgressCard(this.stateStore, {
        runId: active.runId,
        sessionId: active.sessionId,
        externalChatId: active.externalChatId,
        cardMessageId: active.progressCardMessageId,
        ...(active.messageId ? { triggerMessageId: active.messageId } : {}),
        ...(active.reactionId ? { reactionId: active.reactionId } : {}),
        startedAt: active.startedAt,
      })
    } catch (error) {
      this.options.logger.warn(
        `[lark] Failed to persist progress card record: ${errorMessage(error)}`,
      )
    }
  }

  handleCardAction(event: LarkCardAction): LarkCardResponse {
    const ignored: LarkCardResponse = {
      toast: {
        type: 'info',
        content: 'This control is unavailable or has expired.',
      },
    }
    const value = event.action?.value
    if (this.stopped || !value || typeof value !== 'object') return ignored
    const { action, token } = value as { action?: unknown; token?: unknown }
    if (typeof token !== 'string') return ignored
    if (action === 'approval')
      return this.approvalCards.click(
        event,
        token,
        (value as { choice?: unknown }).choice,
      )
    if (action === 'queue' || action === 'steer' || action === 'stop')
      return this.controls.click(event, token, action)
    return ignored
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.reconcileRetryTimer) {
      clearTimeout(this.reconcileRetryTimer)
      this.reconcileRetryTimer = undefined
      this.reconcileRetryAt = undefined
    }
    this.unsubEvents?.()
    this.unsubEvents = undefined
    this.unsubDeltas?.()
    this.unsubDeltas = undefined
    this.unsubRecovery?.()
    this.unsubRecovery = undefined
    this.pendingAcks.clear()

    const pendingOutboxCancels = [...this.awaitingOutbox.values()].map((item) =>
      item.cancel(),
    )
    this.awaitingOutbox.clear()

    const liveRuns = [...this.activeRuns.values()]
    this.activeRuns.clear()
    const teardownTasks = liveRuns.map((active) =>
      cancelRunFeedback(this.transport, active),
    )

    await Promise.allSettled([
      this.approvalCards.stop(),
      ...pendingOutboxCancels,
      ...teardownTasks,
      ...this.inflightFinish,
    ])
  }

  private resolveLarkBinding(
    sessionId: string,
    externalChatId?: string,
    threadId?: string,
  ): ChannelBinding | undefined {
    return resolveActiveLarkBinding({
      ctx: this.ctx,
      stateStore: this.stateStore,
      sessionId,
      externalChatId,
      threadId,
      isChatEnabled: this.options.isChatEnabled,
      logger: this.options.logger,
    })
  }

  private findActiveRunByInboxEventId(
    inboxEventId: string,
  ): ActiveRunFeedback | undefined {
    for (const active of this.activeRuns.values()) {
      if (active.inboxEventIds?.includes(inboxEventId)) {
        return active
      }
    }
    return undefined
  }

  private findActiveRunByRoute(
    externalChatId: string,
    threadId?: string,
  ): ActiveRunFeedback | undefined {
    for (const active of this.activeRuns.values()) {
      if (
        active.externalChatId === externalChatId &&
        (active.threadId ?? undefined) === (threadId ?? undefined)
      ) {
        return active
      }
    }
    return undefined
  }

  private startTopicProgressCard(
    active: ActiveRunFeedback,
    messageId: string,
    persisted?: PersistedProgressCard,
  ): void {
    if (active.progressPromise) return
    const token = this.controls.topic({
      sessionId: active.sessionId,
      runId: active.runId,
      externalChatId: active.externalChatId,
      threadId: active.threadId,
      cardMessageId: persisted?.cardMessageId,
    })
    const card = topicRunCard(token)
    const createProgress = (cardMessageId: string) =>
      new LarkProgress(
        this.transport,
        cardMessageId,
        card,
        async (error) => {
          this.options.logger.warn(
            `[lark] Progress card update failed: ${errorMessage(error)}`,
          )
        },
        { startedAt: persisted?.startedAt ?? active.startedAt },
      )
    if (persisted) {
      const prog = createProgress(persisted.cardMessageId)
      active.progress = prog
      active.progressCardMessageId = persisted.cardMessageId
      active.progressPromise = Promise.resolve()
      prog.republish(card)
      return
    }
    active.progressPromise = this.transport
      .sendCard(active.externalChatId, card, messageId)
      .then((cardMessageId) => {
        this.controls.received(token, cardMessageId)
        active.progressCardMessageId = cardMessageId
        if (this.stopped) {
          this.persistActiveCard(active, { force: true })
          return
        }
        if (active.cancelled) {
          const cancelledOutcome = active.silent ? 'silent' : 'stopped'
          void this.trackInflight(
            this.transport
              .patchCard(
                cardMessageId,
                buildTerminalProgressCard(cancelledOutcome, active.startedAt),
              )
              .catch((error) => {
                this.options.logger.warn(
                  `[lark] Cancelled progress card retirement failed: ${errorMessage(error)}`,
                )
              }),
          )
          return
        }
        const prog = createProgress(cardMessageId)
        active.progress = prog
        if (!active.finalized) {
          this.persistActiveCard(active)
        }
      })
      .catch((error) => {
        this.controls.forget(token)
        this.options.logger.warn(
          `[lark] Topic control card failed: ${errorMessage(error)}`,
        )
      })
  }

  private ensureReaction(active: ActiveRunFeedback): void {
    if (
      this.stopped ||
      active.reactionStarted ||
      active.reactionRemoved ||
      !active.isGroup ||
      !active.messageId
    ) {
      return
    }
    active.reactionStarted = true
    active.reactionPromise = this.transport
      .addReaction(active.messageId, 'OnIt')
      .then(async (id) => {
        if (
          (this.stopped || active.reactionRemoved) &&
          active.messageId &&
          id
        ) {
          await this.transport
            .removeReaction(active.messageId, id)
            .catch(() => {})
          return undefined
        }
        if (id) {
          active.reactionId = id
          this.persistActiveCard(active)
        }
        return id
      })
      .catch((error) => {
        this.options.logger.warn(
          `[lark] Feedback failed: ${errorMessage(error)}`,
        )
        return undefined
      })
  }

  private onStreamDelta(delta: StreamDeltaEvent): void {
    if (this.stopped || delta.type !== 'text_delta') return
    const active = this.activeRuns.get(delta.sessionId)
    if (!active || active.runId !== delta.runId) return
    if (delta.delta) {
      active.sawTextDelta = true
      if (active.isPassive && !active.sawSkipReply) {
        this.ensureReaction(active)
      }
    }
    active.progress?.recordTextDelta()
  }

  private onRuntimeEvent(event: RuntimeEvent): void {
    if (this.stopped) return
    if (
      event.type === 'approval_requested' ||
      event.type === 'approval_resolved'
    ) {
      this.approvalCards.reconcile(event.approvalId)
      return
    }
    if (event.type === 'run_finished') this.controls.expire(event.runId)
    if (event.type === 'run_started') {
      const binding = this.resolveLarkBinding(event.sessionId)
      if (!binding) return
      let pending: PendingAck | undefined
      let matchedPassive = false
      for (const inboxId of event.inboxEventIds ?? []) {
        const candidate = this.pendingAcks.get(inboxId)
        if (!candidate) continue
        this.pendingAcks.delete(inboxId)
        if (!candidate.passive) {
          pending = candidate
        } else {
          matchedPassive = true
          // Select the newest passive input in the batch to match outboxTargetFromInputs.
          if (!pending || pending.passive) pending = candidate
        }
      }
      const isPassive = Boolean(pending?.passive && matchedPassive)

      let persisted: PersistedProgressCard | undefined
      try {
        persisted = loadProgressCard(this.stateStore, event.runId)
      } catch (error) {
        this.options.logger.warn(
          `[lark] Failed to load persisted progress card: ${errorMessage(error)}`,
        )
      }
      const active: ActiveRunFeedback = {
        sessionId: event.sessionId,
        runId: event.runId,
        inboxEventIds: event.inboxEventIds,
        externalChatId: binding.externalId,
        threadId: binding.threadId ?? undefined,
        messageId:
          pending?.replyToId ??
          pending?.messageId ??
          persisted?.triggerMessageId,
        isGroup: binding.kind === 'group',
        isPassive,
        sawTextDelta: false,
        cancelled: false,
        finalized: false,
        startedAt: persisted?.startedAt ?? Date.now(),
        reactionStarted: Boolean(persisted?.reactionId),
        reactionRemoved: false,
        ...(persisted?.reactionId
          ? {
              reactionId: persisted.reactionId,
              reactionPromise: Promise.resolve(persisted.reactionId),
            }
          : {}),
        sawSkipReply: false,
      }
      const previous = this.activeRuns.get(event.sessionId)
      if (previous) {
        this.activeRuns.delete(event.sessionId)
        if (previous.runId !== event.runId) this.controls.expire(previous.runId)
        void cancelRunFeedback(this.transport, previous)
      }
      this.activeRuns.set(event.sessionId, active)

      if (!isPassive && binding.kind === 'group' && active.messageId) {
        this.ensureReaction(active)
      }

      if (persisted) {
        this.startTopicProgressCard(active, active.messageId ?? '', persisted)
      } else if (binding.threadId && active.messageId) {
        this.startTopicProgressCard(active, active.messageId)
      }
      if (this.stateStore) {
        this.reconcilePersistedCards()
      }
      return
    }

    const active = this.activeRuns.get(event.sessionId)
    if (!active || !('runId' in event) || active.runId !== event.runId) {
      if (event.type === 'run_finished' && !event.replyPending) {
        const outcome = mapRunEndOutcome(event.status, Boolean(event.silent))
        this.reconcilePersistedCards({ runId: event.runId, outcome })
      }
      return
    }

    if (event.type === 'tool_started') {
      active.progress?.recordToolStart(
        event.toolCallId,
        event.toolName,
        event.input,
      )
      return
    }

    if (event.type === 'tool_finished') {
      if (event.toolName === 'skip_reply' && !event.isError) {
        active.sawSkipReply = true
      }
      active.progress?.recordToolEnd(
        event.toolCallId,
        event.toolName,
        event.isError,
        event.details,
      )
      return
    }

    if (event.type === 'run_finished') {
      if (this.activeRuns.get(event.sessionId) === active) {
        this.activeRuns.delete(event.sessionId)
      }
      const outcome = mapRunEndOutcome(
        event.status,
        event.silent ?? active.sawSkipReply,
      )
      const finalize = (finalOutcome: LarkRunOutcome) => {
        this.reconcilingRuns.add(active.runId)
        return finalizeRunFeedback({
          transport: this.transport,
          stateStore: this.stateStore,
          active,
          outcome: finalOutcome,
          isStopped: () => this.stopped,
          logger: this.options.logger,
        }).finally(() => {
          this.reconcilingRuns.delete(active.runId)
        })
      }

      if (event.replyPending && outcome === 'done') {
        registerAwaitingOutboxFeedback({
          runId: event.runId,
          awaitingOutbox: this.awaitingOutbox,
          trackInflight: (task) => this.trackInflight(task),
          onFinalize: finalize,
          onCancel: () => cancelRunFeedback(this.transport, active),
        })
        return
      }

      if (
        event.status === 'failed' &&
        !event.replyPending &&
        !event.silent &&
        !active.sawSkipReply &&
        active.isGroup &&
        !active.threadId &&
        !active.isPassive &&
        active.inboxEventIds?.length
      ) {
        try {
          this.stateStore?.enqueueMentionFailureNotice({
            sessionId: active.sessionId,
            runId: active.runId,
            inboxEventIds: active.inboxEventIds,
            text:
              event.errorHint === PROVIDER_SAFETY_HINT
                ? PROVIDER_SAFETY_HINT
                : 'I couldn’t complete this request. The bot operator can check what went wrong.',
          })
        } catch (error) {
          this.options.logger.warn(
            `[lark] Failed to queue failure notice: ${errorMessage(error)}`,
          )
        }
      }
      this.trackInflight(finalize(outcome))
    }
  }
}
