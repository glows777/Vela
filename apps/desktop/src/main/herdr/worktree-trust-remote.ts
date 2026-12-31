/**
 * Remote SSH (`machine !== null`) workspace trust inheritance and cleanup
 * for managed Git worktrees across all 5 engines (`claude`, `codex`, `agy`, `pi`, `vela`).
 */

import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { requireHerdrEngineAdapter } from './adapters/registry.ts'
import { defineRemotePythonOp, runRemoteOp } from './remote-probe/runner.ts'
import {
  assertValidMachineName,
  execWorktreeCommand,
  type WorktreeExecContext,
} from './worktree-exec.ts'
import {
  isCodexProjectTrustedInToml,
  type PrepareManagedTrustInput,
  type PrepareManagedTrustResult,
  removeCodexProjectTrustInToml,
  upsertCodexProjectTrustInToml,
  withAsyncKeyLock,
} from './worktree-trust-toml.ts'

const TIMEOUT_SEC = 10

type TrustRes = {
  ok: boolean
  reason?: string
  target?: string
  targetCands?: string[]
  parent?: string
  parentCands?: string[]
  claude?: { path: string; text: string | null; hash: string | null }
  codex?: { path: string; text: string | null; hash: string | null }
  agy?: { text: string | null }
  pi?: { text: string | null }
  vela?: { missing?: boolean; rows?: Record<string, boolean> }
  canon?: Record<string, string>
}

