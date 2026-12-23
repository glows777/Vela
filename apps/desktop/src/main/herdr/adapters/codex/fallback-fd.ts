/**
 * Strict PID -> open file descriptor session discovery for `codex --no-daemon`.
 * Never guesses by `cwd + mtime`; only returns a binding when a process (or its
 * direct child under a wrapper) holds exactly one allowlisted rollout JSONL or
 * `thread-writer-locks/<uuid>.lock` file strictly under `$HOME/.codex/`.
 */

import { execFile } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { readdir, readFile, readlink } from 'node:fs/promises'
import { basename, dirname, posix, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  MAX_FD_ENTRIES,
  MAX_LSOF_BYTES,
  scanLsofFieldOutput,
} from '../../lsof.ts'
import { assertUnderAllowedRoot, isValidPid } from '../../parsers/normalize.ts'
import type { TranscriptIO } from '../../parsers/types.ts'

const execFileAsync = promisify(execFile)

const PROBE_TIMEOUT_MS = 3_000
const PROBE_TIMEOUT_SEC = 3
const MAX_CHILD_PIDS = 16
const REMOTE_HOME_TTL_MS = 5 * 60_000
const MAX_REMOTE_HOME_CACHE = 64

type CachedRemoteHome = { value: string; expiresAt: number }
const remoteHomeCacheByIo = new WeakMap<object, Map<string, CachedRemoteHome>>()
const remoteHomeInFlightByIo = new WeakMap<
  object,
  Map<string, Promise<string | null>>
>()

const CODEX_ROLLOUT_RE =
  /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i
const CODEX_LOCK_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i
const CODEX_FRESHNESS_GRACE_MS = 60_000
const UUID_V7_RE =
  /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const CODEX_ROLLOUT_TS_RE =
  /^rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-/

const REMOTE_LINUX_PROC_FD_SCRIPT = [
  '[ -d /proc/$$/fd ] || exit 42',
  "nl='\n'",
  'for p in "$@"; do',
  '  [ -d "/proc/$p/fd" ] || continue',
  '  for d in "/proc/$p/fd"/*; do',
  '    [ -L "$d" ] || continue',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX sh parameter expansion
  '    n=${d##*/}',
  '    case "$n" in ""|*[!0-9]*) continue ;; esac',
  '    t=$(readlink "$d" 2>/dev/null) || continue',
  '    case "$t" in *"$nl"*) continue ;; *"/.codex/"*) ;; *) continue ;; esac',
  '    f=',
  '    if [ -r "/proc/$p/fdinfo/$n" ]; then',
  '      { while read -r k v _; do',
  '        if [ "$k" = "flags:" ]; then f=$v; break; fi',
  '      done < "/proc/$p/fdinfo/$n"; } 2>/dev/null',
  '    fi',
  '    printf \'%s\\t%s\\n\' "$f" "$t"',
  '  done',
  'done',
  'exit 0',
].join('\n')

