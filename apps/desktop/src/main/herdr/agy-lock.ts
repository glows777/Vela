import { execFile } from 'node:child_process'
import {
  type BigIntStats,
  closeSync,
  constants,
  lstatSync,
  opendirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { basename, dirname } from 'node:path'
import { promisify } from 'node:util'
import { MAX_FD_ENTRIES, MAX_LSOF_BYTES, scanLsofFieldOutput } from './lsof.ts'
import { isValidPid } from './parsers/normalize.ts'
import type { TranscriptIO } from './parsers/types.ts'

const execFileAsync = promisify(execFile)

const LOCK_FILE_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.lock$/i
const CONVERSATION_DB_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db(?:-wal|-shm)?$/i
const PROBE_TIMEOUT_MS = 3000
const PROBE_TIMEOUT_SEC = 3
const DARWIN_O_SHLOCK = 0x10
const REMOTE_OS_TTL_MS = 5 * 60_000
const MAX_REMOTE_OS_CACHE = 64

type CachedRemoteOs = { value: string; expiresAt: number }
const remoteOsCacheByIo = new WeakMap<object, Map<string, CachedRemoteOs>>()
const remoteOsInFlightByIo = new WeakMap<
  object,
  Map<string, Promise<string | null>>
>()

export type DarwinLsofRecord = {
  pid: number
  fd: string
  device?: string
  inode?: string
  name?: string
}

export type AgyPresenceLock = {
  sessionId: string
  lockPath: string
  dataDir: string
}

export type AgyConversationDbEntry = {
  path: string
  mtimeMs?: number
}

export function isPresenceLockPath(filePath: string): boolean {
  return (
    basename(dirname(filePath)) === 'presence' &&
    LOCK_FILE_RE.test(basename(filePath))
  )
}

export function isConversationDbPath(filePath: string): boolean {
  return (
    basename(dirname(filePath)) === 'conversations' &&
    CONVERSATION_DB_RE.test(basename(filePath))
  )
}

function conversationDbSessionId(filePath: string): string | null {
  if (basename(dirname(filePath)) !== 'conversations') return null
  return CONVERSATION_DB_RE.exec(basename(filePath))?.[1] ?? null
}

function parseAllDarwinLsofRecords(stdout: string): DarwinLsofRecord[] | null {
  const records: DarwinLsofRecord[] = []
  const ok = scanLsofFieldOutput(stdout, {
    onDescriptor: (rec) => {
      if (!rec.name && /^\d+$/.test(rec.fd)) return false
      records.push({
        pid: rec.pid,
        fd: rec.fd,
        ...(rec.device !== undefined ? { device: rec.device } : {}),
        ...(rec.inode !== undefined ? { inode: rec.inode } : {}),
        ...(rec.name !== undefined ? { name: rec.name } : {}),
      })
      return records.length <= MAX_FD_ENTRIES
    },
  })
  return ok ? records : null
}

/**
 * Parse `lsof -nPwX -FpfDin` output for a single PID and return its open presence lock records.
 * Returns `null` when output is malformed, truncated, exceeds 4096 descriptors, or lists another PID.
 */
export function parseDarwinLsofLocks(
  stdout: string,
  expectedPid: number,
): DarwinLsofRecord[] | null {
  if (!isValidPid(expectedPid)) return null
  const records = parseAllDarwinLsofRecords(stdout)
  if (!records || records.length === 0) return null
  if (records.some((record) => record.pid !== expectedPid)) return null
  return records.filter(
    (record) =>
      /^\d+$/.test(record.fd) &&
      record.name !== undefined &&
      isPresenceLockPath(record.name),
  )
}

/** Verify a Linux `/proc/<pid>/fdinfo/<fd>` entry proves an exclusive write lock held by `pid`. */
export function parseLinuxFdInfoLock(
  fdInfo: string,
  pid: number,
  inode: bigint,
): boolean {
  if (!isValidPid(pid) || inode < 0n) return false
  const pattern = new RegExp(
    `^lock:\\s+\\d+:\\s+(?:FLOCK|POSIX)\\s+ADVISORY\\s+WRITE\\s+${pid}\\s+[0-9a-fA-F]+:[0-9a-fA-F]+:${inode}\\s+0\\s+EOF\\s*$`,
    'm',
  )
  return pattern.test(fdInfo)
}

/** Select the unique `presence/<uuid>.lock` entry from a list of verified lock paths. */
export function selectSinglePresenceLock(
  paths: readonly string[],
): AgyPresenceLock | null {
  const unique = new Set<string>()
  for (const filePath of paths) {
    if (!isPresenceLockPath(filePath)) continue
    unique.add(filePath)
  }
  if (unique.size !== 1) return null
  const lockPath = unique.values().next().value!
  const sessionId = basename(lockPath, '.lock')
  const dataDir = dirname(dirname(lockPath))
  return { sessionId, lockPath, dataDir }
}

// Darwin's lsof omits flock(LOCK_EX) in its lock field. A non-blocking shared open
// refuses with EAGAIN only when another descriptor holds an exclusive lock.
function darwinExclusiveHeld(filePath: string): boolean {
  let fd: number
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        DARWIN_O_SHLOCK,
    )
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'EAGAIN'
  }
  closeSync(fd)
  return false
}