const REMOTE_TRUST_OP = defineRemotePythonOp<Record<string, unknown>, TrustRes>(
  {
    name: 'worktree_trust',
    imports:
      'import hashlib,json,os,re,sqlite3,stat,sys\nfrom urllib.parse import quote\ntry:\n import fcntl\nexcept ImportError:\n fcntl=None',
    libs: ['ro_sqlite'],
    body: `
TOML_Q_RE=re.compile(r'"((?:[^"\\\\]|\\\\.)*)"|\\x27([^\\x27]*)\\x27')
def darwin_canon(p):
  cur,miss,fl=p,[],os.O_RDONLY|getattr(os,"O_NONBLOCK",0)
  while True:
    try:
      fd=os.open(cur,fl)
      try:
        got=fcntl.fcntl(fd,fcntl.F_GETPATH,b"\\x00"*1024).split(b"\\x00",1)[0].decode("utf-8","surrogateescape")
        if got: return os.path.join(got,*reversed(miss)) if miss else got
      finally: os.close(fd)
    except OSError:
      if os.path.islink(cur): return p
      par=os.path.dirname(cur)
      if par==cur: return p
      miss.append(os.path.basename(cur)); cur=par
def realp(p):
  rp=os.path.realpath(os.path.abspath(os.path.expanduser(p)))
  return darwin_canon(rp) if sys.platform=="darwin" and fcntl is not None and hasattr(fcntl,"F_GETPATH") else rp
def cands(p):
  if not p: return []
  e=os.path.abspath(os.path.expanduser(p)); r=realp(e); return list(dict.fromkeys([e,e.rstrip("/") or "/",r,r.rstrip("/") or "/"]))
inside=lambda c,root:(cr:=realp(c).rstrip("/") or "/")!=(r:=realp(root).rstrip("/") or "/") and cr.startswith("/" if r=="/" else r+"/")
def rd_reg(fp):
  if not os.path.isfile(fp) or os.path.islink(fp): return None
  with open(fp,"r",encoding="utf-8") as f: return f.read()
sha=lambda t:hashlib.sha256(t.encode("utf-8")).hexdigest() if t is not None else None
def has_pr_sentinel(tdir,wroot):
  cur=tdir
  while inside(cur,wroot):
    dg=os.path.join(cur,".git")
    if os.path.islink(dg): return True
    if os.path.isfile(dg) and (raw:=rd_reg(dg)) and (m:=re.search(r"^gitdir:\\s*(.+)$",raw,re.M)):
      rg=m.group(1).strip(); jg=rg if os.path.isabs(rg) else os.path.join(cur,rg)
      if os.path.lexists(os.path.join(jg,"vela-untrusted-pr")) or os.path.lexists(os.path.join(realp(jg),"vela-untrusted-pr")): return True
    par=os.path.dirname(cur)
    if par==cur: break
    cur=par
  return False
def add_canon(mp,p):
  if isinstance(p,str) and p.strip() and (os.path.isabs(p) or p.startswith("~")) and p not in mp: mp[p]=realp(p)
def run(spec):
  op,home=spec.get("op"),os.path.expanduser("~")
  if op=="write":
    fp,txt,eh=spec.get("filePath") or "",spec.get("text"),spec.get("expectedHash")
    if not fp or not isinstance(txt,str): return {"ok":False,"reason":"invalid_write"}
    par=os.path.dirname(fp)
    if os.path.islink(fp) or (par and os.path.islink(par)) or (os.path.lexists(fp) and not os.path.isfile(fp)): return {"ok":False,"reason":"unsafe_target"}
    if eh is not None and sha(rd_reg(fp))!=eh: return {"ok":False,"reason":"concurrent_modification"}
    os.makedirs(par,exist_ok=True); atomic_write_0600(fp,txt.encode("utf-8")); return {"ok":True}
  raw_t,raw_p,eng=spec.get("target") or "",spec.get("parent") or "",spec.get("engine") or ""
  wt_root=os.path.join(home,".vela","herdr-worktrees"); abs_t,target=os.path.abspath(os.path.expanduser(raw_t)),realp(raw_t)
  if op=="revoke":
    if not inside(target,wt_root): return {"ok":False,"reason":"outside_managed_root"}
    want=("claude","codex")
  else:
    if os.path.islink(target) or (os.path.islink(abs_t) and not os.path.exists(target)) or not inside(target,wt_root): return {"ok":False,"reason":"outside_managed_root"}
    if has_pr_sentinel(target,wt_root): return {"ok":False,"reason":"untrusted_pr_worktree"}
    if op=="prepare-project-worktree" and eng in ("agy","pi","vela"): return {"ok":True,"target":target}
    want=(eng,)
  canon={}
  res={"ok":True,"target":target,"targetCands":list(dict.fromkeys(cands(raw_t)+cands(target))),"canon":canon}
  if raw_p: res["parent"]=realp(raw_p); res["parentCands"]=cands(raw_p)
  if "claude" in want:
    cd=os.environ.get("CLAUDE_CONFIG_DIR"); cf=os.path.join(cd,".claude.json") if cd else os.path.join(home,".claude.json")
    t=rd_reg(cf); res["claude"]={"path":cf,"text":t,"hash":sha(t)}
    if t:
      try:
        for k in (json.loads(t).get("projects") or {}): add_canon(canon,k)
      except Exception: pass
  if "codex" in want:
    tf=os.path.join(os.environ.get("CODEX_HOME") or os.path.join(home,".codex"),"config.toml")
    t=rd_reg(tf); res["codex"]={"path":tf,"text":t,"hash":sha(t)}
    if t:
      for m in TOML_Q_RE.finditer(t):
        raw_s=m.group(2) if m.group(2) is not None else None
        if raw_s is None:
          try: raw_s=json.loads('"'+m.group(1)+'"')
          except Exception: raw_s=m.group(1)
        add_canon(canon,raw_s)
  if "agy" in want:
    t=rd_reg(os.path.join(home,".gemini","antigravity-cli","settings.json")); res["agy"]={"text":t}
    if t:
      try:
        for x in json.loads(t).get("trustedWorkspaces") or []: add_canon(canon,x)
      except Exception: pass
  if "pi" in want:
    t=rd_reg(os.path.join(os.environ.get("PI_CODING_AGENT_DIR") or os.path.join(home,".pi","agent"),"trust.json")); res["pi"]={"text":t}
    if t:
      try:
        for k in (json.loads(t) if isinstance(json.loads(t),dict) else {}): add_canon(canon,k)
      except Exception: pass
  if "vela" in want:
    vd=os.environ.get("VELA_AGENT_DIR") or os.environ.get("VELA_DIR") or os.path.join(home,".vela")
    conn=open_ro_sqlite(os.path.join(vd,"vela.db"))
    if conn is None: res["vela"]={"missing":True}
    else:
      try: res["vela"]={"rows":{realp(r[0]):(r[1]==1) for r in conn.execute("SELECT path,trusted FROM trusted_paths") if isinstance(r[0],str) and r[0].strip()}}
      finally: conn.close()
  return res
`.trim(),
  },
)

