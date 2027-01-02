/**
 * Desktop-private `node:sqlite` WAL store for cross-engine usage events,
 * incremental file watermarks, auxiliary utility-model usage, and preferences.
 *
 * Strictly Electron-free and completely decoupled from Core `~/.vela/vela.db`.
 */

import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  UsageEngine,
  UsageFilterOptions,
  UsageRemoteHostMeta,
  UsageTrackedEngine,
} from '../../shared/usage.ts'
import { selectBestAgyWorkspace } from './agy-workspace-resolver.ts'
import {
  BACKFILL_LOCAL_AGY_CWD_SQL,
  BACKFILL_LOCAL_AGY_WORKSPACE_PROJECT_SQL,
  BACKFILL_LOCAL_PROJECT_BY_CWD_SQL,
  buildUsageWhereClause,
  INIT_EVENTS_AND_WATERMARKS_SQL,
  INIT_META_AND_AUX_SQL,
  mapRawUsageRow,
  type RawQueryRow,
  SELECT_LOCAL_AGY_MISSING_CWD_SESSIONS_SQL,
  SELECT_LOCAL_AGY_MISSING_PROJECT_SESSIONS_SQL,
  SELECT_LOCAL_MISSING_PROJECT_CWDS_SQL,
  sanitizeIncludedEnginesMap,
  UPSERT_AUX_SQL,
  UPSERT_EVENT_SQL,
  UPSERT_WATERMARK_SQL,
  USAGE_KNOWN_ENGINES,
  USAGE_SCHEMA_VERSION,
} from './store-sql.ts'
import type {
  AuxUsageInput,
  FileWatermark,
  NormalizedUsageEvent,
  ProjectRootMatcher,
  UsageEventRow,
} from './types.ts'

const USAGE_DB_FILENAME = 'usage-index-v1.sqlite'
const INCLUDED_ENGINES_KEY = 'included_engines_json'
const REMOTE_HOSTS_KEY = 'remote_hosts_json'
const DEFAULT_BACKFILL_MAX_UPDATES = 500
const DEFAULT_BACKFILL_MAX_SCAN_KEYS = 5000

type LocalAttributionBackfillOptions = {
  resolveAgyWorkspaces?: (conversationId: string) => readonly string[]
  hasAgyWorkspaces?: () => boolean
  resolveProjectMatch?: ProjectRootMatcher
  hasProjectRoots?: () => boolean
  maxUpdatesPerPhase?: number
  maxScanKeysPerPhase?: number
  isDisposed?: () => boolean
}

type LocalAttributionBackfillResult = {
  updatedAgyCwdRows: number
  updatedProjectSlugRows: number
}

export function resolveUsageDbPath(userDataDir: string): string {
  const trimmed = userDataDir.trim()
  if (!trimmed || !isAbsolute(trimmed)) {
    throw new Error(
      `resolveUsageDbPath requires an absolute userDataDir path, received: ${JSON.stringify(userDataDir)}`,
    )
  }
  return join(trimmed, USAGE_DB_FILENAME)
}

function asNonNegInt(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0
  }
  return Math.trunc(value)
}

function asNullableFiniteCost(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null
  }
  return value
}

export class UsageStore {
  readonly dbPath: string
  private readonly db: DatabaseSync
  private closed = false