async function runLocalLsof(args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      '/usr/sbin/lsof',
      ['-nPwX', '-FpfDin', ...args],
      {
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: MAX_LSOF_BYTES,
        encoding: 'utf8',
      },
    )
    return stdout
  } catch {
    return null
  }
}

function sameDarwinRecord(a: DarwinLsofRecord, b: DarwinLsofRecord): boolean {
  return (
    a.pid === b.pid &&
    a.fd === b.fd &&
    a.device === b.device &&
    a.inode === b.inode &&
    a.name === b.name
  )
}

function canonicalLockPath(filePath: string): string | null {
  try {
    const link = lstatSync(filePath)
    if (link.isSymbolicLink() || !link.isFile() || link.nlink !== 1) return null
    const canonical = realpathSync(filePath)
    if (
      basename(dirname(canonical)) !== 'presence' ||
      basename(canonical) !== basename(filePath)
    ) {
      return null
    }
    return canonical
  } catch {
    return null
  }
}

/**
 * Fallback selector used ONLY when an `agy` process holds zero exclusive
 * `presence/<uuid>.lock` files (e.g. `/resume` into a conversation already open
 * in another CLI instance). Picks the unique open `conversations/<uuid>.db` or,
 * when previous DBs remain open after switching, the strictly most recently active
 * `.db`/`.db-wal`/`.db-shm` entry.
 */
export function selectFallbackAgyConversationDb(
  entries: readonly AgyConversationDbEntry[],
): AgyPresenceLock | null {
  type Group = {
    sessionId: string
    dataDir: string
    lockPath: string
    mtimeMs?: number
  }
  const byKey = new Map<string, Group>()
  for (const entry of entries) {
    const sessionId = conversationDbSessionId(entry.path)
    if (!sessionId) continue
    const dataDir = dirname(dirname(entry.path))
    const key = `${dataDir}\0${sessionId.toLowerCase()}`
    const existing = byKey.get(key)
    const mtimeMs =
      typeof entry.mtimeMs === 'number' && Number.isFinite(entry.mtimeMs)
        ? entry.mtimeMs
        : undefined
    const canonicalDbPath = `${dirname(entry.path)}/${sessionId}.db`
    if (!existing) {
      byKey.set(key, {
        sessionId,
        dataDir,
        lockPath: canonicalDbPath,
        ...(mtimeMs !== undefined ? { mtimeMs } : {}),
      })
    } else if (
      mtimeMs !== undefined &&
      (existing.mtimeMs === undefined || mtimeMs > existing.mtimeMs)
    ) {
      existing.mtimeMs = mtimeMs
    }
  }
  if (byKey.size === 0) return null
  if (byKey.size === 1) {
    const only = byKey.values().next().value!
    return {
      sessionId: only.sessionId,
      lockPath: only.lockPath,
      dataDir: only.dataDir,
    }
  }
  const all = [...byKey.values()]
  if (!all.every((g) => g.mtimeMs !== undefined)) return null
  let maxMtime = -Infinity
  for (const g of all) {
    if (g.mtimeMs! > maxMtime) maxMtime = g.mtimeMs!
  }
  const winners = all.filter((g) => g.mtimeMs === maxMtime)
  if (winners.length !== 1) return null
  const win = winners[0]!
  return {
    sessionId: win.sessionId,
    lockPath: win.lockPath,
    dataDir: win.dataDir,
  }
}

