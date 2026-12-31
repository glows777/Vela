/**
 * Pure selection, filename matching, and freshness-guard helpers for Codex CLI
 * open file descriptors.
 */

import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, posix, resolve } from 'node:path'
import { isExcludedCodexLeftSession } from '../../codex-left-session.ts'
import { assertUnderAllowedRoot } from '../../parsers/normalize.ts'
import type { CodexLeftSessionState } from '../../parsers/types.ts'
import { isZstdTranscriptPath } from '../../transcript-store/addressing.ts'

const CODEX_ROLLOUT_RE =
  /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.jsonl(?:\.zst)?$/i
const CODEX_LOCK_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i
const CODEX_FRESHNESS_GRACE_MS = 60_000
const UUID_V7_RE =
  /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const CODEX_ROLLOUT_TS_RE =
  /^rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-/
const CODEX_TITLE_SPINNER_RE = /^[\u2800-\u28ff✳✻✽✶✢·•⏳●\s]+/
const CODEX_SINGLE_SPINNER_PREFIX_RE = /^[\u2800-\u28ff✳✻✽✶✢·•⏳●]\s*/
const CODEX_ACTION_REQUIRED_PREFIX_RE =
  /^(?:●\s*)?\[\s*[!.]\s*\]\s*Action Required\s*\|\s*/i
const CODEX_THREAD_TITLE_MAX_GRAPHEMES = 48
const CODEX_PROJECT_TITLE_MAX_GRAPHEMES = 24
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, {
  granularity: 'grapheme',
})
const GENERIC_SHELL_TITLES = new Set([
  'codex',
  'zsh',
  '-zsh',
  'bash',
  '-bash',
  'sh',
  '-sh',
  'fish',
  '-fish',
])

export type CodexOpenFd = {
  path: string
  writable: boolean
  /** Optional `max(mtimeMs, ctimeMs)` for writer-lock recency disambiguation across `/resume`. */
  mtimeMs?: number
}

export type CodexOpenSession =
  | {
      kind: 'rollout'
      path: string
      sessionId: string
      lockVerified: boolean
    }
  | { kind: 'lock'; sessionId: string }

export type SelectCodexSessionOptions =
  | { local: true; homeDir: string }
  | { local: false; homeDir: string; remoteHome: string }

export function hasUnsafePathChars(filePath: string): boolean {
  return (
    !filePath ||
    filePath.includes('\0') ||
    filePath.includes('\n') ||
    filePath.includes('\r') ||
    filePath.includes('\\') ||
    filePath.endsWith(' (deleted)') ||
    filePath.split('/').some((segment) => segment === '..')
  )
}

export function normalizeRemoteHome(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || !posix.isAbsolute(trimmed) || hasUnsafePathChars(trimmed)) {
    return null
  }
  const normalized = posix.normalize(trimmed).replace(/\/+$/, '')
  return normalized && normalized !== '/' ? normalized : null
}

export function matchRolloutPath(
  filePath: string,
  options: SelectCodexSessionOptions,
): { path: string; sessionId: string } | null {
  if (hasUnsafePathChars(filePath)) return null
  const name = options.local ? basename(filePath) : posix.basename(filePath)
  const idMatch = CODEX_ROLLOUT_RE.exec(name)
  if (!idMatch?.[1]) return null

  if (options.local) {
    try {
      const validated = assertUnderAllowedRoot(
        'codex',
        filePath,
        options.homeDir,
        { verifyLocal: true },
      )
      return { path: validated, sessionId: idMatch[1] }
    } catch {
      return null
    }
  }

  const remoteHome = normalizeRemoteHome(options.remoteHome)
  if (!remoteHome || !posix.isAbsolute(filePath)) return null
  const normalizedPath = posix.normalize(filePath)
  const sessionsPrefix = `${remoteHome}/.codex/sessions/`
  if (!normalizedPath.startsWith(sessionsPrefix)) return null
  const rel = `.codex/sessions/${normalizedPath.slice(sessionsPrefix.length)}`
  try {
    assertUnderAllowedRoot('codex', rel, options.homeDir, {
      verifyLocal: false,
    })
    return { path: rel, sessionId: idMatch[1] }
  } catch {
    return null
  }
}

