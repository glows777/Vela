/**
 * 1-RTT SSH incremental usage scanner over `hc exec --on <host>` using
 * `runRemoteOp` (content-hashed lazy-cached micro-runner + shared safe_fs,
 * ro_sqlite, zstd, and time primitives).
 */

import type {
  UsageRemoteHostMeta,
  UsageTrackedEngine,
} from '../../shared/usage.ts'
import { isPythonUnavailable } from '../herdr/remote-probe/exec.ts'
import {
  defineRemotePythonOp,
  RemoteOpError,
  runRemoteOp,
} from '../herdr/remote-probe/runner.ts'
import type { UsageStore } from './store.ts'
import type {
  FileWatermark,
  NormalizedUsageEvent,
  ProjectSlugResolver,
  RemoteMachineExec,
} from './types.ts'

const [DEF_TO, DEF_BUD, DEF_CD, DEF_DELTA, DEF_EV] = [
  15,
  3,
  60_000,
  4 * 1024 * 1024,
  2_000,
]
const OFFLINE_RE =
  /offline|disconnected|unreachable|connection\s+refused|\bssh\b|not\s+connected/i
const TIMEOUT_RE = /timed?\s*out/i

type RemoteUsagePayload = {
  events?: Array<Record<string, unknown>>
  watermarks?: Array<Record<string, unknown>>
  resetFiles?: Array<{ engine?: string; filePath?: string }>
  purgeCodexFallback?: Array<{ filePath?: string }>
  velaMeta?: { ino?: number; lastRowid?: number; reset?: boolean } | null
  velaError?: string | null
  zstdError?: string | null
  hasMore?: boolean
}

const USAGE_SYNC_OP = defineRemotePythonOp<
  {
    watermarks: Record<string, unknown>
    velaLastRowid: number
    velaIno: number
    maxFileDeltaBytes: number
    maxEvents: number
    timeBudgetSec: number
  },
  RemoteUsagePayload
