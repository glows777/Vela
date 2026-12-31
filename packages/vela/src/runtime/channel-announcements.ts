import type { VelaDatabase } from '../db/index.ts'
import { errorMessage, type VelaLogger } from '../shared/logger.ts'
import type { ChannelAdapter } from './channels.ts'
import type { DriverInboxItem } from './driver.ts'
import type { OutboxTarget } from './worker.ts'

function buildAnnouncementText(item: DriverInboxItem): string | undefined {
  const p = item.payload
  if (item.source === 'timer' && p.kind === 'routine') {
    const firedMs = Date.parse(String(p.firedAt ?? ''))
    const scheduledMs = Date.parse(String(p.scheduledAt ?? ''))
    const lateByMs =
      Number.isFinite(firedMs) && Number.isFinite(scheduledMs)
        ? Math.max(0, firedMs - scheduledMs)
        : 0
    const late =
      lateByMs > 0 ? `; late by ${Math.ceil(lateByMs / 1000)} seconds` : ''
    const creator =
      typeof p.creatorName === 'string' && p.creatorName.trim()
        ? p.creatorName.trim()
        : 'Vela'
    return `⏰ ${String(p.message ?? '')} (set by ${creator}${late})`
  }
  return undefined
}

/**
 * Posts a required top-level group announcement (routine `⏰` header) before invoking
 * the agent driver. If announcement fails or the channel/binding is disabled, skips the turn cleanly.
 */
export async function prepareTurnAnnouncement(params: {
  db: VelaDatabase
  runId: string
  trigger: string
  inputs: DriverInboxItem[]
  outboxTarget: OutboxTarget | undefined
  getChannelAdapter: (name: string) => ChannelAdapter | undefined
  isChannelEnabled?: (name: string) => boolean
  abortSignal?: AbortSignal
  logger: VelaLogger
}): Promise<{
  skipTurn: boolean
  outboxTarget: OutboxTarget | undefined
  inputs: DriverInboxItem[]
}> {
  const {
    db,
    runId,
    inputs,
    outboxTarget,
    getChannelAdapter,
    isChannelEnabled,
    abortSignal,
    logger,
  } = params
  if (!outboxTarget || outboxTarget.threadId || outboxTarget.replyToMessageId) {
    return { skipTurn: false, outboxTarget, inputs }
  }
  let triggerItem: DriverInboxItem | undefined
  let text: string | undefined
  for (let i = inputs.length - 1; i >= 0; i--) {
    const candidate = inputs[i]!
    const p = candidate.payload
    if (
      p.channel !== outboxTarget.channel ||
      p.externalChatId !== outboxTarget.externalChatId ||
      (typeof p.threadId === 'string' ? p.threadId : undefined) !==
        outboxTarget.threadId
    ) {
      continue
    }
    const built = buildAnnouncementText(candidate)
    if (built !== undefined) {
      triggerItem = candidate
      text = built
      break
    }
  }
  if (!triggerItem || !text) {
    return { skipTurn: false, outboxTarget, inputs }
  }
  if (isChannelEnabled && !isChannelEnabled(outboxTarget.channel)) {
    logger.warn(
      `[${outboxTarget.channel}] Announcement skipped: channel is disabled`,
    )
    return { skipTurn: true, outboxTarget: undefined, inputs }
  }
  const rootBinding = db.get<{ kind: string; enabled: number }>(
    `SELECT kind, enabled FROM channel_bindings
     WHERE channel = ? AND external_id = ? AND thread_id IS NULL
     ORDER BY created_at ASC, rowid ASC LIMIT 1`,
    outboxTarget.channel,
    outboxTarget.externalChatId,
  )
  if (rootBinding?.kind === 'direct') {
    return { skipTurn: false, outboxTarget, inputs }
  }
  if (rootBinding && rootBinding.enabled === 0) {
    logger.warn(
      `[${outboxTarget.channel}] Announcement skipped: binding is disabled`,
    )
    return { skipTurn: true, outboxTarget: undefined, inputs }
  }
  const adapter = getChannelAdapter(outboxTarget.channel)
  if (!adapter?.announce) {
    return { skipTurn: false, outboxTarget, inputs }
  }

  const receiptKey = `announce_receipt:${triggerItem.id}`
  const existing = db.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    receiptKey,
  )
  let replyToMessageId: string | undefined
  if (existing) {
    try {
      const parsed = JSON.parse(existing.value_json) as {
        externalMessageId?: unknown
      }
      if (
        typeof parsed.externalMessageId === 'string' &&
        parsed.externalMessageId
      ) {
        replyToMessageId = parsed.externalMessageId
      }
    } catch {}
  }

  if (!replyToMessageId) {
    try {
      const timeoutSignal = AbortSignal.timeout(30_000)
      const signal = abortSignal
        ? AbortSignal.any([abortSignal, timeoutSignal])
        : timeoutSignal
      const result = await adapter.announce({
        externalChatId: outboxTarget.externalChatId,
        text,
        idempotencyKey: triggerItem.id,
        signal,
      })
      replyToMessageId = result?.externalMessageId
      if (!replyToMessageId) {
        logger.warn(
          `[${outboxTarget.channel}] Announcement skipped: top-level delivery requires a message receipt`,
        )
        return { skipTurn: true, outboxTarget: undefined, inputs }
      }
      db.run(
        `INSERT INTO kv_meta (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        receiptKey,
        JSON.stringify({ externalMessageId: replyToMessageId }),
        new Date().toISOString(),
      )
    } catch (error) {
      logger.warn(
        `[${outboxTarget.channel}] Announcement failed: ${errorMessage(error)}`,
      )
      return { skipTurn: true, outboxTarget: undefined, inputs }
    }
  }

  const nextTarget: OutboxTarget = { ...outboxTarget, replyToMessageId }
  db.run(
    `INSERT INTO kv_meta (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    `run_target:${runId}`,
    JSON.stringify(nextTarget),
    new Date().toISOString(),
  )
  const nextInputs = inputs.map((item) =>
    item.id === triggerItem!.id
      ? {
          ...item,
          payload: { ...item.payload, replyToMessageId },
        }
      : item,
  )
  return { skipTurn: false, outboxTarget: nextTarget, inputs: nextInputs }
}