export function matchCodexLockEntry(
  entry: CodexOpenFd,
  options: SelectCodexSessionOptions,
): { sessionId: string; path: string; mtimeMs?: number } | null {
  const filePath = entry.path
  if (hasUnsafePathChars(filePath)) return null
  if (!options.local) {
    const remoteHome = normalizeRemoteHome(options.remoteHome)
    if (!remoteHome || !posix.isAbsolute(filePath)) return null
    const normalizedPath = posix.normalize(filePath)
    const expectedDir = `${remoteHome}/.codex/thread-writer-locks`
    if (posix.dirname(normalizedPath) !== expectedDir) return null
    const sessionId = CODEX_LOCK_RE.exec(posix.basename(normalizedPath))?.[1]
    if (!sessionId) return null
    return {
      sessionId,
      path: normalizedPath,
      ...(typeof entry.mtimeMs === 'number' && Number.isFinite(entry.mtimeMs)
        ? { mtimeMs: entry.mtimeMs }
        : {}),
    }
  }
  const name = basename(filePath)
  const match = CODEX_LOCK_RE.exec(name)
  if (!match?.[1]) return null
  const lockDir = resolve(options.homeDir, '.codex', 'thread-writer-locks')
  if (dirname(resolve(filePath)) !== lockDir) return null
  const stat = lstatSync(filePath, { throwIfNoEntry: false })
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
      return null
    }
    try {
      const canonicalFile = realpathSync(filePath)
      const canonicalLockDir = realpathSync(lockDir)
      if (
        dirname(canonicalFile) !== canonicalLockDir ||
        basename(canonicalFile) !== name
      ) {
        return null
      }
    } catch {
      return null
    }
  }
  const mtimeMs =
    typeof entry.mtimeMs === 'number' && Number.isFinite(entry.mtimeMs)
      ? entry.mtimeMs
      : stat
        ? Math.max(stat.mtimeMs, stat.ctimeMs)
        : undefined
  return {
    sessionId: match[1],
    path: resolve(filePath),
    ...(mtimeMs !== undefined ? { mtimeMs } : {}),
  }
}

type LockCandidate = {
  key: string
  sessionId: string
  mtimeMs?: number
}

function resolveForLock(
  lock: LockCandidate,
  rollouts: ReadonlyMap<string, string>,
): CodexOpenSession | null {
  const matching = [...rollouts.entries()].filter(
    ([, sessionId]) => sessionId.toLowerCase() === lock.key,
  )
  if (matching.length === 1) {
    return {
      kind: 'rollout',
      path: matching[0]![0],
      sessionId: lock.sessionId,
      lockVerified: true,
    }
  }
  if (matching.length > 1) {
    const plain = matching.filter(([path]) => !isZstdTranscriptPath(path))
    if (plain.length === 1) {
      return {
        kind: 'rollout',
        path: plain[0]![0],
        sessionId: lock.sessionId,
        lockVerified: true,
      }
    }
  }
  if (matching.length === 0) {
    return { kind: 'lock', sessionId: lock.sessionId }
  }
  return null
}

/**
 * Select the active writable Codex session from open descriptor entries strictly
 * contained under `$HOME/.codex/`.
 *
 * `codex --no-daemon` retains its initial empty launch writer lock (and prior resumed
 * locks/rollouts) across in-TUI `/resume` switches while touching `mtime`/`ctime` on the
 * active thread's `thread-writer-locks/<uuid>.lock` on every activation/switch. When
 * multiple writer locks are open, select the strictly most recently touched lock (or, on
 * tie / missing mtime, the unique lock backed by a matching writable rollout).
 */