const queues = new Map<string, Promise<void>>()
const sha256 = (s: string) =>
  createHash('sha256').update(s, 'utf8').digest('hex')
const deny = (reason: string, error?: string): PrepareManagedTrustResult => ({
  trusted: false,
  mode: 'none',
  extraArgv: [],
  reason,
  ...(error ? { error } : {}),
})
const jsonObj = (raw: string): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(raw)
    return v && typeof v === 'object' && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}
const asObj = (v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null
const runOp = (
  ctx: WorktreeExecContext,
  machine: string,
  req: Record<string, unknown>,
) => {
  const validMachine = assertValidMachineName(machine)
  if (!validMachine) throw new TypeError(`Invalid remote machine: ${machine}`)
  const useStdin = Boolean(ctx.machineExec && !ctx.execOverride)
  return runRemoteOp({
    op: REMOTE_TRUST_OP,
    machine: validMachine,
    req,
    exec: useStdin
      ? ({ on, argv, input, timeout }) =>
          ctx.machineExec!({
            on,
            argv,
            ...(input !== undefined ? { input } : {}),
            timeout: timeout ?? TIMEOUT_SEC,
          })
      : ({ on, argv, timeout }) =>
          execWorktreeCommand(ctx, {
            machine: on,
            cwd: '',
            argv,
            timeoutMs: (timeout ?? TIMEOUT_SEC) * 1000,
          }),
    cacheKey: ctx,
    transport: useStdin ? 'stdin' : 'argv',
    timeoutSec: TIMEOUT_SEC,
  })
}
const writeCfg = async (
  ctx: WorktreeExecContext,
  machine: string,
  filePath: string,
  text: string,
  expectedHash: string | null,
) =>
  (await runOp(ctx, machine, { op: 'write', filePath, text, expectedHash }))
    .ok === true

function hasTrustedAncestor(
  start: string,
  map: Readonly<Record<string, boolean>>,
): boolean {
  for (let cur = start; ; ) {
    if (typeof map[cur] === 'boolean') return map[cur]!
    const next = posix.dirname(cur)
    if (next === cur) return false
    cur = next
  }
}

export async function prepareRemoteManagedDirectoryTrust(
  ctx: WorktreeExecContext,
  input: PrepareManagedTrustInput & { machine: string },
): Promise<PrepareManagedTrustResult> {
  if (
    input.policy.kind !== 'inherit' &&
    input.policy.kind !== 'vela_project_worktree'
  )
    return deny('remote_project_dir_unsupported')
  const direct = input.policy.kind === 'vela_project_worktree'
  const driver = requireHerdrEngineAdapter(input.engine)
  const runPrep = async (): Promise<PrepareManagedTrustResult> => {
    let probe: TrustRes
    try {
      probe = await runOp(ctx, input.machine, {
        op: direct ? 'prepare-project-worktree' : 'prepare',
        engine: input.engine,
        target: input.targetPath,
        ...(input.policy.kind === 'inherit'
          ? { parent: input.policy.parentRepoPath }
          : {}),
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return deny(
        /timed out/i.test(msg) ? 'remote_timeout' : 'remote_probe_failed',
        msg,
      )
    }
    if (!probe.ok || !probe.target)
      return deny(probe.reason ?? 'parent_not_trusted')
    const target = probe.target
    const pCands = new Set(probe.parentCands ?? [])
    const norm = (p: string) => probe.canon?.[p] ?? p
    const okRes = (): PrepareManagedTrustResult => ({
      trusted: true,
      mode: driver.trust.mode,
      extraArgv: driver.trust.buildCliTrustFlags(target),
    })

    if (input.engine === 'claude') {
      const raw = probe.claude?.text ?? null
      if (raw === null) return deny('config_missing')
      const root = jsonObj(raw)
      if (!root) return deny('config_invalid')
      let projs = asObj(root.projects)
      if (!projs) {
        if (!direct) return deny('parent_not_trusted')
        projs = {}
        root.projects = projs
      }
      if (
        !direct &&
        !Object.entries(projs).some(
          ([k, v]) =>
            asObj(v)?.hasTrustDialogAccepted === true &&
            (pCands.has(k) || pCands.has(norm(k))),
        )
      )
        return deny('parent_not_trusted')
      const cur = asObj(projs[target])
      if (cur?.hasTrustDialogAccepted !== true) {
        projs[target] = { ...(cur ?? {}), hasTrustDialogAccepted: true }
        if (
          !(await writeCfg(
            ctx,
            input.machine,
            probe.claude!.path,
            `${JSON.stringify(root, null, 2)}\n`,
            probe.claude!.hash,
          ))
        )
          return deny('remote_write_failed')
      }
      return okRes()
    }
    if (input.engine === 'codex') {
      const raw = probe.codex?.text ?? null
      if (raw === null) {
        if (!direct) return deny('config_missing')
        return (await writeCfg(
          ctx,
          input.machine,
          probe.codex!.path,
          upsertCodexProjectTrustInToml('', target).next,
          null,
        ))
          ? okRes()
          : deny('remote_write_failed')
      }
      if (!direct && !isCodexProjectTrustedInToml(raw, pCands, norm))
        return deny('parent_not_trusted')
      const up = upsertCodexProjectTrustInToml(raw, target)
      if (up.blocked) return deny('config_unparseable_header')
      if (
        up.changed &&
        sha256(up.next) !== probe.codex!.hash &&
        !(await writeCfg(
          ctx,
          input.machine,
          probe.codex!.path,
          up.next,
          probe.codex!.hash,
        ))
      )
        return deny('remote_write_failed')
      return okRes()
    }
    if (direct) return okRes()
    if (input.engine === 'agy') {
      const raw = probe.agy?.text ?? null
      if (raw === null) return deny('config_missing')
      const ws = jsonObj(raw)?.trustedWorkspaces
      return Array.isArray(ws) &&
        ws.some(
          (x) =>
            typeof x === 'string' &&
            x.trim() &&
            (pCands.has(x) || pCands.has(norm(x))),
        )
        ? okRes()
        : deny('parent_not_trusted')
    }
    if (input.engine === 'pi') {
      const raw = probe.pi?.text ?? null
      if (raw === null) return deny('config_missing')
      const m: Record<string, boolean> = {}
      for (const [k, v] of Object.entries(jsonObj(raw) ?? {}))
        if (k.trim() && typeof v === 'boolean') m[norm(k)] = v
      return probe.parent && hasTrustedAncestor(probe.parent, m)
        ? okRes()
        : deny('parent_not_trusted')
    }
    if (input.engine === 'vela') {
      if (probe.vela?.missing || !probe.vela?.rows)
        return deny('config_missing')
      return probe.parent && hasTrustedAncestor(probe.parent, probe.vela.rows)
        ? okRes()
        : deny('parent_not_trusted')
    }
    return deny('unsupported_engine')
  }
  return driver.trust.needsRemoteWriteLock
    ? withAsyncKeyLock(queues, input.machine, runPrep)
    : runPrep()
}

export async function revokeRemoteManagedWorktreeTrust(
  ctx: WorktreeExecContext,
  machine: string,
  worktreePath: string,
): Promise<void> {
  await withAsyncKeyLock(queues, machine, async () => {
    const probe = await runOp(ctx, machine, {
      op: 'revoke',
      target: worktreePath,
    })
    if (!probe.ok) return
    const cands = new Set(probe.targetCands ?? [])
    const norm = (p: string) => probe.canon?.[p] ?? p
    if (probe.claude?.text) {
      const data = jsonObj(probe.claude.text)
      const projs = asObj(data?.projects)
      if (data && projs) {
        let rm = false
        for (const k of Object.keys(projs)) {
          if (cands.has(k) || cands.has(norm(k))) {
            delete projs[k]
            rm = true
          }
        }
        if (rm)
          await writeCfg(
            ctx,
            machine,
            probe.claude.path,
            `${JSON.stringify(data, null, 2)}\n`,
            probe.claude.hash,
          )
      }
    }
    if (probe.codex?.text) {
      try {
        const rm = removeCodexProjectTrustInToml(probe.codex.text, cands, norm)
        if (rm.changed)
          await writeCfg(
            ctx,
            machine,
            probe.codex.path,
            rm.next,
            probe.codex.hash,
          )
      } catch {}
    }
  })
}
