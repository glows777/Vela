/**
 * Shell-free, read-only one-click Host Bridge discovery over connected `hc`
 * machines via `HerdrClient.machineExec` (`herdrsock`) and `runRemoteOp`
 * (with `node -e` fallback when `python3` is unavailable).
 */

import { isTailscaleIpv4 } from '../../bridge/auth.ts'
import { parseTailscaleServeUrl } from '../../bridge/pair-model.ts'
import {
  BRIDGE_DEFAULT_PORT,
  type BridgeHealthResponse,
} from '../../bridge/protocol.ts'
import type { HerdrExecOptions, HerdrExecResult } from '../../shared/herdr.ts'
import { isRecord } from '../herdr/model.ts'
import {
  defineRemotePythonOp,
  RemoteOpError,
  runRemoteOp,
} from '../herdr/remote-probe/runner.ts'
import {
  assertAllowedRemoteBridgeBaseUrl,
  assertValidBridgeToken,
  formatSanitizedBridgeError,
  redactBridgeSecrets,
} from './url-policy.ts'

const [DEF_TO, DEF_HEALTH_MS, MAX_MACH] = [10, 6_000, 128]
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars and whitespace in hc machine names
const BAD_MACH_RE = /[\x00-\x20\x7f/\\]/
const CONN_SET = new Set([
  'connected',
  'disconnected',
  'unavailable',
  'disabled',
])

const BRIDGE_DISCOVER_PY_BODY = `
def run_ts(args):
  cand=("/Applications/Tailscale.app/Contents/MacOS/Tailscale","/opt/homebrew/bin/tailscale","/usr/local/bin/tailscale") if platform.system()=="Darwin" else ("/usr/bin/tailscale","/usr/local/bin/tailscale")
  for b in ["tailscale"]+[p for p in cand if os.path.exists(p)]:
    try:
      p=subprocess.run([b]+args,capture_output=True,text=True,timeout=3,shell=False)
      if p.returncode==0: return p.stdout
    except FileNotFoundError: continue
    except Exception: return None
  return None
err=lambda s,r,**k:{"ok":False,"status":s,"reason":r,**k}
def run(_req=None):
  vdir=os.path.join(os.path.realpath(os.path.expanduser("~")),".vela")
  try: dst=os.lstat(vdir)
  except FileNotFoundError: return err("not_configured","missing_config")
  except OSError as e: return err("io_error",str(e))
  if stat.S_ISLNK(dst.st_mode) or not stat.S_ISDIR(dst.st_mode): return err("security_error","vela_dir_unsafe")
  cp=os.path.join(vdir,"mobile-bridge.json")
  try: lst=os.lstat(cp)
  except FileNotFoundError: return err("not_configured","missing_config")
  except OSError as e: return err("io_error",str(e))
  if stat.S_ISLNK(lst.st_mode): return err("security_error","symlink_rejected")
  if not stat.S_ISREG(lst.st_mode): return err("security_error","non_regular_file")
  if lst.st_nlink!=1: return err("security_error","hardlink_rejected")
  try: fd=os.open(cp,os.O_RDONLY|getattr(os,"O_NOFOLLOW",0)|getattr(os,"O_NONBLOCK",0))
  except OSError as e: return err("security_error","open_failed",detail=str(e))
  try:
    fst=os.fstat(fd)
    if not stat.S_ISREG(fst.st_mode) or fst.st_nlink!=1 or fst.st_dev!=lst.st_dev or fst.st_ino!=lst.st_ino: return err("security_error","stat_mismatch")
    if hasattr(os,"getuid") and fst.st_uid!=os.getuid(): return err("security_error","owner_mismatch")
    if ((mode:=stat.S_IMODE(fst.st_mode))&0o077)!=0: return err("security_error","unsafe_permissions",mode=format(mode,"04o"))
    if fst.st_size>262144: return err("security_error","file_too_large")
    if os.path.commonpath([vdir,rc:=os.path.realpath(cp)])!=vdir or rc==vdir: return err("security_error","symlink_rejected")
    cs,tot=[],0
    while (b:=os.read(fd,65536)):
      tot+=len(b)
      if tot>262144: return err("security_error","file_too_large")
      cs.append(b)
  finally: os.close(fd)
  try: cfg=json.loads(b"".join(cs).decode("utf-8"))
  except Exception as e: return err("invalid_config",str(e))
  if not isinstance(cfg,dict): return err("invalid_config","expected_object")
  pe=os.environ.get("VELA_MOBILE_BRIDGE_PORT") or os.environ.get("VELA_BRIDGE_PORT") or ""; ts_ip=run_ts(["ip","-4"])
  return {"ok":True,"serverId":cfg.get("serverId"),"serverName":cfg.get("serverName"),"token":cfg.get("token"),"hostname":socket.gethostname(),"configuredPort":int(pe) if pe.isdigit() and 1<=int(pe)<=65535 else None,"tailscaleServeJson":run_ts(["serve","status","--json"]),"tailscaleIpv4s":[l.strip() for l in ts_ip.splitlines() if l.strip()] if ts_ip else []}
`.trim()

