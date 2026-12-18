import type { VelaDatabase } from '../../db/index.ts'
import { canonicalLocalPath } from '../../db/trust.ts'
import type { ThinkingLevel } from '../../providers/models/index.ts'
import { legacyWorktreeDisplay } from '../../shared/managed-worktree-message.ts'
import { validateStoredLocation } from '../execution/location.ts'
import type { ExecutionLocation } from '../execution/types.ts'
import type { ModelMessage } from '../messages.ts'
import {
  collectRowMetadata,
  computeLatestAssistantUsage,
  getSessionChannel,
  loadAllSessionChannels,
  loadAllSessionRows,
  loadSessionMeta,
  rowToEntry,
  type SessionRow,
} from './db-store.ts'
import {
  buildSessionContext,
  buildSessionPath,
  contextEntries,
  messageText,
  type SessionEntry,
  type SessionSummary,
} from './entries.ts'
import type { LoadedSessionContext } from './options.ts'

export interface SessionListFilter {
  projectId?: string | null
  cwd?: string
  excludeChannels?: boolean
}

const SUMMARY_BATCH_SIZE = 400
const SUMMARY_PAIR_BATCH_SIZE = 200

type PreviewLeafRow = {
  parent_id: string | null
  message: string | null
  details: string | null
}

function previewTextFromRow(row: PreviewLeafRow): string | undefined {
  if (!row.message) return undefined
  const message = JSON.parse(row.message) as ModelMessage
  const display = legacyWorktreeDisplay(
    message,
    row.details ? JSON.parse(row.details) : undefined,
  )
  const text = messageText(display.content).replace(/\s+/g, ' ').trim()
  return text ? text.slice(0, 160).replace(/[\uD800-\uDBFF]$/, '') : undefined
}

function formatFirstMessage(row: {
  kind: string
  content_json: string
  details_json: string | null
}): string {
  const parsed = JSON.parse(row.content_json) as Record<string, unknown>
  if (row.kind === 'bash_execution') {
    return `${parsed.excludeFromContext ? '!!' : '!'}${String(parsed.command ?? '')}`
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120)
  }
  if (row.kind === 'message') {
    const parsedDetails =
      row.details_json !== null
        ? (JSON.parse(row.details_json) as unknown)
        : undefined
    const details =
      typeof parsedDetails === 'object' &&
      parsedDetails !== null &&
      !Array.isArray(parsedDetails)
        ? (parsedDetails as Record<string, unknown>)
        : undefined
    return messageText(
      legacyWorktreeDisplay(parsed as unknown as ModelMessage, details).content,
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120)
  }
  return ''
}

// Walk back from the leaf and stop as soon as we find displayable text. A fork
// may have later rows on another branch, and tool-only replies have no preview.
function latestMessagePreview(
  db: VelaDatabase,
  session: SessionRow,
  prefetchedLeaf?: PreviewLeafRow,
): string | undefined {
  let id = session.leaf_message_id
  if (id === null) return undefined
  const seen = new Set<string>()
  if (prefetchedLeaf) {
    seen.add(id)
    const text = previewTextFromRow(prefetchedLeaf)
    if (text) return text
    id = prefetchedLeaf.parent_id
  }
  while (id !== null && !seen.has(id)) {
    seen.add(id)
    const row = db.get<PreviewLeafRow>(
      `SELECT parent_id, CASE WHEN json_valid(details_json) THEN details_json END AS details, CASE WHEN kind = 'message' AND
         (role = 'user' OR (role = 'assistant' AND COALESCE(stop_reason, '') NOT IN ('aborted', 'error')))
         THEN content_json END AS message
       FROM vela_messages WHERE session_id = ? AND id = ?`,
      session.id,
      id,
    )
    if (!row) break
    const text = previewTextFromRow(row)
    if (text) return text
    id = row.parent_id
  }
  return undefined
}