function canonicalConversationDbPath(filePath: string): {
  path: string
  mtimeMs: number
} | null {
  try {
    const link = lstatSync(filePath)
    if (link.isSymbolicLink() || !link.isFile() || link.nlink !== 1) return null
    const canonical = realpathSync(filePath)
    if (
      basename(dirname(canonical)) !== 'conversations' ||
      basename(canonical) !== basename(filePath) ||
      !isConversationDbPath(canonical)
    ) {
      return null
    }
    return { path: canonical, mtimeMs: Math.max(link.mtimeMs, link.ctimeMs) }
  } catch {
    return null
  }
}

function parseSinglePidDarwinRecords(
  stdout: string,
  expectedPid: number,
): DarwinLsofRecord[] | null {
  const allRecords = parseAllDarwinLsofRecords(stdout)
  if (
    !allRecords ||
    allRecords.length === 0 ||
    allRecords.some((record) => record.pid !== expectedPid)
  ) {
    return null
  }
  return allRecords
}

function filterDarwinFdRecords(
  records: readonly DarwinLsofRecord[],
  predicate: (name: string) => boolean,
): DarwinLsofRecord[] {
  return records.filter(
    (record) =>
      /^\d+$/.test(record.fd) &&
      record.name !== undefined &&
      predicate(record.name),
  )
}

async function findLocalDarwinLock(
  pid: number,
): Promise<AgyPresenceLock | null> {
  const stdout = await runLocalLsof(['-a', '-p', String(pid)])
  if (!stdout) return null
  const allRecords = parseSinglePidDarwinRecords(stdout, pid)
  if (!allRecords) return null
  const candidates = filterDarwinFdRecords(allRecords, isPresenceLockPath)

  if (candidates.length === 0) {
    const dbEntries: AgyConversationDbEntry[] = []
    for (const record of filterDarwinFdRecords(
      allRecords,
      isConversationDbPath,
    )) {
      const checked = canonicalConversationDbPath(record.name!)
      if (checked) dbEntries.push(checked)
    }
    return selectFallbackAgyConversationDb(dbEntries)
  }

  const verified: string[] = []
  for (const record of candidates) {
    const name = record.name!
    let file: BigIntStats
    try {
      file = statSync(name, { bigint: true })
    } catch {
      return null
    }
    if (
      !file.isFile() ||
      file.nlink !== 1n ||
      !record.device ||
      record.inode !== String(file.ino)
    ) {
      return null
    }
    let parsedDevice: bigint
    try {
      parsedDevice = BigInt(record.device)
    } catch {
      return null
    }
    if (file.dev !== parsedDevice || !darwinExclusiveHeld(name)) return null

    // Bracket the single-owner lsof probe with exclusive lock checks.
    const ownersStdout = await runLocalLsof(['--', name])
    const owners = ownersStdout ? parseAllDarwinLsofRecords(ownersStdout) : null
    if (
      owners?.length !== 1 ||
      !sameDarwinRecord(owners[0]!, record) ||
      !darwinExclusiveHeld(name)
    ) {
      return null
    }
    const canonical = canonicalLockPath(name)
    if (!canonical) return null
    verified.push(canonical)
  }

  return selectSinglePresenceLock(verified)
}

function findLocalLinuxLock(pid: number): AgyPresenceLock | null {
  let dir: ReturnType<typeof opendirSync>
  try {
    dir = opendirSync(`/proc/${pid}/fd`)
  } catch {
    return null
  }
  const verified: string[] = []
  const dbEntries: AgyConversationDbEntry[] = []
  try {
    let count = 0
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      if (++count > MAX_FD_ENTRIES) return null
      const fdPath = `/proc/${pid}/fd/${entry.name}`
      let target: string
      try {
        target = readlinkSync(fdPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        return null
      }
      if (
        target.endsWith(' (deleted)') &&
        isPresenceLockPath(target.slice(0, -' (deleted)'.length))
      ) {
        return null
      }
      if (!isPresenceLockPath(target)) {
        if (isConversationDbPath(target)) {
          const checked = canonicalConversationDbPath(target)
          if (checked) dbEntries.push(checked)
        }
        continue
      }
      try {
        const held = statSync(fdPath, { bigint: true })
        const file = statSync(target, { bigint: true })
        if (
          !file.isFile() ||
          file.nlink !== 1n ||
          file.dev !== held.dev ||
          file.ino !== held.ino
        ) {
          return null
        }
        const info = readFileSync(`/proc/${pid}/fdinfo/${entry.name}`, 'utf8')
        if (
          !parseLinuxFdInfoLock(info, pid, file.ino) ||
          readlinkSync(fdPath) !== target
        ) {
          return null
        }
      } catch {
        return null
      }
      const canonical = canonicalLockPath(target)
      if (!canonical) return null
      verified.push(canonical)
    }
  } finally {
    dir.closeSync()
  }
  if (verified.length > 0) return selectSinglePresenceLock(verified)
  return selectFallbackAgyConversationDb(dbEntries)
}

