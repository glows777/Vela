/**
 * Unified content-hashed lazy-cached remote Python micro-runner and typed
 * `runRemoteOp<TReq, TRes>()` transport over `herdr-core` `machine.exec`.
 *
 * Caches verified scripts under private `$HOME/.cache/vela-remote/` (`0700` dirs,
 * `0600` `O_CREAT|O_EXCL|O_NOFOLLOW` + atomic `os.replace`, never touching `$HOME/.vela`),
 * verifies full `lstat`+`O_NOFOLLOW`+`fstat`+UID+`0600`+size+SHA-256 over the opened FD
 * before `exec()`, falls back inline in 1 RTT on read-only cache dirs, and self-heals
 * on cache eviction (exit code 92).
 */

import { createHash } from 'node:crypto'
import { isPythonUnavailable, isPythonUnavailableError } from './exec.ts'
import {
  PYTHON_LINK_STUB_HELPER,
  PYTHON_OPEN_SAFE_HELPER,
  PYTHON_PI_SKILL_TITLE_HELPER,
  PYTHON_RO_SQLITE_HELPER,
  PYTHON_SAFE_DIR_HELPERS,
  PYTHON_TIME_HELPER,
  PYTHON_ZSTD_DECOMPRESS_HELPER,
} from './scripts.ts'

const MISS_EXIT = 92
const INLINE_TTL_MS = 5 * 60_000
const MAX_HOSTS = 64

export type RemotePythonLib =
  | 'open_safe'
  | 'safe_dir'
  | 'ro_sqlite'
  | 'link_stub'
  | 'zstd'
  | 'pi_skill'
  | 'time'

const LIBS: Readonly<Record<RemotePythonLib, string>> = {
  open_safe: PYTHON_OPEN_SAFE_HELPER,
  safe_dir: PYTHON_SAFE_DIR_HELPERS,
  ro_sqlite: PYTHON_RO_SQLITE_HELPER,
  link_stub: PYTHON_LINK_STUB_HELPER,
  zstd: PYTHON_ZSTD_DECOMPRESS_HELPER,
  pi_skill: PYTHON_PI_SKILL_TITLE_HELPER,
  time: PYTHON_TIME_HELPER,
}
const LIB_ORDER: readonly RemotePythonLib[] = [
  'open_safe',
  'safe_dir',
  'ro_sqlite',
  'link_stub',
  'zstd',
  'pi_skill',
  'time',
]

const pyVerifyReadBlock = (
  fileExpr: string,
  hashExpr: string,
  missExit: number,
) => `cur=os.path.realpath(os.path.expanduser("~"))
if not os.path.isabs(cur):sys.exit(${missExit})
for s in(".cache","vela-remote"):
 cur=os.path.join(cur,s)
 try:st=os.lstat(cur)
 except OSError:sys.exit(${missExit})
 if stat.S_ISLNK(st.st_mode)or not stat.S_ISDIR(st.st_mode)or(hasattr(os,"getuid")and st.st_uid!=os.getuid()):sys.exit(${missExit})
cf=os.path.join(cur,${fileExpr})
try:
 lst=os.lstat(cf)
 if stat.S_ISLNK(lst.st_mode)or not stat.S_ISREG(lst.st_mode)or lst.st_nlink!=1:sys.exit(${missExit})
 fd=os.open(cf,os.O_RDONLY|getattr(os,"O_NOFOLLOW",0)|getattr(os,"O_NONBLOCK",0))
except OSError:sys.exit(${missExit})
try:
 fst=os.fstat(fd)
 if not stat.S_ISREG(fst.st_mode)or fst.st_nlink!=1 or fst.st_dev!=lst.st_dev or fst.st_ino!=lst.st_ino or fst.st_size>262144 or(hasattr(os,"getuid")and fst.st_uid!=os.getuid())or(stat.S_IMODE(fst.st_mode)&0o077)!=0:sys.exit(${missExit})
 cs,tot=[],0
 while True:
  b=os.read(fd,65536)
  if not b:break
  tot+=len(b)
  if tot>262144:sys.exit(${missExit})
  cs.append(b)
 raw=b"".join(cs)
finally:os.close(fd)
if hashlib.sha256(raw).hexdigest()[:16]!=${hashExpr}:sys.exit(${missExit})`

