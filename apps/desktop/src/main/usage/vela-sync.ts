/**
 * Read-only incremental sync from Core `<velaAgentDir>/vela.db` (`usage_records`)
 * into the Desktop-private `UsageStore` using `node:sqlite` (`{ readOnly: true }`).
 */

import { existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { withReadonlyVelaDb } from '../herdr/vela-direct-read.ts'
import { parseTimestampMs } from './parsers.ts'
import type { UsageStore } from './store.ts'
import type { NormalizedUsageEvent, ProjectSlugResolver } from './types.ts'

const VELA_DB_PAGE_SIZE = 5000
const VELA_LAST_ROWID_KEY = 'vela_db_last_rowid'
const VELA_INODE_KEY = 'vela_db_inode'
const VELA_SIG_KEY = 'vela_db_sig'
const VELA_MTIME_KEY = 'vela_db_mtime_ms'

function parseSessionCwd(locationJson: string | null): string | null {
  if (!locationJson) return null
  try {
    const parsed = JSON.parse(locationJson) as { cwd?: unknown }
    return typeof parsed?.cwd === 'string' && parsed.cwd.trim()
      ? parsed.cwd.trim()
      : null
  } catch {
    return null
  }
}

function isMissingFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function formatVelaSyncError(dbPath: string, error: unknown): Error {
  const msg = error instanceof Error ? error.message : String(error)
  return new Error(`Failed to sync Vela database at ${dbPath}: ${msg}`, {
    cause: error,
  })
}

export function syncLocalVelaDb(
  velaAgentDir: string,
  store: UsageStore,
  resolveProjectSlug?: ProjectSlugResolver,
  now = Date.now,
  isDisposed?: () => boolean,
): number {
  if (isDisposed?.()) return 0
  const dbPath = join(velaAgentDir, 'vela.db')

  let st: ReturnType<typeof lstatSync>
  try {
    const dirStat = lstatSync(velaAgentDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return 0
    st = lstatSync(dbPath)
    if (st.isSymbolicLink() || !st.isFile()) return 0
  } catch (error) {
    if (isMissingFsError(error)) return 0
    throw formatVelaSyncError(dbPath, error)
  }

  let walSig = 'none'
  try {
    const walStat = lstatSync(`${dbPath}-wal`)
    if (!walStat.isSymbolicLink() && walStat.isFile()) {
      walSig = `${walStat.mtimeMs}:${walStat.size}`
    }
  } catch {
    // No active WAL sidecar.
  }

  const sig = `${st.ino}:${st.mtimeMs}:${st.size}:${walSig}`
  if (store.getMeta(VELA_SIG_KEY) === sig) {
    return 0
  }

  const prevInode = Number(store.getMeta(VELA_INODE_KEY) ?? '0')
  let lastRowid = Number(store.getMeta(VELA_LAST_ROWID_KEY) ?? '0')
  if (!Number.isFinite(lastRowid) || lastRowid < 0) lastRowid = 0

  let totalAdded = 0
  try {
    withReadonlyVelaDb(velaAgentDir, (db) => {
      const tableCheck = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'usage_records'",
        )
        .get() as { name: string } | undefined
      if (!tableCheck) return

      const maxRow = db
        .prepare(
          'SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM usage_records',
        )
        .get() as { max_rowid: number }
      const maxRowid = maxRow?.max_rowid ?? 0

      if ((prevInode > 0 && prevInode !== st.ino) || maxRowid < lastRowid) {
        store.deleteEventsByHostEngine('local', 'vela')
        lastRowid = 0
      }

      const hasSessionsTable = Boolean(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'",
          )
          .get(),
      )

      const sql = hasSessionsTable
        ? `SELECT u.rowid AS row_id, u.id, u.session_id, u.kind, u.model,
                  u.input_tokens, u.output_tokens, u.cache_read_tokens,
                  u.cache_write_tokens, u.cost_usd, u.created_at, s.location_json
           FROM usage_records u
           LEFT JOIN sessions s ON u.session_id = s.id
           WHERE u.rowid > ?
           ORDER BY u.rowid ASC
           LIMIT ?`
        : `SELECT rowid AS row_id, id, session_id, kind, model,
                  input_tokens, output_tokens, cache_read_tokens,
                  cache_write_tokens, cost_usd, created_at, NULL AS location_json
           FROM usage_records
           WHERE rowid > ?
           ORDER BY rowid ASC
           LIMIT ?`

      const stmt = db.prepare(sql)
      let cursor = lastRowid
      while (true) {
        const rows = stmt.all(cursor, VELA_DB_PAGE_SIZE) as Array<{
          row_id: number
          id: string
          session_id: string | null
          kind: string
          model: string
          input_tokens: number
          output_tokens: number
          cache_read_tokens: number
          cache_write_tokens: number
          cost_usd: number | null
          created_at: string
          location_json: string | null
        }>
        if (rows.length === 0) break

        const events: NormalizedUsageEvent[] = []
        for (const row of rows) {
          cursor = Math.max(cursor, row.row_id)
          const cwd = parseSessionCwd(row.location_json)
          events.push({
            id: `vela:${row.id}`,
            host: 'local',
            engine: 'vela',
            sourceKind: row.kind || 'main',
            sessionId: row.session_id ?? 'vela',
            filePath: null,
            cwd,
            projectSlug: resolveProjectSlug?.(cwd, 'local') ?? null,
            model: row.model?.trim() || 'unknown',
            tsMs: parseTimestampMs(row.created_at, now()),
            inputTokens: Math.max(0, Math.trunc(row.input_tokens || 0)),
            outputTokens: Math.max(0, Math.trunc(row.output_tokens || 0)),
            cacheReadTokens: Math.max(
              0,
              Math.trunc(row.cache_read_tokens || 0),
            ),
            cacheWriteTokens: Math.max(
              0,
              Math.trunc(row.cache_write_tokens || 0),
            ),
            reasoningTokens: 0,
            costUsdRaw:
              typeof row.cost_usd === 'number' &&
              Number.isFinite(row.cost_usd) &&
              row.cost_usd >= 0
                ? row.cost_usd
                : null,
          })
        }
        if (isDisposed?.()) return
        store.applyBatchDeltas({ events })
        totalAdded += events.length
        if (rows.length < VELA_DB_PAGE_SIZE) break
      }

      if (isDisposed?.()) return
      store.setMeta(VELA_LAST_ROWID_KEY, String(cursor))
      store.setMeta(VELA_INODE_KEY, String(Math.trunc(st.ino)))
      store.setMeta(VELA_MTIME_KEY, String(st.mtimeMs))
      store.setMeta(VELA_SIG_KEY, sig)
    })
  } catch (error) {
    if (isDisposed?.()) return 0
    if (isMissingFsError(error) || !existsSync(dbPath)) return 0
    throw formatVelaSyncError(dbPath, error)
  }

  return totalAdded
}