const BRIDGE_OP = defineRemotePythonOp<Record<string, never>, unknown>({
  name: 'bridge_discover',
  imports: 'import json,os,platform,socket,stat,subprocess',
  body: BRIDGE_DISCOVER_PY_BODY,
})

export const REMOTE_BRIDGE_DISCOVER_PYTHON_SCRIPT = `import json,os,platform,socket,stat,subprocess\n${BRIDGE_DISCOVER_PY_BODY}\nprint(json.dumps(run(),ensure_ascii=False,separators=(",",":")))`

export const REMOTE_BRIDGE_DISCOVER_NODE_SCRIPT = `
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),cp=require('node:child_process');
const emit=(o)=>{process.stdout.write(JSON.stringify(o)+'\\n');process.exit(0);};
const runTs=(a)=>{const x=process.platform==='darwin'?['/Applications/Tailscale.app/Contents/MacOS/Tailscale','/opt/homebrew/bin/tailscale','/usr/local/bin/tailscale']:['/usr/bin/tailscale','/usr/local/bin/tailscale'];for(const b of ['tailscale',...x.filter((p)=>fs.existsSync(p))]){try{return cp.execFileSync(b,a,{encoding:'utf8',timeout:3000,shell:false,stdio:['ignore','pipe','ignore']});}catch{}}return null;};
const vdir=path.join(fs.realpathSync(os.homedir()),'.vela');
let dst;try{dst=fs.lstatSync(vdir);}catch(e){emit(e&&e.code==='ENOENT'?{ok:false,status:'not_configured',reason:'missing_config'}:{ok:false,status:'io_error',reason:String(e&&e.message||e)});}
if(dst.isSymbolicLink()||!dst.isDirectory())emit({ok:false,status:'security_error',reason:'vela_dir_unsafe'});
const cfgPath=path.join(vdir,'mobile-bridge.json');
let lst;try{lst=fs.lstatSync(cfgPath);}catch(e){emit(e&&e.code==='ENOENT'?{ok:false,status:'not_configured',reason:'missing_config'}:{ok:false,status:'io_error',reason:String(e&&e.message||e)});}
if(lst.isSymbolicLink())emit({ok:false,status:'security_error',reason:'symlink_rejected'});
if(!lst.isFile())emit({ok:false,status:'security_error',reason:'non_regular_file'});
if(lst.nlink!==1)emit({ok:false,status:'security_error',reason:'hardlink_rejected'});
let fd;try{fd=fs.openSync(cfgPath,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0)|(fs.constants.O_NONBLOCK||0));}catch(e){emit({ok:false,status:'security_error',reason:'open_failed',detail:String(e&&e.message||e)});}
let rawText;try{const fst=fs.fstatSync(fd);if(!fst.isFile()||fst.nlink!==1||fst.dev!==lst.dev||fst.ino!==lst.ino)emit({ok:false,status:'security_error',reason:'stat_mismatch'});if(typeof process.getuid==='function'&&fst.uid!==process.getuid())emit({ok:false,status:'security_error',reason:'owner_mismatch'});const mode=fst.mode&0o777;if(process.platform!=='win32'&&(mode&0o077)!==0)emit({ok:false,status:'security_error',reason:'unsafe_permissions',mode:mode.toString(8).padStart(4,'0')});if(fst.size>262144)emit({ok:false,status:'security_error',reason:'file_too_large'});if(path.dirname(fs.realpathSync(cfgPath))!==vdir)emit({ok:false,status:'security_error',reason:'symlink_rejected'});rawText=fs.readFileSync(fd,'utf8');}finally{fs.closeSync(fd);}
let cfg;try{cfg=JSON.parse(rawText);}catch(e){emit({ok:false,status:'invalid_config',reason:String(e&&e.message||e)});}
if(!cfg||typeof cfg!=='object'||Array.isArray(cfg))emit({ok:false,status:'invalid_config',reason:'expected_object'});
const pr=(process.env.VELA_MOBILE_BRIDGE_PORT||process.env.VELA_BRIDGE_PORT||'').trim(),pn=/^\\d+$/.test(pr)?Number.parseInt(pr,10):NaN,tsIp=runTs(['ip','-4']);
emit({ok:true,serverId:cfg.serverId,serverName:cfg.serverName,token:cfg.token,hostname:os.hostname(),configuredPort:Number.isInteger(pn)&&pn>=1&&pn<=65535?pn:null,tailscaleServeJson:runTs(['serve','status','--json']),tailscaleIpv4s:tsIp?tsIp.split(/\\r?\\n/).map((s)=>s.trim()).filter(Boolean):[]});
`.trim()

