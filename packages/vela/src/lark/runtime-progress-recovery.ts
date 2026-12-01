import { createHash, randomUUID } from 'node:crypto'
import type { ChannelAdapterStateStore } from '../runtime/channel-state.ts'
import type {
  ChannelAdapterContext,
  ChannelBinding,
} from '../runtime/channels.ts'
import type { VelaLogger } from '../shared/logger.ts'
import {
  type LarkCard,
  resolvedRunControlsCard,
  runControlsCard,
} from './cards.ts'
import { errorMessage } from './log.ts'
import {
  finishProgress,
  type LarkProgress,
  type LarkRunOutcome,
} from './progress.ts'
import type { LarkTransport } from './transport.ts'

export interface PersistedProgressCard {
  runId: string
  sessionId: string
  externalChatId: string
  cardMessageId: string
  triggerMessageId?: string
  reactionId?: string
  startedAt: number
  cardPatched?: boolean
  reactionRemoved?: boolean
  outcomeReactionAdded?: boolean
  reconcileAttempts?: number
  nextRetryAt?: number
}

const PROGRESS_CARD_PREFIX = 'progress_card:'
const TERMINAL_RETRY_DELAYS = [1_000, 2_000] as const
const MAX_RECONCILE_PASSES = 5
const CROSS_PASS_BACKOFF_MS = [30_000, 120_000, 300_000, 900_000] as const

function progressCardKey(runId: string): string {
  return `${PROGRESS_CARD_PREFIX}${runId}`
}

export function persistProgressCard(
  store: ChannelAdapterStateStore | undefined,
  card: PersistedProgressCard,
): void {
  store?.set(progressCardKey(card.runId), card)
}

export function loadProgressCard(
  store: ChannelAdapterStateStore | undefined,
  runId: string,
): PersistedProgressCard | undefined {
  return store?.get<PersistedProgressCard>(progressCardKey(runId))
}

function deleteProgressCard(
  store: ChannelAdapterStateStore | undefined,
  runId: string,
): void {
  store?.delete(progressCardKey(runId))
}

function listProgressCards(
  store: ChannelAdapterStateStore | undefined,
): PersistedProgressCard[] {
  return (
    store
      ?.list<PersistedProgressCard>(PROGRESS_CARD_PREFIX)
      .map((entry) => entry.value) ?? []
  )
}

type PersistedCardOutcome =
  | 'done'
  | 'failed'
  | 'stopped'
  | 'silent'
  | 'running'
  | 'awaiting_outbox'

type TerminalCardOutcome = 'done' | 'failed' | 'stopped' | 'silent'

function resolvePersistedCardOutcome(
  runStatus: string | null,
  outboxStatus: string | null,
  silent: boolean,
): PersistedCardOutcome {
  if (outboxStatus === 'pending' || outboxStatus === 'sending') {
    return 'awaiting_outbox'
  }
  if (outboxStatus === 'sent') return 'done'
  if (outboxStatus === 'failed') return 'failed'
  if (runStatus === 'running' || runStatus === 'queued') return 'running'
  if (silent) return 'silent'
  if (runStatus === 'stopped') return 'stopped'
  if (
    runStatus === 'failed' ||
    runStatus === 'interrupted' ||
    runStatus === null
  ) {
    return 'failed'
  }
  return 'done'
}

function isPermanentLarkFeedbackError(error: unknown): boolean {
  const msg = errorMessage(error)
  return /\b(404|230002|230011|230072|230073|230099|231003)\b|not found|deleted|withdrawn|expired|14\s*days?/i.test(
    msg,
  )
}

