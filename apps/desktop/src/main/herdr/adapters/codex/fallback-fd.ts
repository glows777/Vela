/** Inspect writable Codex descriptors, keeping private processes separate from a shared app-server. */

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
import type { RemoteMachineLook } from '../../remote-look.ts'
import { createPerIoHostCache } from '../../remote-probe/host-cache.ts'
import {
  type AppServerPid,
  findDaemonSession,
  type ProbeLocation,
  type RemoteProbe,
  readAppServerPid,
} from './fallback-daemon.ts'
import {
  type CodexOpenFd,
  type CodexOpenSession,
  type CodexTerminalHint,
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
const MAX_TASKS = 256
const MAX_PID = 0x7fffffff
const MAX_REMOTE_LOCK_PATHS = 128
const ORPHAN_FD_TAGS = new Set(['a', 'n'])

const remoteHomeCache = createPerIoHostCache<string>({
  ttlMs: 5 * 60_000,
  maxEntries: 64,
})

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

const REMOTE_LINUX_PROC_CHECK = '[ -d /proc/$$/fd ] || exit 42'
const REMOTE_LINUX_ALIVE_CHECK =
  '[ -d "/proc/$1/fd" ] && [ -r "/proc/$1/fd" ] || exit 44'
const REMOTE_LINUX_PROC_FD_BODY = [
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

const REMOTE_LINUX_CHILDREN_SCRIPT = [
  'n=0',
  'for f in /proc/"$0"/task/*/children; do',
  '  n=$((n + 1))',
  `  [ "$n" -le ${MAX_TASKS} ] || exit 45`,
  '  cat "$f" 2>/dev/null',
  'done',
  'exit 0',
].join('\n')

/** Parse Linux `O_ACCMODE` (`O_RDONLY=0`, `O_WRONLY=1`, `O_RDWR=2`) from octal flags or `/proc/<pid>/fdinfo/<fd>`. */
export function parseLinuxFdFlagsWritable(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  const octal = /^[0-7]+$/.test(trimmed)
    ? trimmed
    : (/^flags:\s*([0-7]+)\s*$/m.exec(raw)?.[1] ?? null)
  if (!octal || octal.length > 17) return false
  const flags = Number.parseInt(octal, 8)
  return Number.isSafeInteger(flags) && ((flags & 3) === 1 || (flags & 3) === 2)
}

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
    const tab = line.indexOf('\t')
    if (tab < 0) continue
    const filePath = line.slice(tab + 1)
    if (hasUnsafePathChars(filePath)) continue
    if (entries.length >= MAX_FD_ENTRIES) return null
    entries.push({
      path: filePath,
      writable: parseLinuxFdFlagsWritable(line.slice(0, tab)),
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
  } catch (err) {
    const e = err as {
      code?: unknown
      killed?: boolean
      signal?: unknown
      stdout?: unknown
    }
    if (
      file.endsWith('/lsof') &&
      e.code === 1 &&
      !e.killed &&
      !e.signal &&
      typeof e.stdout === 'string'
    ) {
      return e.stdout
    }
    return null
  }
}

/** Read numeric descriptors and write-access flags from Linux `/proc/<pid>/fd` + `fdinfo`. */
export async function readLinuxProcFds(
  pid: number,
  procRoot = '/proc',
): Promise<CodexOpenFd[] | null> {
  let names: string[]
  try {
    names = await readdir(`${procRoot}/${pid}/fd`)
  } catch {
    return null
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
      entries.push({ path: target, writable: parseLinuxFdFlagsWritable(info) })
    } catch {
      // Descriptor closed between readdir and readlink.
    }
  }
  return entries
}

async function readLinuxDirectChildren(
  pid: number,
  procRoot = '/proc',
): Promise<number[] | null> {
  const tasks = `${procRoot}/${pid}/task`
  const tids = (await readdir(tasks).catch(() => [])).filter((tid) =>
    /^\d+$/.test(tid),
  )
  if (tids.length > MAX_TASKS) return null
  const lists = await Promise.all(
    tids.map((tid) =>
      readFile(`${tasks}/${tid}/children`, 'utf8').catch(() => ''),
    ),
  )
  return parseChildPids(lists.join(' '), pid)
}

type PidProbe = {
  own: CodexOpenFd[]
  readFds(pids: number[]): Promise<CodexOpenFd[] | null>
  children(): Promise<number[] | null>
  readAppServerPid?(): Promise<AppServerPid>
  enrichLockMtimes?(
    entries: readonly CodexOpenFd[],
  ): Promise<readonly CodexOpenFd[] | null>
}

function hasCodexNoDaemonFlag(argv?: readonly string[]): boolean {
  if (!argv) return false
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--') break
    if (argv[i] === '--no-daemon') return true
  }
  return false
}

