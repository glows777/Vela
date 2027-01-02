/**
 * Read-only `agy` workspace URI lookup backed by
 * `<agyDataDir>/conversation_summaries.db`.
 *
 * Strictly Electron-free, symlink-safe (`lstat`), TTL + stat-signature cached,
 * and fail-safe when the database is absent, locked, or corrupt.
 */

import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { withReadonlySqliteFile } from '../herdr/vela-direct-read.ts'
import type { ProjectRootMatcher } from './types.ts'

const DEFAULT_TTL_MS = 10_000
const CONVERSATION_SUMMARIES_DB_FILE = 'conversation_summaries.db'

type AgyWorkspaceResolverOptions = {
  homeDir?: string
  agyDataDir?: string
  ttlMs?: number
  now?: () => number
}

type SelectedAgyWorkspace = {
  cwd: string
  projectSlug: string | null
}

export function safeLstat(targetPath: string) {
  try {
    return lstatSync(targetPath)
  } catch {
    return null
  }
}

export function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  } catch {
    return targetPath
  }
}

function stripTrailingSlashes(targetPath: string): string {
  if (targetPath === '/' || /^[A-Za-z]:[/\\]$/.test(targetPath)) {
    return targetPath
  }
  return targetPath.replace(/[/\\]+$/, '') || '/'
}

export function isSafeDir(dirPath: string): boolean {
  const st = safeLstat(stripTrailingSlashes(dirPath))
  return Boolean(st && !st.isSymbolicLink() && st.isDirectory())
}

export function isSafePathChain(
  base: string,
  segments: readonly string[],
): boolean {
  let cur = base
  if (!isSafeDir(cur)) return false
  for (const seg of segments) {
    cur = join(cur, seg)
    if (!isSafeDir(cur)) return false
  }
  return true
}

function normalizeDecodedWorkspacePath(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed === '/') return '/'
  if (/^[A-Za-z]:[/\\]$/.test(trimmed)) return trimmed
  return trimmed.replace(/[/\\]+$/, '') || '/'
}

function safeDecodePercentRuns(rawPath: string): string {
  return rawPath.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
    try {
      return decodeURIComponent(seq)
    } catch {
      return seq
    }
  })
}