>({
  name: 'usage_sync',
  imports:
    'import json,os,re,sqlite3,stat,time\nfrom datetime import datetime\nfrom urllib.parse import quote',
  libs: ['ro_sqlite', 'zstd', 'time'],
  body: `
is_tr=lambda n:n.endswith(".jsonl") or n.endswith(".jsonl.zst")
is_reg=lambda s:bool(s and not stat.S_ISLNK(s.st_mode) and stat.S_ISREG(s.st_mode))
sstr=lambda v:v.strip() if isinstance(v,str) and v.strip() else None
mk_ev=lambda eid,eng,sk,sid,fp,cwd,mod,ts,i,o,cr,cw,re_,co:{"id":eid,"engine":eng,"sourceKind":sk,"sessionId":sid,"filePath":fp,"cwd":cwd,"model":mod,"tsMs":ts,"inputTokens":i,"outputTokens":o,"cacheReadTokens":cr,"cacheWriteTokens":cw,"reasoningTokens":re_,"costUsdRaw":co}
def run(spec):
  pwms,v_lrid,v_pino=spec.get("watermarks",{}),int(spec.get("velaLastRowid",0) or 0),int(spec.get("velaIno",0) or 0)
  max_d,max_ev,deadline=max(65536,int(spec.get("maxFileDeltaBytes",4194304))),max(1,int(spec.get("maxEvents",2000))),time.monotonic()+max(0.2,float(spec.get("timeBudgetSec",3.0) or 3.0))
  home=os.path.realpath(os.path.expanduser("~"))
  events,out_wms,resets,purge_cx,has_more=[],[],[],[],False
  def discover():
    found=[]
    def walk_rec(root,eng,d=0):
      if d>6 or not is_safe_dir(root): return
      for nm in sorted(safe_listdir(root)):
        fp=os.path.join(root,nm); st=safe_lstat(fp)
        if not st or stat.S_ISLNK(st.st_mode): continue
        if stat.S_ISDIR(st.st_mode): walk_rec(fp,eng,d+1)
        elif stat.S_ISREG(st.st_mode) and is_tr(nm): found.append((eng,fp,st))
    def scan_two(segs,eng,sub_name=None):
      if not is_safe_chain(home,segs): return
      rt=os.path.join(home,*segs)
      for pd in sorted(safe_listdir(rt)):
        pf=os.path.join(rt,pd)
        if not is_safe_dir(pf): continue
        for ent in sorted(safe_listdir(pf)):
          ef=os.path.join(pf,ent); est=safe_lstat(ef)
          if not est or stat.S_ISLNK(est.st_mode): continue
          if stat.S_ISREG(est.st_mode) and is_tr(ent): found.append((eng,ef,est))
          elif sub_name and stat.S_ISDIR(est.st_mode):
            sd=os.path.join(ef,sub_name)
            if is_safe_dir(sd):
              for se in sorted(safe_listdir(sd)):
                if is_tr(se) and is_reg(sst:=safe_lstat(sf:=os.path.join(sd,se))): found.append((eng,sf,sst))
    scan_two([".claude","projects"],"claude","subagents")
    if is_safe_chain(home,[".codex"]):
      for sub in ("sessions","archived_sessions"): walk_rec(os.path.join(home,".codex",sub),"codex")
    if is_safe_chain(home,[".gemini","antigravity-cli","brain"]):
      br=os.path.join(home,".gemini","antigravity-cli","brain")
      for cid in sorted(safe_listdir(br)):
        cf=os.path.join(br,cid)
        if is_safe_chain(cf,[".system_generated","logs"]) and is_reg(tst:=safe_lstat(tp:=os.path.join(cf,".system_generated","logs","transcript.jsonl"))): found.append(("agy",tp,tst))
    scan_two([".pi","agent","sessions"],"pi")
    found.sort(key=lambda x:(-x[2].st_mtime,x[1])); return found
  def rd_delta(fp,est,off,sz):
    if not is_under_root(fp,home): raise OSError("transcript path outside home")
    fd=os.open(fp,os.O_RDONLY|getattr(os,"O_NOFOLLOW",0)|getattr(os,"O_NONBLOCK",0))
    try:
      fst=os.fstat(fd)
      if not stat.S_ISREG(fst.st_mode) or fst.st_dev!=est.st_dev or fst.st_ino!=est.st_ino: raise OSError("transcript identity changed")
      if fp.lower().endswith(".jsonl.zst"):
        if fst.st_nlink!=1: raise OSError("zstd transcript hardlink rejected")
        return read_zstd_delta_lines(fd,off,max_d)
      co=off
      while co<sz:
        end,buf,pos=min(sz,co+max_d),bytearray(),co
        while pos<end:
          ch=os.pread(fd,min(262144,end-pos),pos)
          if not ch: break
          buf.extend(ch); pos+=len(ch)
        lnl=buf.rfind(b"\\n")
        if lnl>=0:
          lwe,cur,lim=[],0,lnl+1
          while cur<lim:
            nl=buf.find(b"\\n",cur,lim)
            if nl<0: break
            lwe.append((bytes(buf[cur:(nl-1 if nl>cur and buf[nl-1]==13 else nl)]).decode("utf-8","replace"),co+nl+1)); cur=nl+1
          return lwe,co+lim,end<sz
        if end>=sz: return [],co,False
        sp,fnl=pos,-1
        while sp<sz:
          ch=os.pread(fd,min(262144,sz-sp),sp)
          if not ch: break
          ni=ch.find(b"\\n")
          if ni>=0: fnl=sp+ni; break
          sp+=len(ch)
        if fnl<0: return [],co,False
        co=fnl+1
      return [],co,False
    finally: os.close(fd)
  touched,zerr=0,None
  for eng,fp,st in discover():
    if not is_reg(st): continue
    rel=os.path.relpath(fp,home); prev=pwms.get(f"{eng}:{rel}"); mms=st.st_mtime*1000.0
    if prev and prev.get("ino")==st.st_ino and prev.get("mtime_ms")==mms and prev.get("size")==st.st_size: continue
    bud=max_ev-len(events)
    if bud<=0 or (touched>0 and time.monotonic()>=deadline): has_more=True; break
    iz=fp.lower().endswith(".jsonl.zst"); psz=prev.get("size") if prev else None
    rst=bool(prev and (st.st_ino!=prev.get("ino") or (iz and (prev.get("mtime_ms")!=mms or (psz is not None and psz>=0 and psz!=st.st_size))) or (not iz and st.st_size<prev.get("offset",0))))
    soff=0 if rst else int(prev.get("offset",0) if prev else 0)
    carry={"lastModel":None if rst else (prev.get("last_model") if prev else None),"cwd":None,"sessionId":None,"codexTotals":None}
    if not rst and prev and prev.get("last_total_json"):
      try:
        pc=json.loads(prev["last_total_json"])
        if isinstance(pc,dict): carry.update({k:pc.get(k) for k in ("cwd","sessionId","codexTotals")})
      except Exception: pass
    try: lwe,fno,fmore=rd_delta(fp,st,soff,st.st_size)
    except OSError as exc:
      if iz and zerr is None: zerr=f"{rel}: {exc}"
      continue
    touched+=1
    if rst: resets.append({"engine":eng,"filePath":rel})
    recs=[]
    for idx,(ln,eo) in enumerate(lwe):
      s=ln.strip()
      if not s or s[0]!="{": recs.append((idx,None,eo)); continue
      try: r=json.loads(s); recs.append((idx,r if isinstance(r,dict) else None,eo))
      except Exception: recs.append((idx,None,eo))
    stem=os.path.basename(fp)
    stem=stem[:-10] if stem.endswith(".jsonl.zst") else (stem[:-6] if stem.endswith(".jsonl") else stem)
    coff,bhit,fevs=soff,False,[]
    if eng=="claude":
      ded={}
      for idx,r,eo in recs:
        if r is None: coff=eo; continue
        ncwd,nsid=sstr(r.get("cwd")) or carry["cwd"],sstr(r.get("sessionId")) or carry["sessionId"]
        msg=r.get("message") if r.get("type")=="assistant" else None
        if not isinstance(msg,dict) or not isinstance(msg.get("usage"),dict): carry["cwd"],carry["sessionId"]=ncwd,nsid; coff=eo; continue
        u=msg["usage"]; mod=sstr(msg.get("model")) or carry["lastModel"] or "unknown"; sid=nsid or stem
        eid=f"claude:{sid}:{msg.get('id') or r.get('uuid') or f'off-{soff}-{idx}'}"
        inp,ot,cr,cw=non_neg_int(u.get("input_tokens")),non_neg_int(u.get("output_tokens")),non_neg_int(u.get("cache_read_input_tokens")),non_neg_int(u.get("cache_creation_input_tokens"))
        det=u.get("output_tokens_details"); reas=non_neg_int(det.get("thinking_tokens") if isinstance(det,dict) else 0)
        rc=r.get("costUSD"); cost=float(rc) if isinstance(rc,(int,float)) and not isinstance(rc,bool) and rc>0 else None
        if inp+ot+cr+cw<=0 and cost is None:
          carry["cwd"],carry["sessionId"]=ncwd,nsid
          if mod!="unknown": carry["lastModel"]=mod
          coff=eo; continue
        if eid not in ded and len(ded)>=bud: bhit=True; break
        carry["cwd"],carry["sessionId"]=ncwd,nsid
        if mod!="unknown": carry["lastModel"]=mod
        cand=mk_ev(eid,"claude","subagent" if r.get("isSidechain") is True else "main",sid,rel,carry["cwd"],mod,parse_ts_ms(r.get("timestamp"),mms),inp,ot,cr,cw,reas,cost)
        old=ded.get(eid)
        if not old or cand["outputTokens"]>old["outputTokens"] or (cand["outputTokens"]==old["outputTokens"] and (inp+ot+cr+cw)>=(old["inputTokens"]+old["outputTokens"]+old["cacheReadTokens"]+old["cacheWriteTokens"])): ded[eid]=cand
        coff=eo
      fevs=list(ded.values())
    elif eng=="codex":
      ct=dict(carry["codexTotals"] or {"hasTokenUsageRecord":False,"emittedTokenCount":False,"inputTokens":0,"cachedInputTokens":0,"cacheWriteTokens":0,"outputTokens":0,"reasoningTokens":0})
      ct.setdefault("emittedTokenCount",False)
      if not ct.get("hasTokenUsageRecord") and any(r is not None and r.get("type")=="token_usage_record" for _,r,_ in recs):
        ct["hasTokenUsageRecord"]=True
        if ct.get("emittedTokenCount"): purge_cx.append({"filePath":rel}); ct["emittedTokenCount"]=False
      for idx,r,eo in recs:
        p=r.get("payload") if isinstance(r,dict) else None
        if not isinstance(p,dict): coff=eo; continue
        rt=r.get("type")
        if rt=="session_meta": carry["sessionId"],carry["cwd"]=sstr(p.get("id")) or carry["sessionId"],sstr(p.get("cwd")) or carry["cwd"]
        elif rt=="turn_context": carry["lastModel"],carry["cwd"]=sstr(p.get("model")) or carry["lastModel"],sstr(p.get("cwd")) or carry["cwd"]
        elif rt=="token_usage_record" and isinstance(u:=p.get("usage"),dict):
          mod=sstr(p.get("model")) or carry["lastModel"] or "unknown"; sid=p.get("session_id") or p.get("thread_id") or carry["sessionId"] or stem
          rid=p.get("response_id") or f"{sid}:ord-{r.get('ordinal',f'{soff}-{idx}')}"
          cached=non_neg_int(u.get("cached_input_tokens")); inp=max(0,non_neg_int(u.get("input_tokens"))-cached)
          ot,cw,reas=non_neg_int(u.get("output_tokens")),non_neg_int(u.get("cache_write_input_tokens")),non_neg_int(u.get("reasoning_output_tokens"))
          if inp+ot+cached+cw>0:
            if len(fevs)>=bud: bhit=True; break
            fevs.append(mk_ev(f"codex:{rid}","codex","main",sid,rel,carry["cwd"],mod,parse_ts_ms(r.get("timestamp"),mms),inp,ot,cached,cw,reas,None))
          if mod!="unknown": carry["lastModel"]=mod
          carry["sessionId"]=sid
        elif rt=="event_msg" and p.get("type")=="token_count" and not ct.get("hasTokenUsageRecord"):
          info=p.get("info"); tu=info.get("total_token_usage") if isinstance(info,dict) else None
          if isinstance(tu,dict):
            ci,cc,cwt,co,crt=non_neg_int(tu.get("input_tokens")),non_neg_int(tu.get("cached_input_tokens")),non_neg_int(tu.get("cache_write_input_tokens")),non_neg_int(tu.get("output_tokens")),non_neg_int(tu.get("reasoning_output_tokens"))
            di,dc,dcw,do,dr=max(0,ci-ct["inputTokens"]),max(0,cc-ct["cachedInputTokens"]),max(0,cwt-ct["cacheWriteTokens"]),max(0,co-ct["outputTokens"]),max(0,crt-ct["reasoningTokens"])
            if di+dc+dcw+do>0:
              if len(fevs)>=bud: bhit=True; break
              sid=carry["sessionId"] or stem; tc=non_neg_int(tu.get("total_tokens")) or (ci+co)
              fevs.append(mk_ev(f"codex-tc:{sid}:{tc}:{r.get('ordinal',f'{soff}-{idx}')}","codex","token_count_fallback",sid,rel,carry["cwd"],carry["lastModel"] or "unknown",parse_ts_ms(r.get("timestamp"),mms),max(0,di-dc),do,dc,dcw,dr,None))
              ct["emittedTokenCount"]=True
            ct.update({"inputTokens":max(ct["inputTokens"],ci),"cachedInputTokens":max(ct["cachedInputTokens"],cc),"cacheWriteTokens":max(ct["cacheWriteTokens"],cwt),"outputTokens":max(ct["outputTokens"],co),"reasoningTokens":max(ct["reasoningTokens"],crt)})
        coff=eo
      carry["codexTotals"]=ct
    elif eng=="agy":
      ps=rel.split("/"); cid=ps[ps.index("brain")+1] if "brain" in ps and ps.index("brain")+1<len(ps) else stem
      for idx,r,eo in recs:
        if r is None or r.get("type") not in ("PLANNER_RESPONSE","CHECKPOINT") or (isinstance(r.get("status"),str) and r["status"]!="DONE"): coff=eo; continue
        rt=r.get("type"); em=sstr(r.get("model")); mod=em or carry["lastModel"] or "unknown"; rcwd=sstr(r.get("cwd")) or sstr(r.get("workspace"))
        inp,ot,cr,cw,reas=non_neg_int(r.get("input_tokens")),non_neg_int(r.get("output_tokens")),non_neg_int(r.get("cache_read_tokens")),non_neg_int(r.get("cache_write_tokens")),non_neg_int(r.get("thinking_tokens"))
        if inp+ot+cr+cw>0:
          if len(fevs)>=bud: bhit=True; break
          sk=str(int(r["step_index"])) if isinstance(r.get("step_index"),(int,float)) else f"off-{soff}-{idx}"
          skind="checkpoint" if rt=="CHECKPOINT" else "main"; tms=parse_ts_ms(r.get("created_at"),mms)
          if rcwd: carry["cwd"]=rcwd
          fevs.append(mk_ev(f"agy:{cid}:{skind}:{sk}:{tms}","agy",skind,cid,rel,carry["cwd"],mod,tms,inp,ot,cr,cw,reas,None))
        elif rcwd: carry["cwd"]=rcwd
        if rt=="PLANNER_RESPONSE" and em: carry["lastModel"]=em
        coff=eo
    elif eng=="pi":
      for idx,r,eo in recs:
        if r is None: coff=eo; continue
        if r.get("type")=="session": carry["sessionId"],carry["cwd"]=sstr(r.get("id")) or carry["sessionId"],sstr(r.get("cwd")) or carry["cwd"]; coff=eo; continue
        msg=r.get("message") if r.get("type")=="message" else None
        if not isinstance(msg,dict) or msg.get("role")!="assistant" or not isinstance(msg.get("usage"),dict): coff=eo; continue
        u=msg["usage"]; mod=sstr(msg.get("model")) or carry["lastModel"] or "unknown"
        inp,ot,cr,cw,reas=non_neg_int(u.get("input")),non_neg_int(u.get("output")),non_neg_int(u.get("cacheRead")),non_neg_int(u.get("cacheWrite")),non_neg_int(u.get("reasoning"))
        co=u.get("cost"); ct_=co.get("total") if isinstance(co,dict) else None
        cost=float(ct_) if isinstance(ct_,(int,float)) and not isinstance(ct_,bool) and (ct_>0 or (isinstance(co,dict) and co.get("totalFromProvider") is True)) else None
        if inp+ot+cr+cw>0 or (cost and cost>0):
          if len(fevs)>=bud: bhit=True; break
          fevs.append(mk_ev(f"pi:{stem}:{r.get('id') or f'off-{soff}-{idx}'}","pi","main",carry["sessionId"] or stem,rel,carry["cwd"],mod,parse_ts_ms(r.get("timestamp") or msg.get("timestamp"),mms),inp,ot,cr,cw,reas,cost))
        if mod!="unknown": carry["lastModel"]=mod
        coff=eo
    if fmore: has_more=True
    events.extend(fevs)
    if not bhit: coff=fno
    if not bhit or coff>soff or rst:
      cp={k:carry[k] for k in ("cwd","sessionId","codexTotals") if carry[k]}
      out_wms.append({"engine":eng,"filePath":rel,"ino":st.st_ino,"mtime_ms":mms,"size":(-1 if iz else coff) if (bhit or fmore) else st.st_size,"offset":coff,"last_model":carry["lastModel"],"last_total_json":json.dumps(cp) if cp else None})
    if bhit: has_more=True; break
  vmeta,verr=None,None; vdir=os.path.join(home,".vela"); vp=os.path.join(vdir,"vela.db"); vst=safe_lstat(vp) if is_safe_dir(vdir) else None
  if is_reg(vst) and is_under_root(vp,home) and (not has_more or (len(events)<max_ev and time.monotonic()<deadline)):
    conn=None
    try:
      conn=open_ro_sqlite(vp,home)
      if conn is None: raise OSError("vela.db unavailable")
      cur=conn.cursor()
      if cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_records'").fetchone():
        mrid=int(cur.execute("SELECT COALESCE(MAX(rowid),0) FROM usage_records").fetchone()[0] or 0)
        vrst=bool((v_pino>0 and v_pino!=vst.st_ino) or mrid<v_lrid); since,lim=0 if vrst else v_lrid,max(0,max_ev-len(events))
        if lim==0:
          if vrst or mrid>since: has_more=True
        else:
          hs=bool(cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").fetchone())
          q="SELECT u.rowid,u.id,u.session_id,u.kind,u.model,u.input_tokens,u.output_tokens,u.cache_read_tokens,u.cache_write_tokens,u.cost_usd,u.created_at,s.location_json FROM usage_records u LEFT JOIN sessions s ON u.session_id = s.id WHERE u.rowid > ? ORDER BY u.rowid ASC LIMIT ?" if hs else "SELECT rowid,id,session_id,kind,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_usd,created_at,NULL FROM usage_records WHERE rowid > ? ORDER BY rowid ASC LIMIT ?"
          lseen=since
          for row in cur.execute(q,(since,lim)).fetchall():
            lseen=max(lseen,int(row[0])); rcwd=None
            if isinstance(row[11],str) and row[11]:
              try:
                loc=json.loads(row[11])
                if isinstance(loc,dict): rcwd=sstr(loc.get("cwd"))
              except Exception: pass
            events.append(mk_ev(f"vela:{row[1]}","vela",row[3] or "main",row[2] or "vela",None,rcwd,(row[4] or "unknown").strip(),parse_ts_ms(row[10],vst.st_mtime*1000.0),non_neg_int(row[5]),non_neg_int(row[6]),non_neg_int(row[7]),non_neg_int(row[8]),0,float(row[9]) if isinstance(row[9],(int,float)) and row[9]>=0 else None))
          vmeta={"ino":vst.st_ino,"lastRowid":lseen,"reset":vrst}
          if lseen<mrid: has_more=True
    except Exception as exc:
      if os.path.exists(vp): verr=str(exc) or exc.__class__.__name__
    finally:
      if conn:
        try: conn.close()
        except Exception: pass
  return {"events":events,"watermarks":out_wms,"resetFiles":resets,"purgeCodexFallback":purge_cx,"velaMeta":vmeta,"velaError":verr,"zstdError":zerr,"hasMore":has_more}
`.trim(),
})