export function buildTerminalProgressCard(
  outcome: TerminalCardOutcome,
  startedAt: number,
  nowMs = Date.now(),
): LarkCard {
  const stage = {
    done: 'Finished',
    failed: 'Failed',
    stopped: 'Stopped',
    silent: 'No reply',
  }[outcome]
  const seconds = Math.max(0, Math.floor((nowMs - startedAt) / 1000))
  const elapsed = `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: stage } },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: `${stage} · ${elapsed}`,
        },
      ],
    },
  }
}

async function finalizePersistedProgressCard(params: {
  transport: LarkTransport
  store: ChannelAdapterStateStore | undefined
  card: PersistedProgressCard
  outcome: TerminalCardOutcome
  logger: VelaLogger
  isStopped: () => boolean
  retryDelays?: readonly number[]
  onScheduleRetry?: (nextRetryAt: number) => void
}): Promise<void> {
  const {
    transport,
    store,
    card,
    outcome,
    logger,
    isStopped,
    retryDelays = TERMINAL_RETRY_DELAYS,
    onScheduleRetry,
  } = params
  if (isStopped()) return

  const state: PersistedProgressCard = { ...card }
  const saveState = () => {
    try {
      persistProgressCard(store, state)
    } catch (error) {
      logger.warn(
        `[lark] Failed to update progress card record: ${errorMessage(error)}`,
      )
    }
  }

  let reactionPermanentFail = false
  if (state.triggerMessageId && state.reactionId) {
    if (!state.reactionRemoved) {
      try {
        await transport.removeReaction(state.triggerMessageId, state.reactionId)
        state.reactionRemoved = true
        saveState()
      } catch (error) {
        if (isPermanentLarkFeedbackError(error)) {
          state.reactionRemoved = true
          saveState()
        }
        logger.warn(
          `[lark] Recovered reaction removal failed: ${errorMessage(error)}`,
        )
      }
    }
    if (
      !isStopped() &&
      outcome !== 'silent' &&
      state.reactionRemoved &&
      !state.outcomeReactionAdded
    ) {
      try {
        await transport.addReaction(
          state.triggerMessageId,
          outcome === 'done' ? 'DONE' : 'CrossMark',
        )
        state.outcomeReactionAdded = true
        saveState()
      } catch (error) {
        if (isPermanentLarkFeedbackError(error)) {
          reactionPermanentFail = true
        }
        logger.warn(
          `[lark] Recovered outcome reaction failed: ${errorMessage(error)}`,
        )
      }
    }
  }

  let cardPermanentFail = false
  if (!state.cardPatched && !isStopped()) {
    const terminalCard = buildTerminalProgressCard(outcome, state.startedAt)
    for (let attempt = 0; ; attempt++) {
      if (isStopped()) return
      try {
        await transport.patchCard(state.cardMessageId, terminalCard)
        state.cardPatched = true
        saveState()
        break
      } catch (error) {
        if (isPermanentLarkFeedbackError(error)) {
          cardPermanentFail = true
          logger.warn(
            `[lark] Recovered progress card permanently unpatchable: ${errorMessage(error)}`,
          )
          break
        }
        const delay = retryDelays[attempt]
        if (delay === undefined) {
          logger.warn(
            `[lark] Recovered progress card update failed: ${errorMessage(error)}`,
          )
          break
        }
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
    }
  }

  if (isStopped()) return
  const needsReaction = Boolean(state.triggerMessageId && state.reactionId)
  const reactionDone =
    !needsReaction ||
    reactionPermanentFail ||
    (Boolean(state.reactionRemoved) &&
      (outcome === 'silent' || Boolean(state.outcomeReactionAdded)))
  const cardDone = Boolean(state.cardPatched) || cardPermanentFail

  if (cardDone && reactionDone) {
    try {
      deleteProgressCard(store, state.runId)
    } catch (error) {
      logger.warn(
        `[lark] Failed to delete recovered progress card record: ${errorMessage(error)}`,
      )
    }
    return
  }

  const attempts = (state.reconcileAttempts ?? 0) + 1
  if (attempts >= MAX_RECONCILE_PASSES) {
    logger.warn(
      `[lark] Retiring persisted progress card ${state.runId} after ${attempts} failed reconciliation passes`,
    )
    try {
      deleteProgressCard(store, state.runId)
    } catch (error) {
      logger.warn(
        `[lark] Failed to retire persisted progress card record: ${errorMessage(error)}`,
      )
    }
    return
  }
  const backoff =
    CROSS_PASS_BACKOFF_MS[
      Math.min(attempts - 1, CROSS_PASS_BACKOFF_MS.length - 1)
    ]!
  state.reconcileAttempts = attempts
  state.nextRetryAt = Date.now() + backoff
  saveState()
  if (!isStopped()) {
    onScheduleRetry?.(state.nextRetryAt)
  }
}

function larkControlUuid(key: string, step: string): string {
  const combined = `${key}:${step}`
  if (combined.length <= 50) return combined
  return `${step}:${createHash('sha256').update(combined).digest('hex').slice(0, 42)}`
}

async function sendControlStopAck(params: {
  transport: LarkTransport
  externalChatId: string
  replyToId?: string
  key: string
}): Promise<void> {
  const uuid = larkControlUuid(params.key, 'stop-ack')
  if (params.replyToId) {
    await params.transport.reply(
      params.replyToId,
      'Stopped the current run.',
      uuid,
    )
  } else {
    await params.transport.send(
      params.externalChatId,
      'Stopped the current run.',
      uuid,
    )
  }
}

async function retireControlCard(params: {
  transport: LarkTransport
  cardPromise: Promise<string | undefined>
  state: 'queue' | 'steer' | 'stop' | 'expired'
  isStopped: () => boolean
  logger: VelaLogger
}): Promise<void> {
  try {
    const cardMessageId = await params.cardPromise
    if (!cardMessageId || params.isStopped()) return
    await params.transport.patchCard(
      cardMessageId,
      resolvedRunControlsCard(params.state),
    )
  } catch (error) {
    params.logger.warn(
      `[lark] Failed to retire control card: ${errorMessage(error)}`,
    )
  }
}

export interface RunFeedbackTarget {
  runId: string
  messageId?: string
  cancelled: boolean
  finalized: boolean
  silent?: boolean
  reactionRemoved: boolean
  reactionPromise?: Promise<string | undefined>
  progress?: LarkProgress
  progressPromise?: Promise<void>
}

export async function cancelRunFeedback(
  transport: LarkTransport,
  active: RunFeedbackTarget,
): Promise<void> {
  active.cancelled = true
  active.reactionRemoved = true
  if (active.progressPromise) {
    await active.progressPromise.catch(() => {})
  }
  await active.progress?.cancel().catch(() => {})
  if (active.reactionPromise && active.messageId) {
    const id = await active.reactionPromise.catch(() => undefined)
    if (id) {
      await transport.removeReaction(active.messageId, id).catch(() => {})
    }
  }
}

export async function finalizeRunFeedback(params: {
  transport: LarkTransport
  stateStore: ChannelAdapterStateStore | undefined
  active: RunFeedbackTarget
  outcome: LarkRunOutcome
  isStopped: () => boolean
  logger: VelaLogger
}): Promise<void> {
  const { transport, stateStore, active, outcome, isStopped, logger } = params
  let cardSettled = false
  try {
    if (outcome === 'silent') {
      active.cancelled = true
      active.silent = true
      active.reactionRemoved = true
    }
    if (active.progressPromise) {
      await active.progressPromise.catch(() => {})
    }
    const reactionId = active.reactionPromise
      ? await active.reactionPromise.catch(() => undefined)
      : undefined
    await finishProgress({
      transport,
      messageId: active.messageId,
      reactionId,
      progress: active.progress,
      outcome,
    })
    if (outcome === 'silent') {
      await active.progress?.cancel().catch(() => {})
    }
    cardSettled = true
  } catch (error) {
    logger.warn(`[lark] Run feedback completion failed: ${errorMessage(error)}`)
    // Retain persisted receipt if the terminal card patch itself failed so recovery can retry.
    cardSettled = !active.progress
  } finally {
    active.finalized = true
    if (cardSettled && !isStopped()) {
      try {
        deleteProgressCard(stateStore, active.runId)
      } catch (error) {
        logger.warn(
          `[lark] Failed to clean up progress card record: ${errorMessage(error)}`,
        )
      }
    }
  }
}

export function registerAwaitingOutboxFeedback(params: {
  runId: string
  awaitingOutbox: Map<
    string,
    { settle: (ok: boolean) => void; cancel: () => Promise<void> }
  >
  trackInflight: <T>(task: Promise<T>) => Promise<T>
  onFinalize: (outcome: 'done' | 'failed') => Promise<void>
  onCancel: () => Promise<void>
}): void {
  const { runId, awaitingOutbox, trackInflight, onFinalize, onCancel } = params
  const waitPromise = new Promise<void>((resolve) => {
    let settled = false
    const resolveOnce = () => {
      if (settled) return
      settled = true
      resolve()
    }
    const timer = setTimeout(() => {
      // Stop blocking `inflightFinish` on slow outbox retries, but keep
      // `awaitingOutbox` registered so eventual delivery/failure settles cleanly.
      resolveOnce()
    }, 30_000)
    timer.unref?.()
    if (awaitingOutbox.size >= 512) {
      const oldestEntry = awaitingOutbox.entries().next().value
      if (oldestEntry) {
        const [oldestRunId, oldest] = oldestEntry
        awaitingOutbox.delete(oldestRunId)
        void trackInflight(oldest.cancel().catch(() => {}))
      }
    }
    awaitingOutbox.set(runId, {
      settle: (ok) => {
        clearTimeout(timer)
        void trackInflight(
          onFinalize(ok ? 'done' : 'failed').finally(resolveOnce),
        )
      },
      cancel: async () => {
        clearTimeout(timer)
        await onCancel()
        resolveOnce()
      },
    })
  })
  void trackInflight(waitPromise)
}

export function reconcilePersistedProgressCards(params: {
  transport: LarkTransport
  stateStore: ChannelAdapterStateStore | undefined
  reconcilingRuns: Set<string>
  isRunLive: (card: PersistedProgressCard) => boolean
  isTargetActive?: (card: PersistedProgressCard) => boolean
  isStopped: () => boolean
  trackInflight: <T>(task: Promise<T>) => Promise<T>
  logger: VelaLogger
  onAttachRunning?: (card: PersistedProgressCard) => void
  onScheduleRetry?: (nextRetryAt: number) => void
  overrideOutcome?: { runId: string; outcome: TerminalCardOutcome }
}): void {
  const {
    transport,
    stateStore,
    reconcilingRuns,
    isRunLive,
    isTargetActive,
    isStopped,
    trackInflight,
    logger,
    onAttachRunning,
    onScheduleRetry,
    overrideOutcome,
  } = params
  if (isStopped() || !stateStore) return
  let cards: PersistedProgressCard[]
  try {
    cards = overrideOutcome
      ? (() => {
          const one = loadProgressCard(stateStore, overrideOutcome.runId)
          return one ? [one] : []
        })()
      : listProgressCards(stateStore)
  } catch (error) {
    logger.warn(
      `[lark] Failed to read persisted progress cards: ${errorMessage(error)}`,
    )
    return
  }
  const now = Date.now()
  for (const card of cards) {
    if (reconcilingRuns.has(card.runId) || isRunLive(card)) continue
    let activeTarget = true
    try {
      activeTarget =
        stateStore.isTargetActive(card.externalChatId, card.sessionId) &&
        (isTargetActive ? isTargetActive(card) : true)
    } catch (error) {
      logger.warn(
        `[lark] Failed to check target binding for recovered card: ${errorMessage(error)}`,
      )
      continue
    }
    if (!activeTarget) continue
    let outcome: PersistedCardOutcome
    if (overrideOutcome) {
      outcome = overrideOutcome.outcome
    } else {
      try {
        const { runStatus, outboxStatus, silent } = stateStore.getRunOutcome(
          card.runId,
        )
        outcome = resolvePersistedCardOutcome(runStatus, outboxStatus, silent)
      } catch (error) {
        logger.warn(
          `[lark] Failed to read run outcome for recovered card: ${errorMessage(error)}`,
        )
        continue
      }
    }
    if (outcome === 'running') {
      onAttachRunning?.(card)
      continue
    }
    if (outcome === 'awaiting_outbox') continue
    if (
      !overrideOutcome &&
      typeof card.nextRetryAt === 'number' &&
      card.nextRetryAt > now
    ) {
      onScheduleRetry?.(card.nextRetryAt)
      continue
    }
    reconcilingRuns.add(card.runId)
    void trackInflight(
      finalizePersistedProgressCard({
        transport,
        store: stateStore,
        card,
        outcome,
        logger,
        isStopped,
        onScheduleRetry,
      }).finally(() => {
        reconcilingRuns.delete(card.runId)
      }),
    )
  }
}

export function executeCardControlAction(params: {
  action: 'queue' | 'steer' | 'stop'
  token: string
  entry: {
    sessionId: string
    inboxEventId?: string
    replyToId?: string
    externalChatId: string
    isTopic: boolean
    text: string
    retireCard?: (state: 'queue' | 'steer' | 'stop' | 'expired') => void
  }
  ctx: ChannelAdapterContext
  transport: LarkTransport
  isStopped: () => boolean
  trackInflight: <T>(task: Promise<T>) => Promise<T>
}): void {
  const { action, token, entry, ctx, transport, isStopped, trackInflight } =
    params
  if (action === 'queue') {
    if (!entry.isTopic) entry.retireCard?.('queue')
    return
  }
  if (action === 'stop') {
    if (entry.inboxEventId) {
      ctx.discardInboxEvent?.(entry.inboxEventId)
    }
    trackInflight(
      Promise.resolve(
        ctx.stopSession?.(entry.sessionId, 'lark_card_stop'),
      ).then(async (stopped) => {
        if (isStopped() || entry.isTopic) return
        if (stopped === false) {
          entry.retireCard?.('expired')
          return
        }
        entry.retireCard?.('stop')
        await sendControlStopAck({
          transport,
          externalChatId: entry.externalChatId,
          replyToId: entry.replyToId,
          key: entry.inboxEventId ?? token,
        })
      }),
    )
    return
  }
  if (entry.text) {
    const steerPromise =
      entry.inboxEventId && ctx.steerInboxEvent
        ? ctx.steerInboxEvent(entry.sessionId, entry.inboxEventId, entry.text)
        : Promise.resolve(ctx.steerSession?.(entry.sessionId, entry.text)).then(
            () => true,
          )
    trackInflight(
      steerPromise.then((steered) => {
        if (isStopped() || entry.isTopic) return
        entry.retireCard?.(steered ? 'steer' : 'queue')
      }),
    )
    return
  }
  if (!entry.isTopic) entry.retireCard?.('queue')
}

export interface ControlEntry {
  sessionId: string
  runId: string
  inboxEventId?: string
  replyToId?: string
  externalChatId: string
  isTopic: boolean
  isDirect: boolean
  text: string
  handled: boolean
  retireCard?: (state: 'queue' | 'steer' | 'stop' | 'expired') => void
  clear: () => void
}

export function resolveActiveLarkBinding(params: {
  ctx: ChannelAdapterContext
  stateStore: ChannelAdapterStateStore | undefined
  sessionId: string
  isChatEnabled: (chatId: string) => boolean
  logger: VelaLogger
}): ChannelBinding | undefined {
  const { ctx, stateStore, sessionId, isChatEnabled, logger } = params
  const bindings = ctx.listBindings?.({
    channel: 'lark',
    enabledOnly: true,
  })
  if (!bindings?.length) return undefined
  let binding = bindings.find((b) => b.sessionId === sessionId)
  if (!binding) {
    const session = ctx.getSession?.(sessionId)
    if (session?.projectId && session.kind === 'hub') {
      binding = bindings.find(
        (b) => b.projectId === session.projectId && !b.threadId,
      )
    }
  }
  if (!binding) return undefined
  if (binding.kind === 'group' && !isChatEnabled(binding.externalId)) {
    return undefined
  }
  if (stateStore) {
    try {
      if (!stateStore.isTargetActive(binding.externalId, sessionId)) {
        return undefined
      }
    } catch (error) {
      logger.warn(
        `[lark] Failed to verify active target binding: ${errorMessage(error)}`,
      )
      return undefined
    }
  }
  return binding
}

export function launchIdleControlsCard(params: {
  transport: LarkTransport
  controls: Map<string, ControlEntry>
  active: { sessionId: string; runId: string; controlTokens: Set<string> }
  input: {
    inboxEventId: string
    externalChatId: string
    messageId?: string
    replyToId?: string
    text: string
    isDirect: boolean
  }
  isStopped: () => boolean
  trackInflight: <T>(task: Promise<T>) => Promise<T>
  logger: VelaLogger
}): void {
  const {
    transport,
    controls,
    active,
    input,
    isStopped,
    trackInflight,
    logger,
  } = params
  const token = randomUUID()
  const replyTarget = input.isDirect
    ? undefined
    : (input.replyToId ?? input.messageId)
  const ackTarget = input.isDirect
    ? input.replyToId
    : (input.replyToId ?? input.messageId)
  const entry: ControlEntry = {
    sessionId: active.sessionId,
    runId: active.runId,
    inboxEventId: input.inboxEventId,
    replyToId: ackTarget,
    externalChatId: input.externalChatId,
    isTopic: false,
    isDirect: input.isDirect,
    text: input.text,
    handled: false,
    clear: () => {
      controls.delete(token)
      active.controlTokens.delete(token)
    },
  }
  controls.set(token, entry)
  active.controlTokens.add(token)
  const cardPromise = transport
    .sendCard(input.externalChatId, runControlsCard(token), replyTarget)
    .catch((error) => {
      entry.clear()
      logger.warn(`[lark] Control card failed: ${errorMessage(error)}`)
      return undefined
    })
  let retired = false
  entry.retireCard = (state) => {
    if (retired) return
    retired = true
    trackInflight(
      retireControlCard({
        transport,
        cardPromise,
        state,
        isStopped,
        logger,
      }),
    )
  }
}
