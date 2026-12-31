/**
 * 1-RTT SSH read-only 5-engine past CLI session discovery over `hc` `machineExec`
 * using `runRemoteOp` (preserving Schema v4 & v5 `vela.db` `project_id` compat).
 */

import { posix } from 'node:path'
import type { HerdrExecOptions, HerdrExecResult } from '../../shared/herdr.ts'
import {
  type DiscoveredPastSession,
  isDiscoverableSessionId,
  isPastEngineId,
  normalizePastSessionId,
  oneLinePastTitle,
  PAST_MAX_AGE_MS,
  PAST_PER_WORKSPACE_PER_ENGINE,
  type PastWorkspaceSeed,
} from './archive-store.ts'
import { assertUnderAllowedRoot, toHomeRelative } from './parsers/normalize.ts'
import { isExcludedWorkspacePath } from './past-sessions-scope.ts'
import { defineRemotePythonOp, runRemoteOp } from './remote-probe/runner.ts'

const [DEF_TO, DEF_CD, DEF_MAX_RES] = [8, 60_000, 1024 * 1024]
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars in remote paths
const CTRL_RE = /[\x00-\x1f\x7f]/

const PAST_SESSIONS_OP = defineRemotePythonOp<
  {
    workspaces: string[]
    cutoffMs: number
    limitPerWorkspace: number
    maxResponseBytes: number
  },
  { sessions?: unknown }