const pyAtomicInstallBlock = (
  prefix: string,
  nameExpr: string,
  maxKeep: number,
) => ` try:
  home=os.path.realpath(os.path.expanduser("~"));cur,ok=home,os.path.isabs(home)
  for s in(".cache","vela-remote"):
   if not ok:break
   cur=os.path.join(cur,s)
   try:st=os.lstat(cur)
   except FileNotFoundError:
    try:os.mkdir(cur,0o700)
    except FileExistsError:pass
    st=os.lstat(cur)
   if stat.S_ISLNK(st.st_mode)or not stat.S_ISDIR(st.st_mode)or(hasattr(os,"getuid")and st.st_uid!=os.getuid())or os.path.commonpath([home,os.path.realpath(cur)])!=home:ok=False
  if ok:
   nm=${nameExpr};cf=os.path.join(cur,nm);tmp=os.path.join(cur,f".{nm}.{os.getpid()}.{os.urandom(4).hex()}.tmp")
   fd=os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|getattr(os,"O_NOFOLLOW",0),0o600);wrote=False
   try:
    mv,w=memoryview(raw),0
    while w<len(raw):w+=os.write(fd,mv[w:])
    wrote=True
   finally:
    os.close(fd)
    if not wrote:
     try:os.unlink(tmp)
     except OSError:pass
   if wrote:
    try:os.replace(tmp,cf);cached=1
    except Exception:
     try:os.unlink(tmp)
     except OSError:pass
   if cached:
    try:
     ents=sorted((os.lstat(os.path.join(cur,n)).st_mtime,n)for n in os.listdir(cur)if n.startswith("${prefix}-")and n.endswith(".py")and n!=nm)
     for _,old in ents[:max(0,len(ents)-${maxKeep - 1})]:
      try:os.unlink(os.path.join(cur,old))
      except OSError:pass
    except OSError:pass
 except Exception:cached=0`

const WARM_BOOT = `import hashlib,json,os,stat,sys
e=json.loads("".join(sys.argv[1:]) if len(sys.argv)>1 else(sys.stdin.read()or"{}"))
h=e.pop("__h","")
if len(h)!=16 or not h.isalnum():sys.exit(${MISS_EXIT})
${pyVerifyReadBlock('f"r-{h}.py"', 'h', MISS_EXIT)}
exec(compile(raw.decode("utf-8"),cf,"exec"),{"__name__":"__vela_runner__","__req__":e,"__cached__":1})`

const COLD_BOOT = `import hashlib,json,os,stat,sys
e=json.loads("".join(sys.argv[1:]) if len(sys.argv)>1 else(sys.stdin.read()or"{}"))
h,code,nc=e.pop("__h",""),e.pop("__code",None),e.pop("__no_cache",0)
if not isinstance(code,str)or len(h)!=16 or not h.isalnum():sys.exit(93)
raw=code.encode("utf-8")
if hashlib.sha256(raw).hexdigest()[:16]!=h:sys.exit(93)
cached=0
if not nc:
${pyAtomicInstallBlock('r', 'f"r-{h}.py"', 16)}
exec(compile(code,"<vela-runner>","exec"),{"__name__":"__vela_runner__","__req__":e,"__cached__":cached})`

/** Verified warm/cold Python wrappers sharing the exact runner cache invariants. */
export function buildRemoteLookPyWrappers(
  hash: string,
  missExit: number,
): { warm: string; cold: string } {
  const hq = JSON.stringify(hash)
  const nmq = JSON.stringify(`l-${hash}.py`)
  const warm = `import hashlib,os,stat,sys
${pyVerifyReadBlock(nmq, hq, missExit)}
exec(compile(raw.decode("utf-8"),cf,"exec"),{"__name__":"__main__"})`
  const cold = `import hashlib,os,stat,sys
code=sys.argv.pop(1);raw=code.encode("utf-8");cached=0
if hashlib.sha256(raw).hexdigest()[:16]==${hq}:
${pyAtomicInstallBlock('l', nmq, 8)}
rc=0
try:exec(compile(code,"<vela-look>","exec"),{"__name__":"__main__"})
except SystemExit as se:rc=se.code if isinstance(se.code,int)else 0
if cached and rc==0:print("PY_CACHED\\t${hash}")
if rc:sys.exit(rc)`
  return { warm, cold }
}