const classifyFailure = (
  code: number | null,
  stderr: string,
  timedOut?: boolean,
): 'no_python' | 'timeout' | 'offline' | 'error' =>
  isPythonUnavailable(code, stderr)
    ? 'no_python'
    : timedOut && code === null
      ? 'timeout'
      : OFFLINE_RE.test(stderr)
        ? 'offline'
        : timedOut || TIMEOUT_RE.test(stderr)
          ? 'timeout'
          : 'error'

export type RemoteKnownMachine = {
  name: string
  state: string
  why?: string | null
}
export type RemoteUsageSyncOptions = {
  exec: RemoteMachineExec
  getConnectedHosts: () => string[]
  getKnownMachines?: () => RemoteKnownMachine[] | null
  resolveProjectSlug?: ProjectSlugResolver
  cooldownMs?: number
  timeoutSec?: number
  timeBudgetSec?: number
  maxFileDeltaBytes?: number
  maxEventsPerHost?: number
  now?: () => number
}
const isTracked = (v: unknown): v is UsageTrackedEngine =>
  v === 'claude' || v === 'codex' || v === 'agy' || v === 'pi'

export class RemoteUsageSyncer {
  private readonly lastAttemptMs = new Map<string, number>()
  constructor(private readonly opts: RemoteUsageSyncOptions) {}