function collectUncachedLockPaths(
  entries: readonly CodexOpenFd[],
  opts: Extract<SelectCodexSessionOptions, { local: false }>,
): Set<string> {
  const lockPaths = new Set<string>()
  for (const entry of entries) {
    if (!entry.writable || entry.mtimeMs !== undefined) continue
    const matched = matchCodexLockEntry(entry, opts)
    if (matched) lockPaths.add(matched.path)
  }
  return lockPaths
}

function applyLockMtimes(
  entries: readonly CodexOpenFd[],
  mtimes: ReadonlyMap<string, number>,
): CodexOpenFd[] {
  return entries.map((entry) => {
    const ms = mtimes.get(posix.normalize(entry.path))
    return ms !== undefined ? { ...entry, mtimeMs: ms } : entry
  })
}

async function probeSession(
  input: CodexProbeInput,
  opts: ProbeLocation,
  probe: PidProbe,
): Promise<CodexOpenSession | null> {
  const { pid } = input
  const noDaemon = hasCodexNoDaemonFlag(input.argv)
  const getServerPid = () =>
    probe.readAppServerPid ? probe.readAppServerPid() : readAppServerPid(opts)
  const direct = async (fds: CodexOpenFd[]) => {
    const entries = !opts.local
      ? await (probe.enrichLockMtimes
          ? probe.enrichLockMtimes(fds)
          : enrichRemoteLockMtimes(fds, opts, opts.on, opts.io))
      : fds
    return entries && selectUniqueCodexSession(entries, opts, input.excluded)
  }

  if (hasAnyCodexCandidate(probe.own, opts)) {
    if (!noDaemon) {
      const server = await getServerPid()
      if (server.kind === 'pid' && server.pid === pid) {
        return findDaemonSession(probe.own, opts, input)
      }
    }
    return direct(probe.own)
  }

  if (noDaemon) {
    const children = await probe.children()
    if (!children?.length) return null
    const entries = await probe.readFds(children)
    return entries && hasAnyCodexCandidate(entries, opts)
      ? direct(entries)
      : null
  }

  const [children, server] = await Promise.all([
    probe.children(),
    getServerPid(),
  ])
  if (!children || server.kind === 'unknown') return null
  const serverPid = server.kind === 'pid' ? server.pid : null
  const privatePids = children.filter((child) => child !== serverPid)
  if (privatePids.length) {
    const entries = await probe.readFds(privatePids)
    if (!entries) return null
    if (hasAnyCodexCandidate(entries, opts)) return direct(entries)
  }
  if (serverPid === null || serverPid === pid) return null
  const shared = await probe.readFds([serverPid])
  return shared && findDaemonSession(shared, opts, input)
}

async function localProbe(input: CodexProbeInput): Promise<PidProbe | null> {
  const { pid, platform = process.platform, procRoot } = input
  if (platform === 'linux') {
    const read =
      input.readLocalProcFds ?? ((p: number) => readLinuxProcFds(p, procRoot))
    const own = await read(pid)
    if (!own) return null
    return {
      own,
      readFds: async (pids) =>
        (await Promise.all(pids.map(read))).flatMap((fds) => fds ?? []),
      children: () => readLinuxDirectChildren(pid, procRoot),
    }
  }
  if (platform !== 'darwin') return null
  const exec = input.runLocalExec ?? defaultLocalExec
  const lsof = (pids: number[]) =>
    exec('/usr/sbin/lsof', ['-nPbw', '-a', '-p', pids.join(','), '-Ffan'])
  const output = await lsof([pid])
  if (!output?.split('\n').includes(`p${pid}`)) return null
  const own = parseCodexLsofFds(output, new Set([pid]))
  if (!own) return null
  return {
    own,
    readFds: async (pids) => {
      const out = await lsof(pids)
      return out === null ? null : parseCodexLsofFds(out, new Set(pids))
    },
    children: async () =>
      parseChildPids(
        (await exec('/usr/bin/pgrep', ['-P', String(pid)])) ?? '',
        pid,
      ),
  }
}