export interface RemotePythonOp<TReq, TRes> {
  readonly name: string
  readonly hash: string
  readonly source: string
  readonly _reqBrand?: TReq
  readonly _resBrand?: TRes
}
type RemoteOpExecInput = {
  on: string
  argv: string[]
  input?: string
  timeout?: number
}
type RemoteOpExecResult = {
  stdout: string
  stderr: string
  code: number | null
  timed_out?: boolean
  timedOut?: boolean
  truncated?: boolean
}
type RemoteOpExecFn = (opts: RemoteOpExecInput) => Promise<RemoteOpExecResult>
type RemoteOpErrorKind =
  | 'python_unavailable'
  | 'timeout'
  | 'truncated'
  | 'exec_failed'
  | 'invalid_json'

export class RemoteOpError extends Error {
  readonly kind: RemoteOpErrorKind
  readonly exitCode: number | null
  readonly stderr: string
  constructor(
    kind: RemoteOpErrorKind,
    message: string,
    opts?: { exitCode?: number | null; stderr?: string },
  ) {
    super(message)
    this.name = 'RemoteOpError'
    this.kind = kind
    this.exitCode = opts?.exitCode ?? null
    this.stderr = opts?.stderr ?? ''
  }
}

export function rethrowDomainRemoteOpError(
  err: unknown,
  label: string,
  machine: string,
  failedPrefix = label,
): never {
  if (err instanceof RemoteOpError) {
    if (err.kind === 'timeout')
      throw new Error(`Remote ${label} command timed out on ${machine}`)
    if (err.kind === 'truncated')
      throw new Error(`Remote ${label} response was truncated on ${machine}`)
    if (err.kind === 'invalid_json')
      throw new Error(
        `Invalid JSON returned from remote ${label} on ${machine}`,
      )
    throw new Error(
      `Remote ${failedPrefix} failed on ${machine}: ${err.stderr.trim() || `exit code ${err.exitCode ?? 'unknown'}`}`,
    )
  }
  throw err
}

/** Defines a content-hashed remote Python op composed from shared primitives. */
export function defineRemotePythonOp<TReq, TRes>(spec: {
  name: string
  imports: string
  libs?: readonly RemotePythonLib[]
  body: string
}): RemotePythonOp<TReq, TRes> {
  const wanted = new Set(spec.libs ?? [])
  if (wanted.has('safe_dir') || wanted.has('ro_sqlite')) wanted.add('open_safe')
  if (wanted.has('ro_sqlite')) wanted.add('safe_dir')
  const source = [
    spec.imports.trim(),
    ...LIB_ORDER.filter((l) => wanted.has(l)).map((l) => LIBS[l]),
    spec.body.trim(),
    '_out=run(__req__)',
    'if isinstance(_out,dict):_out["__rc"]=__cached__',
    'print(json.dumps(_out,ensure_ascii=False,separators=(",",":")))',
  ]
    .filter(Boolean)
    .join('\n')
  return {
    name: spec.name,
    hash: createHash('sha256')
      .update(source, 'utf8')
      .digest('hex')
      .slice(0, 16),
    source,
  }
}

type HostState = { warmHashes: Set<string>; inlineOnlyUntil: number }
const hostStates = new WeakMap<object, Map<string, HostState>>()

function getHostState(key: object, machine: string): HostState {
  let byHost = hostStates.get(key)
  if (!byHost) {
    byHost = new Map()
    hostStates.set(key, byHost)
  }
  let st = byHost.get(machine)
  if (!st) {
    if (byHost.size >= MAX_HOSTS) {
      const oldest = byHost.keys().next().value
      if (oldest !== undefined) byHost.delete(oldest)
    }
    st = { warmHashes: new Set(), inlineOnlyUntil: 0 }
    byHost.set(machine, st)
  }
  return st
}