const REMOTE_AGY_DATA_DIR = '.gemini/antigravity-cli'

const REMOTE_LINUX_PROBE = [
  'import errno,os,re,stat,sys',
  'pid=int(sys.argv[1])',
  'home=os.path.expanduser("~")',
  'if not os.path.isabs(home): sys.exit(8)',
  'allowed=os.path.realpath(os.path.join(home,".gemini","antigravity-cli","presence"))',
  'allowed_db=os.path.realpath(os.path.join(home,".gemini","antigravity-cli","conversations"))',
  'lock_re=re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.lock$",re.I)',
  'db_re=re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.db(?:-wal|-shm)?$",re.I)',
  'def is_p(p): return os.path.basename(os.path.dirname(p))=="presence" and bool(lock_re.match(os.path.basename(p)))',
  'def is_db(p): return os.path.basename(os.path.dirname(p))=="conversations" and bool(db_re.match(os.path.basename(p)))',
  'entries=os.listdir(f"/proc/{pid}/fd")',
  'sys.exit(2) if len(entries)>4096 else None',
  'out=[]; dbs=[]',
  'for fd in entries:',
  '  fp=f"/proc/{pid}/fd/{fd}"',
  '  try: tgt=os.readlink(fp)',
  '  except OSError as e:',
  '    if e.errno==errno.ENOENT: continue',
  '    sys.exit(3)',
  '  if tgt.endswith(" (deleted)") and is_p(tgt[:-10]): sys.exit(4)',
  '  if not is_p(tgt):',
  '    if is_db(tgt) and not os.path.islink(tgt):',
  '      try:',
  '        fs=os.lstat(tgt); real=os.path.realpath(tgt)',
  '        if stat.S_ISREG(fs.st_mode) and fs.st_nlink==1 and os.path.dirname(real)==allowed_db:',
  '          dbs.append(f"{max(fs.st_mtime_ns,fs.st_ctime_ns)/1e6:.3f}\\t.gemini/antigravity-cli/conversations/{os.path.basename(real)}")',
  '      except OSError: pass',
  '    continue',
  '  hs,fs=os.stat(fp),os.stat(tgt)',
  '  if not stat.S_ISREG(fs.st_mode) or fs.st_nlink!=1 or fs.st_dev!=hs.st_dev or fs.st_ino!=hs.st_ino: sys.exit(5)',
  '  info=open(f"/proc/{pid}/fdinfo/{fd}").read()',
  '  pat=re.compile(rf"^lock:\\s+\\d+:\\s+(?:FLOCK|POSIX)\\s+ADVISORY\\s+WRITE\\s+{pid}\\s+[0-9a-fA-F]+:[0-9a-fA-F]+:{fs.st_ino}\\s+0\\s+EOF\\s*$",re.M)',
  '  if not pat.search(info) or os.readlink(fp)!=tgt: sys.exit(6)',
  '  if os.path.islink(tgt): sys.exit(7)',
  '  real=os.path.realpath(tgt)',
  '  if os.path.dirname(real)!=allowed: sys.exit(8)',
  '  out.append(f".gemini/antigravity-cli/presence/{os.path.basename(real)}")',
  'print("\\n".join(out if out else dbs))',
].join('\n')