async function execRemoteProbe(
  io: Pick<TranscriptIO, 'exec'>,
  on: string,
  argv: string[],
) {
  const res = await io
    .exec({ on, argv, timeout: PROBE_TIMEOUT_SEC })
    .catch(() => null)
  return res && !res.timedOut && !res.truncated ? res : null
}

async function resolveRemoteHome(
  on: string,
  io: Pick<TranscriptIO, 'exec'>,
): Promise<string | null> {
  return remoteHomeCache.getOrResolve(io, on, async () => {
    const res = await execRemoteProbe(io, on, ['printenv', 'HOME'])
    return res?.code === 0 ? normalizeRemoteHome(res.stdout) : null
  })
}

async function readRemoteChildPids(
  pid: number,
  on: string,
  io: Pick<TranscriptIO, 'exec'>,
  preferProc: boolean,
): Promise<number[] | null> {
  if (preferProc) {
    const res = await execRemoteProbe(io, on, [
      'sh',
      '-c',
      REMOTE_LINUX_CHILDREN_SCRIPT,
      String(pid),
    ])
    if (res?.code === 45) return null
    if (res?.code === 0) {
      const children = parseChildPids(res.stdout, pid)
      if (children.length) return children
    }
  }
  const pgrepRes = await execRemoteProbe(io, on, ['pgrep', '-P', String(pid)])
  return pgrepRes?.code === 0 ? parseChildPids(pgrepRes.stdout, pid) : []
}

async function runRemoteLsof(
  on: string,
  pidList: string,
  io: Pick<TranscriptIO, 'exec'>,
  preferredBinary?: string,
): Promise<{ binary: string; stdout: string } | null> {
  for (const binary of preferredBinary
    ? [preferredBinary]
    : ['/usr/sbin/lsof', 'lsof']) {
    const res = await execRemoteProbe(io, on, [
      binary,
      '-nPbw',
      '-a',
      '-p',
      pidList,
      '-Ffan',
    ])
    if (
      res &&
      (res.code === 0 || (preferredBinary !== undefined && res.code === 1))
    ) {
      return { binary, stdout: res.stdout }
    }
  }
  return null
}

async function runRemoteLinuxProcFds(
  on: string,
  pids: readonly number[],
  io: Pick<TranscriptIO, 'exec'>,
  requireAlive: boolean,
): Promise<
  | { kind: 'ok'; entries: CodexOpenFd[] }
  | { kind: 'no-proc' }
  | { kind: 'gone' }
  | { kind: 'error' }
> {
  if (pids.length === 0 || !pids.every(isValidPid)) return { kind: 'error' }
  const res = await execRemoteProbe(io, on, [
    'sh',
    '-c',
    [
      REMOTE_LINUX_PROC_CHECK,
      ...(requireAlive ? [REMOTE_LINUX_ALIVE_CHECK] : []),
      REMOTE_LINUX_PROC_FD_BODY,
    ].join('\n'),
    '_',
    ...pids.map(String),
  ])
  if (!res) return { kind: 'error' }
  if (res.code === 42) return { kind: 'no-proc' }
  if (res.code === 44) return { kind: 'gone' }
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
  const lockPaths = collectUncachedLockPaths(entries, opts)
  if (lockPaths.size <= 1) return entries
  if (lockPaths.size > MAX_REMOTE_LOCK_PATHS) return null
  const res = await io
    .exec({
      on,
      argv: ['python3', '-c', REMOTE_LOCK_MTIME_SCRIPT, ...lockPaths],
      timeout: PROBE_TIMEOUT_SEC,
    })
    .catch(() => null)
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
  return mtimes.size === lockPaths.size
    ? applyLockMtimes(entries, mtimes)
    : null
}