  async syncAll(
    store: UsageStore,
    options?: {
      force?: boolean
      onlySyncing?: boolean
      isDisposed?: () => boolean
    },
  ): Promise<{
    hosts: UsageRemoteHostMeta[]
    addedEvents: number
    hasMore: boolean
  }> {
    const isDisposed = options?.isDisposed
    if (isDisposed?.()) return { hosts: [], addedEvents: 0, hasMore: false }
    const connected = [...new Set(this.opts.getConnectedHosts())].filter(
      (h) => h && h !== 'local',
    )
    const prevByHost = new Map(
      store.getRemoteHostStatuses().map((e) => [e.host, e]),
    )
    const connSet = new Set(connected)
    let stateChanged = false
    if (this.opts.getKnownMachines) {
      const known = this.opts.getKnownMachines()
      if (known === null) {
        this.lastAttemptMs.clear()
        for (const [host, prev] of prevByHost) {
          if (prev.status === 'syncing') {
            prevByHost.set(host, {
              host,
              status: 'offline',
              syncedAtMs: prev.syncedAtMs ?? null,
              error: 'herdr-core disconnected',
            })
            stateChanged = true
          }
        }
      } else {
        const active = new Set(connected)
        for (const m of known) {
          if (!m.name || m.name === 'local') continue
          active.add(m.name)
          if (m.state !== 'connected' && !connSet.has(m.name)) {
            const prev = prevByHost.get(m.name)
            const nextErr = m.why || undefined
            if (prev?.status !== 'offline' || prev.error !== nextErr) {
              prevByHost.set(m.name, {
                host: m.name,
                status: 'offline',
                syncedAtMs: prev?.syncedAtMs ?? null,
                ...(nextErr ? { error: nextErr } : {}),
              })
              stateChanged = true
            }
            this.lastAttemptMs.delete(m.name)
          }
        }
        for (const h of [...prevByHost.keys()]) {
          if (!active.has(h)) {
            prevByHost.delete(h)
            this.lastAttemptMs.delete(h)
            stateChanged = true
          }
        }
      }
    }
    const hosts = options?.onlySyncing
      ? connected.filter((h) => prevByHost.get(h)?.status === 'syncing')
      : connected
    const sorted = () =>
      [...prevByHost.values()].sort((a, b) => a.host.localeCompare(b.host))
    if (!hosts.length) {
      const merged = sorted()
      if (stateChanged) store.setRemoteHostStatuses(merged)
      return { hosts: merged, addedEvents: 0, hasMore: false }
    }
    const settled = await Promise.allSettled(
      hosts.map((h) =>
        this.syncHost(
          h,
          store,
          prevByHost.get(h),
          options?.force === true,
          isDisposed,
        ),
      ),
    )
    if (isDisposed?.()) return { hosts: [], addedEvents: 0, hasMore: false }
    let addedEvents = 0
    let hasMore = false
    for (let i = 0; i < hosts.length; i++) {
      const host = hosts[i]!
      const out = settled[i]!
      if (out.status === 'fulfilled') {
        prevByHost.set(host, out.value.meta)
        addedEvents += out.value.addedEvents
        if (out.value.hasMore) hasMore = true
      } else {
        const msg =
          out.reason instanceof Error ? out.reason.message : String(out.reason)
        prevByHost.set(host, {
          host,
          status: classifyFailure(null, msg, false),
          syncedAtMs: prevByHost.get(host)?.syncedAtMs ?? null,
          error: msg,
        })
      }
    }
    const merged = sorted()
    store.setRemoteHostStatuses(merged)
    return { hosts: merged, addedEvents, hasMore }
  }