export function selectUniqueCodexSession(
  entries: readonly CodexOpenFd[],
  options: SelectCodexSessionOptions,
  excluded?: CodexLeftSessionState,
): CodexOpenSession | null {
  const rawRollouts = new Map<string, string>()
  const locks = new Map<string, LockCandidate>()
  for (const entry of entries) {
    if (!entry.writable) continue
    const rollout = matchRolloutPath(entry.path, options)
    if (rollout) {
      rawRollouts.set(rollout.path, rollout.sessionId)
      continue
    }
    const lock = matchCodexLockEntry(entry, options)
    if (lock) {
      if (isExcludedCodexLeftSession(excluded, lock.sessionId, lock.mtimeMs)) {
        continue
      }
      const key = lock.sessionId.toLowerCase()
      const existing = locks.get(key)
      if (
        !existing ||
        (lock.mtimeMs !== undefined &&
          (existing.mtimeMs === undefined || lock.mtimeMs > existing.mtimeMs))
      ) {
        locks.set(key, {
          key,
          sessionId: lock.sessionId,
          ...(lock.mtimeMs !== undefined ? { mtimeMs: lock.mtimeMs } : {}),
        })
      }
    }
  }

  const rollouts = new Map<string, string>()
  for (const [path, sessionId] of rawRollouts) {
    if (
      !locks.has(sessionId.toLowerCase()) &&
      isExcludedCodexLeftSession(excluded, sessionId)
    ) {
      continue
    }
    rollouts.set(path, sessionId)
  }

  if (locks.size === 1) {
    return resolveForLock(locks.values().next().value!, rollouts)
  }

  if (locks.size > 1) {
    const allLocks = [...locks.values()]
    const withMtimeCount = allLocks.filter(
      (item) => item.mtimeMs !== undefined,
    ).length
    // Fail closed on partial mtime data so an unstat'd lock never causes a stale rollout to win.
    if (withMtimeCount > 0 && withMtimeCount < allLocks.length) {
      return null
    }
    let candidates = allLocks
    if (withMtimeCount === allLocks.length) {
      let maxMtime = -Infinity
      for (const item of allLocks) {
        if (item.mtimeMs! > maxMtime) maxMtime = item.mtimeMs!
      }
      candidates = allLocks.filter((item) => item.mtimeMs === maxMtime)
      if (candidates.length === 1) {
        return resolveForLock(candidates[0]!, rollouts)
      }
    }
    const rolloutBacked = candidates
      .map((item) => resolveForLock(item, rollouts))
      .filter(
        (res): res is Extract<CodexOpenSession, { kind: 'rollout' }> =>
          res?.kind === 'rollout',
      )
    if (rolloutBacked.length === 1) return rolloutBacked[0]!
    return null
  }

  if (rollouts.size === 1) {
    const [path, sessionId] = rollouts.entries().next().value!
    return { kind: 'rollout', path, sessionId, lockVerified: false }
  }
  return null
}

export function hasAnyCodexCandidate(
  entries: readonly CodexOpenFd[],
  options: SelectCodexSessionOptions,
): boolean {
  return entries.some(
    (entry) =>
      entry.writable &&
      (matchRolloutPath(entry.path, options) !== null ||
        matchCodexLockEntry(entry, options) !== null),
  )
}

/** Extract the 48-bit UTC Unix millisecond timestamp from an RFC 9562 UUIDv7. */
export function extractUuidV7TimestampMs(uuid: string): number | null {
  const match = UUID_V7_RE.exec(uuid.trim())
  if (!match?.[1] || !match[2]) return null
  const ms = Number.parseInt(`${match[1]}${match[2]}`, 16)
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null
}

export type CodexTerminalHint = {
  title?: string
  cwd?: string
  /** The terminal's persisted `vela.session` label, used only to choose among duplicate titles. */
  persistedSessionId?: string
  /** Optional session IDs left behind by `/new` or `/clear` on this terminal. */
  excluded?: CodexLeftSessionState
}

export type DaemonThread = {
  sessionId: string
  path?: string
  title?: string
  cwd?: string
}

function normalizeCwd(path: string, local: boolean) {
  if (local) {
    try {
      return realpathSync(path)
    } catch {
      // A resumed thread can refer to a checkout that no longer exists.
    }
  }
  return posix.normalize(path).replace(/\/$/, '') || '/'
}

