import type { CursorUpdate } from '@agentclientprotocol/sdk/unstable'
import type { VelaDatabase } from '../../db/index.ts'

interface CursorRecord {
  messageId: string
  role: string
  position: 'before' | 'after'
  fork: boolean
  invalid?: boolean
}

export function branchMetadata(db: VelaDatabase, sid: string) {
  function write(key: string, value: unknown) {
    db.run(
      'INSERT INTO kv_meta(key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at',
      key,
      JSON.stringify(value),
      new Date().toISOString(),
    )
  }
  function ledger(nativeId: string): Record<string, CursorRecord> {
    const saved = db.get<{ value_json: string }>(
      'SELECT value_json FROM kv_meta WHERE key=?',
      keyOf(nativeId),
    )
    return Object.assign(
      Object.create(null),
      saved ? JSON.parse(saved.value_json) : {},
    )
  }
  const keyOf = (nativeId: string) =>
    JSON.stringify(['acp-cursors', sid, nativeId])
  function sync(nativeId: string, records: Record<string, CursorRecord>) {
    const current = db.get<{ id: string }>(
      'SELECT id FROM sessions WHERE id=? AND external_session_id=?',
      sid,
      nativeId,
    )
    if (!current) return
    const rows = db.all<{ id: string; role: string; native: string }>(
      `SELECT id,role,json_extract(details_json,'$.acpMessageId') AS native FROM vela_messages WHERE session_id=? AND json_extract(details_json,'$.acpMessageId') IS NOT NULL`,
      sid,
    )
    for (const row of rows) {
      const matches = Object.entries(records).filter(
        ([, c]) =>
          c.messageId === row.native &&
          c.role === row.role &&
          c.fork &&
          !c.invalid,
      )
      const unique =
        rows.filter((r) => r.native === row.native && r.role === row.role)
          .length === 1
      const match = unique && matches.length === 1 ? matches[0] : undefined
      const point = match
        ? { cursorId: match[0], position: match[1].position }
        : null
      db.run(
        "UPDATE vela_messages SET details_json=json_patch(coalesce(details_json,'{}'),?) WHERE session_id=? AND id=?",
        JSON.stringify({ acpFork: point }),
        sid,
        row.id,
      )
    }
  }
  return {
    capability(nativeId: string, supported: boolean) {
      write(`acp-fork:${sid}`, supported ? nativeId : null)
    },
    cursor(nativeId: string, update: CursorUpdate) {
      const records = ledger(nativeId)
      const old = records[update.cursorId]
      const a = update.anchor
      const supported =
        a &&
        (a.type === 'user_message' || a.type === 'agent_message') &&
        'messageId' in a &&
        typeof a.messageId === 'string' &&
        (a.position === 'before' || a.position === 'after')
      const anchor = supported
        ? {
            messageId: a.messageId as string,
            role: a.type === 'user_message' ? 'user' : 'assistant',
            position: a.position as 'before' | 'after',
          }
        : undefined
      if (!old && !anchor) return
      const record = old ?? { ...anchor!, fork: false }
      if (
        a &&
        (!anchor ||
          anchor.messageId !== record.messageId ||
          anchor.role !== record.role ||
          anchor.position !== record.position)
      )
        record.invalid = true
      if (update.capabilities !== undefined)
        record.fork = !!update.capabilities?.fork
      records[update.cursorId] = record
      db.transaction(() => {
        write(keyOf(nativeId), records)
        sync(nativeId, records)
      })
    },
    map(
      nativeId: string,
      row: string,
      details: { piEntryId?: string; acpMessageId?: string },
    ) {
      db.run(
        "UPDATE vela_messages SET details_json=json_patch(coalesce(details_json,'{}'),?) WHERE session_id=? AND id=?",
        JSON.stringify(details),
        sid,
        row,
      )
      if (details.acpMessageId) sync(nativeId, ledger(nativeId))
    },
    point(entry: string) {
      return db.get<{
        piId: string | null
        cursor: string | null
        position: string | null
      }>(
        `SELECT json_extract(details_json,'$.piEntryId') AS piId,json_extract(details_json,'$.acpFork.cursorId') AS cursor,json_extract(details_json,'$.acpFork.position') AS position FROM vela_messages WHERE session_id=? AND id=?`,
        sid,
        entry,
      )
    },
  }
}
