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

const UUID_SRC = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const CODEX_ROLLOUT_RE = new RegExp(
  `^rollout-.*-(${UUID_SRC})(?:_${UUID_SRC})?\\.jsonl(?:\\.zst)?$`,
  'i',
)
const CODEX_LOCK_RE = new RegExp(`^(${UUID_SRC})\\.lock$`, 'i')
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
  | { kind: 'rollout'; path: string; sessionId: string; lockVerified: boolean }
  | { kind: 'lock'; sessionId: string }

export type SelectCodexSessionOptions =
  | { local: true; homeDir: string }
  | { local: false; homeDir: string; remoteHome: string }

export function hasUnsafePathChars(filePath: string): boolean {
  return (
    !filePath ||
    /[\0\n\r\\]/.test(filePath) ||
    filePath.endsWith(' (deleted)') ||
    filePath.split('/').includes('..')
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
  const sessionId = CODEX_ROLLOUT_RE.exec(name)?.[1]
  if (!sessionId) return null

  if (options.local) {
    try {
      return {
        path: assertUnderAllowedRoot('codex', filePath, options.homeDir, {
          verifyLocal: true,
        }),
        sessionId,
      }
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
    return { path: rel, sessionId }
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
  const entryMtime =
    typeof entry.mtimeMs === 'number' && Number.isFinite(entry.mtimeMs)
      ? entry.mtimeMs
      : undefined
  if (!options.local) {
    const remoteHome = normalizeRemoteHome(options.remoteHome)
    if (!remoteHome || !posix.isAbsolute(filePath)) return null
    const normalizedPath = posix.normalize(filePath)
    if (
      posix.dirname(normalizedPath) !==
      `${remoteHome}/.codex/thread-writer-locks`
    ) {
      return null
    }
    const sessionId = CODEX_LOCK_RE.exec(posix.basename(normalizedPath))?.[1]
    return sessionId
      ? {
          sessionId,
          path: normalizedPath,
          ...(entryMtime !== undefined ? { mtimeMs: entryMtime } : {}),
        }
      : null
  }
  const name = basename(filePath)
  const sessionId = CODEX_LOCK_RE.exec(name)?.[1]
  if (!sessionId) return null
  const lockDir = resolve(options.homeDir, '.codex', 'thread-writer-locks')
  if (dirname(resolve(filePath)) !== lockDir) return null
  const stat = lstatSync(filePath, { throwIfNoEntry: false })
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) return null
    try {
      const canonicalFile = realpathSync(filePath)
      if (
        dirname(canonicalFile) !== realpathSync(lockDir) ||
        basename(canonicalFile) !== name
      ) {
        return null
      }
    } catch {
      return null
    }
  }
  const mtimeMs =
    entryMtime ?? (stat ? Math.max(stat.mtimeMs, stat.ctimeMs) : undefined)
  return {
    sessionId,
    path: resolve(filePath),
    ...(mtimeMs !== undefined ? { mtimeMs } : {}),
  }
}

type LockCandidate = { key: string; sessionId: string; mtimeMs?: number }

function resolveForLock(
  lock: LockCandidate,
  rollouts: ReadonlyMap<string, string>,
): CodexOpenSession | null {
  const matching = [...rollouts.entries()].filter(
    ([, sessionId]) => sessionId.toLowerCase() === lock.key,
  )
  if (matching.length === 0) return { kind: 'lock', sessionId: lock.sessionId }
  const chosen =
    matching.length === 1
      ? matching[0]
      : (() => {
          const plain = matching.filter(([p]) => !isZstdTranscriptPath(p))
          return plain.length === 1 ? plain[0] : undefined
        })()
  return chosen
    ? {
        kind: 'rollout',
        path: chosen[0],
        sessionId: lock.sessionId,
        lockVerified: true,
      }
    : null
}

/** Select the active writable Codex session from open descriptor entries under `$HOME/.codex/`. */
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
    if (
      !lock ||
      isExcludedCodexLeftSession(excluded, lock.sessionId, lock.mtimeMs)
    ) {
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

  const rollouts = new Map<string, string>()
  for (const [p, sessionId] of rawRollouts) {
    if (
      locks.has(sessionId.toLowerCase()) ||
      !isExcludedCodexLeftSession(excluded, sessionId)
    ) {
      rollouts.set(p, sessionId)
    }
  }

  if (locks.size > 0) {
    let candidates = [...locks.values()]
    if (candidates.length > 1) {
      const withMtime = candidates.filter((i) => i.mtimeMs !== undefined)
      if (withMtime.length > 0 && withMtime.length < candidates.length) {
        return null
      }
      if (withMtime.length === candidates.length) {
        const maxMtime = Math.max(...candidates.map((i) => i.mtimeMs!))
        candidates = candidates.filter((i) => i.mtimeMs === maxMtime)
      }
    }
    if (candidates.length === 1) return resolveForLock(candidates[0]!, rollouts)
    const rolloutBacked = candidates
      .map((item) => resolveForLock(item, rollouts))
      .filter(
        (res): res is Extract<CodexOpenSession, { kind: 'rollout' }> =>
          res?.kind === 'rollout',
      )
    return rolloutBacked.length === 1 ? rolloutBacked[0]! : null
  }
  if (rollouts.size === 1) {
    const [p, sessionId] = rollouts.entries().next().value!
    return { kind: 'rollout', path: p, sessionId, lockVerified: false }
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
  persistedSessionId?: string
  excluded?: CodexLeftSessionState
}

export type DaemonThread = {
  sessionId: string
  path?: string
  title?: string
  cwd?: string
}

function normalizeCwd(p: string, local: boolean) {
  if (local) {
    try {
      return realpathSync(p)
    } catch {
      // A resumed thread can refer to a checkout that no longer exists.
    }
  }
  return posix.normalize(p).replace(/\/$/, '') || '/'
}

const normalizeTitle = (title: string) => title.replace(/\s+/g, ' ').trim()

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

/** Match a shared daemon's open threads to one terminal by its thread title. */
export function selectDaemonThread(
  threads: readonly DaemonThread[],
  hint: CodexTerminalHint,
  local: boolean,
  metadataIncomplete = false,
): CodexOpenSession | null {
  if (!hint.title || !hasCodexSessionTitle(hint.title, hint.cwd)) return null
  const eligible = hint.excluded
    ? threads.filter(
        (t) => !isExcludedCodexLeftSession(hint.excluded, t.sessionId),
      )
    : threads
  const rawTitle = normalizeTitle(hint.title).replace(/ \| [^|]+$/, '')
  const candidates = new Set(
    [
      rawTitle,
      normalizeTitle(rawTitle.replace(CODEX_ACTION_REQUIRED_PREFIX_RE, '')),
      normalizeTitle(rawTitle.replace(CODEX_SINGLE_SPINNER_PREFIX_RE, '')),
    ].filter(Boolean),
  )
  let matches = eligible.filter((t) => {
    const norm = t.title ? normalizeTitle(t.title) : ''
    return (
      Boolean(norm) &&
      (candidates.has(norm) ||
        candidates.has(
          truncateCodexTitlePart(norm, CODEX_THREAD_TITLE_MAX_GRAPHEMES),
        ))
    )
  })
  const cwd = hint.cwd && normalizeCwd(hint.cwd, local)
  if (matches.length > 1 && cwd) {
    const preferred = matches.filter(
      (t) => t.cwd && normalizeCwd(t.cwd, local) === cwd,
    )
    if (preferred.length) matches = preferred
  }
  const persistedKey = hint.persistedSessionId?.toLowerCase()
  if (matches.length > 1) {
    matches = persistedKey
      ? matches.filter((t) => t.sessionId.toLowerCase() === persistedKey)
      : []
  }
  if (matches.length !== 1) return null
  const chosen = matches[0]!
  const chosenKey = chosen.sessionId.toLowerCase()
  const hasUnknownSibling = eligible.some(
    (t) =>
      t.sessionId.toLowerCase() !== chosenKey &&
      !t.title &&
      (metadataIncomplete || t.sessionId.toLowerCase() === persistedKey),
  )
  if (hasUnknownSibling && chosenKey !== persistedKey) return null
  return chosen.path
    ? {
        kind: 'rollout',
        sessionId: chosen.sessionId,
        path: chosen.path,
        lockVerified: true,
      }
    : { kind: 'lock', sessionId: chosen.sessionId }
}

function extractLocalRolloutFilenameMs(filePath: string): number | null {
  const m = CODEX_ROLLOUT_TS_RE.exec(basename(filePath))
  if (!m) return null
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as number[]
  const date = new Date(y!, mo! - 1, d!, h!, mi!, s!)
  return !Number.isNaN(date.getTime()) &&
    date.getFullYear() === y &&
    date.getMonth() === mo! - 1 &&
    date.getDate() === d &&
    date.getHours() === h &&
    date.getMinutes() === mi &&
    date.getSeconds() === s
    ? date.getTime()
    : null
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

/** True when Codex has updated the terminal window title to a thread-specific title. */
export function hasCodexSessionTitle(
  title: string | undefined,
  cwd?: string,
): boolean {
  const trimmed = title
    ?.replace(CODEX_ACTION_REQUIRED_PREFIX_RE, '')
    .replace(CODEX_TITLE_SPINNER_RE, '')
    .trim()
  if (
    !trimmed ||
    GENERIC_SHELL_TITLES.has(trimmed.toLowerCase()) ||
    trimmed === '~' ||
    trimmed === '/' ||
    trimmed.startsWith('~/')
  ) {
    return false
  }
  const normalizedCwd = cwd?.replace(/\/+$/, '') || cwd || ''
  if (!normalizedCwd) return true
  if (trimmed === normalizedCwd || trimmed === `${normalizedCwd}/`) return false
  if (!trimmed.includes(' | ')) {
    const candidatePaths = [normalizedCwd]
    try {
      const real = realpathSync(normalizedCwd)
      if (real !== normalizedCwd) candidatePaths.push(real)
    } catch {
      // Remote or vanished path.
    }
    for (const candidatePath of candidatePaths) {
      for (const seg of candidatePath.split('/')) {
        const part = normalizeTitle(seg)
        if (
          part &&
          (trimmed === part ||
            trimmed ===
              truncateCodexTitlePart(part, CODEX_PROJECT_TITLE_MAX_GRAPHEMES))
        ) {
          return false
        }
      }
    }
  }
  return true
}

/** Reject an uncorroborated (`lockVerified: false`) Codex rollout on a fresh GUI launch. */
export function isStaleUncorroboratedCodexLaunch(input: {
  open: Extract<CodexOpenSession, { kind: 'rollout' }>
  isGuiLaunch: boolean
  createdMs?: number
  argv: readonly string[]
  local: boolean
  title?: string
  cwd?: string
}): boolean {
  if (
    input.open.lockVerified ||
    !input.isGuiLaunch ||
    typeof input.createdMs !== 'number' ||
    !Number.isFinite(input.createdMs) ||
    input.createdMs <= 0 ||
    hasCodexResumeIntent(input.argv) ||
    hasCodexSessionTitle(input.title, input.cwd)
  ) {
    return false
  }
  const sessionCreatedMs =
    extractUuidV7TimestampMs(input.open.sessionId) ??
    (input.local ? extractLocalRolloutFilenameMs(input.open.path) : null)
  return (
    sessionCreatedMs !== null &&
    sessionCreatedMs < input.createdMs - CODEX_FRESHNESS_GRACE_MS
  )
}