const REMOTE_DARWIN_CHECK = [
  'import errno,os,stat,sys',
  'p,dev_s,ino_s=sys.argv[1],sys.argv[2],sys.argv[3]',
  'home=os.path.expanduser("~")',
  'if not os.path.isabs(home): sys.exit(6)',
  'allowed=os.path.realpath(os.path.join(home,".gemini","antigravity-cli","presence"))',
  'ls=os.lstat(p)',
  'if stat.S_ISLNK(ls.st_mode) or not stat.S_ISREG(ls.st_mode) or ls.st_nlink!=1: sys.exit(2)',
  'if ls.st_dev!=int(dev_s,0) or ls.st_ino!=int(ino_s,10): sys.exit(3)',
  'try:',
  '  fd=os.open(p,os.O_RDONLY|getattr(os,"O_NOFOLLOW",0)|os.O_NONBLOCK|0x10)',
  '  os.close(fd); sys.exit(4)',
  'except OSError as e:',
  '  if e.errno!=errno.EAGAIN: sys.exit(5)',
  'real=os.path.realpath(p)',
  'if os.path.dirname(real)!=allowed: sys.exit(6)',
  'print(f".gemini/antigravity-cli/presence/{os.path.basename(real)}")',
].join('\n')

const REMOTE_DARWIN_DB_CHECK = [
  'import os,re,stat,sys',
  'home=os.path.expanduser("~")',
  'if not os.path.isabs(home): sys.exit(6)',
  'allowed=os.path.realpath(os.path.join(home,".gemini","antigravity-cli","conversations"))',
  'db_re=re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.db(?:-wal|-shm)?$",re.I)',
  'for p in sys.argv[1:]:',
  '  try:',
  '    ls=os.lstat(p)',
  '    if stat.S_ISLNK(ls.st_mode) or not stat.S_ISREG(ls.st_mode) or ls.st_nlink!=1: continue',
  '    real=os.path.realpath(p)',
  '    base=os.path.basename(real)',
  '    if os.path.dirname(real)!=allowed or not db_re.match(base): continue',
  '    print(f"{max(ls.st_mtime_ns,ls.st_ctime_ns)/1e6:.3f}\\t.gemini/antigravity-cli/conversations/{base}")',
  '  except OSError:',
  '    pass',
].join('\n')

function selectRemotePresenceOrDb(
  lines: readonly string[],
): AgyPresenceLock | null {
  const lockPaths: string[] = []
  const dbEntries: AgyConversationDbEntry[] = []
  for (const raw of lines) {
    const tab = raw.indexOf('\t')
    if (tab > 0) {
      const mtimeMs = Number(raw.slice(0, tab))
      const rel = raw.slice(tab + 1).trim()
      if (isConversationDbPath(rel)) {
        dbEntries.push({
          path: rel,
          ...(Number.isFinite(mtimeMs) ? { mtimeMs } : {}),
        })
      }
      continue
    }
    if (isPresenceLockPath(raw)) {
      lockPaths.push(raw)
    } else if (isConversationDbPath(raw)) {
      dbEntries.push({ path: raw })
    }
  }
  if (lockPaths.length > 0) {
    const lock = selectSinglePresenceLock(lockPaths)
    return lock?.dataDir === REMOTE_AGY_DATA_DIR ? lock : null
  }
  const fallback = selectFallbackAgyConversationDb(dbEntries)
  return fallback?.dataDir === REMOTE_AGY_DATA_DIR ? fallback : null
}

async function resolveRemoteOs(
  on: string,
  io: Pick<TranscriptIO, 'exec'>,
): Promise<string | null> {
  const now = Date.now()
  let cache = remoteOsCacheByIo.get(io)
  const hit = cache?.get(on)
  if (hit && hit.expiresAt > now) return hit.value

  let inFlightMap = remoteOsInFlightByIo.get(io)
  const existing = inFlightMap?.get(on)
  if (existing) return existing

  if (!inFlightMap) {
    inFlightMap = new Map()
    remoteOsInFlightByIo.set(io, inFlightMap)
  }
  const pending = (async (): Promise<string | null> => {
    const uname = await io
      .exec({ on, argv: ['uname', '-s'], timeout: PROBE_TIMEOUT_SEC })
      .catch(() => null)
    if (uname?.code !== 0) return null
    const osName = uname.stdout.trim()
    if (!osName) return null
    if (!cache) {
      cache = new Map()
      remoteOsCacheByIo.set(io, cache)
    }
    if (cache.size >= MAX_REMOTE_OS_CACHE) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(on, { value: osName, expiresAt: Date.now() + REMOTE_OS_TTL_MS })
    return osName
  })()

  inFlightMap.set(on, pending)
  try {
    return await pending
  } finally {
    if (inFlightMap.get(on) === pending) inFlightMap.delete(on)
  }
}