export type CodexOpenFd = {
  path: string
  writable: boolean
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

/**
 * Parse Linux `O_ACCMODE` (`O_RDONLY=0`, `O_WRONLY=1`, `O_RDWR=2`) from either
 * a raw octal `flags` token (e.g. `0100002`) or full `/proc/<pid>/fdinfo/<fd>` text.
 * Fails closed (`false`) on missing, malformed, or read-only flags.
 */
export function parseLinuxFdFlagsWritable(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  let octal: string | null = null
  if (/^[0-7]+$/.test(trimmed)) {
    octal = trimmed
  } else {
    for (const line of raw.split('\n')) {
      if (line.startsWith('flags:')) {
        const match = /^flags:\s*([0-7]+)\s*$/.exec(line)
        octal = match?.[1] ?? null
        break
      }
    }
  }
  if (!octal || octal.length > 17) return false
  const flags = Number.parseInt(octal, 8)
  if (!Number.isSafeInteger(flags)) return false
  const accMode = flags & 3
  return accMode === 1 || accMode === 2
}

const ORPHAN_FD_TAGS = new Set(['a', 'n'])

/** Parse `lsof -nPbw -a -p <pids> -Ffan` output for numeric file descriptors of `expectedPids`. */
export function parseCodexLsofFds(
  stdout: string,
  expectedPids: ReadonlySet<number>,
): CodexOpenFd[] | null {
  if (!stdout) return []
  const entries: CodexOpenFd[] = []
  const ok = scanLsofFieldOutput(stdout, {
    allowPid: (pid) => expectedPids.has(pid),
    rejectOrphanTags: ORPHAN_FD_TAGS,
    onDescriptor: (rec) => {
      if (
        !/^\d+$/.test(rec.fd) ||
        rec.name === undefined ||
        rec.name.endsWith(' (deleted)')
      ) {
        return true
      }
      if (entries.length >= MAX_FD_ENTRIES) return false
      entries.push({
        path: rec.name,
        writable: rec.access === 'w' || rec.access === 'u',
      })
      return true
    },
  })
  return ok ? entries : null
}

function parseRemoteLinuxProcOutput(stdout: string): CodexOpenFd[] | null {
  if (!stdout) return []
  if (stdout.length > MAX_LSOF_BYTES || !stdout.endsWith('\n')) return null
  const entries: CodexOpenFd[] = []
  for (const line of stdout.slice(0, -1).split('\n')) {
    if (!line) continue
    const tab = line.indexOf('\t')
    if (tab < 0) continue
    const rawFlags = line.slice(0, tab)
    const filePath = line.slice(tab + 1)
    if (hasUnsafePathChars(filePath)) continue
    if (entries.length >= MAX_FD_ENTRIES) return null
    entries.push({
      path: filePath,
      writable: parseLinuxFdFlagsWritable(rawFlags),
    })
  }
  return entries
}

function hasUnsafePathChars(filePath: string): boolean {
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

function normalizeRemoteHome(raw: string): string | null {
  const trimmed = raw.trim()
  if (
    !trimmed ||
    !posix.isAbsolute(trimmed) ||
    trimmed.includes('\0') ||
    trimmed.includes('\\') ||
    trimmed.split('/').some((segment) => segment === '..')
  ) {
    return null
  }
  const normalized = posix.normalize(trimmed).replace(/\/+$/, '')
  return normalized && normalized !== '/' ? normalized : null
}

function matchRolloutPath(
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

function matchLockUuid(
  filePath: string,
  options: SelectCodexSessionOptions,
): string | null {
  if (hasUnsafePathChars(filePath)) return null
  if (!options.local) {
    const remoteHome = normalizeRemoteHome(options.remoteHome)
    if (!remoteHome || !posix.isAbsolute(filePath)) return null
    const normalizedPath = posix.normalize(filePath)
    const expectedDir = `${remoteHome}/.codex/thread-writer-locks`
    if (posix.dirname(normalizedPath) !== expectedDir) return null
    return CODEX_LOCK_RE.exec(posix.basename(normalizedPath))?.[1] ?? null
  }
  const name = basename(filePath)
  const match = CODEX_LOCK_RE.exec(name)
  if (!match?.[1]) return null
  const lockDir = resolve(options.homeDir, '.codex', 'thread-writer-locks')
  if (dirname(resolve(filePath)) !== lockDir) return null
  const stat = lstatSync(filePath, { throwIfNoEntry: false })
  if (stat && (stat.isSymbolicLink() || !stat.isFile())) return null
  return match[1]
}

/**
 * Select a unique writable Codex session from open descriptor entries strictly
 * contained under `$HOME/.codex/`. `thread-writer-locks/<uuid>.lock` is
 * authoritative when present; non-writable descriptors are always ignored.
 */
export function selectUniqueCodexSession(
  entries: readonly CodexOpenFd[],
  options: SelectCodexSessionOptions,
): CodexOpenSession | null {
  const rollouts = new Map<string, string>()
  const locks = new Map<string, string>()
  for (const entry of entries) {
    if (!entry.writable) continue
    const rollout = matchRolloutPath(entry.path, options)
    if (rollout) {
      rollouts.set(rollout.path, rollout.sessionId)
      continue
    }
    const lockId = matchLockUuid(entry.path, options)
    if (lockId) {
      const key = lockId.toLowerCase()
      if (!locks.has(key)) locks.set(key, lockId)
    }
  }

  if (locks.size > 1) return null
  if (locks.size === 1) {
    const [lockKey, lockId] = locks.entries().next().value!
    const matching = [...rollouts.entries()].filter(
      ([, sessionId]) => sessionId.toLowerCase() === lockKey,
    )
    if (matching.length === 1) {
      return {
        kind: 'rollout',
        path: matching[0]![0],
        sessionId: lockId,
        lockVerified: true,
      }
    }
    if (matching.length === 0) {
      return { kind: 'lock', sessionId: lockId }
    }
    return null
  }

  if (rollouts.size === 1) {
    const [path, sessionId] = rollouts.entries().next().value!
    return { kind: 'rollout', path, sessionId, lockVerified: false }
  }
  return null
}

function hasAnyCodexCandidate(
  entries: readonly CodexOpenFd[],
  options: SelectCodexSessionOptions,
): boolean {
  return entries.some(
    (entry) =>
      entry.writable &&
      (matchRolloutPath(entry.path, options) !== null ||
        matchLockUuid(entry.path, options) !== null),
  )
}

/** Extract the 48-bit UTC Unix millisecond timestamp from an RFC 9562 UUIDv7. */
export function extractUuidV7TimestampMs(uuid: string): number | null {
  const match = UUID_V7_RE.exec(uuid.trim())
  if (!match?.[1] || !match[2]) return null
  const ms = Number.parseInt(`${match[1]}${match[2]}`, 16)
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null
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

const CODEX_TITLE_SPINNER_RE = /^[\u2800-\u28ff✳✻✽✶✢·•⏳\s]+/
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

/**
 * True when Codex has updated the terminal window title to a thread-specific title
 * (e.g. `<thread title> | <cwd>` after an in-TUI `/resume`), rather than its default
 * idle title (`codex`, shell names, empty, full/tilde cwd, or bare directory basename).
 */
export function hasCodexSessionTitle(
  title: string | undefined,
  cwd?: string,
): boolean {
  const trimmed = title?.replace(CODEX_TITLE_SPINNER_RE, '').trim()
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
    const dirName = basename(normalizedCwd).trim()
    if (dirName && trimmed === dirName) return false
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

function parseChildPids(raw: string, parentPid: number): number[] {
  return [
    ...new Set(
      raw
        .trim()
        .split(/\s+/)
        .map(Number)
        .filter((child) => isValidPid(child) && child !== parentPid),
    ),
  ].slice(0, MAX_CHILD_PIDS)
}

async function defaultLocalExec(
  file: string,
  args: string[],
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(file, args, {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: MAX_LSOF_BYTES,
      encoding: 'utf8',
    })
    return stdout
  } catch {
    return null
  }
}

/** Read numeric descriptors and write-access flags from Linux `/proc/<pid>/fd` + `fdinfo`. */
export async function readLinuxProcFds(
  pid: number,
  procRoot = '/proc',
): Promise<CodexOpenFd[]> {
  let names: string[]
  try {
    names = await readdir(`${procRoot}/${pid}/fd`)
  } catch {
    return []
  }
  if (names.length > MAX_FD_ENTRIES) return []
  const entries: CodexOpenFd[] = []
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    try {
      const target = await readlink(`${procRoot}/${pid}/fd/${name}`)
      if (target.endsWith(' (deleted)')) continue
      const info = await readFile(
        `${procRoot}/${pid}/fdinfo/${name}`,
        'utf8',
      ).catch(() => '')
      entries.push({
        path: target,
        writable: parseLinuxFdFlagsWritable(info),
      })
    } catch {
      // Descriptor closed between readdir and readlink.
    }
  }
  return entries
}

async function readLinuxDirectChildren(pid: number): Promise<number[]> {
  try {
    const raw = await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8')
    return parseChildPids(raw, pid)
  } catch {
    return []
  }
}

async function findLocalDarwinSession(
  pid: number,
  homeDir: string,
  runExec: (file: string, args: string[]) => Promise<string | null>,
): Promise<CodexOpenSession | null> {
  const opts: SelectCodexSessionOptions = { local: true, homeDir }
  const stdout = await runExec('/usr/sbin/lsof', [
    '-nPbw',
    '-a',
    '-p',
    String(pid),
    '-Ffan',
  ])
  if (stdout !== null) {
    const entries = parseCodexLsofFds(stdout, new Set([pid]))
    if (entries === null) return null
    if (hasAnyCodexCandidate(entries, opts)) {
      return selectUniqueCodexSession(entries, opts)
    }
  }

  // Wrapper binaries (e.g. Node/npm shim) spawn the native Codex binary as a direct child.
  const childStdout = await runExec('/usr/bin/pgrep', ['-P', String(pid)])
  if (!childStdout) return null
  const children = parseChildPids(childStdout, pid)
  if (children.length === 0) return null

  const childLsof = await runExec('/usr/sbin/lsof', [
    '-nPbw',
    '-a',
    '-p',
    children.join(','),
    '-Ffan',
  ])
  if (!childLsof) return null
  const childEntries = parseCodexLsofFds(childLsof, new Set(children))
  return childEntries ? selectUniqueCodexSession(childEntries, opts) : null
}

async function findLocalLinuxSession(
  pid: number,
  homeDir: string,
  readProcFds: (targetPid: number) => Promise<CodexOpenFd[]>,
): Promise<CodexOpenSession | null> {
  const opts: SelectCodexSessionOptions = { local: true, homeDir }
  const ownFds = await readProcFds(pid)
  if (hasAnyCodexCandidate(ownFds, opts)) {
    return selectUniqueCodexSession(ownFds, opts)
  }
  const children = await readLinuxDirectChildren(pid)
  if (children.length === 0) return null
  const childFds = (
    await Promise.all(children.map((child) => readProcFds(child)))
  ).flat()
  return selectUniqueCodexSession(childFds, opts)
}

async function resolveRemoteHome(
  on: string,
  io: Pick<TranscriptIO, 'exec'>,
): Promise<string | null> {
  const now = Date.now()
  let cache = remoteHomeCacheByIo.get(io)
  const hit = cache?.get(on)
  if (hit && hit.expiresAt > now) return hit.value

  let inFlightMap = remoteHomeInFlightByIo.get(io)
  const existing = inFlightMap?.get(on)
  if (existing) return existing

  if (!inFlightMap) {
    inFlightMap = new Map()
    remoteHomeInFlightByIo.set(io, inFlightMap)
  }
  const pending = (async (): Promise<string | null> => {
    const res = await io
      .exec({
        on,
        argv: ['printenv', 'HOME'],
        timeout: PROBE_TIMEOUT_SEC,
      })
      .catch(() => null)
    if (res?.code !== 0 || res.timedOut || res.truncated) return null
    const normalized = normalizeRemoteHome(res.stdout)
    if (normalized) {
      if (!cache) {
        cache = new Map()
        remoteHomeCacheByIo.set(io, cache)
      }
      if (cache.size >= MAX_REMOTE_HOME_CACHE) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) cache.delete(oldest)
      }
      cache.set(on, {
        value: normalized,
        expiresAt: Date.now() + REMOTE_HOME_TTL_MS,
      })
    }
    return normalized
  })()

  inFlightMap.set(on, pending)
  try {
    return await pending
  } finally {
    if (inFlightMap.get(on) === pending) inFlightMap.delete(on)
  }
}

async function readRemoteChildPids(
  pid: number,
  on: string,
  io: Pick<TranscriptIO, 'exec'>,
  preferProc: boolean,
): Promise<number[]> {
  if (preferProc) {
    const procChildren = await io
      .exec({
        on,
        argv: ['cat', `/proc/${pid}/task/${pid}/children`],
        timeout: PROBE_TIMEOUT_SEC,
      })
      .catch(() => null)
    if (
      procChildren?.code === 0 &&
      !procChildren.timedOut &&
      !procChildren.truncated
    ) {
      const parsed = parseChildPids(procChildren.stdout, pid)
      if (parsed.length > 0) return parsed
    }
  }
  const pgrepRes = await io
    .exec({
      on,
      argv: ['pgrep', '-P', String(pid)],
      timeout: PROBE_TIMEOUT_SEC,
    })
    .catch(() => null)
  if (pgrepRes?.code !== 0 || pgrepRes.timedOut || pgrepRes.truncated) return []
  return parseChildPids(pgrepRes.stdout, pid)
}

async function runRemoteLsof(
  on: string,
  pidList: string,
  io: Pick<TranscriptIO, 'exec'>,
  preferredBinary?: string,
): Promise<{ binary: string; stdout: string } | null> {
  const candidates = preferredBinary
    ? [preferredBinary]
    : ['/usr/sbin/lsof', 'lsof']
  for (const binary of candidates) {
    const res = await io
      .exec({
        on,
        argv: [binary, '-nPbw', '-a', '-p', pidList, '-Ffan'],
        timeout: PROBE_TIMEOUT_SEC,
      })
      .catch(() => null)
    if (res?.code === 0 && !res.timedOut && !res.truncated) {
      return { binary, stdout: res.stdout }
    }
  }
  return null
}

async function runRemoteLinuxProcFds(
  on: string,
  pids: readonly number[],
  io: Pick<TranscriptIO, 'exec'>,
): Promise<
  | { kind: 'ok'; entries: CodexOpenFd[] }
  | { kind: 'no-proc' }
  | { kind: 'error' }
> {
  if (pids.length === 0 || !pids.every(isValidPid)) return { kind: 'error' }
  const res = await io
    .exec({
      on,
      argv: ['sh', '-c', REMOTE_LINUX_PROC_FD_SCRIPT, '_', ...pids.map(String)],
      timeout: PROBE_TIMEOUT_SEC,
    })
    .catch(() => null)
  if (!res || res.timedOut || res.truncated) return { kind: 'error' }
  if (res.code === 42) return { kind: 'no-proc' }
  if (res.code !== 0) return { kind: 'error' }
  const entries = parseRemoteLinuxProcOutput(res.stdout)
  return entries ? { kind: 'ok', entries } : { kind: 'error' }
}

async function findRemoteSession(
  pid: number,
  on: string,
  io: Pick<TranscriptIO, 'exec' | 'homeDir'>,
): Promise<CodexOpenSession | null> {
  const remoteHome = await resolveRemoteHome(on, io)
  if (!remoteHome) return null
  const opts: SelectCodexSessionOptions = {
    local: false,
    homeDir: io.homeDir,
    remoteHome,
  }

  const procRes = await runRemoteLinuxProcFds(on, [pid], io)
  if (procRes.kind === 'ok') {
    if (hasAnyCodexCandidate(procRes.entries, opts)) {
      return selectUniqueCodexSession(procRes.entries, opts)
    }
    const children = await readRemoteChildPids(pid, on, io, true)
    if (children.length === 0) return null
    const childProc = await runRemoteLinuxProcFds(on, children, io)
    return childProc.kind === 'ok'
      ? selectUniqueCodexSession(childProc.entries, opts)
      : null
  }
  if (procRes.kind === 'error') return null

  const lsof = await runRemoteLsof(on, String(pid), io)
  if (!lsof) return null
  const entries = parseCodexLsofFds(lsof.stdout, new Set([pid]))
  if (entries === null) return null
  if (hasAnyCodexCandidate(entries, opts)) {
    return selectUniqueCodexSession(entries, opts)
  }
  const children = await readRemoteChildPids(pid, on, io, false)
  if (children.length === 0) return null
  const childLsof = await runRemoteLsof(on, children.join(','), io, lsof.binary)
  if (!childLsof) return null
  const childEntries = parseCodexLsofFds(childLsof.stdout, new Set(children))
  return childEntries ? selectUniqueCodexSession(childEntries, opts) : null
}

/**
 * Inspect open file descriptors of `pid` (local or remote) to strictly bind a
 * `codex --no-daemon` process to its active rollout file or lock UUID.
 */
export async function findCodexOpenSession(input: {
  pid: number
  on: string | null
  io: Pick<TranscriptIO, 'exec' | 'isLocal' | 'homeDir'>
  platform?: NodeJS.Platform
  runLocalExec?: (file: string, args: string[]) => Promise<string | null>
  readLocalProcFds?: (pid: number) => Promise<CodexOpenFd[]>
}): Promise<CodexOpenSession | null> {
  if (!isValidPid(input.pid)) return null
  try {
    if (!input.io.isLocal(input.on) && input.on !== null) {
      return await findRemoteSession(input.pid, input.on, input.io)
    }
    const platform = input.platform ?? process.platform
    if (platform === 'darwin') {
      return await findLocalDarwinSession(
        input.pid,
        input.io.homeDir,
        input.runLocalExec ?? defaultLocalExec,
      )
    }
    if (platform === 'linux') {
      return await findLocalLinuxSession(
        input.pid,
        input.io.homeDir,
        input.readLocalProcFds ?? ((targetPid) => readLinuxProcFds(targetPid)),
      )
    }
    return null
  } catch {
    return null
  }
}
