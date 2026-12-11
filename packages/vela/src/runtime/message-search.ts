import type { VelaDatabase } from '../db/index.ts'
import type { RuntimeMessageRecord } from './messages.ts'

export interface MessageSearchInput {
  query: string
  projectId?: string
  /** Restrict to the sessions visible to a host before applying the result limit. */
  sessionIds?: readonly string[]
  includeArchived?: boolean
  limit?: number
}

export interface MessageSearchResult {
  sessionId: string
  projectId: string | null
  sessionTitle: string
  archived: boolean
  messageId: string
  seq: number
  role: RuntimeMessageRecord['role']
  snippet: string
  createdAt: string
}

function excerpt(text: string, query: string) {
  const offset = text.toLowerCase().indexOf(query.toLowerCase())
  let start = Math.max(0, offset - 45)
  let end = Math.min(
    text.length,
    Math.max(0, offset) + Math.min(140, query.length) + 70,
  )
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text.charAt(start))) start--
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text.charAt(end))) end++
  return (
    (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
  )
}

export function searchSessionMessages(
  db: VelaDatabase,
  input: MessageSearchInput,
): MessageSearchResult[] {
  if (typeof input?.query !== 'string' || input.query.includes('\0'))
    throw Error('Expected a message search string without NUL characters')
  const limit = input.limit ?? 30
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw Error('Message search limit must be a positive integer')
  if (input.projectId !== undefined && typeof input.projectId !== 'string')
    throw Error('Invalid message search project')
  if (
    input.includeArchived !== undefined &&
    typeof input.includeArchived !== 'boolean'
  )
    throw Error('Invalid includeArchived flag')
  if (
    input.sessionIds !== undefined &&
    (!Array.isArray(input.sessionIds) ||
      !input.sessionIds.every((id) => typeof id === 'string'))
  )
    throw Error('Invalid message search session IDs')
  const query = input.query.trim()
  if (!query) return []
  const trigram = Array.from(query).length >= 3
  const pattern = trigram
    ? '"' + query.replaceAll('"', '""') + '"'
    : '%' + query.replace(/[\\%_]/g, (c) => '\\' + c) + '%'
  const rows = db.all<
    Omit<MessageSearchResult, 'archived' | 'snippet'> & {
      archived: number
      text: string
    }
  >(
    `SELECT s.id AS sessionId,s.project_id AS projectId,
       coalesce(nullif(trim(s.name),''), CASE WHEN s.kind='hub' THEN 'Main session' ELSE 'New session' END) AS sessionTitle,
       s.archived,d.message_id AS messageId,m.seq,m.role,d.text,m.created_at AS createdAt
     FROM vela_search_documents d
     ${trigram ? 'JOIN vela_messages_fts ON vela_messages_fts.rowid=d.key' : ''}
     JOIN sessions s ON s.id=d.session_id
     JOIN vela_messages m ON m.session_id=d.session_id AND m.id=d.message_id
     WHERE ${trigram ? 'vela_messages_fts MATCH ?' : "d.text LIKE ? ESCAPE '\\'"}
       ${input.sessionIds === undefined ? '' : 'AND s.id IN (SELECT value FROM json_each(?))'}
       AND (? OR s.archived=0) ${input.projectId === undefined ? '' : 'AND s.project_id=?'}
     ORDER BY m.created_at DESC,s.id,m.seq DESC,d.message_id LIMIT ?`,
    pattern,
    ...(input.sessionIds === undefined
      ? []
      : [JSON.stringify(input.sessionIds)]),
    input.includeArchived ? 1 : 0,
    ...(input.projectId === undefined ? [] : [input.projectId]),
    Math.min(limit, 100),
  )
  return rows.map(({ archived, text, ...fields }) => ({
    ...fields,
    archived: !!archived,
    snippet: excerpt(text, query),
  }))
}