const ARGV_CHUNK_CHARS = 32_000
function splitArgvPayload(payload: string): string[] {
  if (payload.length <= ARGV_CHUNK_CHARS) return [payload]
  const out: string[] = []
  for (let i = 0; i < payload.length; ) {
    let end = Math.min(payload.length, i + ARGV_CHUNK_CHARS)
    if (end < payload.length) {
      const code = payload.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) end += 1
    }
    out.push(payload.slice(i, end))
    i = end
  }
  return out
}

/** Executes a typed remote Python op with content-hashed lazy caching & inline fallback. */
export async function runRemoteOp<TReq, TRes>(options: {
  op: RemotePythonOp<TReq, TRes>
  machine: string
  req: TReq
  exec: RemoteOpExecFn
  cacheKey?: object
  transport?: 'stdin' | 'argv'
  timeoutSec: number
  maxResponseBytes?: number
  now?: () => number
}): Promise<TRes> {
  const { op, machine, req, exec, timeoutSec, maxResponseBytes } = options
  const transport = options.transport ?? 'stdin'
  const nowFn = options.now ?? Date.now
  const state = getHostState(options.cacheKey ?? exec, machine)
  const invoke = async (warm: boolean, noCache: boolean) => {
    const base =
      req && typeof req === 'object' && !Array.isArray(req) ? req : {}
    const payload = JSON.stringify(
      warm
        ? { ...base, __h: op.hash }
        : {
            ...base,
            __h: op.hash,
            __code: op.source,
            ...(noCache ? { __no_cache: 1 } : {}),
          },
    )
    const boot = warm ? WARM_BOOT : COLD_BOOT
    try {
      return await exec(
        transport === 'argv'
          ? {
              on: machine,
              argv: ['python3', '-c', boot, ...splitArgvPayload(payload)],
              timeout: timeoutSec,
            }
          : {
              on: machine,
              argv: ['python3', '-c', boot],
              input: payload,
              timeout: timeoutSec,
            },
      )
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      throw new RemoteOpError(
        isPythonUnavailableError(err) ? 'python_unavailable' : 'exec_failed',
        detail,
        { stderr: detail },
      )
    }
  }
  const inlineOnly = state.inlineOnlyUntil > nowFn()
  const usedWarm = !inlineOnly && state.warmHashes.has(op.hash)
  let res = await invoke(usedWarm, inlineOnly)
  if (usedWarm && res.code === MISS_EXIT && !res.timed_out && !res.timedOut) {
    state.warmHashes.delete(op.hash)
    res = await invoke(false, false)
  }
  const errOpt = { exitCode: res.code, stderr: res.stderr }
  if (res.timed_out || res.timedOut)
    throw new RemoteOpError(
      'timeout',
      `Remote ${op.name} timed out after ${timeoutSec}s on ${machine}`,
      errOpt,
    )
  if (res.truncated === true)
    throw new RemoteOpError(
      'truncated',
      `Remote ${op.name} response was truncated on ${machine}`,
      errOpt,
    )
  if (res.code !== 0)
    throw new RemoteOpError(
      isPythonUnavailable(res.code, res.stderr)
        ? 'python_unavailable'
        : 'exec_failed',
      `Remote ${op.name} failed on ${machine}: ${res.stderr.trim() || `exit code ${res.code ?? 'unknown'}`}`,
      errOpt,
    )
  if (
    maxResponseBytes !== undefined &&
    Buffer.byteLength(res.stdout, 'utf8') > maxResponseBytes
  )
    throw new RemoteOpError(
      'truncated',
      `Remote ${op.name} response exceeded ${maxResponseBytes} bytes on ${machine}`,
      { exitCode: 0, stderr: res.stderr },
    )
  let parsed: unknown
  try {
    parsed = JSON.parse(res.stdout.trim())
  } catch {
    throw new RemoteOpError(
      'invalid_json',
      `Invalid JSON returned from remote ${op.name} on ${machine}`,
      { exitCode: 0, stderr: res.stderr },
    )
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>
    if (rec.__rc === 1 || rec.__rc === 0) {
      if (rec.__rc === 1) {
        state.warmHashes.add(op.hash)
        state.inlineOnlyUntil = 0
      } else if (!inlineOnly) {
        state.warmHashes.delete(op.hash)
        state.inlineOnlyUntil = nowFn() + INLINE_TTL_MS
      }
      delete rec.__rc
    }
  }
  return parsed as TRes
}