export const BRIDGE_SETUP_HINT =
  'Enable Mobile Bridge in Vela Desktop on the remote machine, or start the headless Host Bridge with: bun run --cwd apps/desktop bridge --host tailscale --print-pair'

export type RemoteHostDiscoveryErrorCode =
  | 'invalid_machine'
  | 'exec_failed'
  | 'unsafe_config'
  | 'bridge_not_configured'
  | 'no_endpoint'
  | 'bridge_unreachable'
  | 'auth_failed'
  | 'server_id_mismatch'
  | 'redirect_disallowed'

export class RemoteHostDiscoveryError extends Error {
  readonly code: RemoteHostDiscoveryErrorCode
  constructor(code: RemoteHostDiscoveryErrorCode, message: string) {
    super(message)
    this.name = 'RemoteHostDiscoveryError'
    this.code = code
  }
}

function fail(code: RemoteHostDiscoveryErrorCode, msg: string): never {
  throw new RemoteHostDiscoveryError(code, msg)
}
type Via = 'tailscale-serve' | 'tailscale-ip' | 'hc-machine-ip'
export type DiscoveredRemoteHost = {
  baseUrl: string
  via: Via
  serverId: string
  serverName: string
  token: string
  hcMachine: string
  health: BridgeHealthResponse
}
export type VerifyRemoteBridgeHealthOptions = {
  baseUrl: string
  token: string
  expectedServerId?: string
  fetchFn?: typeof fetch
  timeoutMs?: number
}
export type DiscoverRemoteHostOptions = {
  machine: string
  machineHost?: string
  machineTarget?: string
  port?: number
  timeoutSec?: number
  healthTimeoutMs?: number
  machineExec?: (opts: HerdrExecOptions) => Promise<HerdrExecResult>
  fetchFn?: typeof fetch
}
type ProbeOut =
  | {
      ok: true
      serverId: string
      serverName: string
      token: string
      hostname: string | null
      configuredPort: number | null
      tailscaleServeJson: string | null
      tailscaleIpv4s: string[]
    }
  | {
      ok: false
      status: string
      reason: string
      mode?: string
      detail?: string
    }

