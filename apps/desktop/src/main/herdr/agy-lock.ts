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
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { MAX_FD_ENTRIES, MAX_LSOF_BYTES, scanLsofFieldOutput } from './lsof.ts'
import { isValidPid } from './parsers/normalize.ts'
import type { TranscriptIO } from './parsers/types.ts'
import { lookupRemoteAgyEntry, type RemoteMachineLook } from './remote-look.ts'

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

const MAX_REMOTE_DB_PATHS = 128

export type AgyPresenceLock = {
  sessionId: string
  lockPath: string
  dataDir: string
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
 * Strict fallback selector used ONLY when an `agy` process holds zero exclusive
 * `presence/<uuid>.lock` files (e.g. `/resume` into a conversation already open
 * in another CLI instance). Only binds when the process holds open descriptors
 * for a single unique `conversations/<uuid>.db` (`.db`, `.db-wal`, `.db-shm`);
 * fails closed (`null`) whenever multiple conversations remain open so shared
 * filesystem mtimes from other processes can never hijack the active binding.
 */
export function selectFallbackAgyConversationDb(
  paths: readonly string[],
): AgyPresenceLock | null {
  let chosen: AgyPresenceLock | null = null
  let chosenKey: string | null = null
  for (const filePath of paths) {
    const sessionId = conversationDbSessionId(filePath)
    if (!sessionId) continue
    const dataDir = dirname(dirname(filePath))
    const key = `${dataDir}\0${sessionId.toLowerCase()}`
    if (chosenKey === null) {
      chosenKey = key
      chosen = {
        sessionId,
        lockPath: `${dirname(filePath)}/${sessionId}.db`,
        dataDir,
      }
    } else if (key !== chosenKey) {
      return null
    }
  }
  return chosen
}

function resolveAllowedAgyConversationsDir(
  homeDir: string,
  agyDataDir?: string,
): string | null {
  const root = agyDataDir?.trim()
    ? resolve(agyDataDir)
    : join(homeDir, '.gemini', 'antigravity-cli')
  try {
    return realpathSync(join(root, 'conversations'))
  } catch {
    return null
  }
}

function canonicalConversationDbPath(
  filePath: string,
  allowedDbDir: string | null,
): string | null {
  if (!allowedDbDir) return null
  try {
    const link = lstatSync(filePath)
    if (link.isSymbolicLink() || !link.isFile() || link.nlink !== 1) return null
    const canonical = realpathSync(filePath)
    if (
      dirname(canonical) !== allowedDbDir ||
      basename(canonical) !== basename(filePath) ||
      !isConversationDbPath(canonical)
    ) {
      return null
    }
    return canonical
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
  homeDir: string,
  agyDataDir?: string,
): Promise<AgyPresenceLock | null> {
  const stdout = await runLocalLsof(['-a', '-p', String(pid)])
  if (!stdout) return null
  const allRecords = parseSinglePidDarwinRecords(stdout, pid)
  if (!allRecords) return null
  const candidates = filterDarwinFdRecords(allRecords, isPresenceLockPath)

  if (candidates.length === 0) {
    const allowedDbDir = resolveAllowedAgyConversationsDir(homeDir, agyDataDir)
    const dbPaths: string[] = []
    for (const record of filterDarwinFdRecords(
      allRecords,
      isConversationDbPath,
    )) {
      const checked = canonicalConversationDbPath(record.name!, allowedDbDir)
      if (checked) {
        dbPaths.push(checked)
      } else if (
        allowedDbDir &&
        dirname(resolve(record.name!)) === allowedDbDir
      ) {
        return null
      }
    }
    return selectFallbackAgyConversationDb(dbPaths)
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

function findLocalLinuxLock(
  pid: number,
  homeDir: string,
  agyDataDir?: string,
): AgyPresenceLock | null {
  let dir: ReturnType<typeof opendirSync>
  try {
    dir = opendirSync(`/proc/${pid}/fd`)
  } catch {
    return null
  }
  const verified: string[] = []
  const dbPaths: string[] = []
  let dbFallbackAmbiguous = false
  const allowedDbDir = resolveAllowedAgyConversationsDir(homeDir, agyDataDir)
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
      if (target.endsWith(' (deleted)')) {
        const deletedPath = target.slice(0, -' (deleted)'.length)
        if (isPresenceLockPath(deletedPath)) return null
        if (
          allowedDbDir &&
          isConversationDbPath(deletedPath) &&
          dirname(deletedPath) === allowedDbDir
        ) {
          dbFallbackAmbiguous = true
        }
        continue
      }
      if (!isPresenceLockPath(target)) {
        if (isConversationDbPath(target)) {
          const checked = canonicalConversationDbPath(target, allowedDbDir)
          if (checked) {
            try {
              const held = statSync(fdPath, { bigint: true })
              const file = statSync(checked, { bigint: true })
              if (file.dev === held.dev && file.ino === held.ino) {
                dbPaths.push(checked)
              } else {
                dbFallbackAmbiguous = true
              }
            } catch {
              dbFallbackAmbiguous = true
            }
          } else if (
            allowedDbDir &&
            dirname(resolve(target)) === allowedDbDir
          ) {
            dbFallbackAmbiguous = true
          }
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
  if (dbFallbackAmbiguous) return null
  return selectFallbackAgyConversationDb(dbPaths)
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
  'out=[]; dbs=[]; db_bad=False',
  'for fd in entries:',
  '  fp=f"/proc/{pid}/fd/{fd}"',
  '  try: tgt=os.readlink(fp)',
  '  except OSError as e:',
  '    if e.errno==errno.ENOENT: continue',
  '    sys.exit(3)',
  '  if tgt.endswith(" (deleted)"):',
  '    dp=tgt[:-10]',
  '    if is_p(dp): sys.exit(4)',
  '    if is_db(dp) and os.path.dirname(dp)==allowed_db: db_bad=True',
  '    continue',
  '  if not is_p(tgt):',
  '    if is_db(tgt):',
  '      if os.path.islink(tgt):',
  '        if os.path.dirname(os.path.abspath(tgt))==allowed_db: db_bad=True',
  '        continue',
  '      try:',
  '        hs,fs=os.stat(fp),os.lstat(tgt); real=os.path.realpath(tgt); base=os.path.basename(real)',
  '        if os.path.dirname(real)==allowed_db:',
  '          if stat.S_ISREG(fs.st_mode) and fs.st_nlink==1 and fs.st_dev==hs.st_dev and fs.st_ino==hs.st_ino and db_re.match(base):',
  '            dbs.append(f".gemini/antigravity-cli/conversations/{base}")',
  '          else: db_bad=True',
  '      except OSError:',
  '        if os.path.dirname(os.path.abspath(tgt))==allowed_db: db_bad=True',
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
  'if out: print("\\n".join(out))',
  'elif not db_bad: print("\\n".join(dbs))',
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
  '  if not os.path.isabs(p): continue',
  '  parent_real=os.path.realpath(os.path.dirname(p))',
  '  try:',
  '    ls=os.lstat(p)',
  '    if stat.S_ISLNK(ls.st_mode):',
  '      if parent_real==allowed: sys.exit(2)',
  '      continue',
  '    real=os.path.realpath(p)',
  '    base=os.path.basename(real)',
  '    if os.path.dirname(real)!=allowed: continue',
  '    if not stat.S_ISREG(ls.st_mode) or ls.st_nlink!=1 or not db_re.match(base): sys.exit(2)',
  '    print(f".gemini/antigravity-cli/conversations/{base}")',
  '  except OSError:',
  '    if parent_real==allowed: sys.exit(2)',
].join('\n')

function selectRemotePresenceOrDb(
  lines: readonly string[],
): AgyPresenceLock | null {
  const lockPaths: string[] = []
  const dbPaths: string[] = []
  for (const raw of lines) {
    if (isPresenceLockPath(raw)) {
      lockPaths.push(raw)
    } else if (isConversationDbPath(raw)) {
      dbPaths.push(raw)
    }
  }
  if (lockPaths.length > 0) {
    const lock = selectSinglePresenceLock(lockPaths)
    return lock?.dataDir === REMOTE_AGY_DATA_DIR ? lock : null
  }
  const fallback = selectFallbackAgyConversationDb(dbPaths)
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
      if (dbPaths.length === 0 || dbPaths.length > MAX_REMOTE_DB_PATHS) {
        return null
      }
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
  io: Pick<TranscriptIO, 'exec' | 'isLocal'> &
    Partial<Pick<TranscriptIO, 'homeDir' | 'agyDataDir'>>
  platform?: NodeJS.Platform
  remoteLook?: RemoteMachineLook
}): Promise<AgyPresenceLock | null> {
  if (!isValidPid(input.pid)) return null
  try {
    if (!input.io.isLocal(input.on) && input.on !== null) {
      const entry = lookupRemoteAgyEntry(input.remoteLook, input.pid)
      if (entry) {
        if (entry.kind === 'none' || entry.kind === 'error') return null
        return selectRemotePresenceOrDb(entry.paths)
      }
      return await findRemoteLock(input.pid, input.on, input.io)
    }
    const homeDir = input.io.homeDir ?? homedir()
    const agyDataDir = input.io.agyDataDir
    const platform = input.platform ?? process.platform
    if (platform === 'darwin') {
      return await findLocalDarwinLock(input.pid, homeDir, agyDataDir)
    }
    if (platform === 'linux') {
      return findLocalLinuxLock(input.pid, homeDir, agyDataDir)
    }
    return null
  } catch {
    return null
  }
}