>({
  name: 'past_sessions',
  imports:
    'import json,os,re,sqlite3,stat\nfrom datetime import datetime\nfrom urllib.parse import quote,unquote,urlparse',
  libs: ['ro_sqlite', 'zstd', 'pi_skill', 'time'],
  body: `
CTRL_RE,VELA_INT_RE=re.compile(r"[\\x00-\\x1f\\x7f]+"),re.compile(r"(?:^|/)\\.vela/(?:herdr-worktrees|projects)(?:/|$)")
WS_RE,IMG_RE,EP_RE=re.compile(r"[\\s\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]+"),re.compile(r"\\[Image #\\d+\\]"),re.compile(r'"entrypoint"\\s*:\\s*"([^"]*)"')
CUT_TXT_RE,CUT_CWD_RE,CX_DB_RE=re.compile(r'"text"\\s*:\\s*("(?:[^"\\\\]|\\\\[^\\n\\r\\u2028\\u2029])*")'),re.compile(r'"cwd"\\s*:\\s*("(?:[^"\\\\]|\\\\[^\\n\\r\\u2028\\u2029])*")'),re.compile(r"^state_(\\d+)\\.sqlite$")
sstr=lambda v:v.strip() if isinstance(v,str) and v.strip() else None
def np(p): q=os.path.normpath(p); return q.rstrip("/") if len(q)>1 else q
def rp(p):
  try: return np(os.path.realpath(p))
  except OSError: return np(p)
def one_line(s,mx=120):
  if not isinstance(s,str): return ""
  t=WS_RE.sub(" ",CTRL_RE.sub(" ",s)).strip()
  return "" if not t else (t if len(t)<=mx else t[:mx-1].rstrip()+"\\u2026")
def enc_claude(cwd):
  nm=re.sub(r"[^a-zA-Z0-9]","-",cwd)
  if len(nm)<=200: return nm
  h=0
  for ch in cwd: h=((h<<5)-h+ord(ch))&0xFFFFFFFF
  n,digs,out=abs(h-0x100000000 if h>=0x80000000 else h),"0123456789abcdefghijklmnopqrstuvwxyz",[]
  while n: n,r=divmod(n,36); out.append(digs[r])
  return f"{nm[:200]}-{''.join(reversed(out)) or '0'}"
def enc_pi(cwd):
  s=re.sub(r"[/\\\\]+$","",cwd) if len(cwd)>1 else cwd
  return "--"+re.sub(r"[/\\\\:]","-",re.sub(r"^[/\\\\]","",s))+"--"
def read_head(rrel,cpath,mx=65536):
  _,rel,rsn=resolve_safe_transcript_rel(rrel,cpath)
  if rsn!="OK" or not rel: return None,None
  fd,fst,err=open_safe_transcript(rrel,cpath)
  if err!=0 or fd is None: return None,None
  try:
    if rel.lower().endswith(".jsonl.zst"):
      if fst.st_size>16*1024*1024 or not (comp:=read_fd_bounded(fd,16*1024*1024)[0]): return None,None
      raw=decompress_zstd_bytes(comp,32*1024*1024)
      return (None,None) if raw is None else (raw[:mx].decode("utf-8","replace"),f"{rrel}/{rel}")
    buf,pos=bytearray(),0
    while pos<mx and (ch:=os.pread(fd,min(32768,mx-pos),pos)): buf.extend(ch); pos+=len(ch)
    return bytes(buf).decode("utf-8","replace"),f"{rrel}/{rel}"
  except OSError: return None,None
  finally: os.close(fd)
ext_txt=lambda v:v if isinstance(v,str) else ("\\n".join(p["text"] for p in v if isinstance(p,dict) and p.get("type")=="text" and isinstance(p.get("text"),str)) if isinstance(v,list) else "")
def parse_claude_head(txt):
  if (m:=EP_RE.search(txt)) and m.group(1).startswith("sdk-"): return None,None
  ct,sm,ask,rcwd="","","",None
  for ln in txt.split("\\n"):
    if not ln.startswith("{"): continue
    try: r=json.loads(ln)
    except Exception:
      if rcwd is None and (cm:=CUT_CWD_RE.search(ln)):
        try: rcwd=sstr(json.loads(cm.group(1)))
        except Exception: pass
      if not ask and '"type":"user"' in ln and '"isMeta":true' not in ln and '"tool_result"' not in ln and (cm:=CUT_TXT_RE.search(ln)):
        try:
          dc=json.loads(cm.group(1)); cl=IMG_RE.sub("",dc).strip() if isinstance(dc,str) else ""
          if cl and not cl.startswith("<"): ask=cl
        except Exception: pass
      continue
    if not isinstance(r,dict): continue
    if rcwd is None: rcwd=sstr(r.get("cwd"))
    rt=r.get("type")
    if rt=="custom-title" and (v:=sstr(r.get("customTitle"))): ct=v
    elif rt=="summary" and not sm and (v:=sstr(r.get("summary"))): sm=v
    elif not ask and rt=="user" and not r.get("isMeta") and not r.get("isSidechain"):
      msg=r.get("message"); cnt=msg.get("content") if isinstance(msg,dict) else None
      ut,skip=(cnt,False) if isinstance(cnt,str) else ("",False)
      if isinstance(cnt,list):
        for pt in cnt:
          if not isinstance(pt,dict): continue
          if pt.get("type")=="tool_result": skip=True; break
          if pt.get("type")=="text" and isinstance(pt.get("text"),str): ut+=pt["text"]+" "
      if not skip and (cl:=IMG_RE.sub("",ut).strip()) and not cl.startswith("<"): ask=cl
  return (one_line(ct or sm or ask) or None,rcwd) if ask else (None,None)
def parse_pi_head(txt):
  hu,sn,fu,fs,rcwd=False,"","","",None
  for ln in txt.split("\\n"):
    if not (s:=ln.strip()).startswith("{"): continue
    try: r=json.loads(s)
    except Exception: continue
    if not isinstance(r,dict): continue
    if (cw:=sstr(r.get("cwd"))) and (r.get("type")=="session" or rcwd is None): rcwd=cw
    if r.get("type")=="session_info" and (v:=sstr(r.get("name"))): sn=v
    elif r.get("type")=="message" and isinstance(m:=r.get("message"),dict) and m.get("role")=="user" and (rt:=ext_txt(m.get("content"))).strip():
      hu=True
      if not fu:
        pr,fb=clean_pi_user_prompt(rt)
        if pr: fu=pr
        elif not fs and fb: fs=fb
  return (one_line(sn or fu or fs) or None,rcwd) if hu else (None,None)
def run(spec):
  cut,lim,max_r=int(spec.get("cutoffMs",0) or 0),max(1,min(100,int(spec.get("limitPerWorkspace",20) or 20))),max(65536,min(4*1024*1024,int(spec.get("maxResponseBytes",1048576) or 1048576)))
  home=os.path.realpath(os.path.expanduser("~"))
  excl=("/tmp","/private/tmp","/var/folders","/private/var/folders",os.path.join(home,".vela","herdr-worktrees"),os.path.join(home,".vela","projects"))
  is_excl=lambda p:not isinstance(p,str) or not p.startswith("/") or bool(CTRL_RE.search(p)) or any(not c or c=="/" or VELA_INT_RE.search(c) or any(c==pr.rstrip("/") or c.startswith(pr.rstrip("/")+"/") for pr in excl) for c in {np(p),rp(p)})
  bkts,by_p,by_c=[],{},{}
  for w in spec.get("workspaces",[]):
    if is_excl(w): continue
    rw,cn=np(w),rp(w); b=by_c.get(cn)
    if not b: b={"cwd":rw,"variants":[]}; by_c[cn]=b; bkts.append(b)
    for v in (rw,cn):
      if v not in b["variants"]: b["variants"].append(v)
      by_p.setdefault(v,b)
  if not bkts: return {"sessions":[]}
  out=[]
  def scan_dir(eng,rrel,segs,enc_fn,sid_fn,parse_fn):
    if not is_safe_chain(home,segs): return
    root=os.path.join(home,*segs)
    for b in bkts:
      cands=[]
      for enc in {enc_fn(v) for v in b["variants"]}:
        if not is_safe_dir(pd:=os.path.join(root,enc)): continue
        for ent in safe_listdir(pd):
          if not ent.endswith(".jsonl") or not (sid:=sid_fn(ent[:-6])): continue
          st=safe_lstat(fp:=os.path.join(pd,ent))
          if st and not stat.S_ISLNK(st.st_mode) and stat.S_ISREG(st.st_mode) and int(st.st_mtime*1000)>=cut: cands.append((int(st.st_mtime*1000),sid,fp))
      cands.sort(key=lambda x:x[0],reverse=True); seen,cnt=set(),0
      for mt,sid,fp in cands:
        if cnt>=lim or sid.startswith("-") or sid.lower() in seen: continue
        hd,rel=read_head(rrel,fp)
        if hd is None or not rel: continue
        ttl,rcwd=parse_fn(hd)
        if not ttl or (isinstance(rcwd,str) and rcwd.strip() and not {np(rcwd.strip()),rp(rcwd.strip())}.intersection(b["variants"])): continue
        seen.add(sid.lower()); cnt+=1; out.append({"engine":eng,"sessionId":sid,"title":ttl,"cwd":b["cwd"],"transcriptPath":rel,"updatedAtMs":mt})
  scan_dir("claude",".claude/projects",[".claude","projects"],enc_claude,lambda s:s,parse_claude_head)
  scan_dir("pi",".pi/agent/sessions",[".pi","agent","sessions"],enc_pi,lambda s:s.rsplit("_",1)[-1] if "_" in s else s,parse_pi_head)
  if is_safe_chain(home,[".codex"]):
    cd=os.path.join(home,".codex"); dbs=[(int(m.group(1)),os.path.join(cd,e)) for e in safe_listdir(cd) if (m:=CX_DB_RE.match(e))]
    if dbs:
      def q_codex(conn):
        cols={r[1] for r in conn.execute("PRAGMA table_info(threads)").fetchall()}
        if not {"id","cwd"}.issubset(cols): return
        col=lambda c:c if c in cols else "NULL"
        upd="CASE WHEN updated_at_ms IS NOT NULL AND updated_at_ms > 0 THEN updated_at_ms ELSE updated_at * 1000 END" if "updated_at_ms" in cols else "updated_at * 1000"
        fs=list(by_p.keys())
        wh=(["archived = 0"] if "archived" in cols else [])+(["(thread_source IS NULL OR thread_source NOT IN ('subagent','guardian_review','memory_consolidation'))"] if "thread_source" in cols else [])+(["(source IS NULL OR (source NOT LIKE '{%' AND source NOT IN ('exec','mcp')))"] if "source" in cols else [])+[f"cwd IN ({','.join('?' for _ in fs)})",f"{upd} >= ?"]
        seen,cnts=set(),{}
        for row in conn.execute(f"SELECT id,cwd,{col('name')},{col('title')},{col('first_user_message')},{col('rollout_path')},{upd} AS u FROM threads WHERE {' AND '.join(wh)} ORDER BY u DESC",fs+[cut]).fetchall():
          sid,rcwd=row[0] if isinstance(row[0],str) else "",row[1] if isinstance(row[1],str) else ""
          if not sid or sid.startswith("-") or sid.lower() in seen: continue
          b=by_p.get(np(rcwd)) or by_p.get(rp(rcwd))
          if not b or cnts.get(b["cwd"],0)>=lim: continue
          ttl,ums=one_line(next((x for x in (row[2],row[3],row[4]) if isinstance(x,str) and x.strip()),"")),int(row[6] or 0)
          if not ttl or ums<cut: continue
          rel=None
          if (rp0:=sstr(row[5])):
            _,rel=validate_safe_file_under(".codex/sessions",rp0)
            if rel is None and rp0.endswith(".jsonl"): _,rel=validate_safe_file_under(".codex/sessions",rp0+".zst")
          seen.add(sid.lower()); cnts[b["cwd"]]=cnts.get(b["cwd"],0)+1; out.append({"engine":"codex","sessionId":sid,"title":ttl,"cwd":b["cwd"],"transcriptPath":rel,"updatedAtMs":ums})
      run_ro_sqlite(max(dbs)[1],home,q_codex)
  if is_safe_chain(home,[".gemini","antigravity-cli"]):
    def q_agy(conn):
      cols={r[1] for r in conn.execute("PRAGMA table_info(conversation_summaries)").fetchall()}
      if not {"conversation_id","workspace_uris","last_modified_time"}.issubset(cols): return
      upd="CAST((julianday(last_modified_time) - 2440587.5) * 86400000 AS INTEGER)"
      wh=["parent_conversation_id = ''","nesting_depth = 0","step_count > 0",f"{upd} >= ?"]+(["(non_top_level IS NULL OR non_top_level = 0)"] if "non_top_level" in cols else [])
      seen,cnts=set(),{}
      for row in conn.execute(f"SELECT conversation_id,title,preview,workspace_uris,{upd} AS u FROM conversation_summaries WHERE {' AND '.join(wh)} ORDER BY u DESC",[cut]).fetchall():
        cid=row[0] if isinstance(row[0],str) else ""
        if not cid or cid.startswith("-") or cid.lower() in seen: continue
        b=None
        try:
          for u in (json.loads(row[3]) if isinstance(row[3],str) else []):
            if isinstance(u,str) and u.startswith("file://") and (p:=unquote(urlparse(u).path)) and (b:=by_p.get(np(p)) or by_p.get(rp(p))): break
        except Exception: pass
        if not b or cnts.get(b["cwd"],0)>=lim: continue
        ttl,ums=one_line(next((x for x in (row[1],row[2]) if isinstance(x,str) and x.strip()),"")),int(row[4] or 0)
        if not ttl or ums<cut: continue
        _,rel=validate_safe_file_under(".gemini/antigravity-cli/brain",f".gemini/antigravity-cli/brain/{cid}/.system_generated/logs/transcript.jsonl")
        seen.add(cid.lower()); cnts[b["cwd"]]=cnts.get(b["cwd"],0)+1; out.append({"engine":"agy","sessionId":cid,"title":ttl,"cwd":b["cwd"],"transcriptPath":rel,"updatedAtMs":ums})
    run_ro_sqlite(os.path.join(home,".gemini","antigravity-cli","conversation_summaries.db"),home,q_agy)
  if is_safe_chain(home,[".vela"]):
    def q_vela(conn):
      cols={r[1] for r in conn.execute("PRAGMA table_info(sessions)").fetchall()}
      if not {"id","updated_at"}.issubset(cols): return
      tabs={r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
      leg={k[23:] for (k,) in (conn.execute("SELECT key FROM kv_meta WHERE key >= 'legacy_session_channel:' AND key < 'legacy_session_channel;'").fetchall() if "kv_meta" in tabs else []) if isinstance(k,str)}
      wh=["driver = 'vela'","kind IN ('chat', 'work')","archived = 0","(location_json IS NULL OR json_extract(location_json, '$.environment') = 'local')"]+(["project_id IS NULL"] if "project_id" in cols else [])+(["parent_session_id IS NULL"] if "parent_session_id" in cols else [])+(["NOT EXISTS (SELECT 1 FROM channel_bindings cb WHERE cb.session_id = sessions.id)"] if "channel_bindings" in tabs else [])
      hm,seen,cnts="vela_messages" in tabs,set(),{}
      for row in conn.execute(f"SELECT id,name,location_json,leaf_message_id,updated_at FROM sessions WHERE {' AND '.join(wh)} ORDER BY updated_at DESC").fetchall():
        sid=row[0] if isinstance(row[0],str) else ""
        if not sid or sid.startswith("-") or sid in seen or sid in leg: continue
        ums=parse_iso_ms(row[4])
        if ums is None or ums<cut: continue
        rcwd=None
        if isinstance(row[2],str) and row[2].strip():
          try:
            if isinstance(loc:=json.loads(row[2]),dict): rcwd=sstr(loc.get("cwd"))
          except Exception: pass
        b=(by_p.get(np(rcwd)) or by_p.get(rp(rcwd))) if rcwd else None
        if not b or cnts.get(b["cwd"],0)>=lim: continue
        rt=sstr(row[1]) or ""
        if not rt and hm and isinstance(row[3],str) and row[3]:
          mr=conn.execute("WITH RECURSIVE branch(id) AS (SELECT leaf_message_id FROM sessions WHERE id = ? AND leaf_message_id IS NOT NULL UNION SELECT m.parent_id FROM vela_messages m JOIN branch b ON m.id = b.id WHERE m.session_id = ? AND m.parent_id IS NOT NULL) SELECT m.content_json FROM branch JOIN vela_messages m ON m.session_id = ? AND m.id = branch.id WHERE m.kind = 'message' AND m.role = 'user' ORDER BY m.seq ASC LIMIT 1",(sid,sid,sid)).fetchone()
          if mr and isinstance(mr[0],str):
            try: cj=json.loads(mr[0]); rt=ext_txt(cj["content"] if isinstance(cj,dict) and "content" in cj else cj).strip()
            except Exception: pass
        if not (ttl:=one_line(rt)): continue
        seen.add(sid); cnts[b["cwd"]]=cnts.get(b["cwd"],0)+1; out.append({"engine":"vela","sessionId":sid,"title":ttl,"cwd":b["cwd"],"transcriptPath":None,"updatedAtMs":ums})
    run_ro_sqlite(os.path.join(home,".vela","vela.db"),home,q_vela)
  out.sort(key=lambda x:x["updatedAtMs"],reverse=True)
  bounded,used=[],20
  for it in out:
    el=len(json.dumps(it,ensure_ascii=False,separators=(",",":")).encode("utf-8"))
    if used+el+1>max_r: break
    used+=el+1; bounded.append(it)
  return {"sessions":bounded}
`.trim(),
})

