import type { VelaDatabase } from '../db/index.ts'

export interface SessionActivityInput {
  sessionIds: readonly string[]
  /** Literal substring in visible user or assistant text. */
  query?: string
  /** Fetch only the first user message of each conversation for title fallback. */
  firstUserOnly?: boolean
}

export interface SessionActivity {
  sessionId: string
  messageId: string
  createdAt: string
  preview: string
}

type ActivityRow = {
  sessionId: string
  messageId: string
  createdAt: string
  preview?: string
  text?: string
}

function previewSlice(text: string, offset: number): string {
  let start = Math.max(0, offset - 45)
  let end = Math.min(text.length, start + 180)
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text.charAt(start))) start--
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text.charAt(end))) end++
  return text.slice(start, end)
}

/** One anchor per local day per session. Walk only active branches, including image-only turns.
 * Keep message bodies in SQLite and send only bounded previews to the client. */
export function sessionActivity(
  db: VelaDatabase,
  input: SessionActivityInput,
): SessionActivity[] {
  if (
    !Array.isArray(input?.sessionIds) ||
    !input.sessionIds.every((id) => typeof id === 'string')
  )
    throw Error('Expected a list of session IDs for history')
  if (
    input.query !== undefined &&
    (typeof input.query !== 'string' || input.query.includes('\0'))
  )
    throw Error('Expected a history query without NUL characters')
  if (
    input.firstUserOnly !== undefined &&
    typeof input.firstUserOnly !== 'boolean'
  )
    throw Error('Expected firstUserOnly to be a boolean')
  if (!input.sessionIds.length) return []
  const first = input.firstUserOnly
  const query = input.query?.trim() ?? ''
  // SQLite lower() only folds ASCII, so non-ASCII queries filter via Unicode FTS5
  // trigrams (when >= 3 code points) and JS toLowerCase() while still returning only
  // bounded 180-char previews.
  const hasNonAscii = Array.from(query).some((ch) => ch.codePointAt(0)! > 0x7f)
  const folded = hasNonAscii ? query.toLowerCase() : ''
  const useFts = hasNonAscii && Array.from(query).length >= 3
  const roleClause = first
    ? "m.role='user'"
    : "(m.role='user' OR (m.role='assistant' AND d.text IS NOT NULL))"
  const orderClause = first ? 'm.seq ASC' : 'm.created_at DESC,m.seq DESC'
  const rows: ActivityRow[] = hasNonAscii
    ? db.all<ActivityRow>(
        `WITH RECURSIVE branch(sid,mid) AS (
           SELECT id,leaf_message_id FROM sessions
           WHERE id IN (SELECT value FROM json_each(?)) AND archived=0 AND leaf_message_id IS NOT NULL
           UNION
           SELECT b.sid,m.parent_id FROM branch b
           JOIN vela_messages m ON m.session_id=b.sid AND m.id=b.mid
           WHERE m.parent_id IS NOT NULL
         )
         SELECT m.session_id AS sessionId,m.id AS messageId,m.created_at AS createdAt,d.text AS text
         FROM branch b JOIN vela_messages m ON m.session_id=b.sid AND m.id=b.mid
         JOIN vela_search_documents d ON d.session_id=b.sid AND d.message_id=b.mid
         ${useFts ? 'JOIN vela_messages_fts ON vela_messages_fts.rowid=d.key' : ''}
         WHERE m.kind='message' AND ${roleClause}
           ${useFts ? 'AND vela_messages_fts MATCH ?' : ''}
         ORDER BY ${orderClause},m.session_id`,
        JSON.stringify(input.sessionIds),
        ...(useFts ? [`"${query.replaceAll('"', '""')}"`] : []),
      )
    : db.all<ActivityRow>(
        `WITH RECURSIVE branch(sid,mid) AS (
           SELECT id,leaf_message_id FROM sessions
           WHERE id IN (SELECT value FROM json_each(?)) AND archived=0 AND leaf_message_id IS NOT NULL
           UNION
           SELECT b.sid,m.parent_id FROM branch b
           JOIN vela_messages m ON m.session_id=b.sid AND m.id=b.mid
           WHERE m.parent_id IS NOT NULL
         )
         SELECT m.session_id AS sessionId,m.id AS messageId,m.created_at AS createdAt,
           coalesce(substr(d.text,max(1,instr(lower(d.text),lower(?))-45),180),'Attachment') AS preview
         FROM branch b JOIN vela_messages m ON m.session_id=b.sid AND m.id=b.mid
         LEFT JOIN vela_search_documents d ON d.session_id=b.sid AND d.message_id=b.mid
         WHERE m.kind='message' AND ${roleClause}
           AND (?='' OR instr(lower(d.text),lower(?))>0)
         ORDER BY ${orderClause},m.session_id`,
        JSON.stringify(input.sessionIds),
        query,
        query,
        query,
      )
  // SQLite's process timezone can differ from the JS runtime's local date.
  const seen = new Set<string>()
  const result: SessionActivity[] = []
  for (const row of rows) {
    let preview: string
    if (row.text !== undefined) {
      const offset = row.text.toLowerCase().indexOf(folded)
      if (offset < 0) continue
      preview = previewSlice(row.text, offset)
    } else {
      preview = row.preview ?? ''
    }
    const d = new Date(row.createdAt)
    const key = first
      ? row.sessionId
      : `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}:${row.sessionId}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push({
      sessionId: row.sessionId,
      messageId: row.messageId,
      createdAt: row.createdAt,
      preview: preview.replace(/\s+/g, ' ').trim(),
    })
  }
  return result
}