async function findRemoteLock(
  pid: number,
  on: string,
  io: Pick<TranscriptIO, 'exec'>,
): Promise<AgyPresenceLock | null> {
  const pidArg = String(pid)
  const osName = await resolveRemoteOs(on, io)
  if (!osName) return null

  if (osName === 'Linux') {
    const res = await io
      .exec({
        on,
        argv: ['python3', '-c', REMOTE_LINUX_PROBE, pidArg],
        timeout: PROBE_TIMEOUT_SEC,
      })
      .catch(() => null)
    if (res?.code !== 0 || res.timedOut || res.truncated) return null
    const paths = res.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    return selectRemotePresenceOrDb(paths)
  }

  if (osName === 'Darwin') {
    const lsof = await io
      .exec({
        on,
        argv: ['/usr/sbin/lsof', '-nPwX', '-FpfDin', '-a', '-p', pidArg],
        timeout: PROBE_TIMEOUT_SEC,
      })
      .catch(() => null)
    if (lsof?.code !== 0 || lsof.timedOut || lsof.truncated) return null
    const allRecords = parseSinglePidDarwinRecords(lsof.stdout, pid)
    if (!allRecords) return null
    const candidates = filterDarwinFdRecords(allRecords, isPresenceLockPath)
    if (candidates.length === 0) {
      const dbPaths = [
        ...new Set(
          filterDarwinFdRecords(allRecords, isConversationDbPath).map(
            (record) => record.name!,
          ),
        ),
      ]
      if (dbPaths.length === 0) return null
      const dbRes = await io
        .exec({
          on,
          argv: ['python3', '-c', REMOTE_DARWIN_DB_CHECK, ...dbPaths],
          timeout: PROBE_TIMEOUT_SEC,
        })
        .catch(() => null)
      if (dbRes?.code !== 0 || dbRes.timedOut || dbRes.truncated) return null
      return selectRemotePresenceOrDb(
        dbRes.stdout
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean),
      )
    }

    const verified: string[] = []
    for (const record of candidates) {
      if (!record.name || !record.device || !record.inode) return null
      const before = await io
        .exec({
          on,
          argv: [
            'python3',
            '-c',
            REMOTE_DARWIN_CHECK,
            record.name,
            record.device,
            record.inode,
          ],
          timeout: PROBE_TIMEOUT_SEC,
        })
        .catch(() => null)
      if (before?.code !== 0) return null
      const ownersRes = await io
        .exec({
          on,
          argv: ['/usr/sbin/lsof', '-nPwX', '-FpfDin', '--', record.name],
          timeout: PROBE_TIMEOUT_SEC,
        })
        .catch(() => null)
      const owners =
        ownersRes?.code === 0
          ? parseAllDarwinLsofRecords(ownersRes.stdout)
          : null
      if (owners?.length !== 1 || !sameDarwinRecord(owners[0]!, record)) {
        return null
      }
      const after = await io
        .exec({
          on,
          argv: [
            'python3',
            '-c',
            REMOTE_DARWIN_CHECK,
            record.name,
            record.device,
            record.inode,
          ],
          timeout: PROBE_TIMEOUT_SEC,
        })
        .catch(() => null)
      if (after?.code !== 0) return null
      const canonical = after.stdout.trim()
      if (!canonical || canonical !== before.stdout.trim()) return null
      verified.push(canonical)
    }
    return selectRemotePresenceOrDb(verified)
  }

  return null
}

/**
 * Verify that `pid` exclusively owns a single Antigravity CLI `presence/<uuid>.lock` file.
 * Returns `null` on ambiguity, missing proof, or unsupported platform.
 */
export async function findAgyPresenceLock(input: {
  pid: number
  on: string | null
  io: Pick<TranscriptIO, 'exec' | 'isLocal'>
  platform?: NodeJS.Platform
}): Promise<AgyPresenceLock | null> {
  if (!isValidPid(input.pid)) return null
  try {
    if (!input.io.isLocal(input.on) && input.on !== null) {
      return await findRemoteLock(input.pid, input.on, input.io)
    }
    const platform = input.platform ?? process.platform
    if (platform === 'darwin') return await findLocalDarwinLock(input.pid)
    if (platform === 'linux') return findLocalLinuxLock(input.pid)
    return null
  } catch {
    return null
  }
}
