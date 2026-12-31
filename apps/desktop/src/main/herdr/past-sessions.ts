/**
 * Electron-free local 5-engine past CLI session discovery (`claude`, `codex`,
 * `agy`, `pi`, `vela`).
 *
 * Strictly read-only: never spawns CLI daemons, never modifies external CLI
 * files, enforces `O_NOFOLLOW` + allowed-root containment, caches 64 KiB JSONL
 * head parses by `(path, mtimeMs)`, and opens checkpointed SQLite DBs with
 * `immutable=1` so zero `-wal`/`-shm` sidecars are created.
 */

import { type Dirent, lstatSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { requireHerdrEngineAdapter } from './adapters/registry.ts'
import {
  type DiscoveredPastSession,
  isDiscoverableSessionId,
  oneLinePastTitle,
  PAST_MAX_AGE_MS,
  PAST_PER_WORKSPACE_PER_ENGINE,
  type PastWorkspaceSeed,
} from './archive-store.ts'
import {
  asRecord,
  assertUnderAllowedRoot,
  encodeClaudeCwd,
  encodePiCwd,
} from './parsers/normalize.ts'
import {
  listSqliteTableColumns,
  parseClaudePastHead,
  parsePiPastHead,
  resolveValidatedTranscriptFile,
  sqliteTableExists,
  stripTrailingSlashes,
  tryRealpathWithParent,
} from './past-sessions-scope.ts'
import { readLocalBoundedNoFollow } from './safe-fs.ts'
import { normalizeIdentitySessionId } from './session-identity.ts'
import {
  readFirstUserPreviewDirect,
  safeJsonParse,
  withReadonlySqliteFile,
} from './vela-direct-read.ts'

const HEAD_READ_BYTES = 64 * 1024
const MAX_HEAD_CACHE_ENTRIES = 5_000
const LEGACY_CHANNEL_PREFIX = 'legacy_session_channel:'
const CODEX_STATE_DB_RE = /^state_(\d+)\.sqlite$/

export type LocalPastDiscoveryError = {
  engine: 'codex' | 'agy' | 'vela'
  dbPath: string
  error: unknown
}

type LocalPastDiscoveryResult = {
  sessions: DiscoveredPastSession[]
  hadErrors: boolean
  errors: LocalPastDiscoveryError[]
}

export type LocalPastDiscoveryOptions = {
  workspaces: readonly PastWorkspaceSeed[]
  homeDir: string
  agyDataDir?: string
  velaAgentDir?: string
  env?: Record<string, string | undefined>
  nowMs?: number
  maxAgeMs?: number
  limitPerWorkspace?: number
  onError?: (err: LocalPastDiscoveryError) => void
}

type HeadCacheEntry = {
  mtimeMs: number
  title: string | null
  cwd?: string
}

const headCache = new Map<string, HeadCacheEntry>()

function getCachedHead(
  key: string,
  mtimeMs: number,
): HeadCacheEntry | undefined {
  const entry = headCache.get(key)
  if (!entry || entry.mtimeMs !== mtimeMs) return undefined
  headCache.delete(key)
  headCache.set(key, entry)
  return entry
}

function setCachedHead(key: string, entry: HeadCacheEntry): void {
  headCache.delete(key)
  headCache.set(key, entry)
  while (headCache.size > MAX_HEAD_CACHE_ENTRIES) {
    const oldest = headCache.keys().next().value
    if (oldest === undefined) break
    headCache.delete(oldest)
  }
}

export function clearPastHeadCacheForTest(): void {
  headCache.clear()
}

type LocalWorkspaceBucket = {
  seed: PastWorkspaceSeed
  canonical: string
  pathVariants: string[]
}

function buildLocalWorkspaceIndex(workspaces: readonly PastWorkspaceSeed[]): {
  buckets: LocalWorkspaceBucket[]
  byPath: Map<string, LocalWorkspaceBucket>
} {
  const byCanonical = new Map<string, LocalWorkspaceBucket>()
  const byPath = new Map<string, LocalWorkspaceBucket>()
  for (const seed of workspaces) {
    if (seed.machine !== null || !seed.cwd.trim()) continue
    const raw = stripTrailingSlashes(resolve(seed.cwd.trim()))
    const canonical = stripTrailingSlashes(tryRealpathWithParent(raw))
    let bucket = byCanonical.get(canonical)
    if (!bucket) {
      bucket = { seed: { ...seed, cwd: raw }, canonical, pathVariants: [] }
      byCanonical.set(canonical, bucket)
    } else if (!bucket.seed.spaceId && seed.spaceId) {
      bucket.seed = {
        ...bucket.seed,
        spaceId: seed.spaceId,
        ...(seed.spaceName ? { spaceName: seed.spaceName } : {}),
      }
    }
    for (const variant of [raw, canonical]) {
      if (!bucket.pathVariants.includes(variant)) {
        bucket.pathVariants.push(variant)
      }
      if (!byPath.has(variant)) byPath.set(variant, bucket)
    }
  }
  return { buckets: [...byCanonical.values()], byPath }
}

function matchesLocalBucketCwd(
  recordedCwd: string | undefined,
  bucket: LocalWorkspaceBucket,
): boolean {
  if (!recordedCwd?.trim()) return true
  const raw = stripTrailingSlashes(resolve(recordedCwd.trim()))
  const canonical = stripTrailingSlashes(tryRealpathWithParent(raw))
  return (
    bucket.pathVariants.includes(raw) || bucket.pathVariants.includes(canonical)
  )
}

function scanLocalJsonlEnginePast(input: {
  engine: 'claude' | 'pi'
  rootDir: string
  encodeCwd: (cwd: string) => string
  extractId: (filePath: string, fileName: string) => string | null
  parseHead: (headText: string) => { title: string; cwd?: string } | null
  buckets: readonly LocalWorkspaceBucket[]
  homeDir: string
  cutoffMs: number
  limit: number
}): DiscoveredPastSession[] {
  const out: DiscoveredPastSession[] = []
  for (const bucket of input.buckets) {
    const encodedDirs = new Set(bucket.pathVariants.map(input.encodeCwd))
    const candidates: Array<{ file: string; id: string; mtimeMs: number }> = []
    for (const encoded of encodedDirs) {
      const dirPath = join(input.rootDir, encoded)
      let entries: Dirent[]
      try {
        entries = readdirSync(dirPath, {
          withFileTypes: true,
          encoding: 'utf8',
        })
      } catch {
        continue
      }
      for (const ent of entries) {
        const name = String(ent.name)
        if (ent.isSymbolicLink() || !ent.isFile() || !name.endsWith('.jsonl')) {
          continue
        }
        const fullPath = join(dirPath, name)
        const sessionId = input.extractId(fullPath, name)
        if (!sessionId || !isDiscoverableSessionId(input.engine, sessionId)) {
          continue
        }
        const st = lstatSync(fullPath, { throwIfNoEntry: false })
        if (!st || st.isSymbolicLink() || !st.isFile()) continue
        if (st.mtimeMs < input.cutoffMs) continue
        candidates.push({ file: fullPath, id: sessionId, mtimeMs: st.mtimeMs })
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const seen = new Set<string>()
    let count = 0
    for (const item of candidates) {
      if (count >= input.limit) break
      const normId = normalizeIdentitySessionId(input.engine, item.id)
      if (seen.has(normId)) continue
      let safePath: string
      try {
        safePath = assertUnderAllowedRoot(
          input.engine,
          item.file,
          input.homeDir,
          { verifyLocal: true },
        )
      } catch {
        continue
      }
      const cacheKey = `${input.engine}\0${safePath}`
      let cached = getCachedHead(cacheKey, item.mtimeMs)
      if (!cached) {
        const head = readLocalBoundedNoFollow(safePath, HEAD_READ_BYTES)
        const parsed = head !== null ? input.parseHead(head) : null
        cached = {
          mtimeMs: item.mtimeMs,
          title: parsed?.title ?? null,
          ...(parsed?.cwd ? { cwd: parsed.cwd } : {}),
        }
        setCachedHead(cacheKey, cached)
      }
      if (!cached.title || !matchesLocalBucketCwd(cached.cwd, bucket)) continue
      seen.add(normId)
      count += 1
      out.push({
        engine: input.engine,
        machine: null,
        sessionId: item.id,
        title: cached.title,
        cwd: bucket.seed.cwd,
        spaceId: bucket.seed.spaceId,
        spaceName: bucket.seed.spaceName,
        transcriptPath: safePath,
        updatedAtMs: Math.round(item.mtimeMs),
      })
    }
  }
  return out
}

function findNewestCodexStateDb(codexHome: string): string | null {
  let entries: string[]
  try {
    entries = readdirSync(codexHome)
  } catch {
    return null
  }
  let bestFile: string | null = null
  let bestNum = -1
  for (const name of entries) {
    const match = CODEX_STATE_DB_RE.exec(name)
    if (!match?.[1]) continue
    const num = Number(match[1])
    if (Number.isFinite(num) && (bestFile === null || num > bestNum)) {
      bestFile = name
      bestNum = num
    }
  }
  return bestFile ? join(codexHome, bestFile) : null
}

type ClaimedPastId = { sessionId: string; normId: string }

function createLocalBucketCollector(
  engine: 'codex' | 'agy' | 'vela',
  limit: number,
) {
  const out: DiscoveredPastSession[] = []
  const seen = new Set<string>()
  const countByBucket = new Map<LocalWorkspaceBucket, number>()
  return {
    out,
    claimId(rawId: unknown): ClaimedPastId | null {
      if (
        typeof rawId !== 'string' ||
        !isDiscoverableSessionId(engine, rawId)
      ) {
        return null
      }
      const normId =
        engine === 'vela' ? rawId : normalizeIdentitySessionId(engine, rawId)
      return seen.has(normId) ? null : { sessionId: rawId, normId }
    },
    hasCapacity(bucket: LocalWorkspaceBucket): boolean {
      return (countByBucket.get(bucket) ?? 0) < limit
    },
    push(
      bucket: LocalWorkspaceBucket,
      id: ClaimedPastId,
      title: string,
      updatedAtMs: number,
      transcriptPath?: string,
    ): void {
      const used = countByBucket.get(bucket) ?? 0
      if (used >= limit) return
      seen.add(id.normId)
      countByBucket.set(bucket, used + 1)
      out.push({
        engine,
        machine: null,
        sessionId: id.sessionId,
        title,
        cwd: bucket.seed.cwd,
        spaceId: bucket.seed.spaceId,
        spaceName: bucket.seed.spaceName,
        ...(transcriptPath ? { transcriptPath } : {}),
        updatedAtMs: Math.round(updatedAtMs),
      })
    },
  }
}

function readPastSqliteEngine(
  engine: 'codex' | 'agy' | 'vela',
  dbPath: string,
  limit: number,
  errors: LocalPastDiscoveryError[],
  onError: ((err: LocalPastDiscoveryError) => void) | undefined,
  run: (
    db: DatabaseSync,
    collector: ReturnType<typeof createLocalBucketCollector>,
  ) => void,
): DiscoveredPastSession[] {
  try {
    return (
      withReadonlySqliteFile(dbPath, (db) => {
        const collector = createLocalBucketCollector(engine, limit)
        run(db, collector)
        return collector.out
      }) ?? []
    )
  } catch (error) {
    const entry: LocalPastDiscoveryError = { engine, dbPath, error }
    errors.push(entry)
    if (onError) {
      onError(entry)
    } else {
      console.warn(
        `[herdr-past] Failed to read ${engine} database at ${dbPath}:`,
        error,
      )
    }
    return []
  }
}

function scanLocalCodexPast(
  byPath: ReadonlyMap<string, LocalWorkspaceBucket>,
  homeDir: string,
  env: Record<string, string | undefined>,
  cutoffMs: number,
  limit: number,
  errors: LocalPastDiscoveryError[],
  onError?: (err: LocalPastDiscoveryError) => void,
): DiscoveredPastSession[] {
  const folderList = [...byPath.keys()]
  if (folderList.length === 0) return []
  const codexHome = env.CODEX_HOME?.trim()
    ? resolve(env.CODEX_HOME.trim())
    : join(homeDir, '.codex')
  const dbPath = findNewestCodexStateDb(codexHome)
  if (!dbPath) return []

  return readPastSqliteEngine(
    'codex',
    dbPath,
    limit,
    errors,
    onError,
    (db, collector) => {
      const cols = listSqliteTableColumns(db, 'threads')
      if (!cols.has('id') || !cols.has('cwd')) return
      const col = (name: string) => (cols.has(name) ? name : 'NULL')
      const updatedExpr = cols.has('updated_at_ms')
        ? 'CASE WHEN updated_at_ms IS NOT NULL AND updated_at_ms > 0 THEN updated_at_ms ELSE updated_at * 1000 END'
        : 'updated_at * 1000'
      const filters: string[] = []
      if (cols.has('archived')) filters.push('archived = 0')
      if (cols.has('thread_source')) {
        filters.push(
          "(thread_source IS NULL OR thread_source NOT IN ('subagent', 'guardian_review', 'memory_consolidation'))",
        )
      }
      if (cols.has('source')) {
        filters.push(
          "(source IS NULL OR (source NOT LIKE '{%' AND source NOT IN ('exec', 'mcp')))",
        )
      }
      const marks = folderList.map(() => '?').join(', ')
      filters.push(`cwd IN (${marks})`)
      filters.push(`${updatedExpr} >= ?`)
      const sql = `SELECT id, cwd, ${col('name')} AS name, ${col('title')} AS title, ${col('first_user_message')} AS first_user_message, ${col('rollout_path')} AS rollout_path, ${updatedExpr} AS updated_ms FROM threads WHERE ${filters.join(' AND ')} ORDER BY updated_ms DESC`
      const rows = db.prepare(sql).all(...folderList, cutoffMs) as Array<{
        id: unknown
        cwd: unknown
        name: unknown
        title: unknown
        first_user_message: unknown
        rollout_path: unknown
        updated_ms: unknown
      }>

      for (const row of rows) {
        const id = collector.claimId(row.id)
        if (!id || typeof row.cwd !== 'string') continue
        const bucket =
          byPath.get(stripTrailingSlashes(resolve(row.cwd))) ??
          byPath.get(
            stripTrailingSlashes(tryRealpathWithParent(resolve(row.cwd))),
          )
        if (!bucket || !collector.hasCapacity(bucket)) continue

        const rawTitle =
          (typeof row.name === 'string' && row.name.trim()) ||
          (typeof row.title === 'string' && row.title.trim()) ||
          (typeof row.first_user_message === 'string' &&
            row.first_user_message.trim()) ||
          ''
        const title = oneLinePastTitle(rawTitle)
        if (!title) continue
        const updatedMs = Number(row.updated_ms)
        if (!Number.isFinite(updatedMs) || updatedMs < cutoffMs) continue

        const transcriptPath =
          typeof row.rollout_path === 'string' && row.rollout_path.trim()
            ? resolveValidatedTranscriptFile(
                'codex',
                row.rollout_path.trim(),
                homeDir,
                { codexHome },
              )
            : undefined
        collector.push(bucket, id, title, updatedMs, transcriptPath)
      }
    },
  )
}

function matchAgyWorkspace(
  rawUris: unknown,
  byPath: ReadonlyMap<string, LocalWorkspaceBucket>,
): LocalWorkspaceBucket | undefined {
  if (typeof rawUris !== 'string' || !rawUris.trim()) return undefined
  const parsed = safeJsonParse(rawUris)
  if (!Array.isArray(parsed)) return undefined
  for (const entry of parsed) {
    if (typeof entry !== 'string' || !entry.startsWith('file://')) continue
    try {
      const localPath = stripTrailingSlashes(resolve(fileURLToPath(entry)))
      const hit =
        byPath.get(localPath) ??
        byPath.get(stripTrailingSlashes(tryRealpathWithParent(localPath)))
      if (hit) return hit
    } catch {
      // Ignore malformed URI entries.
    }
  }
  return undefined
}

function scanLocalAgyPast(
  byPath: ReadonlyMap<string, LocalWorkspaceBucket>,
  homeDir: string,
  agyDataDir: string,
  cutoffMs: number,
  limit: number,
  errors: LocalPastDiscoveryError[],
  onError?: (err: LocalPastDiscoveryError) => void,
): DiscoveredPastSession[] {
  if (byPath.size === 0) return []
  const dbPath = join(agyDataDir, 'conversation_summaries.db')
  return readPastSqliteEngine(
    'agy',
    dbPath,
    limit,
    errors,
    onError,
    (db, collector) => {
      const cols = listSqliteTableColumns(db, 'conversation_summaries')
      if (
        !cols.has('conversation_id') ||
        !cols.has('workspace_uris') ||
        !cols.has('last_modified_time')
      ) {
        return
      }
      const updatedExpr =
        'CAST((julianday(last_modified_time) - 2440587.5) * 86400000 AS INTEGER)'
      const filters = [
        "parent_conversation_id = ''",
        'nesting_depth = 0',
        'step_count > 0',
        `${updatedExpr} >= ?`,
      ]
      if (cols.has('non_top_level')) {
        filters.push('(non_top_level IS NULL OR non_top_level = 0)')
      }
      const sql = `SELECT conversation_id, title, preview, workspace_uris, ${updatedExpr} AS updated_ms FROM conversation_summaries WHERE ${filters.join(' AND ')} ORDER BY updated_ms DESC`
      const rows = db.prepare(sql).all(cutoffMs) as Array<{
        conversation_id: unknown
        title: unknown
        preview: unknown
        workspace_uris: unknown
        updated_ms: unknown
      }>

      for (const row of rows) {
        const id = collector.claimId(row.conversation_id)
        if (!id) continue
        const bucket = matchAgyWorkspace(row.workspace_uris, byPath)
        if (!bucket || !collector.hasCapacity(bucket)) continue

        const rawTitle =
          (typeof row.title === 'string' && row.title.trim()) ||
          (typeof row.preview === 'string' && row.preview.trim()) ||
          ''
        const title = oneLinePastTitle(rawTitle)
        if (!title) continue
        const updatedMs = Number(row.updated_ms)
        if (!Number.isFinite(updatedMs) || updatedMs < cutoffMs) continue

        const transcriptPath = resolveValidatedTranscriptFile(
          'agy',
          join(
            agyDataDir,
            'brain',
            id.sessionId,
            '.system_generated',
            'logs',
            'transcript.jsonl',
          ),
          homeDir,
          { agyDataDir },
        )
        collector.push(bucket, id, title, updatedMs, transcriptPath)
      }
    },
  )
}

function scanLocalVelaPast(
  byPath: ReadonlyMap<string, LocalWorkspaceBucket>,
  velaAgentDir: string,
  cutoffMs: number,
  limit: number,
  errors: LocalPastDiscoveryError[],
  onError?: (err: LocalPastDiscoveryError) => void,
): DiscoveredPastSession[] {
  if (byPath.size === 0) return []
  const dbPath = join(velaAgentDir, 'vela.db')
  const cutoffIso = new Date(cutoffMs).toISOString()

  return readPastSqliteEngine(
    'vela',
    dbPath,
    limit,
    errors,
    onError,
    (db, collector) => {
      const cols = listSqliteTableColumns(db, 'sessions')
      if (!cols.has('id') || !cols.has('updated_at')) return

      const legacyChannelIds = new Set<string>()
      if (sqliteTableExists(db, 'kv_meta')) {
        const legacyRows = db
          .prepare(
            "SELECT key FROM kv_meta WHERE key >= 'legacy_session_channel:' AND key < 'legacy_session_channel;'",
          )
          .all() as Array<{ key: unknown }>
        for (const row of legacyRows) {
          if (typeof row.key === 'string') {
            legacyChannelIds.add(row.key.slice(LEGACY_CHANNEL_PREFIX.length))
          }
        }
      }

      const filters = [
        "driver = 'vela'",
        "kind IN ('chat', 'work')",
        'archived = 0',
        "(location_json IS NULL OR json_extract(location_json, '$.environment') = 'local')",
        'updated_at >= ?',
      ]
      if (cols.has('project_id')) {
        filters.push('project_id IS NULL')
      }
      if (cols.has('parent_session_id')) {
        filters.push('parent_session_id IS NULL')
      }
      if (sqliteTableExists(db, 'channel_bindings')) {
        filters.push(
          'NOT EXISTS (SELECT 1 FROM channel_bindings cb WHERE cb.session_id = sessions.id)',
        )
      }
      const sql = `SELECT id, name, location_json, leaf_message_id, updated_at FROM sessions WHERE ${filters.join(' AND ')} ORDER BY updated_at DESC`
      const rows = db.prepare(sql).all(cutoffIso) as Array<{
        id: unknown
        name: unknown
        location_json: unknown
        leaf_message_id: unknown
        updated_at: unknown
      }>

      const hasMessages = sqliteTableExists(db, 'vela_messages')
      for (const row of rows) {
        const id = collector.claimId(row.id)
        if (!id || legacyChannelIds.has(id.sessionId)) continue
        const updatedMs =
          typeof row.updated_at === 'string'
            ? Date.parse(row.updated_at)
            : Number.NaN
        if (!Number.isFinite(updatedMs) || updatedMs < cutoffMs) continue

        const loc = asRecord(
          typeof row.location_json === 'string'
            ? safeJsonParse(row.location_json)
            : null,
        )
        if (typeof loc?.cwd !== 'string' || !loc.cwd.trim()) continue
        const rawCwd = stripTrailingSlashes(resolve(loc.cwd.trim()))
        const bucket =
          byPath.get(rawCwd) ??
          byPath.get(stripTrailingSlashes(tryRealpathWithParent(rawCwd)))
        if (!bucket || !collector.hasCapacity(bucket)) continue

        const named = typeof row.name === 'string' ? row.name.trim() : ''
        const firstPrompt =
          !named &&
          hasMessages &&
          typeof row.leaf_message_id === 'string' &&
          row.leaf_message_id
            ? readFirstUserPreviewDirect(db, id.sessionId)
            : undefined
        const title = oneLinePastTitle(named || firstPrompt || '')
        if (!title) continue
        collector.push(bucket, id, title, updatedMs)
      }
    },
  )
}

/**
 * Discovers recent (60d) external CLI sessions locally across all 5 engines
 * (`claude`, `codex`, `agy`, `pi`, `vela`) for known non-excluded workspaces.
 */
export function discoverLocalPastSessions(
  options: LocalPastDiscoveryOptions,
): LocalPastDiscoveryResult {
  const { buckets, byPath } = buildLocalWorkspaceIndex(options.workspaces)
  if (buckets.length === 0)
    return { sessions: [], hadErrors: false, errors: [] }

  const nowMs = options.nowMs ?? Date.now()
  const maxAgeMs = options.maxAgeMs ?? PAST_MAX_AGE_MS
  const cutoffMs = nowMs - maxAgeMs
  const limit = Math.max(
    1,
    options.limitPerWorkspace ?? PAST_PER_WORKSPACE_PER_ENGINE,
  )
  const env = options.env ?? process.env
  const agyDataDir =
    options.agyDataDir ??
    env.ANTIGRAVITY_APP_DATA_DIR?.trim() ??
    join(options.homeDir, '.gemini', 'antigravity-cli')
  const velaAgentDir = options.velaAgentDir ?? join(options.homeDir, '.vela')
  const errors: LocalPastDiscoveryError[] = []

  const combined: DiscoveredPastSession[] = [
    ...scanLocalJsonlEnginePast({
      engine: 'claude',
      rootDir: join(options.homeDir, '.claude', 'projects'),
      encodeCwd: encodeClaudeCwd,
      extractId: (_full, name) => name.slice(0, -6),
      parseHead: parseClaudePastHead,
      buckets,
      homeDir: options.homeDir,
      cutoffMs,
      limit,
    }),
    ...scanLocalCodexPast(
      byPath,
      options.homeDir,
      env,
      cutoffMs,
      limit,
      errors,
      options.onError,
    ),
    ...scanLocalAgyPast(
      byPath,
      options.homeDir,
      agyDataDir,
      cutoffMs,
      limit,
      errors,
      options.onError,
    ),
    ...scanLocalJsonlEnginePast({
      engine: 'pi',
      rootDir: join(options.homeDir, '.pi', 'agent', 'sessions'),
      encodeCwd: encodePiCwd,
      extractId: (full) =>
        requireHerdrEngineAdapter('pi').transcript.idFromPath!(full),
      parseHead: parsePiPastHead,
      buckets,
      homeDir: options.homeDir,
      cutoffMs,
      limit,
    }),
    ...scanLocalVelaPast(
      byPath,
      velaAgentDir,
      cutoffMs,
      limit,
      errors,
      options.onError,
    ),
  ]

  combined.sort((a, b) => b.updatedAtMs - a.updatedAtMs)
  return { sessions: combined, hadErrors: errors.length > 0, errors }
}
