import { createHash } from 'node:crypto'
import type { ChannelAdapterStateStore } from '../runtime/channel-state.ts'
import type { ChannelAdapterContext } from '../runtime/channels.ts'
import type { VelaLogger } from '../shared/logger.ts'
import { type LarkCard, resolvedRunControlsCard } from './cards.ts'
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
}

const PROGRESS_CARD_PREFIX = 'progress_card:'
const TERMINAL_RETRY_DELAYS = [1_000, 2_000] as const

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

export function deleteProgressCard(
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

function resolvePersistedCardOutcome(
  runStatus: string | null,
  outboxStatus: string | null,
): 'done' | 'failed' | 'stopped' | 'pending' {
  if (outboxStatus === 'pending' || outboxStatus === 'sending') {
    return 'pending'
  }
  if (outboxStatus === 'sent') return 'done'
  if (outboxStatus === 'failed') return 'failed'
  if (runStatus === 'running' || runStatus === 'queued') return 'pending'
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

function buildTerminalProgressCard(
  outcome: 'done' | 'failed' | 'stopped',
  startedAt: number,
  nowMs = Date.now(),
): LarkCard {
  const stage = { done: 'Finished', failed: 'Failed', stopped: 'Stopped' }[
    outcome
  ]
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
  outcome: 'done' | 'failed' | 'stopped'
  logger: VelaLogger
  isStopped: () => boolean
  retryDelays?: readonly number[]
}): Promise<void> {
  const {
    transport,
    store,
    card,
    outcome,
    logger,
    isStopped,
    retryDelays = TERMINAL_RETRY_DELAYS,
  } = params
  if (isStopped()) return

  if (card.triggerMessageId && card.reactionId) {
    try {
      await transport.removeReaction(card.triggerMessageId, card.reactionId)
      await transport.addReaction(
        card.triggerMessageId,
        outcome === 'done' ? 'DONE' : 'CrossMark',
      )
    } catch (error) {
      logger.warn(
        `[lark] Recovered reaction update failed: ${errorMessage(error)}`,
      )
    }
  }

  if (isStopped()) return
  const terminalCard = buildTerminalProgressCard(outcome, card.startedAt)
  for (let attempt = 0; ; attempt++) {
    if (isStopped()) return
    try {
      await transport.patchCard(card.cardMessageId, terminalCard)
      try {
        deleteProgressCard(store, card.runId)
      } catch (error) {
        logger.warn(
          `[lark] Failed to delete recovered progress card record: ${errorMessage(error)}`,
        )
      }
      return
    } catch (error) {
      const delay = retryDelays[attempt]
      if (delay === undefined) {
        logger.warn(
          `[lark] Recovered progress card update failed: ${errorMessage(error)}`,
        )
        return
      }
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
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

export async function retireControlCard(params: {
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
  overrideOutcome?: { runId: string; outcome: 'done' | 'failed' | 'stopped' }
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
    let outcome: 'done' | 'failed' | 'stopped' | 'pending'
    if (overrideOutcome) {
      outcome = overrideOutcome.outcome
    } else {
      try {
        const { runStatus, outboxStatus } = stateStore.getRunOutcome(card.runId)
        outcome = resolvePersistedCardOutcome(runStatus, outboxStatus)
      } catch (error) {
        logger.warn(
          `[lark] Failed to read run outcome for recovered card: ${errorMessage(error)}`,
        )
        continue
      }
    }
    if (outcome === 'pending') continue
    reconcilingRuns.add(card.runId)
    void trackInflight(
      finalizePersistedProgressCard({
        transport,
        store: stateStore,
        card,
        outcome,
        logger,
        isStopped,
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