type HostCache = {
  lastAttemptMs: number
  workspaceSig: string
  sessions: DiscoveredPastSession[]
  failed: boolean
}
type ProbeOutcome = { sessions: DiscoveredPastSession[]; failed: boolean }
type RemotePastExecFn = (opts: HerdrExecOptions) => Promise<
  Pick<HerdrExecResult, 'stdout' | 'stderr' | 'code'> & {
    timed_out?: boolean
    truncated?: boolean
  }
>
export type RemotePastSessionsScannerOptions = {
  machineExec: RemotePastExecFn
  homeDir: string
  cooldownMs?: number
  timeoutSec?: number
  maxResponseBytes?: number
  maxAgeMs?: number
  limitPerWorkspace?: number
  now?: () => number
}

function safeRemotePath(
  engine: 'claude' | 'codex' | 'agy' | 'pi',
  raw: unknown,
  homeDir: string,
): string | undefined {
  const t = typeof raw === 'string' ? raw.trim() : ''
  if (
    !t ||
    t.startsWith('/') ||
    t.startsWith('~') ||
    t.includes('\\') ||
    CTRL_RE.test(t)
  )
    return undefined
  try {
    return toHomeRelative(
      assertUnderAllowedRoot(engine, t, homeDir, { verifyLocal: false }),
      homeDir,
    )
  } catch {
    return undefined
  }
}