function extractHost(raw: string | undefined): string | null {
  const t = raw?.trim()
  if (!t) return null
  const h = t.includes('@') ? t.slice(t.lastIndexOf('@') + 1) : t
  if (h.startsWith('[')) {
    const end = h.indexOf(']')
    return end > 1 ? h.slice(1, end) : null
  }
  const c = h.indexOf(':')
  return c > 0 ? h.slice(0, c) : h
}

function validateProbe(p: unknown): ProbeOut {
  if (!isRecord(p) || typeof p.ok !== 'boolean')
    fail('exec_failed', 'Unexpected payload returned by remote Bridge probe.')
  if (p.ok === false)
    return {
      ok: false,
      status: typeof p.status === 'string' ? p.status : 'unknown',
      reason: typeof p.reason === 'string' ? p.reason : 'unknown',
      ...(typeof p.mode === 'string' ? { mode: p.mode } : {}),
      ...(typeof p.detail === 'string' ? { detail: p.detail } : {}),
    }
  const serverId = typeof p.serverId === 'string' ? p.serverId.trim() : ''
  const rawTok = typeof p.token === 'string' ? p.token.trim() : ''
  if (!serverId || !rawTok)
    fail(
      'unsafe_config',
      'Remote ~/.vela/mobile-bridge.json is missing required serverId or token.',
    )
  let token = ''
  try {
    token = assertValidBridgeToken(rawTok)
  } catch (e) {
    fail(
      'unsafe_config',
      `Invalid token in remote ~/.vela/mobile-bridge.json: ${formatSanitizedBridgeError(e, [rawTok])}`,
    )
  }
  const rawName = typeof p.serverName === 'string' ? p.serverName.trim() : ''
  const hostname =
    typeof p.hostname === 'string' && p.hostname.trim()
      ? p.hostname.trim().replace(/\.local$/i, '')
      : null
  const cp = p.configuredPort
  return {
    ok: true,
    serverId,
    serverName: rawName || hostname || 'Remote Host',
    token,
    hostname,
    configuredPort:
      typeof cp === 'number' && Number.isInteger(cp) && cp >= 1 && cp <= 65_535
        ? cp
        : null,
    tailscaleServeJson:
      typeof p.tailscaleServeJson === 'string' ? p.tailscaleServeJson : null,
    tailscaleIpv4s: Array.isArray(p.tailscaleIpv4s)
      ? p.tailscaleIpv4s.filter((x): x is string => typeof x === 'string')
      : [],
  }
}

