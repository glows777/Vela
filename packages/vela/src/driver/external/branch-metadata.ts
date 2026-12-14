import type { CursorUpdate } from '@agentclientprotocol/sdk/unstable'
import type { VelaDatabase } from '../../db/index.ts'
import { nativePoint } from './native-session.ts'
import type { ExternalPeer } from './transport.ts'

interface CursorRecord {
  messageId: string
  role: string
  position: 'before' | 'after'
  fork: boolean
  invalid?: boolean
}

export function branchMetadata(
  db: VelaDatabase,
  sid: string,
  changed?: () => void,
) {
  const cursorKey = `acp-cursors:${sid}`
  function write(key: string, value: unknown) {
    return db.run(
      'INSERT INTO kv_meta(key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at WHERE kv_meta.value_json IS NOT excluded.value_json',
      key,
      JSON.stringify(value),
      new Date().toISOString(),
    )
  }
  function ledger(nativeId: string): Record<string, CursorRecord> {
    const saved = db.get<{ value_json: string }>(
      'SELECT value_json FROM kv_meta WHERE key=?',
      cursorKey,
    )
    const data = saved && JSON.parse(saved.value_json)
    return Object.assign(
      Object.create(null),
      data?.nativeId === nativeId ? data.records : {},
    )
  }
  function sync(
    nativeId: string,
    records: Record<string, CursorRecord>,
    messageId: string,
  ) {
    const current = db.get<{ id: string }>(
      'SELECT id FROM sessions WHERE id=? AND external_session_id=?',
      sid,
      nativeId,
    )
    if (!current) return
    const rows = db.all<{ id: string; role: string; native: string }>(
      `SELECT id,role,json_extract(details_json,'$.acpMessageId') AS native FROM vela_messages WHERE session_id=? AND json_extract(details_json,'$.acpMessageId') = ?`,
      sid,
      messageId,
    )
    let updated = false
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
      const naturalPos =
        row.role === 'user'
          ? 'before'
          : row.role === 'assistant'
            ? 'after'
            : undefined
      const beforeCount = matches.filter(
        ([, c]) => c.position === 'before',
      ).length
      const afterCount = matches.filter(
        ([, c]) => c.position === 'after',
      ).length
      const naturalMatch =
        naturalPos && beforeCount <= 1 && afterCount <= 1
          ? matches.find(([, c]) => c.position === naturalPos)
          : undefined
      const match = unique
        ? matches.length === 1
          ? matches[0]
          : naturalMatch
        : undefined
      const point = match
        ? { nativeId, cursorId: match[0], position: match[1].position }
        : null
      const patch = JSON.stringify({ acpFork: point })
      const write = db.run(
        "UPDATE vela_messages SET details_json=json_patch(coalesce(details_json,'{}'),?) WHERE session_id=? AND id=? AND json_extract(details_json,'$.acpFork') IS NOT json_extract(?,'$.acpFork')",
        patch,
        sid,
        row.id,
        patch,
      )
      if (write.changes) updated = true
    }
    return updated
  }
  return {
    capability(nativeId: string, supported: boolean) {
      if (write(`acp-fork:${sid}`, supported ? nativeId : null).changes)
        changed?.()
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
      const updated = db.transaction(() => {
        write(cursorKey, { nativeId, records })
        return sync(nativeId, records, record.messageId)
      })
      if (updated) changed?.()
    },
    invalidateCursor(nativeId: string, cursorId: string) {
      const records = ledger(nativeId)
      const current = records[cursorId]
      if (!current || current.invalid) return
      records[cursorId] = { ...current, invalid: true }
      write(cursorKey, { nativeId, records })
      if (sync(nativeId, records, current.messageId)) changed?.()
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
      if (
        details.acpMessageId &&
        sync(nativeId, ledger(nativeId), details.acpMessageId)
      )
        changed?.()
    },
    point(entry: string) {
      return db.get<{
        piId: string | null
        cursor: string | null
        position: string | null
      }>(
        `SELECT json_extract(details_json,'$.piEntryId') AS piId,CASE WHEN json_extract(details_json,'$.acpFork.nativeId')=(SELECT external_session_id FROM sessions WHERE id=session_id) THEN json_extract(details_json,'$.acpFork.cursorId') END AS cursor,json_extract(details_json,'$.acpFork.position') AS position FROM vela_messages WHERE session_id=? AND id=?`,
        sid,
        entry,
      )
    },
  }
}

export async function mapTransportEntries(
  meta: ReturnType<typeof branchMetadata>,
  peer: ExternalPeer,
  before: string[] | undefined,
  mapping: Record<'user' | 'assistant', Set<string | null>>,
  inputId: string,
  runId: string,
  silent?: boolean,
) {
  if (before && peer.forkMessages) {
    const prior = new Set(before)
    const next = (await peer.forkMessages().catch(() => [])).filter(
      (native) => !prior.has(native),
    )
    if (next.length === 1) meta.map(peer.id, inputId, { piEntryId: next[0] })
  }
  for (const role of ['user', 'assistant'] as const) {
    if (role === 'assistant' && silent) continue
    const [native] = mapping[role]
    if (native && mapping[role].size === 1)
      meta.map(peer.id, role === 'user' ? inputId : `external-reply-${runId}`, {
        acpMessageId: native,
      })
  }
}

export async function resolveForkPoint(
  db: VelaDatabase,
  id: string,
  source: string,
  peer: ExternalPeer,
  name: string,
  native: boolean,
  entryId?: string,
  position?: string,
) {
  let point: string | undefined
  if (entryId !== undefined) {
    const row = branchMetadata(db, id).point(entryId)
    if (name === 'pi') {
      if (position === 'at') throw Error('Pi forks before a user entry')
      point = row ? (row.piId ?? undefined) : entryId
      if (!point || !(await peer.forkMessages!()).includes(point))
        throw Error('No verified Pi user entry for that fork point')
    } else if (native) {
      point = nativePoint(db, id, source, entryId, position)
    } else {
      if (
        !row?.cursor ||
        (row.position === 'after' ? 'at' : 'before') !== (position ?? 'before')
      )
        throw Error('No recorded forkable ACP cursor at that boundary')
      point = row.cursor
    }
  }
  return point
}