export class RemotePastSessionsScanner {
  private readonly cache = new Map<string, HostCache>()
  private readonly inFlight = new Map<
    string,
    { promise: Promise<ProbeOutcome>; sig: string; force: boolean }
  >()
  constructor(private readonly opts: RemotePastSessionsScannerOptions) {}

  async discoverAll(
    remoteByMachine: ReadonlyMap<string, readonly PastWorkspaceSeed[]>,
    connected: ReadonlySet<string>,
    options?: { force?: boolean; isDisposed?: () => boolean },
  ): Promise<{ sessions: DiscoveredPastSession[]; hadErrors: boolean }> {
    if (options?.isDisposed?.()) return { sessions: [], hadErrors: false }
    const targets = [...remoteByMachine.entries()].filter(
      ([m, ws]) => connected.has(m) && ws.length > 0,
    )
    if (!targets.length) return { sessions: [], hadErrors: false }
    const settled = await Promise.allSettled(
      targets.map(([m, ws]) => this.discoverHost(m, ws, options)),
    )
    if (options?.isDisposed?.()) return { sessions: [], hadErrors: false }
    const merged: DiscoveredPastSession[] = []
    let hadErrors = false
    for (const o of settled) {
      if (o.status === 'fulfilled') {
        merged.push(...o.value.sessions)
        if (o.value.failed) hadErrors = true
      } else hadErrors = true
    }
    return {
      sessions: merged.sort((a, b) => b.updatedAtMs - a.updatedAtMs),
      hadErrors,
    }
  }