export async function verifyRemoteBridgeHealth(
  options: VerifyRemoteBridgeHealthOptions,
): Promise<BridgeHealthResponse> {
  const baseUrl = assertAllowedRemoteBridgeBaseUrl(options.baseUrl)
  const token = assertValidBridgeToken(options.token)
  let res: Response
  try {
    res = await (options.fetchFn ?? fetch)(`${baseUrl}/v1/health`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs ?? DEF_HEALTH_MS),
    })
  } catch (e) {
    fail(
      'bridge_unreachable',
      `Could not reach Remote Host Bridge at ${baseUrl}/v1/health: ${formatSanitizedBridgeError(e, [token])}`,
    )
  }
  const cancel = () => res.body?.cancel().catch(() => {})
  if (
    res.type === 'opaqueredirect' ||
    (res.status >= 300 && res.status < 400)
  ) {
    await cancel()
    fail(
      'redirect_disallowed',
      `Refused HTTP ${res.status || 'redirect'} redirect from ${baseUrl}/v1/health; redirects are disallowed.`,
    )
  }
  if (res.status === 401 || res.status === 403) {
    await cancel()
    fail(
      'auth_failed',
      `Authentication failed (HTTP ${res.status}) verifying ${baseUrl}/v1/health.`,
    )
  }
  if (!res.ok) {
    await cancel()
    fail(
      'bridge_unreachable',
      `Remote Host Bridge at ${baseUrl}/v1/health returned HTTP ${res.status}.`,
    )
  }
  let raw: unknown
  try {
    raw = await res.json()
  } catch (e) {
    fail(
      'bridge_unreachable',
      `Malformed JSON from ${baseUrl}/v1/health: ${formatSanitizedBridgeError(e, [token])}`,
    )
  }
  if (!isRecord(raw) || raw.ok !== true)
    fail(
      'bridge_unreachable',
      `Remote Host Bridge at ${baseUrl}/v1/health returned an invalid health payload.`,
    )
  const [sid, sname, bver] = [
    raw.serverId,
    raw.serverName,
    raw.bridgeVersion,
  ].map((v) => (typeof v === 'string' ? v.trim() : ''))
  if (
    !sid ||
    !sname ||
    !bver ||
    typeof raw.connection !== 'string' ||
    !CONN_SET.has(raw.connection)
  )
    fail(
      'bridge_unreachable',
      `Remote Host Bridge at ${baseUrl}/v1/health returned incomplete metadata.`,
    )
  if (options.expectedServerId && sid !== options.expectedServerId)
    fail(
      'server_id_mismatch',
      `Remote Host Bridge at ${baseUrl} reported serverId "${sid}", expected "${options.expectedServerId}".`,
    )
  return {
    ok: true,
    bridgeVersion: bver!,
    serverId: sid!,
    serverName: sname!,
    coreVersion: typeof raw.coreVersion === 'string' ? raw.coreVersion : null,
    coreName: typeof raw.coreName === 'string' ? raw.coreName : null,
    connection: raw.connection as BridgeHealthResponse['connection'],
  }
}

