import type { VelaDatabase } from '../db/index.ts'
import { isChannelEnabledInDb } from './channel-ingress.ts'
import type {
  ChannelAdapterContext,
  ChannelInboundMessage,
} from './channels.ts'
import { enqueueOutboxInTx } from './outbox.ts'

export interface ChannelAdapterStateStore {
  get<T>(key: string): T | undefined
  set(key: string, value: unknown): void
  delete(key: string): boolean
  list<T>(prefix: string): Array<{ key: string; value: T }>
  getRunOutcome(runId: string): {
    runStatus: string | null
    outboxStatus: string | null
    silent: boolean
  }
  enqueueMentionFailureNotice(input: {
    sessionId: string
    runId: string
    inboxEventIds: readonly string[]
    text: string
  }): void
  isControlPending(
    sessionId: string,
    runId: string,
    inboxEventId?: string,
  ): boolean
  isTargetActive(
    externalChatId: string,
    sessionId: string,
    bindingId?: string,
  ): boolean
  onRecoveryComplete(listener: () => void): () => void
}

const CONTEXT_STATE_STORES = new WeakMap<
  ChannelAdapterContext,
  ChannelAdapterStateStore
>()
const RECOVERY_LISTENERS = new WeakMap<VelaDatabase, Set<() => void>>()

function prefixKey(channel: string, key: string): string {
  return `channel_state:${channel}:${key}`
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&')
}

export function isRunControlPending(
  db: VelaDatabase,
  sessionId: string,
  runId: string,
  inboxEventId?: string,
) {
  return (
    db.open &&
    Boolean(
      db.get(
        `SELECT id FROM runs WHERE session_id = ? AND id = ? AND status = 'running'
           AND (? IS NULL OR EXISTS (SELECT 1 FROM inbox_events WHERE session_id = ? AND id = ? AND status = 'pending'))`,
        sessionId,
        runId,
        inboxEventId ?? null,
        sessionId,
        inboxEventId ?? null,
      ),
    )
  )
}

