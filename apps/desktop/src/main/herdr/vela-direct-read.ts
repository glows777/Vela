/**
 * Direct read-only local `vela.db` SQLite reader for Herdr's 5th `vela` engine.
 *
 * Uses built-in `node:sqlite` (`DatabaseSync` with `{ readOnly: true }` and
 * `immutable=1` fallback for cleanly checkpointed WAL databases without
 * `-wal`/`-shm` sidecars) so Desktop Herdr loads local `vela` session history,
 * titles, and candidates with ZERO `vela daemon` process running and ZERO
 * schema changes or database writes.
 */

import { existsSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { loadModels } from '@glows777/vela'
import type { Message } from '../../shared/bridge.ts'
import type { HerdrContextUsage } from '../../shared/herdr.ts'
import type { HerdrModelChoice } from '../../shared/herdr-model.ts'
import {
  asRecord,
  buildContextUsage,
  inferKnownContextWindow,
  isValidVelaSessionId,
  normalizeSessionTitle,
  readPositiveNumber,
} from './parsers/normalize.ts'
import type { SessionCandidate } from './parsers/types.ts'
import { readLocalBoundedNoFollow } from './safe-fs.ts'
import {
  type BridgedMessage,
  buildVelaMessageDelivery,
  extractContentText,
  toDesktopMessage,
} from './vela-message-helpers.ts'
import {
  assembleVelaSessionResult,
  foldBridgedVelaRows,
  summarizeVelaCandidateTitle,
  type VelaMessagesFetcher,
  validateVelaReadParams,
} from './vela-remote.ts'
import type { RemoteVelaSessionResult } from './vela-rpc-merge.ts'

const MAX_CANDIDATE_LIMIT = 50
const MAX_LOCAL_VELA_NOTICES = 50
const MAX_MODEL_CONFIG_BYTES = 2 * 1024 * 1024
const LEGACY_CHANNEL_PREFIX = 'legacy_session_channel:'
const WORKTREE_PREFIX = '[Managed worktree] '
const RESERVED_PROVIDER_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

type RawSessionRow = {
  id: string
  name: string | null
  model: string | null
  thinking_level: string | null
  leaf_message_id: string | null
  location_json: string | null
  created_at: string
  updated_at: string
}

export type RawMessageRow = {
  id: string
  session_id: string
  run_id: string | null
  seq: number
  kind: string
  role: string | null
  content_json: string
  details_json: string | null
  input_tokens: number | null
  output_tokens: number | null
  cache_read_tokens: number | null
  cache_write_tokens: number | null
  created_at: string
}

type RawEventRow = {
  seq: number
  type: string
  payload_json: string
  created_at: string
}

function createMissingSessionError(sessionId: string): Error {
  const err = new Error(`Session ${sessionId} not found`) as Error & {
    code: string
  }
  err.code = 'ENOENT'
  return err
}

function isReadonlyShmError(error: unknown): boolean {
  const rec = error as { errstr?: unknown; message?: unknown } | null
  const text = `${String(rec?.errstr ?? '')} ${String(rec?.message ?? error ?? '')}`
  return /unable to open database file|SQLITE_CANTOPEN|readonly database/i.test(
    text,
  )
}

function openImmutableVelaDb(dbPath: string): DatabaseSync {
  const uri = pathToFileURL(resolve(dbPath))
  uri.searchParams.set('mode', 'ro')
  uri.searchParams.set('immutable', '1')
  return new DatabaseSync(uri, { readOnly: true })
}

export function withReadonlySqliteFile<T>(
  dbPath: string,
  fn: (db: DatabaseSync) => T,
): T | undefined {
  if (!existsSync(dbPath)) return undefined
  const hasWalSidecars = () =>
    existsSync(`${dbPath}-wal`) || existsSync(`${dbPath}-shm`)
  let db: DatabaseSync | undefined
  try {
    if (!hasWalSidecars()) {
      // Open cleanly checkpointed or rollback-journal DBs as immutable so SQLite
      // never creates -wal/-shm sidecars on writable Linux/macOS filesystems.
      db = openImmutableVelaDb(dbPath)
      return fn(db)
    }
    db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 1500;')
    } catch {
      // Ignore pragma restrictions on read-only handles.
    }
    return fn(db)
  } catch (error) {
    try {
      db?.close()
    } catch {
      // Ignore close error on failed open.
    }
    db = undefined
    if (isReadonlyShmError(error) && existsSync(dbPath) && !hasWalSidecars()) {
      db = openImmutableVelaDb(dbPath)
      return fn(db)
    }
    throw error
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close error.
    }
  }
}

