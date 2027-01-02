/**
 * SQL DDL, upsert statements, and row-mapping helpers for `UsageStore`.
 */

import type { SQLInputValue } from 'node:sqlite'
import type { UsageEngine } from '../../shared/usage.ts'
import type { UsageEventRow } from './types.ts'

export const USAGE_SCHEMA_VERSION = '1'
export const USAGE_KNOWN_ENGINES: readonly UsageEngine[] = [
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
  'aux',
]

export const INIT_META_AND_AUX_SQL = `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS aux_usage_events (
    id TEXT PRIMARY KEY NOT NULL,
    purpose TEXT NOT NULL,
    model TEXT NOT NULL,
    session_id TEXT,
    project_slug TEXT,
    ts_ms INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd_raw REAL
  );
  CREATE INDEX IF NOT EXISTS idx_aux_usage_ts ON aux_usage_events (ts_ms);
`

export const INIT_EVENTS_AND_WATERMARKS_SQL = `
  CREATE TABLE IF NOT EXISTS file_watermarks (
    host TEXT NOT NULL,
    engine TEXT NOT NULL,
    file_path TEXT NOT NULL,
    inode INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    size_bytes INTEGER NOT NULL,
    byte_offset INTEGER NOT NULL,
    last_model TEXT,
    last_total_json TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (host, engine, file_path)
  );
  CREATE TABLE IF NOT EXISTS usage_events (
    id TEXT PRIMARY KEY NOT NULL,
    host TEXT NOT NULL,
    engine TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    session_id TEXT NOT NULL,
    file_path TEXT,
    cwd TEXT,
    project_slug TEXT,
    model TEXT NOT NULL,
    ts_ms INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd_raw REAL
  );
  CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events (ts_ms);
  CREATE INDEX IF NOT EXISTS idx_usage_events_engine_ts ON usage_events (engine, ts_ms);
  CREATE INDEX IF NOT EXISTS idx_usage_events_host_ts ON usage_events (host, ts_ms);
  CREATE INDEX IF NOT EXISTS idx_usage_events_file ON usage_events (host, engine, file_path);
  CREATE INDEX IF NOT EXISTS idx_usage_events_host_engine_session ON usage_events (host, engine, session_id);
  CREATE INDEX IF NOT EXISTS idx_usage_events_host_cwd ON usage_events (host, cwd);
`

const PREFER_NEW_EXPR = `excluded.output_tokens > usage_events.output_tokens OR (excluded.output_tokens = usage_events.output_tokens AND (excluded.input_tokens + excluded.output_tokens + excluded.cache_read_tokens + excluded.cache_write_tokens) >= (usage_events.input_tokens + usage_events.output_tokens + usage_events.cache_read_tokens + usage_events.cache_write_tokens))`

export const UPSERT_EVENT_SQL = `
  INSERT INTO usage_events (
    id, host, engine, source_kind, session_id, file_path, cwd, project_slug,
    model, ts_ms, input_tokens, output_tokens, cache_read_tokens,
    cache_write_tokens, reasoning_tokens, cost_usd_raw
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    source_kind = CASE WHEN ${PREFER_NEW_EXPR} THEN excluded.source_kind ELSE usage_events.source_kind END,
    file_path = COALESCE(NULLIF(excluded.file_path, ''), usage_events.file_path),
    cwd = COALESCE(NULLIF(excluded.cwd, ''), usage_events.cwd),
    project_slug = COALESCE(NULLIF(excluded.project_slug, ''), usage_events.project_slug),
    model = CASE WHEN excluded.model <> '' AND excluded.model <> 'unknown' THEN excluded.model ELSE usage_events.model END,
    ts_ms = CASE WHEN excluded.ts_ms > usage_events.ts_ms THEN excluded.ts_ms ELSE usage_events.ts_ms END,
    input_tokens = CASE WHEN ${PREFER_NEW_EXPR} THEN excluded.input_tokens ELSE usage_events.input_tokens END,
    output_tokens = CASE WHEN ${PREFER_NEW_EXPR} THEN excluded.output_tokens ELSE usage_events.output_tokens END,
    cache_read_tokens = CASE WHEN ${PREFER_NEW_EXPR} THEN excluded.cache_read_tokens ELSE usage_events.cache_read_tokens END,
    cache_write_tokens = CASE WHEN ${PREFER_NEW_EXPR} THEN excluded.cache_write_tokens ELSE usage_events.cache_write_tokens END,
    reasoning_tokens = CASE WHEN ${PREFER_NEW_EXPR} THEN excluded.reasoning_tokens ELSE usage_events.reasoning_tokens END,
    cost_usd_raw = COALESCE(excluded.cost_usd_raw, usage_events.cost_usd_raw)
`

export const UPSERT_WATERMARK_SQL = `
  INSERT INTO file_watermarks (
    host, engine, file_path, inode, mtime_ms, size_bytes, byte_offset,
    last_model, last_total_json, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(host, engine, file_path) DO UPDATE SET
    inode = excluded.inode,
    mtime_ms = excluded.mtime_ms,
    size_bytes = excluded.size_bytes,
    byte_offset = excluded.byte_offset,
    last_model = excluded.last_model,
    last_total_json = excluded.last_total_json,
    updated_at = excluded.updated_at
`