function decodeWorkspaceUri(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  if (/^file:\/\//i.test(trimmed)) {
    try {
      const converted = fileURLToPath(trimmed)
      if (converted) {
        return normalizeDecodedWorkspacePath(converted)
      }
    } catch {
      // Fall through to safe local file:// fallback below.
    }
    // Malformed percent-encoding or unescaped characters: accept only local
    // `file:///` or `file://localhost/` URIs and decode valid UTF-8 runs.
    const match = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(trimmed)
    if (!match?.[1]) return null
    const withoutQuery = match[1].replace(/[?#].*$/, '')
    const decoded = safeDecodePercentRuns(withoutQuery)
    const normalized = /^\/[A-Za-z]:[/\\]/.test(decoded)
      ? decoded.slice(1)
      : decoded
    return normalizeDecodedWorkspacePath(normalized)
  }

  if (trimmed.startsWith('/') || /^[A-Za-z]:[/\\]/.test(trimmed)) {
    return normalizeDecodedWorkspacePath(trimmed)
  }

  return null
}

/**
 * Safely parses `conversation_summaries.workspace_uris` JSON array text into
 * ordered, deduplicated local filesystem paths.
 */
function parseAgyWorkspaceUris(raw: string | null | undefined): string[] {
  if (!raw) return []
  const trimmed = raw.trim()
  if (!trimmed) return []

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []

  const seen = new Set<string>()
  const out: string[] = []
  for (const item of parsed) {
    if (typeof item !== 'string') continue
    const decoded = decodeWorkspaceUri(item)
    if (!decoded || seen.has(decoded)) continue
    seen.add(decoded)
    out.push(decoded)
  }
  return out
}

/**
 * Selects the best workspace candidate for an `agy` conversation:
 * prefers the candidate matching the longest known project root, falling back
 * to the first decoded workspace path when none matches a known project.
 */
export function selectBestAgyWorkspace(
  candidates: readonly string[],
  matchProjectRoot?: ProjectRootMatcher,
  host = 'local',
): SelectedAgyWorkspace | null {
  if (candidates.length === 0) return null

  if (matchProjectRoot) {
    let bestCwd: string | null = null
    let bestSlug: string | null = null
    let bestPriority = -1
    let bestLen = -1
    for (const candidate of candidates) {
      const match = matchProjectRoot(candidate, host)
      if (!match) continue
      const priority = match.priority ?? 1
      if (
        priority > bestPriority ||
        (priority === bestPriority && match.matchedRootLength > bestLen)
      ) {
        bestPriority = priority
        bestLen = match.matchedRootLength
        bestCwd = candidate
        bestSlug = match.slug
      }
    }
    if (bestCwd !== null && bestSlug !== null) {
      return { cwd: bestCwd, projectSlug: bestSlug }
    }
  }

  return { cwd: candidates[0]!, projectSlug: null }
}

function resolveSafeSummariesDbPath(
  options: Pick<AgyWorkspaceResolverOptions, 'homeDir' | 'agyDataDir'>,
): string | null {
  const hasExplicitHome = options.homeDir !== undefined
  const explicitAgyRoot =
    options.agyDataDir?.trim() ||
    (!hasExplicitHome ? process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() : '') ||
    ''

  let agyRoot: string
  if (explicitAgyRoot) {
    if (!isSafeDir(explicitAgyRoot)) return null
    agyRoot = safeRealpath(explicitAgyRoot)
  } else {
    const home = safeRealpath(options.homeDir ?? homedir())
    if (!isSafePathChain(home, ['.gemini', 'antigravity-cli'])) return null
    agyRoot = join(home, '.gemini', 'antigravity-cli')
  }

  const dbPath = join(agyRoot, CONVERSATION_SUMMARIES_DB_FILE)
  const dbStat = safeLstat(dbPath)
  if (!dbStat || dbStat.isSymbolicLink() || !dbStat.isFile()) return null

  const walStat = safeLstat(`${dbPath}-wal`)
  if (walStat?.isSymbolicLink()) return null
  const shmStat = safeLstat(`${dbPath}-shm`)
  if (shmStat?.isSymbolicLink()) return null

  return dbPath
}

function computeDbSignature(dbPath: string): string | null {
  const dbStat = safeLstat(dbPath)
  if (!dbStat || dbStat.isSymbolicLink() || !dbStat.isFile()) return null

  let walSig = 'none'
  const walStat = safeLstat(`${dbPath}-wal`)
  if (walStat) {
    if (walStat.isSymbolicLink()) return null
    if (walStat.isFile()) {
      walSig = `${walStat.mtimeMs}:${walStat.size}`
    }
  }
  const shmStat = safeLstat(`${dbPath}-shm`)
  if (shmStat?.isSymbolicLink()) return null

  return `${dbStat.ino}:${dbStat.mtimeMs}:${dbStat.size}:${walSig}`
}

function readConversationWorkspacesFromHandle(
  handle: DatabaseSync,
): Map<string, readonly string[]> {
  const table = handle
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'",
    )
    .get() as { name?: string } | undefined
  if (!table?.name) return new Map()

  const rows = handle
    .prepare(
      "SELECT conversation_id, workspace_uris FROM conversation_summaries WHERE workspace_uris IS NOT NULL AND workspace_uris != ''",
    )
    .all() as Array<{
    conversation_id: string | null
    workspace_uris: string | null
  }>

  const map = new Map<string, readonly string[]>()
  for (const row of rows) {
    const id =
      typeof row.conversation_id === 'string' ? row.conversation_id.trim() : ''
    if (!id) continue
    const candidates = parseAgyWorkspaceUris(row.workspace_uris)
    if (candidates.length > 0) {
      map.set(id, candidates)
    }
  }
  return map
}

/**
 * TTL + stat-signature cached read-only resolver mapping `agy` conversation IDs
 * to ordered local workspace paths from `conversation_summaries.db`.
 */
export class AgyWorkspaceResolver {
  private readonly homeDir?: string
  private readonly agyDataDir?: string
  private readonly ttlMs: number
  private readonly now: () => number

  private workspacesByConvId = new Map<string, readonly string[]>()
  private loaded = false
  private lastCheckedAtMs = 0
  private lastSig: string | null = null

  constructor(options: AgyWorkspaceResolverOptions = {}) {
    this.homeDir = options.homeDir
    this.agyDataDir = options.agyDataDir
    this.ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_TTL_MS)
    this.now = options.now ?? Date.now
  }

  /**
   * Re-checks the DB file signature (bypassing TTL) and reloads only when the
   * database inode, mtime, size, or WAL sidecar changed.
   */
  refresh(): void {
    this.ensureLoaded(true)
  }

  hasEntries(): boolean {
    this.ensureLoaded(false)
    return this.workspacesByConvId.size > 0
  }

  resolveWorkspaces(conversationId: string): readonly string[] {
    const id = conversationId.trim()
    if (!id) return []
    this.ensureLoaded(false)
    return this.workspacesByConvId.get(id) ?? []
  }

  private ensureLoaded(forceStatCheck: boolean): void {
    const nowMs = this.now()
    if (
      !forceStatCheck &&
      this.loaded &&
      nowMs - this.lastCheckedAtMs < this.ttlMs
    ) {
      return
    }

    const dbPath = resolveSafeSummariesDbPath({
      homeDir: this.homeDir,
      agyDataDir: this.agyDataDir,
    })
    if (!dbPath) {
      this.workspacesByConvId = new Map()
      this.lastSig = 'missing'
      this.loaded = true
      this.lastCheckedAtMs = nowMs
      return
    }

    const sig = computeDbSignature(dbPath)
    if (!sig) {
      this.workspacesByConvId = new Map()
      this.lastSig = 'missing'
      this.loaded = true
      this.lastCheckedAtMs = nowMs
      return
    }

    if (this.loaded && this.lastSig === sig) {
      this.lastCheckedAtMs = nowMs
      return
    }

    try {
      this.workspacesByConvId =
        withReadonlySqliteFile(dbPath, readConversationWorkspacesFromHandle) ??
        new Map()
      this.lastSig = sig
    } catch {
      // Fail gracefully when DB is locked, corrupt, or unreadable; never break scans.
      if (!this.loaded) {
        this.workspacesByConvId = new Map()
      }
    }
    this.loaded = true
    this.lastCheckedAtMs = nowMs
  }
}