export function withReadonlyVelaDb<T>(
  agentDir: string,
  fn: (db: DatabaseSync) => T,
): T | undefined {
  return withReadonlySqliteFile(join(agentDir, 'vela.db'), fn)
}

export function safeJsonParse(raw: string | null): unknown {
  if (!raw) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

function normalizeLegacyWorktreeContent(
  role: string | null,
  content: unknown,
  details: Record<string, unknown> | undefined,
): unknown {
  if (
    role !== 'user' ||
    !Array.isArray(details?.inboxEventIds) ||
    typeof details?.managedWorktreeModelText === 'string'
  ) {
    return content
  }
  const leadText =
    typeof content === 'string'
      ? content
      : Array.isArray(content) &&
          content[0] &&
          typeof content[0] === 'object' &&
          (content[0] as { type?: unknown }).type === 'text' &&
          typeof (content[0] as { text?: unknown }).text === 'string'
        ? ((content[0] as { text: string }).text ?? '')
        : ''
  if (!leadText.startsWith(WORKTREE_PREFIX)) return content
  const end = leadText.indexOf('\n\n')
  const header = end === -1 ? leadText : leadText.slice(0, end)
  const body = end === -1 ? '' : leadText.slice(end + 2)
  const human = details.dreamHumanText
  if (
    typeof human === 'string' &&
    human.startsWith(header) &&
    leadText.startsWith(human) &&
    !body.startsWith(human)
  ) {
    return content
  }
  const checkout = asRecord(safeJsonParse(header.slice(WORKTREE_PREFIX.length)))
  if (
    !checkout ||
    typeof checkout.worktreeId !== 'string' ||
    typeof checkout.cwd !== 'string' ||
    typeof checkout.branch !== 'string' ||
    typeof checkout.status !== 'string'
  ) {
    return content
  }
  const replacement = typeof human === 'string' ? human : body
  if (typeof content === 'string') return replacement
  if (Array.isArray(content)) {
    const [first, ...rest] = content
    return [
      { type: 'text', text: replacement },
      ...((first as { type?: unknown } | undefined)?.type === 'text'
        ? rest
        : content),
    ]
  }
  return content
}

function parseRole(value: string | null): BridgedMessage['role'] {
  if (
    value === 'user' ||
    value === 'assistant' ||
    value === 'tool' ||
    value === 'system'
  ) {
    return value
  }
  return null
}

export function rawRowToBridgedMessage(row: RawMessageRow): BridgedMessage {
  const parsedContent = safeJsonParse(row.content_json)
  const parsedDetails = safeJsonParse(row.details_json)
  const detailsRec = asRecord(parsedDetails)
  let text = ''
  let content: unknown = parsedContent
  let display: boolean | undefined

  if (row.kind === 'message') {
    const msgRec = asRecord(parsedContent)
    const rawInner =
      msgRec && 'content' in msgRec ? msgRec.content : parsedContent
    content = normalizeLegacyWorktreeContent(
      row.role,
      rawInner,
      detailsRec ?? undefined,
    )
    text = extractContentText(content)
  } else if (row.kind === 'custom_message') {
    const rec = asRecord(parsedContent)
    content = rec?.content
    text = extractContentText(rec?.content)
    if (typeof rec?.display === 'boolean') display = rec.display
  } else if (row.kind === 'bash_execution') {
    const rec = asRecord(parsedContent)
    text = typeof rec?.command === 'string' ? rec.command : ''
  } else if (row.kind === 'compaction' || row.kind === 'branch_summary') {
    const rec = asRecord(parsedContent)
    text = typeof rec?.summary === 'string' ? rec.summary : ''
  }

  const clientMessageIds = Array.isArray(detailsRec?.clientMessageIds)
    ? detailsRec.clientMessageIds.filter(
        (id): id is string => typeof id === 'string' && id.length > 0,
      )
    : undefined
  const deliveryRec = asRecord(detailsRec?.delivery)
  const publicDetails =
    row.kind === 'message' &&
    row.role === 'user' &&
    detailsRec &&
    typeof detailsRec.managedWorktreeModelText === 'string'
      ? (({ managedWorktreeModelText: _, ...rest }) => rest)(detailsRec)
      : parsedDetails

  return {
    id: row.id,
    sessionId: row.session_id,
    runId: row.run_id,
    kind: row.kind,
    role: parseRole(row.role),
    text,
    content,
    ...(display !== undefined ? { display } : {}),
    ...(clientMessageIds?.length ? { clientMessageIds } : {}),
    ...buildVelaMessageDelivery(deliveryRec),
    ...(publicDetails !== undefined ? { details: publicDetails } : {}),
    createdAt: row.created_at,
  }
}

export const ACTIVE_BRANCH_CTE = `WITH RECURSIVE branch(id) AS (
  SELECT leaf_message_id FROM sessions WHERE id = ? AND leaf_message_id IS NOT NULL
  UNION
  SELECT m.parent_id FROM vela_messages m JOIN branch b ON m.id = b.id
    WHERE m.session_id = ? AND m.parent_id IS NOT NULL
)`

function readSessionNoticesDirect(
  db: DatabaseSync,
  sessionId: string,
): Message[] {
  const rows = db
    .prepare(
      `SELECT seq, type, payload_json, created_at
       FROM events
       WHERE session_id = ? AND type IN ('notify', 'session_reset', 'branch_changed')
       ORDER BY seq DESC
       LIMIT 200`,
    )
    .all(sessionId) as RawEventRow[]
  const notices: Message[] = []
  for (const row of rows) {
    if (row.type === 'session_reset') break
    const payload = asRecord(safeJsonParse(row.payload_json))
    if (row.type === 'branch_changed') {
      if (payload?.navigation === true) break
      continue
    }
    if (row.type !== 'notify') continue
    const message = typeof payload?.message === 'string' ? payload.message : ''
    if (!message.trim()) continue
    notices.push({
      id: `notify:${row.seq}`,
      sessionId,
      role: 'system',
      text: message,
      createdAt: row.created_at,
    })
    if (notices.length >= MAX_LOCAL_VELA_NOTICES) break
  }
  return notices.reverse()
}

export function readFirstUserPreviewDirect(
  db: DatabaseSync,
  sessionId: string,
): string | undefined {
  const row = db
    .prepare(
      `${ACTIVE_BRANCH_CTE}
       SELECT m.id, m.session_id, m.run_id, m.seq, m.kind, m.role, m.content_json, m.details_json,
              m.input_tokens, m.output_tokens, m.cache_read_tokens, m.cache_write_tokens, m.created_at
       FROM branch
       JOIN vela_messages m ON m.session_id = ? AND m.id = branch.id
       WHERE m.kind = 'message' AND m.role = 'user'
       ORDER BY m.seq ASC
       LIMIT 1`,
    )
    .get(sessionId, sessionId, sessionId) as RawMessageRow | undefined
  if (!row) return undefined
  const mapped = toDesktopMessage(rawRowToBridgedMessage(row))
  return mapped?.text.trim() || undefined
}

let cachedCatalogWindows: {
  byRef: Map<string, number>
  byId: Map<string, number>
} | null = null

function lookupCatalogContextWindow(
  provider: string | undefined,
  modelId: string,
): number | null {
  if (!cachedCatalogWindows) {
    const byRef = new Map<string, number>()
    const byId = new Map<string, number>()
    try {
      for (const [p, def] of Object.entries(
        loadModels({ agentDir: '', providers: {} }),
      )) {
        for (const m of def.models ?? []) {
          const cw = readPositiveNumber(m.contextWindow)
          if (cw === null) continue
          const rounded = Math.round(cw)
          byRef.set(`${p}/${m.id}`, rounded)
          if (!byId.has(m.id)) byId.set(m.id, rounded)
        }
      }
    } catch {
      // Fall back cleanly to heuristic lookup if catalog loading fails.
    }
    cachedCatalogWindows = { byRef, byId }
  }
  const hit =
    (provider
      ? cachedCatalogWindows.byRef.get(`${provider}/${modelId}`)
      : undefined) ?? cachedCatalogWindows.byId.get(modelId)
  if (hit !== undefined) return hit
  if (provider && !RESERVED_PROVIDER_NAMES.has(provider)) {
    try {
      const probed = loadModels({
        agentDir: '',
        providers: { [provider]: { models: [{ id: modelId }] } },
      })
      const matched = probed[provider]?.models?.find((m) => m.id === modelId)
      const cw = readPositiveNumber(matched?.contextWindow)
      if (cw !== null) return Math.round(cw)
    } catch {
      // Ignore catalog probe error and fall back to heuristic.
    }
  }
  return null
}

function findConfiguredContextWindow(
  agentDir: string,
  provider: string | undefined,
  modelId: string,
): number | null {
  for (const [fileName, allowTopLevel] of [
    ['config.json', false],
    ['models.json', true],
  ] as const) {
    const raw = readLocalBoundedNoFollow(
      join(agentDir, fileName),
      MAX_MODEL_CONFIG_BYTES,
      { rejectOversize: true },
    )
    const parsed = raw ? asRecord(safeJsonParse(raw)) : null
    const providerMap =
      asRecord(parsed?.providers) ?? (allowTopLevel ? parsed : null)
    if (!providerMap) continue

    const buckets: unknown[] = []
    if (provider) {
      if (
        !RESERVED_PROVIDER_NAMES.has(provider) &&
        Object.hasOwn(providerMap, provider)
      ) {
        buckets.push(providerMap[provider])
      }
    } else {
      for (const [key, value] of Object.entries(providerMap)) {
        if (!RESERVED_PROVIDER_NAMES.has(key)) buckets.push(value)
      }
    }

    for (const bucket of buckets) {
      const models = asRecord(bucket)?.models
      if (!Array.isArray(models)) continue
      for (const item of models) {
        const rec = asRecord(item)
        if (rec?.id !== modelId) continue
        const cw = readPositiveNumber(rec.contextWindow)
        if (cw !== null) return Math.round(cw)
      }
    }
  }
  return null
}

function resolveLocalVelaContextWindow(
  agentDir: string,
  model: string | null | undefined,
): number | null {
  const trimmed = model?.trim()
  if (!trimmed) return null
  const slash = trimmed.indexOf('/')
  const provider = slash > 0 ? trimmed.slice(0, slash) : undefined
  const modelId = slash > 0 ? trimmed.slice(slash + 1) : trimmed
  if (!modelId) return null

  return (
    findConfiguredContextWindow(agentDir, provider, modelId) ??
    lookupCatalogContextWindow(provider, modelId) ??
    inferKnownContextWindow(trimmed)
  )
}

function readLatestUsageDirect(
  db: DatabaseSync,
  sessionId: string,
  agentDir: string,
  model: string | null | undefined,
): HerdrContextUsage | undefined {
  const row = db
    .prepare(
      `${ACTIVE_BRANCH_CTE}
       SELECT m.input_tokens, m.output_tokens, m.cache_read_tokens, m.cache_write_tokens
       FROM branch
       JOIN vela_messages m ON m.session_id = ? AND m.id = branch.id
       WHERE m.role = 'assistant'
         AND (m.input_tokens IS NOT NULL OR m.cache_read_tokens IS NOT NULL)
       ORDER BY m.seq DESC
       LIMIT 1`,
    )
    .get(sessionId, sessionId, sessionId) as
    | {
        input_tokens: number | null
        output_tokens: number | null
        cache_read_tokens: number | null
        cache_write_tokens: number | null
      }
    | undefined
  if (!row) return undefined
  const used =
    (row.input_tokens ?? 0) +
    (row.output_tokens ?? 0) +
    (row.cache_read_tokens ?? 0) +
    (row.cache_write_tokens ?? 0)
  if (!Number.isFinite(used) || used <= 0) return undefined
  const maxTokens = resolveLocalVelaContextWindow(agentDir, model)
  return buildContextUsage(used, maxTokens)
}

function canonicalCwd(raw: string): string {
  const abs = resolve(raw)
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

/** Reads a local Vela session page directly from `<agentDir>/vela.db` in read-only mode. */
export async function fetchLocalVelaSessionDirect(
  agentDir: string,
  input: {
    sessionId: string
    before?: string
    recent?: boolean
    limit?: number
  },
): Promise<RemoteVelaSessionResult> {
  const { limit } = validateVelaReadParams(input)
  const beforeSeq = input.before !== undefined ? Number(input.before) : null

  const result = withReadonlyVelaDb(agentDir, (db) => {
    const session = db
      .prepare(
        `SELECT id, name, model, thinking_level, leaf_message_id, location_json, created_at, updated_at
         FROM sessions WHERE id = ?`,
      )
      .get(input.sessionId) as RawSessionRow | undefined
    if (!session) throw createMissingSessionError(input.sessionId)

    const rawRows =
      session.leaf_message_id === null
        ? []
        : beforeSeq !== null
          ? (db
              .prepare(
                `${ACTIVE_BRANCH_CTE}, visible AS (
                   SELECT m.id, m.session_id, m.run_id, m.seq, m.kind, m.role, m.content_json,
                          m.details_json, m.input_tokens, m.output_tokens, m.cache_read_tokens,
                          m.cache_write_tokens, m.created_at
                   FROM branch
                   JOIN vela_messages m ON m.session_id = ? AND m.id = branch.id
                   WHERE m.kind IN ('message','custom_message','bash_execution','compaction','branch_summary')
                 )
                 SELECT * FROM visible WHERE seq < ? ORDER BY seq DESC LIMIT ?`,
              )
              .all(
                input.sessionId,
                input.sessionId,
                input.sessionId,
                beforeSeq,
                limit + 1,
              ) as RawMessageRow[])
          : (db
              .prepare(
                `${ACTIVE_BRANCH_CTE}, visible AS (
                   SELECT m.id, m.session_id, m.run_id, m.seq, m.kind, m.role, m.content_json,
                          m.details_json, m.input_tokens, m.output_tokens, m.cache_read_tokens,
                          m.cache_write_tokens, m.created_at
                   FROM branch
                   JOIN vela_messages m ON m.session_id = ? AND m.id = branch.id
                   WHERE m.kind IN ('message','custom_message','bash_execution','compaction','branch_summary')
                 )
                 SELECT * FROM visible ORDER BY seq DESC LIMIT ?`,
              )
              .all(
                input.sessionId,
                input.sessionId,
                input.sessionId,
                limit + 1,
              ) as RawMessageRow[])

    const hasMore = rawRows.length > limit
    const pageRows = (hasMore ? rawRows.slice(0, limit) : rawRows).reverse()
    const prevCursor =
      hasMore && pageRows.length > 0 ? String(pageRows[0]!.seq) : undefined

    const { messages, unmatchedToolRows } = foldBridgedVelaRows(
      pageRows.map(rawRowToBridgedMessage),
    )

    const notices =
      beforeSeq === null ? readSessionNoticesDirect(db, input.sessionId) : []
    const rawTitle =
      session.name?.trim() ||
      (session.leaf_message_id
        ? readFirstUserPreviewDirect(db, input.sessionId)
        : undefined)

    return assembleVelaSessionResult({
      messages,
      notices,
      prevCursor,
      model: session.model?.trim() || undefined,
      effort: session.thinking_level?.trim() || undefined,
      contextUsage: readLatestUsageDirect(
        db,
        input.sessionId,
        agentDir,
        session.model,
      ),
      title: rawTitle ? normalizeSessionTitle(rawTitle) : undefined,
      unmatchedToolRows,
    })
  })

  if (result === undefined) {
    throw createMissingSessionError(input.sessionId)
  }
  return result
}

/** Resolves a local Vela session's display title directly from `<agentDir>/vela.db`. */
export async function fetchLocalVelaTitleDirect(
  agentDir: string,
  sessionId: string,
): Promise<string | undefined> {
  if (!isValidVelaSessionId(sessionId)) return undefined
  return withReadonlyVelaDb(agentDir, (db) => {
    const session = db
      .prepare('SELECT id, name, leaf_message_id FROM sessions WHERE id = ?')
      .get(sessionId) as
      | { id: string; name: string | null; leaf_message_id: string | null }
      | undefined
    if (!session) return undefined
    const named = session.name?.trim()
    if (named) return normalizeSessionTitle(named)
    if (!session.leaf_message_id) return undefined
    const first = readFirstUserPreviewDirect(db, sessionId)
    return first ? normalizeSessionTitle(first) : undefined
  })
}

/** Lists recent standalone local Vela CLI sessions directly from `<agentDir>/vela.db`. */
export async function listLocalVelaCandidatesDirect(
  agentDir: string,
  cwd: string,
  limit: number,
): Promise<SessionCandidate[]> {
  if (limit <= 0) return []
  const capped = Math.max(1, Math.min(MAX_CANDIDATE_LIMIT, Math.trunc(limit)))
  const targetCwd = cwd.trim() ? canonicalCwd(cwd.trim()) : undefined

  return (
    withReadonlyVelaDb(agentDir, (db) => {
      const legacyChannelRows = db
        .prepare(
          "SELECT key FROM kv_meta WHERE key >= 'legacy_session_channel:' AND key < 'legacy_session_channel;'",
        )
        .all() as Array<{ key: string }>
      const legacyChannelIds = new Set(
        legacyChannelRows.map((row) =>
          row.key.slice(LEGACY_CHANNEL_PREFIX.length),
        ),
      )

      const sessionCols = new Set(
        (
          db.prepare('PRAGMA table_info(sessions)').all() as Array<{
            name?: unknown
          }>
        ).map((row) => (typeof row.name === 'string' ? row.name : '')),
      )
      const filters = [
        "driver = 'vela'",
        "kind IN ('chat', 'work')",
        'archived = 0',
        "(location_json IS NULL OR json_extract(location_json, '$.environment') = 'local')",
        'NOT EXISTS (SELECT 1 FROM channel_bindings cb WHERE cb.session_id = sessions.id)',
      ]
      if (sessionCols.has('project_id')) filters.push('project_id IS NULL')
      if (sessionCols.has('parent_session_id'))
        filters.push('parent_session_id IS NULL')

      const rows = db
        .prepare(
          `SELECT id, name, location_json, leaf_message_id, updated_at
           FROM sessions
           WHERE ${filters.join(' AND ')}
           ORDER BY updated_at DESC`,
        )
        .all() as Array<{
        id: string
        name: string | null
        location_json: string | null
        leaf_message_id: string | null
        updated_at: string
      }>

      const out: SessionCandidate[] = []
      for (const row of rows) {
        if (out.length >= capped) break
        if (!isValidVelaSessionId(row.id) || legacyChannelIds.has(row.id)) {
          continue
        }
        if (targetCwd) {
          const loc = asRecord(safeJsonParse(row.location_json))
          const sessionCwd =
            typeof loc?.cwd === 'string' && loc.cwd.trim()
              ? canonicalCwd(loc.cwd.trim())
              : undefined
          if (!sessionCwd || sessionCwd !== targetCwd) continue
        }
        const rawTitle =
          row.name?.trim() ||
          (row.leaf_message_id
            ? readFirstUserPreviewDirect(db, row.id)
            : undefined)
        const title = summarizeVelaCandidateTitle(rawTitle)
        const updatedAtMs = Date.parse(row.updated_at)
        out.push({
          engine: 'vela',
          sessionId: row.id,
          path: row.id,
          ...(title ? { title } : {}),
          ...(Number.isFinite(updatedAtMs) ? { updatedAtMs } : {}),
        })
      }
      return out
    }) ?? []
  )
}

export type DirectHerdrVelaAdapters = {
  fetchVelaMessages: VelaMessagesFetcher
  fetchVelaSessionTitle: (sessionId: string) => Promise<string | undefined>
  listVelaCandidates: (
    cwd: string,
    limit: number,
  ) => Promise<SessionCandidate[]>
  listLocalVelaModels: () => Promise<HerdrModelChoice[]>
  deleteLocalVelaSideSession?: (
    id: string,
    parentSessionId: string,
  ) => Promise<boolean>
  forkLocalVelaSession?: (input: {
    sessionId: string
    entryId?: string
    position: 'before' | 'at'
  }) => Promise<{ cancelled: boolean; sessionId?: string }>
}

/**
 * Builds Herdr's local `vela` engine adapters backed directly by read-only
 * `<agentDir>/vela.db` and direct `~/.vela` model config, with optional daemon
 * fallback only for write operations (`deleteSideSession`, `forkSession`).
 */
export function createDirectHerdrVelaAdapters(options: {
  getAgentDir: () => string
  listLocalVelaModels: () => Promise<HerdrModelChoice[]>
  daemonWriteOps?: {
    deleteSideSession?: (
      id: string,
      parentSessionId: string,
    ) => Promise<boolean>
    forkSession?: (input: {
      sessionId: string
      entryId?: string
      position: 'before' | 'at'
    }) => Promise<{ cancelled: boolean; sessionId?: string }>
  }
}): DirectHerdrVelaAdapters {
  return {
    fetchVelaMessages: (input) =>
      fetchLocalVelaSessionDirect(options.getAgentDir(), input),
    fetchVelaSessionTitle: (sessionId) =>
      fetchLocalVelaTitleDirect(options.getAgentDir(), sessionId),
    listVelaCandidates: (cwd, limit) =>
      listLocalVelaCandidatesDirect(options.getAgentDir(), cwd, limit),
    listLocalVelaModels: () => options.listLocalVelaModels(),
    ...(options.daemonWriteOps?.deleteSideSession
      ? {
          deleteLocalVelaSideSession: options.daemonWriteOps.deleteSideSession,
        }
      : {}),
    ...(options.daemonWriteOps?.forkSession
      ? { forkLocalVelaSession: options.daemonWriteOps.forkSession }
      : {}),
  }
}