  private async discoverHost(
    machine: string,
    workspaces: readonly PastWorkspaceSeed[],
    options?: { force?: boolean; isDisposed?: () => boolean },
  ): Promise<ProbeOutcome> {
    const sig = workspaces
      .map((w) => `${w.cwd}:${w.spaceId ?? ''}`)
      .sort()
      .join('|')
    const force = options?.force === true
    const nowFn = this.opts.now ?? Date.now
    const cd = Math.max(0, this.opts.cooldownMs ?? DEF_CD)
    for (;;) {
      if (options?.isDisposed?.()) return { sessions: [], failed: false }
      const ts = nowFn()
      const c = this.cache.get(machine)
      if (
        !force &&
        c &&
        ts - c.lastAttemptMs < cd &&
        (c.workspaceSig === sig || c.failed)
      )
        return { sessions: c.sessions, failed: c.failed }
      const ex = this.inFlight.get(machine)
      if (ex) {
        if (ex.sig === sig && (!force || ex.force)) return ex.promise
        await ex.promise.catch(() => {})
        continue
      }
      const entry = {
        promise: this.runProbe(machine, workspaces, sig, ts, options).finally(
          () => {
            if (this.inFlight.get(machine) === entry)
              this.inFlight.delete(machine)
          },
        ),
        sig,
        force,
      }
      this.inFlight.set(machine, entry)
      return await entry.promise
    }
  }