  private async syncHost(
    host: string,
    store: UsageStore,
    prevMeta: UsageRemoteHostMeta | undefined,
    force: boolean,
    isDisposed?: () => boolean,
  ): Promise<{
    meta: UsageRemoteHostMeta
    addedEvents: number
    hasMore: boolean
  }> {
    const nowFn = this.opts.now ?? Date.now
    const ts = nowFn()
    const timeoutSec = this.opts.timeoutSec ?? DEF_TO
    const last = this.lastAttemptMs.get(host)
    if (
      !force &&
      prevMeta?.status !== 'syncing' &&
      last !== undefined &&
      ts - last < (this.opts.cooldownMs ?? DEF_CD) &&
      prevMeta
    )
      return { meta: prevMeta, addedEvents: 0, hasMore: false }
    this.lastAttemptMs.set(host, ts)
    const noop = () => ({
      meta:
        prevMeta ?? ({ host, status: 'offline', syncedAtMs: null } as const),
      addedEvents: 0,
      hasMore: false,
    })
    const fail = (
      status: UsageRemoteHostMeta['status'],
      error: string,
      addedEvents = 0,
    ) => ({
      meta: { host, status, syncedAtMs: prevMeta?.syncedAtMs ?? null, error },
      addedEvents,
      hasMore: false,
    })
    if (isDisposed?.()) return noop()

    const wmSpec: Record<string, unknown> = {}
    for (const [k, w] of store.listWatermarks(host)) {
      wmSpec[k] = {
        ino: w.inode,
        mtime_ms: w.mtimeMs,
        size: w.sizeBytes,
        offset: w.byteOffset,
        last_model: w.lastModel,
        last_total_json: w.lastTotalJson,
      }
    }
    const [vrKey, viKey] = [
      `remote_vela_rowid:${host}`,
      `remote_vela_ino:${host}`,
    ]
    let parsed: RemoteUsagePayload
    try {
      parsed = await runRemoteOp({
        op: USAGE_SYNC_OP,
        machine: host,
        req: {
          watermarks: wmSpec,
          velaLastRowid: Number(store.getMeta(vrKey) ?? '0') || 0,
          velaIno: Number(store.getMeta(viKey) ?? '0') || 0,
          maxFileDeltaBytes: this.opts.maxFileDeltaBytes ?? DEF_DELTA,
          maxEvents: this.opts.maxEventsPerHost ?? DEF_EV,
          timeBudgetSec: this.opts.timeBudgetSec ?? DEF_BUD,
        },
        exec: this.opts.exec,
        timeoutSec,
        now: nowFn,
      })
    } catch (err) {
      if (isDisposed?.()) return noop()
      if (err instanceof RemoteOpError) {
        if (err.kind === 'truncated')
          return fail(
            'error',
            'Remote usage scanner output truncated; watermarks unchanged',
          )
        if (err.kind === 'invalid_json')
          return fail(
            'error',
            'Malformed JSON output from remote usage scanner',
          )
        const to = err.kind === 'timeout'
        return fail(
          err.kind === 'python_unavailable'
            ? 'no_python'
            : classifyFailure(err.exitCode, err.stderr, to),
          err.stderr.trim() ||
            (to
              ? `Timed out after ${timeoutSec}s`
              : `Exited with code ${String(err.exitCode)}`),
        )
      }
      const msg = err instanceof Error ? err.message : String(err)
      return fail(classifyFailure(null, msg, false), msg)
    }

    if (isDisposed?.()) return noop()
    if (parsed.velaMeta?.reset) store.deleteEventsByHostEngine(host, 'vela')
    const num = (v: unknown) => (typeof v === 'number' ? v : 0)
    const str = (v: unknown, fb: string) =>
      typeof v === 'string' && v ? v : fb
    const events: NormalizedUsageEvent[] = (parsed.events ?? []).flatMap(
      (r) => {
        if (
          typeof r.id !== 'string' ||
          !r.id ||
          (!isTracked(r.engine) && r.engine !== 'vela')
        )
          return []
        const cwd = typeof r.cwd === 'string' && r.cwd ? r.cwd : null
        return [
          {
            id: `${host}:${r.id}`,
            host,
            engine: r.engine,
            sourceKind:
              typeof r.sourceKind === 'string' ? r.sourceKind : 'main',
            sessionId: typeof r.sessionId === 'string' ? r.sessionId : 'remote',
            filePath: typeof r.filePath === 'string' ? r.filePath : null,
            cwd,
            projectSlug: this.opts.resolveProjectSlug?.(cwd, host) ?? null,
            model: str(r.model, 'unknown'),
            tsMs:
              typeof r.tsMs === 'number' && Number.isFinite(r.tsMs)
                ? r.tsMs
                : ts,
            inputTokens: num(r.inputTokens),
            outputTokens: num(r.outputTokens),
            cacheReadTokens: num(r.cacheReadTokens),
            cacheWriteTokens: num(r.cacheWriteTokens),
            reasoningTokens: num(r.reasoningTokens),
            costUsdRaw:
              typeof r.costUsdRaw === 'number' && Number.isFinite(r.costUsdRaw)
                ? r.costUsdRaw
                : null,
          },
        ]
      },
    )
    const watermarks: FileWatermark[] = (parsed.watermarks ?? []).flatMap(
      (r) =>
        typeof r.filePath === 'string' && isTracked(r.engine)
          ? [
              {
                host,
                engine: r.engine,
                filePath: r.filePath,
                inode: num(r.ino),
                mtimeMs: num(r.mtime_ms),
                sizeBytes: num(r.size),
                byteOffset: num(r.offset),
                lastModel:
                  typeof r.last_model === 'string' ? r.last_model : null,
                lastTotalJson:
                  typeof r.last_total_json === 'string'
                    ? r.last_total_json
                    : null,
                updatedAt: ts,
              },
            ]
          : [],
    )
    const resetFiles = (parsed.resetFiles ?? []).flatMap((i) =>
      typeof i.filePath === 'string' && isTracked(i.engine)
        ? [{ host, engine: i.engine, filePath: i.filePath }]
        : [],
    )
    const purgeCodexFallbackFiles = (parsed.purgeCodexFallback ?? []).flatMap(
      (i) =>
        typeof i.filePath === 'string' && i.filePath
          ? [{ host, filePath: i.filePath }]
          : [],
    )
    if (isDisposed?.()) return noop()
    store.applyBatchDeltas({
      events,
      watermarks,
      resetFiles,
      purgeCodexFallbackFiles,
    })
    if (typeof parsed.velaMeta?.lastRowid === 'number')
      store.setMeta(vrKey, String(Math.trunc(parsed.velaMeta.lastRowid)))
    if (typeof parsed.velaMeta?.ino === 'number')
      store.setMeta(viKey, String(Math.trunc(parsed.velaMeta.ino)))
    if (typeof parsed.velaError === 'string' && parsed.velaError.trim())
      return fail(
        'error',
        `Failed to sync remote vela.db: ${parsed.velaError.trim()}`,
        events.length,
      )
    const hasMore = parsed.hasMore === true
    if (hasMore) this.lastAttemptMs.delete(host)
    if (
      !hasMore &&
      typeof parsed.zstdError === 'string' &&
      parsed.zstdError.trim()
    )
      return fail(
        'error',
        `Failed to sync compressed transcript: ${parsed.zstdError.trim()}`,
        events.length,
      )
    return {
      meta: { host, status: hasMore ? 'syncing' : 'ok', syncedAtMs: ts },
      addedEvents: events.length,
      hasMore,
    }
  }
}