async function remoteProbe(
  pid: number,
  { on, io }: RemoteProbe,
): Promise<PidProbe | null> {
  const own = await runRemoteLinuxProcFds(on, [pid], io, true)
  if (own.kind === 'error' || own.kind === 'gone') return null
  if (own.kind === 'ok') {
    return {
      own: own.entries,
      readFds: async (pids) => {
        const result = await runRemoteLinuxProcFds(on, pids, io, false)
        return result.kind === 'ok' ? result.entries : null
      },
      children: () => readRemoteChildPids(pid, on, io, true),
    }
  }
  const lsof = await runRemoteLsof(on, String(pid), io)
  if (!lsof?.stdout.split('\n').includes(`p${pid}`)) return null
  const entries = parseCodexLsofFds(lsof.stdout, new Set([pid]))
  if (!entries) return null
  return {
    own: entries,
    readFds: async (pids) => {
      const result = await runRemoteLsof(on, pids.join(','), io, lsof.binary)
      return result && parseCodexLsofFds(result.stdout, new Set(pids))
    },
    children: () => readRemoteChildPids(pid, on, io, false),
  }
}

function buildRemoteLookCodexProbe(
  pid: number,
  look: RemoteMachineLook,
  opts: Extract<SelectCodexSessionOptions, { local: false }>,
): { hit: true; probe: PidProbe | null } | { hit: false } {
  const cx = look.codex
  if (
    !look.probedCodexPids.has(pid) ||
    cx.mode === 'none' ||
    (cx.mode === 'lsof' && !cx.lsofOk)
  ) {
    return { hit: false }
  }
  if (
    cx.gonePids.has(pid) ||
    !cx.alivePids.has(pid) ||
    cx.overflowPids.has(pid)
  ) {
    return { hit: true, probe: null }
  }
  return {
    hit: true,
    probe: {
      own: cx.fdsByPid.get(pid) ?? [],
      readFds: async (pids) =>
        pids.some((p) => cx.overflowPids.has(p))
          ? null
          : pids.flatMap((p) => cx.fdsByPid.get(p) ?? []),
      children: async () =>
        cx.childrenByPid.has(pid) ? (cx.childrenByPid.get(pid) ?? null) : [],
      readAppServerPid: async () => {
        if (cx.appServerPid.kind === 'error') {
          throw new Error('Unsafe or invalid Codex daemon PID in remote look')
        }
        return cx.appServerPid
      },
      enrichLockMtimes: async (fds) => {
        const lockPaths = collectUncachedLockPaths(fds, opts)
        if (lockPaths.size <= 1) return fds
        if (
          lockPaths.size > MAX_REMOTE_LOCK_PATHS ||
          cx.lockMtimesState === 'error'
        ) {
          return null
        }
        if (cx.lockMtimesState === 'unavailable') return fds
        for (const p of lockPaths) {
          if (!cx.lockMtimes.has(p)) return null
        }
        return applyLockMtimes(fds, cx.lockMtimes)
      },
    },
  }
}

type CodexProbeInput = CodexTerminalHint & {
  argv?: readonly string[]
  procRoot?: string
  pid: number
  on: string | null
  io: Pick<TranscriptIO, 'exec' | 'isLocal' | 'homeDir'>
  platform?: NodeJS.Platform
  remoteLook?: RemoteMachineLook
  runLocalExec?: (file: string, args: string[]) => Promise<string | null>
  readLocalProcFds?: (pid: number) => Promise<CodexOpenFd[] | null>
}

/** Inspect a live terminal or its wrapper before looking up a shared app-server. */
export async function findCodexOpenSession(
  input: CodexProbeInput,
): Promise<CodexOpenSession | null> {
  const { pid, on, io } = input
  if (!isValidPid(pid) || pid > MAX_PID) return null
  try {
    const homeDir = io.homeDir
    if (on !== null && !io.isLocal(on)) {
      if (input.remoteLook) {
        const remoteFromLook: RemoteProbe = {
          local: false,
          homeDir,
          remoteHome: input.remoteLook.remoteHome,
          on,
          io,
        }
        const looked = buildRemoteLookCodexProbe(
          pid,
          input.remoteLook,
          remoteFromLook,
        )
        if (looked.hit) {
          return looked.probe
            ? await probeSession(input, remoteFromLook, looked.probe)
            : null
        }
      }
      const remoteHome = await resolveRemoteHome(on, io)
      if (!remoteHome) return null
      const remote: RemoteProbe = { local: false, homeDir, remoteHome, on, io }
      const probe = await remoteProbe(pid, remote)
      return probe ? await probeSession(input, remote, probe) : null
    }
    const probe = await localProbe(input)
    return probe
      ? await probeSession(input, { local: true, homeDir }, probe)
      : null
  } catch {
    return null
  }
}