export const UPSERT_AUX_SQL = `
  INSERT INTO aux_usage_events (
    id, purpose, model, session_id, project_slug, ts_ms,
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
    reasoning_tokens, cost_usd_raw
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    purpose = excluded.purpose,
    model = excluded.model,
    session_id = excluded.session_id,
    project_slug = excluded.project_slug,
    ts_ms = excluded.ts_ms,
    input_tokens = excluded.input_tokens,
    output_tokens = excluded.output_tokens,
    cache_read_tokens = excluded.cache_read_tokens,
    cache_write_tokens = excluded.cache_write_tokens,
    reasoning_tokens = excluded.reasoning_tokens,
    cost_usd_raw = excluded.cost_usd_raw
`

export const SELECT_LOCAL_AGY_MISSING_CWD_SESSIONS_SQL = `
  SELECT DISTINCT session_id AS key
  FROM usage_events
  WHERE host = 'local'
    AND engine = 'agy'
    AND (cwd IS NULL OR cwd = '')
    AND session_id > ?
  ORDER BY session_id ASC
  LIMIT ?
`

export const BACKFILL_LOCAL_AGY_CWD_SQL = `
  UPDATE usage_events
  SET cwd = ?,
      project_slug = COALESCE(NULLIF(?, ''), project_slug)
  WHERE host = 'local'
    AND engine = 'agy'
    AND session_id = ?
    AND (cwd IS NULL OR cwd = '')
`

export const SELECT_LOCAL_MISSING_PROJECT_CWDS_SQL = `
  SELECT DISTINCT cwd AS key
  FROM usage_events
  WHERE host = 'local'
    AND cwd IS NOT NULL
    AND cwd != ''
    AND (project_slug IS NULL OR project_slug = '')
    AND cwd > ?
  ORDER BY cwd ASC
  LIMIT ?
`

export const BACKFILL_LOCAL_PROJECT_BY_CWD_SQL = `
  UPDATE usage_events
  SET project_slug = ?
  WHERE host = 'local'
    AND cwd = ?
    AND (project_slug IS NULL OR project_slug = '')
`

export const SELECT_LOCAL_AGY_MISSING_PROJECT_SESSIONS_SQL = `
  SELECT DISTINCT session_id AS key
  FROM usage_events
  WHERE host = 'local'
    AND engine = 'agy'
    AND cwd IS NOT NULL
    AND cwd != ''
    AND (project_slug IS NULL OR project_slug = '')
    AND session_id > ?
  ORDER BY session_id ASC
  LIMIT ?
`

export const BACKFILL_LOCAL_AGY_WORKSPACE_PROJECT_SQL = `
  UPDATE usage_events
  SET cwd = ?,
      project_slug = ?
  WHERE host = 'local'
    AND engine = 'agy'
    AND session_id = ?
    AND cwd IS NOT NULL
    AND cwd != ''
    AND (project_slug IS NULL OR project_slug = '')
`

export type RawQueryRow = {
  id: string
  host: string
  engine: UsageEngine
  source_kind: string
  session_id: string
  cwd: string | null
  project_slug: string | null
  model: string
  ts_ms: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  reasoning_tokens: number
  cost_usd_raw: number | null
}

export function buildUsageWhereClause(
  filter:
    | {
        startTsMs?: number
        endTsMs?: number
        engine?: UsageEngine
        host?: string
        model?: string
      }
    | undefined,
  includeEngineHost: boolean,
): { where: string; params: SQLInputValue[] } {
  const clauses: string[] = []
  const params: SQLInputValue[] = []
  if (filter?.startTsMs !== undefined) {
    clauses.push('ts_ms >= ?')
    params.push(Math.trunc(filter.startTsMs))
  }
  if (filter?.endTsMs !== undefined) {
    clauses.push('ts_ms <= ?')
    params.push(Math.trunc(filter.endTsMs))
  }
  if (includeEngineHost && filter?.engine) {
    clauses.push('engine = ?')
    params.push(filter.engine)
  }
  if (includeEngineHost && filter?.host) {
    clauses.push('host = ?')
    params.push(filter.host)
  }
  if (filter?.model) {
    clauses.push('model = ?')
    params.push(filter.model)
  }
  return {
    where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  }
}

export function mapRawUsageRow(r: RawQueryRow): UsageEventRow {
  return {
    id: r.id,
    host: r.host,
    engine: r.engine,
    sourceKind: r.source_kind,
    sessionId: r.session_id,
    cwd: r.cwd,
    projectSlug: r.project_slug,
    model: r.model,
    tsMs: r.ts_ms,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheReadTokens: r.cache_read_tokens,
    cacheWriteTokens: r.cache_write_tokens,
    reasoningTokens: r.reasoning_tokens,
    costUsdRaw: r.cost_usd_raw,
  }
}

export function sanitizeIncludedEnginesMap(
  raw: Record<string, unknown>,
): Record<string, boolean> {
  const clean: Record<string, boolean> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (
      typeof value === 'boolean' &&
      (USAGE_KNOWN_ENGINES as readonly string[]).includes(key)
    ) {
      clean[key] = value
    }
  }
  return clean
}