export function listSessionSummariesFromDb(
  db: VelaDatabase,
  includeArchived = false,
  filter?: SessionListFilter,
): SessionSummary[] {
  const sessions =
    filter?.projectId !== undefined
      ? db.all<SessionRow>(
          `SELECT * FROM sessions
         WHERE project_id IS ?${includeArchived ? '' : ' AND archived = 0'}
         ORDER BY updated_at DESC`,
          filter.projectId,
        )
      : db.all<SessionRow>(
          `SELECT * FROM sessions
         ${includeArchived ? '' : 'WHERE archived = 0'}
         ORDER BY updated_at DESC`,
        )
  if (sessions.length === 0) return []

  const targetCwd = filter?.cwd ? canonicalLocalPath(filter.cwd) : undefined
  const matchingProjectIds = new Set<string>()
  if (targetCwd && filter?.projectId === undefined) {
    const projects = db.all<{ id: string; cwd: string | null }>(
      'SELECT id, cwd FROM projects WHERE cwd IS NOT NULL',
    )
    for (const p of projects) {
      if (p.cwd && canonicalLocalPath(p.cwd) === targetCwd) {
        matchingProjectIds.add(p.id)
      }
    }
  }

  const channels = loadAllSessionChannels(db)
  const candidates: Array<{
    session: SessionRow
    location?: { cwd?: string }
    channel?: string
  }> = []
  for (const session of sessions) {
    const location = session.location_json
      ? (JSON.parse(session.location_json) as { cwd?: string })
      : undefined
    if (targetCwd && !filter?.projectId) {
      if (session.project_id !== null) {
        if (!matchingProjectIds.has(session.project_id)) continue
      } else if (
        location?.cwd === undefined ||
        canonicalLocalPath(location.cwd) !== targetCwd
      ) {
        continue
      }
    }
    const channel = channels.get(session.id)
    if (filter?.excludeChannels && channel) continue
    candidates.push({ session, location, channel })
  }
  if (candidates.length === 0) return []

  const messageCounts = new Map<string, number>()
  const firstSeqs: Array<[string, number]> = []
  for (let i = 0; i < candidates.length; i += SUMMARY_BATCH_SIZE) {
    const chunk = candidates.slice(i, i + SUMMARY_BATCH_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = db.all<{
      session_id: string
      n: number
      first_seq: number | null
    }>(
      `SELECT session_id,
              count(*) AS n,
              min(CASE WHEN (kind = 'message' AND role = 'user') OR kind = 'bash_execution' THEN seq END) AS first_seq
       FROM vela_messages
       WHERE session_id IN (${placeholders})
         AND kind IN ('message', 'bash_execution')
       GROUP BY session_id`,
      ...chunk.map((c) => c.session.id),
    )
    for (const row of rows) {
      messageCounts.set(row.session_id, row.n)
      if (row.first_seq !== null) {
        firstSeqs.push([row.session_id, row.first_seq])
      }
    }
  }

  const firstMessages = new Map<string, string>()
  for (let i = 0; i < firstSeqs.length; i += SUMMARY_PAIR_BATCH_SIZE) {
    const chunk = firstSeqs.slice(i, i + SUMMARY_PAIR_BATCH_SIZE)
    const values = chunk.map(() => '(?, ?)').join(', ')
    const params: (string | number)[] = []
    for (const [sid, seq] of chunk) params.push(sid, seq)
    const rows = db.all<{
      session_id: string
      kind: string
      content_json: string
      details_json: string | null
    }>(
      `WITH wanted(sid, seq) AS (VALUES ${values})
       SELECT m.session_id, m.kind, m.content_json, m.details_json
       FROM wanted w
       JOIN vela_messages m ON m.session_id = w.sid AND m.seq = w.seq`,
      ...params,
    )
    for (const row of rows) {
      firstMessages.set(row.session_id, formatFirstMessage(row))
    }
  }

  const leafPairs: Array<[string, string]> = []
  for (const { session } of candidates) {
    if ((messageCounts.get(session.id) ?? 0) > 0 && session.leaf_message_id) {
      leafPairs.push([session.id, session.leaf_message_id])
    }
  }
  const prefetchedLeaves = new Map<string, PreviewLeafRow>()
  for (let i = 0; i < leafPairs.length; i += SUMMARY_PAIR_BATCH_SIZE) {
    const chunk = leafPairs.slice(i, i + SUMMARY_PAIR_BATCH_SIZE)
    const values = chunk.map(() => '(?, ?)').join(', ')
    const params: string[] = []
    for (const [sid, mid] of chunk) params.push(sid, mid)
    const rows = db.all<PreviewLeafRow & { session_id: string }>(
      `WITH wanted(sid, mid) AS (VALUES ${values})
       SELECT m.session_id, m.parent_id,
              CASE WHEN json_valid(m.details_json) THEN m.details_json END AS details,
              CASE WHEN m.kind = 'message' AND
                (m.role = 'user' OR (m.role = 'assistant' AND COALESCE(m.stop_reason, '') NOT IN ('aborted', 'error')))
                THEN m.content_json END AS message
       FROM wanted w
       JOIN vela_messages m ON m.session_id = w.sid AND m.id = w.mid`,
      ...params,
    )
    for (const row of rows) {
      prefetchedLeaves.set(row.session_id, row)
    }
  }

  const summaries: SessionSummary[] = []
  for (const { session, location, channel } of candidates) {
    const messageCount = messageCounts.get(session.id) ?? 0
    if (messageCount === 0) continue

    const firstMessage = firstMessages.get(session.id) ?? ''
    const lastMessage = latestMessagePreview(
      db,
      session,
      prefetchedLeaves.get(session.id),
    )
    summaries.push({
      id: session.id,
      ...(session.name ? { name: session.name } : {}),
      updatedAt: session.updated_at,
      messageCount,
      firstMessage,
      ...(lastMessage ? { lastMessage } : {}),
      ...(location?.cwd ? { cwd: location.cwd } : {}),
      ...(channel ? { channel } : {}),
      ...(session.archived ? { archived: true } : {}),
    })
  }
  return summaries
}

export interface HydratedSavedSession {
  entries: SessionEntry[]
  seq: number
  leaf: string | null
  location?: ExecutionLocation
  name?: string
  model?: string
  thinkingLevel?: ThinkingLevel
  archived: boolean
  parentSessionId?: string
  createdAt: string
  discoveredTools: string[]
  channel?: string
  entryModel: Map<string, string>
  entryThinking: Map<string, ThinkingLevel>
  entryLocations: Map<string, ExecutionLocation>
  context: LoadedSessionContext & {
    ids: Map<ModelMessage, string>
    producers: Map<ModelMessage, string>
  }
}

export function loadSavedSessionFromDb(
  db: VelaDatabase,
  sessionId: string,
): HydratedSavedSession | undefined {
  const meta = loadSessionMeta(db, sessionId)
  if (!meta.row) return undefined
  const rows = loadAllSessionRows(db, sessionId)
  const entries = rows.map(rowToEntry)
  const seq = rows.reduce((max, r) => Math.max(max, r.seq), 0)
  const location = meta.row.location_json
    ? (JSON.parse(meta.row.location_json) as ExecutionLocation)
    : undefined
  if (location !== undefined) validateStoredLocation(location)
  const leaf = meta.row.leaf_message_id
  const byId = new Map(entries.map((e) => [e.id, e]))
  const path = buildSessionPath(entries, leaf, byId)
  const context = buildSessionContext(entries, leaf, byId)
  const activeCompaction = contextEntries(path).compaction
  if (activeCompaction) {
    const compRow = rows.find((r) => r.id === activeCompaction.id)
    if (compRow?.details_json) {
      try {
        const parsedDetails = JSON.parse(compRow.details_json) as {
          preservedEntryIds?: unknown
        }
        if (Array.isArray(parsedDetails.preservedEntryIds)) {
          const presentIds = new Set(context.ids.values())
          let insertAt = 1
          for (const rawId of parsedDetails.preservedEntryIds) {
            if (typeof rawId !== 'string' || presentIds.has(rawId)) continue
            const retained = byId.get(rawId)
            if (retained?.type !== 'custom_message') continue
            const msg: ModelMessage = {
              role: 'user',
              content: retained.content,
            }
            context.messages.splice(insertAt++, 0, msg)
            context.ids.set(msg, retained.id)
            const parsedTime = Date.parse(retained.timestamp)
            context.timestamps.set(
              msg,
              Number.isFinite(parsedTime) ? parsedTime : Date.now(),
            )
            context.custom.set(msg, {
              customType: retained.customType,
              display: retained.display,
              ...(retained.details === undefined
                ? {}
                : { details: retained.details }),
            })
            presentIds.add(retained.id)
          }
        }
      } catch {
        /* ignore malformed compaction details */
      }
    }
  }
  const activeIds = new Set(path.map((e) => e.id))
  const latestAssistantUsage = computeLatestAssistantUsage(
    rows,
    activeIds,
    context.messages,
    context.ids,
    meta.model,
  )
  const entryModel = new Map<string, string>()
  const entryThinking = new Map<string, ThinkingLevel>()
  const entryLocations = new Map<string, ExecutionLocation>()
  collectRowMetadata(rows, entryModel, entryThinking, entryLocations)
  const channel = meta.channel ?? getSessionChannel(db, sessionId)
  return {
    entries,
    seq,
    leaf,
    location,
    name: meta.row.name ?? undefined,
    model: meta.model,
    thinkingLevel: meta.thinkingLevel,
    archived: meta.row.archived === 1,
    parentSessionId: meta.row.parent_session_id ?? undefined,
    createdAt: meta.row.created_at,
    discoveredTools: meta.discoveredTools,
    channel,
    entryModel,
    entryThinking,
    entryLocations,
    context: {
      ...context,
      channel,
      location,
      name: meta.row.name ?? undefined,
      model: meta.model,
      thinkingLevel: meta.thinkingLevel,
      discoveredTools: [...meta.discoveredTools],
      latestAssistantUsage,
    },
  }
}