export function attachChannelAdapterStateStore(
  ctx: ChannelAdapterContext,
  db: VelaDatabase,
  channel: string,
): void {
  const basePrefix = `channel_state:${channel}:`
  const store: ChannelAdapterStateStore = {
    get<T>(key: string): T | undefined {
      if (!db.open) return undefined
      const row = db.get<{ value_json: string }>(
        'SELECT value_json FROM kv_meta WHERE key = ?',
        prefixKey(channel, key),
      )
      if (!row) return undefined
      try {
        return JSON.parse(row.value_json) as T
      } catch {
        return undefined
      }
    },
    set(key: string, value: unknown): void {
      if (!db.open) return
      db.run(
        `INSERT INTO kv_meta (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        prefixKey(channel, key),
        JSON.stringify(value),
        new Date().toISOString(),
      )
    },
    delete(key: string): boolean {
      return (
        db.open &&
        db.run('DELETE FROM kv_meta WHERE key = ?', prefixKey(channel, key))
          .changes === 1
      )
    },
    list<T>(prefix: string): Array<{ key: string; value: T }> {
      if (!db.open) return []
      const fullPrefix = `${basePrefix}${prefix}`
      const rows = db.all<{ key: string; value_json: string }>(
        `SELECT key, value_json FROM kv_meta WHERE key LIKE ? ESCAPE '\\'`,
        `${escapeLike(fullPrefix)}%`,
      )
      const results: Array<{ key: string; value: T }> = []
      for (const row of rows) {
        try {
          results.push({
            key: row.key.slice(basePrefix.length),
            value: JSON.parse(row.value_json) as T,
          })
        } catch {
          // Ignore malformed JSON entries
        }
      }
      return results
    },
    getRunOutcome(runId: string): {
      runStatus: string | null
      outboxStatus: string | null
      silent: boolean
    } {
      if (!db.open) {
        return { runStatus: null, outboxStatus: null, silent: false }
      }
      const runRow = db.get<{ status: string }>(
        'SELECT status FROM runs WHERE id = ?',
        runId,
      )
      const outboxRow = db.get<{ status: string }>(
        `SELECT status FROM outbox
         WHERE run_id = ? AND kind = 'reply'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        runId,
      )
      const finishedRow = db.get<{ payload_json: string }>(
        `SELECT payload_json FROM events
         WHERE run_id = ? AND type = 'run_finished'
         ORDER BY seq DESC LIMIT 1`,
        runId,
      )
      let silent = false
      if (finishedRow) {
        try {
          const parsed = JSON.parse(finishedRow.payload_json) as {
            silent?: unknown
          }
          silent = parsed?.silent === true
        } catch {
          silent = false
        }
      }
      return {
        runStatus: runRow?.status ?? null,
        outboxStatus: outboxRow?.status ?? null,
        silent,
      }
    },
    enqueueMentionFailureNotice({ runId, inboxEventIds, sessionId, text }) {
      db.transaction(() => {
        // Queued mentions can outlive the adapter's in-memory acknowledgements.
        // Match the newest explicit channel input in this turn, even after restart.
        const row = db.get<{ payload_json: string }>(
          `SELECT i.payload_json FROM json_each(?) batch
           JOIN inbox_events i ON i.id = batch.value
           WHERE i.run_id = ? AND i.session_id = ? AND i.source = 'channel'
             AND i.wake = 1 AND i.passive = 0
           ORDER BY batch.key DESC LIMIT 1`,
          JSON.stringify(inboxEventIds),
          runId,
          sessionId,
        )
        if (!row) return
        const input = JSON.parse(row.payload_json) as ChannelInboundMessage
        if (
          input.channel !== channel ||
          input.kind !== 'group' ||
          input.threadId ||
          !input.mentioned ||
          !input.messageId ||
          input.senderId.startsWith('sdk:')
        )
          return
        // Keep the notice separate from assistant delivery receipts. Its stable
        // outbox ID also supplies the transport UUID across retries and recovery.
        const id = `failure:${runId}`
        if (
          db.get(
            `SELECT 1 FROM outbox WHERE id = ? OR (run_id = ? AND kind = 'reply') LIMIT 1`,
            id,
            runId,
          )
        )
          return
        enqueueOutboxInTx(db, {
          id,
          sessionId,
          channel,
          text,
          externalChatId: input.externalChatId,
          replyToMessageId: input.messageId,
        })
      })
    },
    isControlPending: (sessionId, runId, inboxEventId) =>
      isRunControlPending(db, sessionId, runId, inboxEventId),
    isTargetActive(
      externalChatId: string,
      sessionId: string,
      bindingId?: string,
    ): boolean {
      if (!db.open || !isChannelEnabledInDb(db, channel)) return false
      const root = db.get<{ enabled: number }>(
        `SELECT enabled FROM channel_bindings
         WHERE channel = ? AND external_id = ? AND thread_id IS NULL
         LIMIT 1`,
        channel,
        externalChatId,
      )
      if (root && root.enabled === 0) return false
      const sessionBinding = db.get<{ enabled: number }>(
        `SELECT enabled FROM channel_bindings
         WHERE channel = ? AND external_id = ? AND session_id = ?
           AND (? IS NULL OR id = ?)
         LIMIT 1`,
        channel,
        externalChatId,
        sessionId,
        bindingId ?? null,
        bindingId ?? null,
      )
      if (sessionBinding) return sessionBinding.enabled === 1
      return Boolean(root && root.enabled === 1)
    },
    onRecoveryComplete(listener: () => void): () => void {
      let listeners = RECOVERY_LISTENERS.get(db)
      if (!listeners) {
        listeners = new Set()
        RECOVERY_LISTENERS.set(db, listeners)
      }
      listeners.add(listener)
      return () => {
        listeners?.delete(listener)
      }
    },
  }
  CONTEXT_STATE_STORES.set(ctx, store)
}

export function getChannelAdapterStateStore(
  ctx: ChannelAdapterContext,
): ChannelAdapterStateStore | undefined {
  return CONTEXT_STATE_STORES.get(ctx)
}

export function notifyChannelRecoveryComplete(db: VelaDatabase): void {
  const listeners = RECOVERY_LISTENERS.get(db)
  if (!listeners) return
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // Recovery listeners handle their own errors
    }
  }
}