  constructor(dbPath: string) {
    const trimmed = dbPath.trim()
    if (!trimmed || (trimmed !== ':memory:' && !isAbsolute(trimmed))) {
      throw new Error(
        `UsageStore requires an absolute dbPath or ":memory:", received: ${JSON.stringify(dbPath)}`,
      )
    }
    this.dbPath = trimmed
    if (trimmed !== ':memory:') {
      mkdirSync(dirname(trimmed), { recursive: true, mode: 0o700 })
    }
    this.db = new DatabaseSync(trimmed)
    if (trimmed !== ':memory:') {
      try {
        chmodSync(trimmed, 0o600)
      } catch {
        // Best-effort private permissions on SQLite file.
      }
    }
    this.db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;',
    )
    this.ensureSchema()
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('UsageStore is closed')
  }

  private ensureSchema(): void {
    this.db.exec(INIT_META_AND_AUX_SQL)
    const currentVersion = this.getMeta('schema_version')
    if (currentVersion !== null && currentVersion !== USAGE_SCHEMA_VERSION) {
      this.db.exec(
        'DROP TABLE IF EXISTS file_watermarks; DROP TABLE IF EXISTS usage_events;',
      )
    }
    this.db.exec(INIT_EVENTS_AND_WATERMARKS_SQL)
    if (currentVersion !== USAGE_SCHEMA_VERSION) {
      this.setMeta('schema_version', USAGE_SCHEMA_VERSION)
    }
  }

  private runInTransaction<T>(fn: () => T): T {
    this.assertOpen()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // Ignore rollback error if transaction already aborted.
      }
      throw error
    }
  }

  getMeta(key: string): string | null {
    this.assertOpen()
    const row = this.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(key) as { value: string } | undefined
    return row ? row.value : null
  }

  setMeta(key: string, value: string): void {
    this.assertOpen()
    this.db
      .prepare(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value)
  }

  listWatermarks(host: string): Map<string, FileWatermark> {
    this.assertOpen()
    const rows = this.db
      .prepare(
        `SELECT host, engine, file_path, inode, mtime_ms, size_bytes, byte_offset,
                last_model, last_total_json, updated_at
         FROM file_watermarks WHERE host = ?`,
      )
      .all(host) as Array<{
      host: string
      engine: UsageTrackedEngine
      file_path: string
      inode: number
      mtime_ms: number
      size_bytes: number
      byte_offset: number
      last_model: string | null
      last_total_json: string | null
      updated_at: number
    }>
    const map = new Map<string, FileWatermark>()
    for (const row of rows) {
      const wm: FileWatermark = {
        host: row.host,
        engine: row.engine,
        filePath: row.file_path,
        inode: row.inode,
        mtimeMs: row.mtime_ms,
        sizeBytes: row.size_bytes,
        byteOffset: row.byte_offset,
        lastModel: row.last_model,
        lastTotalJson: row.last_total_json,
        updatedAt: row.updated_at,
      }
      map.set(`${wm.engine}:${wm.filePath}`, wm)
    }
    return map
  }

  applyFileDelta(input: {
    watermark: FileWatermark
    events: readonly NormalizedUsageEvent[]
    resetFile?: boolean
    purgeCodexFallback?: boolean
  }): void {
    const { watermark, events, resetFile, purgeCodexFallback } = input
    this.applyBatchDeltas({
      events,
      watermarks: [watermark],
      ...(resetFile
        ? {
            resetFiles: [
              {
                host: watermark.host,
                engine: watermark.engine,
                filePath: watermark.filePath,
              },
            ],
          }
        : {}),
      ...(purgeCodexFallback
        ? {
            purgeCodexFallbackFiles: [
              { host: watermark.host, filePath: watermark.filePath },
            ],
          }
        : {}),
    })
  }

  applyBatchDeltas(input: {
    events: readonly NormalizedUsageEvent[]
    watermarks?: readonly FileWatermark[]
    resetFiles?: ReadonlyArray<{
      host: string
      engine: UsageTrackedEngine
      filePath: string
    }>
    purgeCodexFallbackFiles?: ReadonlyArray<{
      host: string
      filePath: string
    }>
  }): void {
    this.runInTransaction(() => {
      if (input.resetFiles?.length) {
        const delStmt = this.db.prepare(
          'DELETE FROM usage_events WHERE host = ? AND engine = ? AND file_path = ?',
        )
        for (const target of input.resetFiles) {
          delStmt.run(target.host, target.engine, target.filePath)
        }
      }
      if (input.purgeCodexFallbackFiles?.length) {
        const purgeStmt = this.db.prepare(
          "DELETE FROM usage_events WHERE host = ? AND engine = 'codex' AND file_path = ? AND source_kind = 'token_count_fallback'",
        )
        for (const target of input.purgeCodexFallbackFiles) {
          purgeStmt.run(target.host, target.filePath)
        }
      }
      if (input.events.length > 0) {
        const stmt = this.db.prepare(UPSERT_EVENT_SQL)
        for (const ev of input.events) {
          stmt.run(
            ev.id,
            ev.host,
            ev.engine,
            ev.sourceKind,
            ev.sessionId,
            ev.filePath,
            ev.cwd,
            ev.projectSlug,
            ev.model,
            Math.trunc(ev.tsMs),
            asNonNegInt(ev.inputTokens),
            asNonNegInt(ev.outputTokens),
            asNonNegInt(ev.cacheReadTokens),
            asNonNegInt(ev.cacheWriteTokens),
            asNonNegInt(ev.reasoningTokens),
            asNullableFiniteCost(ev.costUsdRaw),
          )
        }
      }
      if (input.watermarks?.length) {
        const wmStmt = this.db.prepare(UPSERT_WATERMARK_SQL)
        for (const wm of input.watermarks) {
          wmStmt.run(
            wm.host,
            wm.engine,
            wm.filePath,
            Math.trunc(wm.inode),
            wm.mtimeMs,
            Math.trunc(wm.sizeBytes),
            Math.trunc(wm.byteOffset),
            wm.lastModel,
            wm.lastTotalJson,
            Math.trunc(wm.updatedAt),
          )
        }
      }
    })
  }

  deleteEventsByHostEngine(host: string, engine: UsageTrackedEngine): void {
    this.assertOpen()
    this.db
      .prepare('DELETE FROM usage_events WHERE host = ? AND engine = ?')
      .run(host, engine)
  }

  /**
   * Bounded, idempotent local backfill:
   * 1) Populates `cwd` (+ `project_slug` when matched) on local `agy` rows
   *    missing `cwd` via `conversation_summaries.db`.
   * 2) Re-attributes `project_slug` on local rows with `cwd IS NOT NULL` and
   *    `project_slug IS NULL`, including multi-workspace `agy` conversations
   *    whose fallback `cwd` was recorded before the project root was indexed.
   */
  backfillLocalAttribution(
    options: LocalAttributionBackfillOptions,
  ): LocalAttributionBackfillResult {
    this.assertOpen()
    if (options.isDisposed?.()) {
      return { updatedAgyCwdRows: 0, updatedProjectSlugRows: 0 }
    }

    const maxUpdates = Math.max(
      1,
      Math.trunc(options.maxUpdatesPerPhase ?? DEFAULT_BACKFILL_MAX_UPDATES),
    )
    const maxScanKeys = Math.max(
      maxUpdates,
      Math.trunc(options.maxScanKeysPerPhase ?? DEFAULT_BACKFILL_MAX_SCAN_KEYS),
    )

    let updatedAgyCwdRows = 0
    let updatedProjectSlugRows = 0

    const canResolveAgy =
      Boolean(options.resolveAgyWorkspaces) &&
      (options.hasAgyWorkspaces?.() ?? true)
    const canResolveProject =
      Boolean(options.resolveProjectMatch) &&
      (options.hasProjectRoots?.() ?? true)

    if (canResolveAgy && !options.isDisposed?.()) {
      const rows = this.db
        .prepare(SELECT_LOCAL_AGY_MISSING_CWD_SESSIONS_SQL)
        .all(maxScanKeys) as Array<{ session_id: string }>
      const updates: Array<{
        sessionId: string
        cwd: string
        projectSlug: string | null
      }> = []
      for (const row of rows) {
        const candidates = options.resolveAgyWorkspaces!(row.session_id)
        const best = selectBestAgyWorkspace(
          candidates,
          options.resolveProjectMatch,
          'local',
        )
        if (!best) continue
        updates.push({
          sessionId: row.session_id,
          cwd: best.cwd,
          projectSlug: best.projectSlug,
        })
        if (updates.length >= maxUpdates) break
      }
      if (updates.length > 0 && !options.isDisposed?.()) {
        this.runInTransaction(() => {
          const stmt = this.db.prepare(BACKFILL_LOCAL_AGY_CWD_SQL)
          for (const item of updates) {
            const res = stmt.run(item.cwd, item.projectSlug, item.sessionId)
            updatedAgyCwdRows += Number(res.changes ?? 0)
          }
        })
      }
    }

    if (canResolveProject && !options.isDisposed?.()) {
      const cwdRows = this.db
        .prepare(SELECT_LOCAL_MISSING_PROJECT_CWDS_SQL)
        .all(maxScanKeys) as Array<{ cwd: string }>
      const cwdUpdates: Array<{ cwd: string; projectSlug: string }> = []
      for (const row of cwdRows) {
        const match = options.resolveProjectMatch!(row.cwd, 'local')
        if (!match?.slug) continue
        cwdUpdates.push({ cwd: row.cwd, projectSlug: match.slug })
        if (cwdUpdates.length >= maxUpdates) break
      }
      if (cwdUpdates.length > 0 && !options.isDisposed?.()) {
        this.runInTransaction(() => {
          const stmt = this.db.prepare(BACKFILL_LOCAL_PROJECT_BY_CWD_SQL)
          for (const item of cwdUpdates) {
            const res = stmt.run(item.projectSlug, item.cwd)
            updatedProjectSlugRows += Number(res.changes ?? 0)
          }
        })
      }

      if (canResolveAgy && !options.isDisposed?.()) {
        const agyRows = this.db
          .prepare(SELECT_LOCAL_AGY_MISSING_PROJECT_SESSIONS_SQL)
          .all(maxScanKeys) as Array<{ session_id: string }>
        const agyUpdates: Array<{
          sessionId: string
          cwd: string
          projectSlug: string
        }> = []
        for (const row of agyRows) {
          const candidates = options.resolveAgyWorkspaces!(row.session_id)
          const best = selectBestAgyWorkspace(
            candidates,
            options.resolveProjectMatch,
            'local',
          )
          if (!best?.projectSlug) continue
          agyUpdates.push({
            sessionId: row.session_id,
            cwd: best.cwd,
            projectSlug: best.projectSlug,
          })
          if (agyUpdates.length >= maxUpdates) break
        }
        if (agyUpdates.length > 0 && !options.isDisposed?.()) {
          this.runInTransaction(() => {
            const stmt = this.db.prepare(
              BACKFILL_LOCAL_AGY_WORKSPACE_PROJECT_SQL,
            )
            for (const item of agyUpdates) {
              const res = stmt.run(item.cwd, item.projectSlug, item.sessionId)
              updatedProjectSlugRows += Number(res.changes ?? 0)
            }
          })
        }
      }
    }

    return { updatedAgyCwdRows, updatedProjectSlugRows }
  }

  recordAuxUsage(input: AuxUsageInput): string {
    this.assertOpen()
    const id = input.id?.trim() || `aux:${randomUUID()}`
    const tsMs =
      typeof input.tsMs === 'number' && Number.isFinite(input.tsMs)
        ? Math.trunc(input.tsMs)
        : Date.now()
    this.db
      .prepare(UPSERT_AUX_SQL)
      .run(
        id,
        input.purpose.trim() || 'aux',
        input.model.trim() || 'unknown',
        input.sessionId?.trim() || null,
        input.projectSlug?.trim() || null,
        tsMs,
        asNonNegInt(input.inputTokens),
        asNonNegInt(input.outputTokens),
        asNonNegInt(input.cacheReadTokens),
        asNonNegInt(input.cacheWriteTokens),
        asNonNegInt(input.reasoningTokens),
        asNullableFiniteCost(input.costUsdRaw),
      )
    return id
  }

  queryEvents(filter?: {
    startTsMs?: number
    endTsMs?: number
    engine?: UsageEngine
    host?: string
    model?: string
  }): UsageEventRow[] {
    this.assertOpen()
    const rows: UsageEventRow[] = []

    if (!filter?.engine || filter.engine !== 'aux') {
      const { where, params } = buildUsageWhereClause(filter, true)
      const mainRows = this.db
        .prepare(
          `SELECT id, host, engine, source_kind, session_id, cwd, project_slug,
                  model, ts_ms, input_tokens, output_tokens, cache_read_tokens,
                  cache_write_tokens, reasoning_tokens, cost_usd_raw
           FROM usage_events ${where}`,
        )
        .all(...params) as RawQueryRow[]
      for (const r of mainRows) rows.push(mapRawUsageRow(r))
    }

    if (
      (!filter?.engine || filter.engine === 'aux') &&
      (!filter?.host || filter.host === 'local')
    ) {
      const { where, params } = buildUsageWhereClause(filter, false)
      const auxRows = this.db
        .prepare(
          `SELECT id, 'local' AS host, 'aux' AS engine, purpose AS source_kind,
                  COALESCE(session_id, 'aux') AS session_id, NULL AS cwd,
                  project_slug, model, ts_ms, input_tokens, output_tokens,
                  cache_read_tokens, cache_write_tokens, reasoning_tokens,
                  cost_usd_raw
           FROM aux_usage_events ${where}`,
        )
        .all(...params) as RawQueryRow[]
      for (const r of auxRows) rows.push(mapRawUsageRow(r))
    }

    return rows
  }

  getDistinctFilters(): UsageFilterOptions {
    this.assertOpen()
    const engineRows = this.db
      .prepare('SELECT DISTINCT engine FROM usage_events')
      .all() as Array<{ engine: UsageEngine }>
    const auxCount = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM aux_usage_events')
      .get() as { cnt: number }
    const engineSet = new Set<UsageEngine>(engineRows.map((r) => r.engine))
    if (auxCount.cnt > 0) engineSet.add('aux')
    const engines = USAGE_KNOWN_ENGINES.filter((e) => engineSet.has(e))

    const hostRows = this.db
      .prepare('SELECT DISTINCT host FROM usage_events ORDER BY host ASC')
      .all() as Array<{ host: string }>
    const hostSet = new Set(hostRows.map((r) => r.host))
    if (auxCount.cnt > 0) hostSet.add('local')
    const hosts = [...hostSet].sort((a, b) =>
      a === 'local' ? -1 : b === 'local' ? 1 : a.localeCompare(b),
    )

    const modelRows = this.db
      .prepare(
        `SELECT DISTINCT model FROM usage_events
         UNION
         SELECT DISTINCT model FROM aux_usage_events
         ORDER BY model ASC`,
      )
      .all() as Array<{ model: string }>
    return {
      engines,
      hosts,
      models: modelRows.map((r) => r.model).filter(Boolean),
    }
  }

  getTotalEventCount(): number {
    this.assertOpen()
    const main = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM usage_events')
      .get() as { cnt: number }
    const aux = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM aux_usage_events')
      .get() as { cnt: number }
    return main.cnt + aux.cnt
  }

  getIncludedEngines(): Record<string, boolean> {
    const raw = this.getMeta(INCLUDED_ENGINES_KEY)
    if (!raw) return {}
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {}
      }
      return sanitizeIncludedEnginesMap(parsed as Record<string, unknown>)
    } catch {
      return {}
    }
  }

  setIncludedEngines(
    includedEngines: Record<string, boolean>,
  ): Record<string, boolean> {
    const clean = sanitizeIncludedEnginesMap(includedEngines)
    this.setMeta(INCLUDED_ENGINES_KEY, JSON.stringify(clean))
    return clean
  }

  getRemoteHostStatuses(): UsageRemoteHostMeta[] {
    const raw = this.getMeta(REMOTE_HOSTS_KEY)
    if (!raw) return []
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed)) return []
      return parsed.filter(
        (item): item is UsageRemoteHostMeta =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as UsageRemoteHostMeta).host === 'string' &&
          typeof (item as UsageRemoteHostMeta).status === 'string',
      )
    } catch {
      return []
    }
  }

  setRemoteHostStatuses(hosts: readonly UsageRemoteHostMeta[]): void {
    this.setMeta(REMOTE_HOSTS_KEY, JSON.stringify(hosts))
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}

/**
 * Convenience helper for recording Desktop auxiliary utility-model usage
 * (e.g. tool-group summaries, ReplyChips) into the Desktop-private Usage store.
 */
export function recordAuxUsage(
  store: Pick<UsageStore, 'recordAuxUsage'>,
  input: AuxUsageInput,
): string {
  return store.recordAuxUsage(input)
}