function normalizeTitle(title: string) {
  return title.replace(/\s+/g, ' ').trim()
}

/**
 * Project a sanitized Codex title part through `truncate_terminal_title_part(label, max)`:
 * strings exceeding `maxGraphemes` are truncated to `<first maxGraphemes - 3 graphemes>...`.
 */
function truncateCodexTitlePart(value: string, maxGraphemes: number): string {
  if (value.length <= maxGraphemes) return value
  const graphemes: string[] = []
  for (const seg of GRAPHEME_SEGMENTER.segment(value)) {
    graphemes.push(seg.segment)
    if (graphemes.length > maxGraphemes) {
      return `${graphemes.slice(0, maxGraphemes - 3).join('')}...`
    }
  }
  return value
}

/**
 * Match a shared daemon's open threads to one terminal by its thread title.
 *
 * Lock recency cannot attribute a thread to a terminal: the daemon's most recent
 * activation can belong to any sibling. An untitled terminal therefore never binds
 * (the TUI titles itself once a thread is active), and duplicate titles bind only to
 * the terminal's persisted session.
 */
export function selectDaemonThread(
  threads: readonly DaemonThread[],
  hint: CodexTerminalHint,
  local: boolean,
  metadataIncomplete = false,
): CodexOpenSession | null {
  if (!hint.title || !hasCodexSessionTitle(hint.title, hint.cwd)) return null
  const eligibleThreads = hint.excluded
    ? threads.filter(
        (thread) =>
          !isExcludedCodexLeftSession(hint.excluded, thread.sessionId),
      )
    : threads
  const rawTitle = normalizeTitle(hint.title).replace(/ \| [^|]+$/, '')
  const actionStripped = normalizeTitle(
    rawTitle.replace(CODEX_ACTION_REQUIRED_PREFIX_RE, ''),
  )
  const spinnerStripped = normalizeTitle(
    rawTitle.replace(CODEX_SINGLE_SPINNER_PREFIX_RE, ''),
  )
  const candidates = new Set(
    [rawTitle, actionStripped, spinnerStripped].filter((s) => s.length > 0),
  )
  let matches = eligibleThreads.filter((thread) => {
    if (!thread.title) return false
    const norm = normalizeTitle(thread.title)
    if (!norm) return false
    return (
      candidates.has(norm) ||
      candidates.has(
        truncateCodexTitlePart(norm, CODEX_THREAD_TITLE_MAX_GRAPHEMES),
      )
    )
  })
  // /resume can switch to a thread created in another directory.
  const cwd = hint.cwd && normalizeCwd(hint.cwd, local)
  if (matches.length > 1 && cwd) {
    const preferred = matches.filter(
      (thread) => thread.cwd && normalizeCwd(thread.cwd, local) === cwd,
    )
    if (preferred.length) matches = preferred
  }
  const persistedKey = hint.persistedSessionId?.toLowerCase()
  if (matches.length > 1) {
    matches = persistedKey
      ? matches.filter(
          (thread) => thread.sessionId.toLowerCase() === persistedKey,
        )
      : []
  }
  if (matches.length !== 1) return null
  const chosen = matches[0]!
  const chosenKey = chosen.sessionId.toLowerCase()
  // If another live lock lacked readable title metadata (e.g. SQLite busy on a lock-only
  // duplicate-title sibling, or the terminal's own persisted lock has an unknown title),
  // require persisted-session corroboration before switching away.
  const hasUnknownSibling = eligibleThreads.some(
    (thread) =>
      thread.sessionId.toLowerCase() !== chosenKey &&
      !thread.title &&
      (metadataIncomplete || thread.sessionId.toLowerCase() === persistedKey),
  )
  if (hasUnknownSibling && chosenKey !== persistedKey) {
    return null
  }
  const { path, sessionId } = chosen
  return path
    ? { kind: 'rollout', sessionId, path, lockVerified: true }
    : { kind: 'lock', sessionId }
}

