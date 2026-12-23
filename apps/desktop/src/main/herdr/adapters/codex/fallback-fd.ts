/**
 * Strict PID -> open file descriptor session discovery for `codex --no-daemon`.
 * Never guesses by `cwd + mtime`; only returns a binding when a process (or its
 * direct child under a wrapper) holds exactly one allowlisted rollout JSONL or
 * `thread-writer-locks/<uuid>.lock` file strictly under `$HOME/.codex/`.
 */

import { execFile } from 'node:child_process'
import { readdir, readFile, readlink } from 'node:fs/promises'
import { posix } from 'node:path'
import { promisify } from 'node:util'
import {
  MAX_FD_ENTRIES,
  MAX_LSOF_BYTES,
  scanLsofFieldOutput,
} from '../../lsof.ts'
import { isValidPid } from '../../parsers/normalize.ts'
import type { TranscriptIO } from '../../parsers/types.ts'
import {
  type CodexOpenFd,
  type CodexOpenSession,
  extractUuidV7TimestampMs,
  hasAnyCodexCandidate,
  hasCodexResumeIntent,
  hasCodexSessionTitle,
  hasUnsafePathChars,
  isStaleUncorroboratedCodexLaunch,
  matchCodexLockEntry,
  normalizeRemoteHome,
  type SelectCodexSessionOptions,
  selectUniqueCodexSession,
} from './fallback-select.ts'

export {
  type CodexOpenFd,
  type CodexOpenSession,
  extractUuidV7TimestampMs,
  hasCodexResumeIntent,
  hasCodexSessionTitle,
  isStaleUncorroboratedCodexLaunch,
  selectUniqueCodexSession,
}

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

const MAX_REMOTE_LOCK_PATHS = 128

const REMOTE_LOCK_MTIME_SCRIPT = [
  'import os,stat,sys',
  'home=os.path.expanduser("~")',
  'if not os.path.isabs(home): sys.exit(43)',
  'allowed=os.path.realpath(os.path.join(home,".codex","thread-writer-locks"))',
  'for p in sys.argv[1:]:',
  '  if not os.path.isabs(p): sys.exit(43)',
  '  try:',
  '    st=os.lstat(p)',
  '  except OSError:',
  '    sys.exit(43)',
  '  if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or st.st_nlink!=1:',
  '    sys.exit(43)',
  '  real=os.path.realpath(p)',
  '  if os.path.dirname(real)!=allowed or os.path.basename(real)!=os.path.basename(p):',
  '    sys.exit(43)',
  '  print(f"{max(st.st_mtime_ns, st.st_ctime_ns) / 1e6:.3f}\\t{p}")',
].join('\n')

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

async function enrichRemoteLockMtimes(
  entries: readonly CodexOpenFd[],
  opts: Extract<SelectCodexSessionOptions, { local: false }>,
  on: string,
  io: Pick<TranscriptIO, 'exec'>,
): Promise<readonly CodexOpenFd[] | null> {
  const lockPaths = new Set<string>()
  for (const entry of entries) {
    if (!entry.writable || entry.mtimeMs !== undefined) continue
    const matched = matchCodexLockEntry(entry, opts)
    if (matched) lockPaths.add(matched.path)
  }
  if (lockPaths.size <= 1) return entries
  if (lockPaths.size > MAX_REMOTE_LOCK_PATHS) return null
  const res = await io
    .exec({
      on,
      argv: ['python3', '-c', REMOTE_LOCK_MTIME_SCRIPT, ...lockPaths],
      timeout: PROBE_TIMEOUT_SEC,
    })
    .catch(() => null)
  // Allow un-enriched fallback ONLY when python3 itself is unavailable.
  if (!res || res.code === 127) return entries
  if (res.code !== 0 || res.timedOut || res.truncated) return null
  const mtimes = new Map<string, number>()
  for (const line of res.stdout.split('\n')) {
    const tab = line.indexOf('\t')
    if (tab <= 0) continue
    const ms = Number(line.slice(0, tab))
    const p = line.slice(tab + 1)
    if (Number.isFinite(ms) && p) mtimes.set(p, ms)
  }
  if (mtimes.size !== lockPaths.size) return null
  return entries.map((entry) => {
    const ms = mtimes.get(posix.normalize(entry.path))
    return ms !== undefined ? { ...entry, mtimeMs: ms } : entry
  })
}

async function findRemoteSession(
  pid: number,
  on: string,
  io: Pick<TranscriptIO, 'exec' | 'homeDir'>,
): Promise<CodexOpenSession | null> {
  const remoteHome = await resolveRemoteHome(on, io)
  if (!remoteHome) return null
  const opts: Extract<SelectCodexSessionOptions, { local: false }> = {
    local: false,
    homeDir: io.homeDir,
    remoteHome,
  }
  const selectRemote = async (entries: readonly CodexOpenFd[]) => {
    const enriched = await enrichRemoteLockMtimes(entries, opts, on, io)
    if (!enriched) return null
    return selectUniqueCodexSession(enriched, opts)
  }

  const procRes = await runRemoteLinuxProcFds(on, [pid], io)
  if (procRes.kind === 'ok') {
    if (hasAnyCodexCandidate(procRes.entries, opts)) {
      return selectRemote(procRes.entries)
    }
    const children = await readRemoteChildPids(pid, on, io, true)
    if (children.length === 0) return null
    const childProc = await runRemoteLinuxProcFds(on, children, io)
    return childProc.kind === 'ok' ? selectRemote(childProc.entries) : null
  }
  if (procRes.kind === 'error') return null

  const lsof = await runRemoteLsof(on, String(pid), io)
  if (!lsof) return null
  const entries = parseCodexLsofFds(lsof.stdout, new Set([pid]))
  if (entries === null) return null
  if (hasAnyCodexCandidate(entries, opts)) {
    return selectRemote(entries)
  }
  const children = await readRemoteChildPids(pid, on, io, false)
  if (children.length === 0) return null
  const childLsof = await runRemoteLsof(on, children.join(','), io, lsof.binary)
  if (!childLsof) return null
  const childEntries = parseCodexLsofFds(childLsof.stdout, new Set(children))
  return childEntries ? selectRemote(childEntries) : null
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