  private async runProbe(
    machine: string,
    workspaces: readonly PastWorkspaceSeed[],
    workspaceSig: string,
    ts: number,
    options?: { isDisposed?: () => boolean },
  ): Promise<ProbeOutcome> {
    const nowFn = this.opts.now ?? Date.now
    const maxRes = Math.max(65_536, this.opts.maxResponseBytes ?? DEF_MAX_RES)
    const lim = Math.max(
      1,
      this.opts.limitPerWorkspace ?? PAST_PER_WORKSPACE_PER_ENGINE,
    )
    const prev = this.cache.get(machine)?.sessions ?? []
    const fallback = (): ProbeOutcome => {
      if (!options?.isDisposed?.()) {
        this.cache.set(machine, {
          lastAttemptMs: nowFn(),
          workspaceSig,
          sessions: prev,
          failed: true,
        })
      }
      return { sessions: prev, failed: true }
    }
    const wsByCwd = new Map<string, PastWorkspaceSeed>()
    const cwds: string[] = []
    for (const ws of workspaces) {
      const n = posix.normalize(ws.cwd.trim()).replace(/\/+$/, '')
      if (
        !n ||
        n === '/' ||
        wsByCwd.has(n) ||
        isExcludedWorkspacePath(n, {
          isLocal: false,
          homeDir: this.opts.homeDir,
        })
      )
        continue
      wsByCwd.set(n, ws)
      cwds.push(n)
    }
    if (!cwds.length) return { sessions: [], failed: false }
    const cutoffMs = ts - (this.opts.maxAgeMs ?? PAST_MAX_AGE_MS)
    let parsed: { sessions?: unknown }
    try {
      parsed = await runRemoteOp({
        op: PAST_SESSIONS_OP,
        machine,
        req: {
          workspaces: cwds,
          cutoffMs,
          limitPerWorkspace: lim,
          maxResponseBytes: maxRes,
        },
        exec: this.opts.machineExec,
        timeoutSec: Math.max(1, this.opts.timeoutSec ?? DEF_TO),
        maxResponseBytes: maxRes + 4096,
        now: nowFn,
      })
    } catch {
      return fallback()
    }
    if (options?.isDisposed?.()) return { sessions: [], failed: false }
    if (!Array.isArray(parsed?.sessions)) return fallback()
    const out: DiscoveredPastSession[] = []
    const seen = new Set<string>()
    const cnts = new Map<string, number>()
    for (const raw of parsed.sessions) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const r = raw as Record<string, unknown>
      const eng = typeof r.engine === 'string' ? r.engine : ''
      const sid = typeof r.sessionId === 'string' ? r.sessionId : ''
      if (!isPastEngineId(eng) || !isDiscoverableSessionId(eng, sid)) continue
      const nc =
        typeof r.cwd === 'string'
          ? posix.normalize(r.cwd.trim()).replace(/\/+$/, '')
          : ''
      const seed = wsByCwd.get(nc)
      const ms =
        typeof r.updatedAtMs === 'number' && Number.isFinite(r.updatedAtMs)
          ? Math.round(r.updatedAtMs)
          : 0
      const title = typeof r.title === 'string' ? oneLinePastTitle(r.title) : ''
      const dk = `${eng}\0${normalizePastSessionId(eng, sid)}`
      const bk = `${nc}\0${eng}`
      const used = cnts.get(bk) ?? 0
      if (!seed || ms < cutoffMs || !title || seen.has(dk) || used >= lim)
        continue
      const tp =
        eng === 'vela'
          ? undefined
          : safeRemotePath(eng, r.transcriptPath, this.opts.homeDir)
      seen.add(dk)
      cnts.set(bk, used + 1)
      out.push({
        engine: eng,
        machine,
        sessionId: sid,
        title,
        cwd: seed.cwd,
        spaceId: seed.spaceId,
        spaceName: seed.spaceName,
        ...(tp ? { transcriptPath: tp } : {}),
        updatedAtMs: ms,
      })
    }
    out.sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    this.cache.set(machine, {
      lastAttemptMs: nowFn(),
      workspaceSig,
      sessions: out,
      failed: false,
    })
    return { sessions: out, failed: false }
  }

  clear(): void {
    this.cache.clear()
    this.inFlight.clear()
  }
}