function extractLocalRolloutFilenameMs(filePath: string): number | null {
  const match = CODEX_ROLLOUT_TS_RE.exec(basename(filePath))
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const date = new Date(year, month - 1, day, hour, minute, second)
  if (
    Number.isNaN(date.getTime()) ||
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute ||
    date.getSeconds() !== second
  ) {
    return null
  }
  return date.getTime()
}

/** True when Codex CLI `argv` explicitly requests resuming a session before `--`. */
export function hasCodexResumeIntent(argv: readonly string[]): boolean {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    if (
      arg === 'resume' ||
      arg === '--resume' ||
      arg.startsWith('--resume=') ||
      arg === '-r'
    ) {
      return true
    }
  }
  return false
}

/**
 * True when Codex has updated the terminal window title to a thread-specific title
 * (e.g. `<thread title> | <cwd>` after an in-TUI `/resume`), rather than its default
 * idle title (`codex`, shell names, empty, full/tilde cwd, or bare directory basename).
 */
export function hasCodexSessionTitle(
  title: string | undefined,
  cwd?: string,
): boolean {
  const trimmed = title
    ?.replace(CODEX_ACTION_REQUIRED_PREFIX_RE, '')
    .replace(CODEX_TITLE_SPINNER_RE, '')
    .trim()
  if (!trimmed) return false
  if (GENERIC_SHELL_TITLES.has(trimmed.toLowerCase())) return false
  if (trimmed === '~' || trimmed === '/' || trimmed.startsWith('~/')) {
    return false
  }
  const normalizedCwd = cwd?.replace(/\/+$/, '') || cwd || ''
  if (normalizedCwd) {
    if (trimmed === normalizedCwd || trimmed === `${normalizedCwd}/`) {
      return false
    }
    // An untitled Codex session omits thread-name and emits only project-name
    // (the git repo root or cwd basename, truncated to 24 graphemes with "...").
    // Titled sessions emit "<thread-name> | <project-name>".
    if (!trimmed.includes(' | ')) {
      const candidatePaths = [normalizedCwd]
      try {
        const real = realpathSync(normalizedCwd)
        if (real !== normalizedCwd) candidatePaths.push(real)
      } catch {
        // Remote or vanished path: check lexical cwd segments.
      }
      for (const candidatePath of candidatePaths) {
        for (const seg of candidatePath.split('/')) {
          const part = normalizeTitle(seg)
          if (!part) continue
          if (
            trimmed === part ||
            trimmed ===
              truncateCodexTitlePart(part, CODEX_PROJECT_TITLE_MAX_GRAPHEMES)
          ) {
            return false
          }
        }
      }
    }
  }
  return true
}

/**
 * Reject an uncorroborated (`lockVerified: false`) Codex rollout on a fresh GUI launch
 * when the session predates `createdMs` beyond the 60s skew window and neither `argv`
 * nor a thread-specific terminal title corroborates an active resumed session.
 * Never rejects lock-verified rollouts (preserving in-terminal `/resume`).
 */
export function isStaleUncorroboratedCodexLaunch(input: {
  open: Extract<CodexOpenSession, { kind: 'rollout' }>
  isGuiLaunch: boolean
  createdMs?: number
  argv: readonly string[]
  local: boolean
  title?: string
  cwd?: string
}): boolean {
  if (input.open.lockVerified || !input.isGuiLaunch) return false
  if (
    typeof input.createdMs !== 'number' ||
    !Number.isFinite(input.createdMs) ||
    input.createdMs <= 0
  ) {
    return false
  }
  if (hasCodexResumeIntent(input.argv)) return false
  if (hasCodexSessionTitle(input.title, input.cwd)) return false
  const sessionCreatedMs =
    extractUuidV7TimestampMs(input.open.sessionId) ??
    (input.local ? extractLocalRolloutFilenameMs(input.open.path) : null)
  if (sessionCreatedMs === null) return false
  return sessionCreatedMs < input.createdMs - CODEX_FRESHNESS_GRACE_MS
}