export async function discoverRemoteHostViaHc(
  options: DiscoverRemoteHostOptions,
): Promise<DiscoveredRemoteHost> {
  const m = options.machine.trim()
  if (
    !m ||
    m === 'local' ||
    m.startsWith('-') ||
    m.length > MAX_MACH ||
    BAD_MACH_RE.test(m)
  )
    fail('invalid_machine', `Invalid hc machine name "${options.machine}".`)
  const to = Math.max(1, Math.min(60, Math.trunc(options.timeoutSec ?? DEF_TO)))
  const exec = options.machineExec
  if (!exec)
    fail(
      'exec_failed',
      `Remote Host Bridge discovery on "${m}" requires a connected herdr-core client (machine.exec).`,
    )
  function probeFail(d: unknown): never {
    fail(
      'exec_failed',
      `Failed to probe remote machine "${m}" via herdr-core machine.exec: ${formatSanitizedBridgeError(d)}`,
    )
  }

  void REMOTE_BRIDGE_DISCOVER_PYTHON_SCRIPT.length
  let rawPayload: unknown
  try {
    rawPayload = await runRemoteOp({
      op: BRIDGE_OP,
      machine: m,
      req: {},
      exec,
      timeoutSec: to,
    })
  } catch (err) {
    if (err instanceof RemoteOpError && err.kind === 'python_unavailable') {
      let nr: HerdrExecResult
      try {
        nr = await exec({
          on: m,
          argv: ['node', '-e', REMOTE_BRIDGE_DISCOVER_NODE_SCRIPT],
          timeout: to,
        })
      } catch (e) {
        probeFail(e)
      }
      if (nr.timed_out || nr.code !== 0)
        probeFail(
          nr.stderr.trim() ||
            (nr.timed_out
              ? `Timed out after ${to}s`
              : `Exited with code ${String(nr.code)}`),
        )
      try {
        rawPayload = JSON.parse(nr.stdout.trim())
      } catch (e) {
        fail(
          'exec_failed',
          `Malformed JSON returned by remote Bridge probe: ${formatSanitizedBridgeError(e)}`,
        )
      }
    } else if (err instanceof RemoteOpError && err.kind === 'invalid_json') {
      fail(
        'exec_failed',
        `Malformed JSON returned by remote Bridge probe: ${formatSanitizedBridgeError(err)}`,
      )
    } else {
      probeFail(
        err instanceof RemoteOpError
          ? err.stderr.trim() ||
              (err.kind === 'timeout'
                ? `Timed out after ${to}s`
                : `Exited with code ${String(err.exitCode)}`)
          : err,
      )
    }
  }

  const probe = validateProbe(rawPayload)
  if (!probe.ok) {
    if (probe.status === 'not_configured')
      fail(
        'bridge_not_configured',
        `Remote machine "${m}" has no ~/.vela/mobile-bridge.json config. ${BRIDGE_SETUP_HINT}`,
      )
    const rsn = redactBridgeSecrets(probe.reason)
    if (probe.status === 'security_error')
      fail(
        'unsafe_config',
        `Refused remote ~/.vela/mobile-bridge.json on "${m}" (${rsn})${probe.reason === 'unsafe_permissions' ? ` (mode ${probe.mode ?? 'unknown'}; fix with: chmod 600 ~/.vela/mobile-bridge.json)` : ''}.`,
      )
    fail(
      'unsafe_config',
      `Could not read valid ~/.vela/mobile-bridge.json on "${m}" (${redactBridgeSecrets(probe.status)}: ${rsn}).`,
    )
  }

  const port = options.port ?? probe.configuredPort ?? BRIDGE_DEFAULT_PORT
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new RangeError(`Invalid remote Bridge port: ${String(port)}`)
  const cands: Array<{ baseUrl: string; via: Via }> = []
  const seen = new Set<string>()
  const push = (u: string, via: Via) => {
    try {
      const n = assertAllowedRemoteBridgeBaseUrl(u)
      if (!seen.has(n)) {
        seen.add(n)
        cands.push({ baseUrl: n, via })
      }
    } catch {}
  }
  const serveUrl = probe.tailscaleServeJson
    ? parseTailscaleServeUrl(probe.tailscaleServeJson, port)
    : null
  if (serveUrl) push(serveUrl, 'tailscale-serve')
  const tsIp = probe.tailscaleIpv4s.find(isTailscaleIpv4)
  if (tsIp) push(`http://${tsIp}:${port}`, 'tailscale-ip')
  for (const h of [options.machineHost, options.machineTarget, m]) {
    const host = extractHost(h)
    if (host && isTailscaleIpv4(host))
      push(`http://${host}:${port}`, 'hc-machine-ip')
  }
  if (!cands.length)
    fail(
      'no_endpoint',
      `No safe Tailscale HTTPS or 100.64.0.0/10 endpoint discovered on "${m}". ${BRIDGE_SETUP_HINT}`,
    )

  const errs: string[] = []
  for (const c of cands) {
    try {
      const health = await verifyRemoteBridgeHealth({
        baseUrl: c.baseUrl,
        token: probe.token,
        expectedServerId: probe.serverId,
        fetchFn: options.fetchFn,
        timeoutMs: options.healthTimeoutMs,
      })
      return {
        baseUrl: c.baseUrl,
        via: c.via,
        serverId: health.serverId,
        serverName: health.serverName || probe.serverName,
        token: probe.token,
        hcMachine: m,
        health,
      }
    } catch (e) {
      if (
        e instanceof RemoteHostDiscoveryError &&
        (e.code === 'server_id_mismatch' ||
          e.code === 'auth_failed' ||
          e.code === 'redirect_disallowed')
      )
        throw e
      errs.push(`${c.baseUrl}: ${formatSanitizedBridgeError(e, [probe.token])}`)
    }
  }
  fail(
    'bridge_unreachable',
    `Remote Host Bridge on "${m}" did not respond on any discovered endpoint (${errs.join('; ')}). ${BRIDGE_SETUP_HINT}`,
  )
}
