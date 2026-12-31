/**
 * Host-side remote SSH transcript discovery, atomic in-place session JSONL
 * forking, orphan cleanup, and unified local/remote fork helpers.
 */

import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import {
  getHerdrEngineAdapter,
  requireHerdrEngineAdapter,
} from './adapters/registry.ts'
import type { RemoteCheckpointExecFn } from './checkpoints-remote.ts'
import { allowedRootRelative, isValidSessionId } from './parsers/normalize.ts'
import type { TranscriptEngine } from './parsers/types.ts'
import { normalizeRemoteTranscriptPath } from './remote-probe/exec.ts'
import {
  defineRemotePythonOp,
  rethrowDomainRemoteOpError,
  runRemoteOp,
} from './remote-probe/runner.ts'
import {
  buildDiscoveredTranscriptPointsFromLines,
  type DiscoveredRewindPoint,
  type DiscoveredTranscriptPoints,
  discoverFileRewindPoints,
  type ForkedSessionFile,
  formatLocalDateSegments,
} from './rewind-fork.ts'
import { assertValidMachineName } from './worktree-exec.ts'

const [TIMEOUT_SEC, BYTE_THRESH] = [30, 64 * 1024 * 1024]
type ForkEngine = 'claude' | 'codex' | 'pi'

const REWIND_OP = defineRemotePythonOp<
  Record<string, unknown>,
  Record<string, unknown>
>({
  name: 'rewind',
  imports: 'import datetime,json,os,re,stat',
  libs: ['safe_dir', 'link_stub', 'zstd'],
  body: `
SID_RE=re.compile(r"^[A-Za-z0-9._-]{1,128}$")
CX_ACT_RE,CX_ASST_RE,CX_EV_RE=re.compile(r'"type"\\s*:\\s*"(?:function_call|custom_tool_call|local_shell_call|reasoning|web_search_call)"'),re.compile(r'"role"\\s*:\\s*"assistant"'),re.compile(r'"type"\\s*:\\s*"event_msg"')
ROOTS=frozenset({".claude/projects",".codex/sessions",".pi/agent/sessions",".gemini/antigravity-cli/brain"})
MAX_RD,MAX_ZI,MAX_ZO,MAX_RL,DEF_ML,DEF_MR,CMP_L,USR_L,BUD_L=256*1024*1024,16*1024*1024,32*1024*1024,2*1024*1024,256*1024,3*1024*1024,16*1024,1024,2048
class PolicyError(Exception):
  def __init__(self,code,msg): super().__init__(msg); self.code=code
ok_sid=lambda v:isinstance(v,str) and bool(SID_RE.match(v)) and v not in (".","..") and ".." not in v
jdump=lambda o:json.dumps(o,ensure_ascii=False,separators=(",",":"))
def open_src(rrel,rp):
  if rrel not in ROOTS: raise PolicyError("unsafe_path",f"Disallowed transcript root: {rrel}")
  root,rel,rsn=resolve_safe_transcript_rel(rrel,rp)
  if rsn!="OK" or not root or not rel: raise PolicyError("unsafe_path",f"Remote transcript path rejected by containment policy: {rp}")
  fd,fst,err=open_safe_transcript(rrel,rp)
  if err==10: raise PolicyError("unsafe_path",f"Remote transcript path rejected by containment policy: {rp}")
  if err==11: raise PolicyError("not_found",f"Remote transcript file not found: {rp}")
  if err!=0 or fd is None or fst is None: raise PolicyError("io_error",f"Failed to open remote transcript file: {rp}")
  return fd,fst,root,rel,os.path.realpath(os.path.join(root,*rel.split("/")))
def rd_src(fd,fst,rp):
  if rp.lower().endswith(".jsonl.zst"):
    if fst.st_size>MAX_ZI or (comp:=read_fd_bounded(fd,MAX_ZI)[0]) is None: raise PolicyError("file_too_large","Remote compressed transcript exceeds 16 MiB limit")
    dec=decompress_zstd_bytes(comp,MAX_ZO)
    if dec is None: raise PolicyError("io_error",f"Failed to decompress remote zstd transcript: {rp}")
    return dec
  if fst.st_size>MAX_RD or (data:=read_fd_bounded(fd,MAX_RD)[0]) is None: raise PolicyError("file_too_large",f"Remote transcript exceeds {MAX_RD} byte limit")
  return data
def wr_root(root,drel,pl):
  segs=drel.split("/") if isinstance(drel,str) else []
  if not drel or "\\x00" in drel or "\\\\" in drel or drel.startswith("/") or any(not s or s in (".","..") for s in segs): raise PolicyError("unsafe_path",f"Unsafe destination path: {drel}")
  try: rst=os.lstat(root)
  except OSError as exc: raise PolicyError("unsafe_path",f"Session root is missing or inaccessible: {exc}")
  if stat.S_ISLNK(rst.st_mode) or not stat.S_ISDIR(rst.st_mode): raise PolicyError("unsafe_path",f"Session root is not a real directory: {root}")
  cur=root
  for seg in segs[:-1]:
    cur=os.path.join(cur,seg)
    try: st=os.lstat(cur)
    except FileNotFoundError:
      try: os.mkdir(cur,0o700)
      except FileExistsError: pass
      st=os.lstat(cur)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode) or os.path.commonpath([root,os.path.realpath(cur)])!=root: raise PolicyError("unsafe_path",f"Destination directory traverses symlink or escapes root: {cur}")
  dest=os.path.join(cur,segs[-1])
  try:
    dst=os.lstat(dest)
    if stat.S_ISLNK(dst.st_mode) or not stat.S_ISREG(dst.st_mode): raise PolicyError("unsafe_path",f"Refusing to overwrite symlink or non-regular destination: {dest}")
  except FileNotFoundError: pass
  atomic_write_0600(dest,pl,fsync=True); return dest
def c_agy_u(txt,lim=USR_L,tf=None):
  st=txt.lstrip()
  if st.startswith("<USER_REQUEST>"):
    b=st[14:]; ci=b.rfind("</USER_REQUEST>"); b=(b[:ci] if ci>=0 else b).strip("\\r\\n")
    if len(b)>lim:
      b=b[:lim]
      if tf is not None: tf[0]=True
    return f"<USER_REQUEST>{b}</USER_REQUEST>"
  if len(txt)>lim:
    if tf is not None: tf[0]=True
    return txt[:lim]+"... [omitted large content]"
  return txt
def c_str(obj,lim,pref=0,kn="",tf=None):
  if isinstance(obj,str):
    if len(obj)<=lim: return obj
    if pref>0 and kn!="data":
      if tf is not None: tf[0]=True
      return obj[:pref]+"... [omitted large content]"
    return "[omitted large content]"
  if isinstance(obj,list): return [c_str(x,lim,pref,"",tf) for x in obj]
  return {k:c_str(v,lim,pref,k,tf) for k,v in obj.items()} if isinstance(obj,dict) else obj
def is_u(rec):
  if not isinstance(rec,dict) or rec.get("isSidechain") is True: return False
  t=rec.get("type")
  if t in ("USER_INPUT","user"): return True
  m=rec.get("message")
  if isinstance(m,dict) and m.get("role")=="user":
    c=m.get("content"); return not isinstance(c,list) or any(isinstance(x,dict) and x.get("type")=="text" and isinstance(x.get("text"),str) and x["text"].strip() for x in c)
  p=rec.get("payload")
  return isinstance(p,dict) and ((t=="event_msg" and p.get("type")=="user_message") or (t=="response_item" and p.get("role")=="user"))
def c_u(rec,lim,tf=None):
  if isinstance(rec,dict) and rec.get("type")=="USER_INPUT" and isinstance(rec.get("content"),str) and len(rec["content"])>lim:
    out=dict(rec); out["content"]=c_agy_u(rec["content"],min(lim,USR_L),tf); return c_str(out,lim,USR_L,"",tf)
  return c_str(rec,lim,USR_L,"",tf)
sb_txt=lambda lb:(s.decode("utf-8","replace") if (s:=stub_oversized_link(lb,skip_sidechain=True)) else "")
def c_over(lb,mlb):
  try: obj=json.loads(lb.decode("utf-8","replace"))
  except Exception: return sb_txt(lb),True
  if isinstance(obj,dict) and obj.get("isSidechain") is True: return "",False
  tf=[False]; enc=jdump(c_u(obj,CMP_L,tf) if is_u(obj) else c_str(obj,CMP_L))
  if len(enc.encode("utf-8"))<=mlb: return enc,tf[0]
  if isinstance(obj,dict):
    if obj.get("type")=="compaction": return jdump({k:obj[k] for k in ("type","id","parentId","firstKeptEntryId","timestamp") if k in obj}),False
    if isinstance(obj.get("uuid"),str) and obj["uuid"]: return jdump({"type":"progress","uuid":obj["uuid"],"parentUuid":obj.get("parentUuid")}),True
    if isinstance(obj.get("id"),str) and obj["id"]: return jdump({"type":"custom","id":obj["id"],"parentId":obj.get("parentId")}),True
  return sb_txt(lb),True
def shrink(rec):
  if not isinstance(rec,dict) or rec.get("isSidechain") is True: return ""
  t,p,m=rec.get("type"),rec.get("payload"),rec.get("message")
  if t=="PLANNER_RESPONSE": return jdump({**{k:rec[k] for k in ("type","step_index","status","created_at") if k in rec},"content":"..."})
  if t=="compaction": return jdump({k:rec[k] for k in ("type","id","parentId","firstKeptEntryId","timestamp") if k in rec})
  if t=="event_msg" and isinstance(p,dict) and p.get("type") in ("thread_rolled_back","agent_message","task_started"):
    et=p["type"]; po={"type":et,**({"num_turns":p.get("num_turns")} if et=="thread_rolled_back" else ({"message":"...",**({"phase":p["phase"]} if p.get("phase") in ("commentary","final_answer") else {})} if et=="agent_message" else {}))}
    return jdump({"type":"event_msg","payload":po,**({"timestamp":rec["timestamp"]} if "timestamp" in rec else {})})
  if isinstance(m,dict) and m.get("role")=="assistant":
    return jdump({**{k:rec[k] for k in ("type","uuid","parentUuid","id","parentId","timestamp","sessionId") if k in rec},"message":{"role":"assistant","content":[{"type":"text","text":"..."}],**({"id":m["id"]} if isinstance(m.get("id"),str) else {})}})
  if t=="response_item" and isinstance(p,dict) and p.get("role")=="assistant":
    return jdump({"type":t,"payload":{"type":p.get("type","message"),"role":"assistant","content":[{"type":"output_text","text":"..."}]},**({"timestamp":rec["timestamp"]} if "timestamp" in rec else {})})
  if isinstance(rec.get("uuid"),str) and rec["uuid"]: return jdump({"type":"progress","uuid":rec["uuid"],"parentUuid":rec.get("parentUuid")})
  if isinstance(rec.get("id"),str) and rec["id"]: return jdump({"type":"custom","id":rec["id"],"parentId":rec.get("parentId")})
  return jdump(c_str(rec,256)) if t in ("session","session_meta") else ""
def spans(buf):
  sp,pos,n=[],0,len(buf)
  while pos<n:
    nl=buf.find(b"\\n",pos); nl=n if nl<0 else nl
    if nl>pos: sp.append((pos,nl))
    pos=nl+1
  return sp
def do_discover(spec):
  ml,mr=max(16384,min(1024*1024,int(spec.get("maxLineBytes",DEF_ML)))),max(65536,min(4*1024*1024,int(spec.get("maxResponseBytes",DEF_MR))))
  fd,fst,_,_,_=open_src(spec.get("rootRel") or "",spec.get("path") or "")
  try: data=rd_src(fd,fst,spec.get("path") or "")
  finally: os.close(fd)
  fsz,raw_lns,offs,cmps,st,ln_no=len(data),[],[],set(),0,0
  while st<fsz:
    ln_no+=1; nl=data.find(b"\\n",st); end=fsz if nl<0 else nl
    lb=data[st:end-1] if end>st and data[end-1]==13 else data[st:end]; offs.append(st)
    if len(lb)>ml:
      tl,tr=c_over(lb,ml); raw_lns.append(tl)
      if tr: cmps.add(ln_no)
    else: raw_lns.append(lb.decode("utf-8","replace"))
    st=fsz if nl<0 else nl+1
  pack=lambda lns,cs:{"ok":True,"fileSizeBytes":fsz,"offsets":offs,"lines":lns,**({"compactedLines":sorted(cs)} if cs else {})}
  if len(jdump(p0:=pack(raw_lns,cmps)).encode("utf-8"))<=mr: return p0
  p1=[]
  for tx in raw_lns:
    if len(tx)<=BUD_L: p1.append(tx); continue
    try: r=json.loads(tx); p1.append(tx if is_u(r) else jdump(c_str(r,BUD_L)))
    except Exception: p1.append("")
  if len(jdump(o1:=pack(p1,cmps)).encode("utf-8"))<=mr: return o1
  p2,cs2=[],set(cmps)
  for idx,tx in enumerate(p1):
    if not tx: p2.append(""); continue
    try: r=json.loads(tx)
    except Exception: p2.append(""); continue
    if is_u(r):
      tf=[False]; p2.append(jdump(c_u(r,BUD_L,tf)))
      if tf[0]: cs2.add(idx+1)
    else: p2.append(shrink(r))
  if len(jdump(o2:=pack(p2,cs2)).encode("utf-8"))<=mr: return o2
  raise PolicyError("response_too_large","Remote transcript exceeds response budget")
def do_read_line(spec):
  bo=spec.get("byteOffset")
  if not isinstance(bo,int) or isinstance(bo,bool) or bo<0: raise PolicyError("invalid_offset","Invalid byteOffset for read_line")
  rp=spec.get("path") or ""; fd,fst,_,_,_=open_src(spec.get("rootRel") or "",rp)
  try:
    if rp.lower().endswith(".jsonl.zst"):
      data=rd_src(fd,fst,rp)
      if bo>=len(data): raise PolicyError("invalid_offset","byteOffset exceeds transcript size")
      nl=data.find(b"\\n",bo); end=len(data) if nl<0 else nl; trunc=(end-bo)>MAX_RL; buf=bytearray(data[bo:min(end,bo+MAX_RL)])
    else:
      if bo>=fst.st_size: raise PolicyError("invalid_offset","byteOffset exceeds transcript size")
      buf,pos,trunc=bytearray(),bo,False
      while len(buf)<MAX_RL:
        ch=os.pread(fd,min(65536,MAX_RL-len(buf)),pos)
        if not ch: break
        nl=ch.find(b"\\n")
        if nl>=0: buf.extend(ch[:nl]); break
        buf.extend(ch); pos+=len(ch)
      else:
        pk=os.pread(fd,1,pos); trunc=bool(pk and pk!=b"\\n")
  finally: os.close(fd)
  if buf and buf[-1]==13: del buf[-1]
  return {"ok":True,"line":buf.decode("utf-8","replace"),"truncated":trunc}
def do_fork(spec):
  eng,rrel,sp,nid=spec.get("engine") or "",spec.get("rootRel") or "",spec.get("sourcePath") or "",spec.get("newSessionId") or ""
  if eng not in ("claude","codex","pi"): raise PolicyError("unsupported_agent",f"Unsupported remote fork engine: {eng}")
  if not ok_sid(nid): raise PolicyError("invalid_session_id",f"Invalid new {eng} session ID: {nid}")
  fd,fst,root,rel,rsrc=open_src(rrel,sp)
  try: data=rd_src(fd,fst,sp)
  finally: os.close(fd)
  rdir=os.path.dirname(rel)
  if eng=="claude":
    hd=data[:max(0,min(len(data),int(spec.get("cutByteOffset",len(data)))))]
    sps=spans(hd); cut=len(sps)
    while cut>0:
      s,e=sps[cut-1]
      try: rec=json.loads(hd[s:e].decode("utf-8","replace").strip())
      except Exception: break
      rt=rec.get("type") if isinstance(rec,dict) and isinstance(rec.get("type"),str) else ""
      if rt in ("file-history-snapshot","queue-operation") or rt.startswith("api-request"): cut-=1; continue
      break
    ol=[]
    for s,e in sps[:cut]:
      rl=hd[s:e].decode("utf-8","replace"); tr=rl.strip()
      if not tr: continue
      try:
        p=json.loads(tr)
        if isinstance(p,dict) and isinstance(p.get("sessionId"),str): p["sessionId"]=nid; ol.append(jdump(p)); continue
      except Exception: pass
      ol.append(rl)
    dest=wr_root(root,f"{rdir}/{nid}.jsonl" if rdir else f"{nid}.jsonl",("\\n".join(ol)+"\\n").encode("utf-8") if ol else b"")
    return {"ok":True,"sessionId":nid,"sessionArg":nid,"file":dest}
  if eng=="codex":
    hd=data[:max(0,min(len(data),int(spec.get("cutByteOffset",len(data)))))]
    sps=spans(hd)
    if not sps: raise PolicyError("fork_failed","Codex session has no session_meta header")
    cut=len(sps)
    for i in range(len(sps)-1,0,-1):
      ln=hd[sps[i][0]:sps[i][1]].decode("utf-8","replace")
      if '"response_item"' in ln and (CX_ACT_RE.search(ln) or CX_ASST_RE.search(ln)): break
      if '"task_started"' in ln and CX_EV_RE.search(ln): cut=i; break
    fr=json.loads(hd[sps[0][0]:sps[0][1]].decode("utf-8","replace")); pl=fr.get("payload") if isinstance(fr,dict) else None
    if not isinstance(fr,dict) or fr.get("type")!="session_meta" or not isinstance(pl,dict): raise PolicyError("fork_failed","Codex session has no valid session_meta header")
    pl["id"]=nid
    if "session_id" in pl: pl["session_id"]=nid
    rest=hd[sps[1][0]:sps[cut-1][1]]+b"\\n" if cut>1 else b""
    ds=spec.get("dateSegments")
    if isinstance(ds,dict) and all(isinstance(ds.get(k),str) for k in ("yyyy","mm","dd","stamp")): yy,mm,dd,stp=ds["yyyy"],ds["mm"],ds["dd"],ds["stamp"]
    else: nw=datetime.datetime.now(); yy,mm,dd=f"{nw.year:04d}",f"{nw.month:02d}",f"{nw.day:02d}"; stp=f"{yy}-{mm}-{dd}T{nw.hour:02d}-{nw.minute:02d}-{nw.second:02d}"
    dest=wr_root(root,f"{yy}/{mm}/{dd}/rollout-{stp}-{nid}.jsonl",(jdump(fr)+"\\n").encode("utf-8")+rest)
    return {"ok":True,"sessionId":nid,"sessionArg":nid,"file":dest}
  lns=re.split(r"\\r?\\n",data.decode("utf-8","replace")); hidx,lid,plns,ents=-1,"",[None]*len(lns),{}
  for i,ln in enumerate(lns):
    if not ln.strip(): continue
    try: v=json.loads(ln)
    except Exception: continue
    if not isinstance(v,dict): continue
    plns[i]=v
    if v.get("type")=="session" and hidx<0: hidx=i
    elif isinstance(v.get("id"),str) and v["id"]: ents[v["id"]]=(i,v); lid=v["id"]
  if hidx<0: raise PolicyError("fork_failed","pi session file has no session header")
  rtid=spec.get("targetEntryId") or ""; tid=rtid or lid; inc=bool(spec.get("includeTarget")) if rtid else True
  if not tid: raise PolicyError("fork_failed","pi session has no entries to branch from")
  if tid not in ents: raise PolicyError("fork_failed",f"Entry {tid} was not found in pi session")
  tidx,trec=ents[tid]; chain=[tidx] if inc else []; seen={tid}; pid=trec.get("parentId") if isinstance(trec.get("parentId"),str) else ""
  while pid and pid not in seen:
    seen.add(pid); hit=ents.get(pid)
    if not hit: break
    chain.append(hit[0]); pid=hit[1].get("parentId") if isinstance(hit[1].get("parentId"),str) else ""
  chain.sort()
  niso=spec.get("nowIso") if isinstance(spec.get("nowIso"),str) and spec.get("nowIso") else datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3]+"Z"
  ol=[lns[i] for i in range(hidx) if plns[i] is not None and "parentId" not in plns[i] and plns[i].get("type")!="session"]
  ol.append(jdump({**plns[hidx],"id":nid,"timestamp":niso,"parentSession":rsrc})); ol.extend(lns[i] for i in chain)
  stp=niso.replace(":","-").replace(".","-")
  dest=wr_root(root,f"{rdir}/{stp}_{nid}.jsonl" if rdir else f"{stp}_{nid}.jsonl",("\\n".join(ol)+"\\n").encode("utf-8"))
  return {"ok":True,"sessionId":nid,"sessionArg":dest,"file":dest}
def run(spec):
  try:
    act=spec.get("action")
    if act=="discover": return do_discover(spec)
    if act=="read_line": return do_read_line(spec)
    if act=="fork": return do_fork(spec)
    if act=="cleanup":
      try: fd,_,_,_,rc=open_src(spec.get("rootRel") or "",spec.get("filePath") or "")
      except PolicyError as err:
        if err.code=="not_found": return {"ok":True,"removed":False}
        raise
      try: os.close(fd); fd=-1; os.unlink(rc); return {"ok":True,"removed":True}
      finally:
        if fd>=0:
          try: os.close(fd)
          except OSError: pass
    raise PolicyError("invalid_action",f"Unknown remote rewind action: {act}")
  except PolicyError as err: return {"ok":False,"code":err.code,"message":str(err)}
  except Exception as err: return {"ok":False,"code":"error","message":str(err)}
`.trim(),
})

function resolvePath(engine: TranscriptEngine, filePath: string) {
  const rootRel = allowedRootRelative(engine)
  const normalizedPath = normalizeRemoteTranscriptPath(filePath, rootRel)
  if (!normalizedPath)
    throw new Error(`Invalid remote transcript path for ${engine}: ${filePath}`)
  return { rootRel, normalizedPath }
}

async function execRewind(
  machineExec: RemoteCheckpointExecFn,
  machine: string,
  spec: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const valid = assertValidMachineName(machine)
  if (!valid) throw new TypeError(`Invalid remote machine name: ${machine}`)
  let rec: Record<string, unknown>
  try {
    const parsed = await runRemoteOp({
      op: REWIND_OP,
      machine: valid,
      req: spec,
      exec: machineExec,
      timeoutSec: TIMEOUT_SEC,
    })
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error(`Malformed response from remote rewind on ${machine}`)
    rec = parsed
  } catch (err) {
    rethrowDomainRemoteOpError(err, 'rewind', machine, 'rewind command')
  }
  if (rec.ok === false)
    throw new Error(
      typeof rec.message === 'string' && rec.message
        ? rec.message
        : `Remote rewind failed on ${machine}`,
    )
  return rec
}

export async function discoverRemoteFileRewindPoints(input: {
  machineExec: RemoteCheckpointExecFn
  machine: string
  engine: TranscriptEngine
  sessionId: string
  filePath: string
  idMode?: 'byte' | 'line'
  maxLineBytes?: number
  maxResponseBytes?: number
}): Promise<DiscoveredTranscriptPoints> {
  const { rootRel, normalizedPath } = resolvePath(input.engine, input.filePath)
  const p = await execRewind(input.machineExec, input.machine, {
    action: 'discover',
    engine: input.engine,
    rootRel,
    path: normalizedPath,
    ...(input.maxLineBytes !== undefined
      ? { maxLineBytes: input.maxLineBytes }
      : {}),
    ...(input.maxResponseBytes !== undefined
      ? { maxResponseBytes: input.maxResponseBytes }
      : {}),
  })
  const sz =
    typeof p.fileSizeBytes === 'number' &&
    Number.isFinite(p.fileSizeBytes) &&
    p.fileSizeBytes >= 0
      ? p.fileSizeBytes
      : -1
  const lines = Array.isArray(p.lines) ? p.lines : null
  const offs = Array.isArray(p.offsets) ? p.offsets : null
  if (
    sz < 0 ||
    !lines ||
    !offs ||
    lines.length !== offs.length ||
    lines.some((x) => typeof x !== 'string') ||
    offs.some((x) => typeof x !== 'number' || !Number.isSafeInteger(x))
  )
    throw new Error(
      `Malformed discovery payload from remote host ${input.machine}`,
    )
  const compacted = Array.isArray(p.compactedLines)
    ? new Set(
        p.compactedLines.filter(
          (n): n is number =>
            typeof n === 'number' && Number.isSafeInteger(n) && n > 0,
        ),
      )
    : undefined
  return buildDiscoveredTranscriptPointsFromLines({
    engine: input.engine,
    sessionId: input.sessionId,
    rawLines: lines as string[],
    lineByteOffsets: offs as number[],
    fileSizeBytes: sz,
    idMode: sz > BYTE_THRESH ? 'byte' : (input.idMode ?? 'line'),
    ...(compacted?.size ? { compactedLineNumbers: compacted } : {}),
  })
}

export async function recoverRemotePointText(input: {
  machine: string | null
  machineExec?: RemoteCheckpointExecFn
  engine: TranscriptEngine
  sessionId: string
  filePath: string
  point: Pick<
    DiscoveredRewindPoint,
    'text' | 'byteOffset' | 'lineNumber' | 'textTruncated'
  >
}): Promise<string> {
  if (
    !input.point.textTruncated ||
    input.machine === null ||
    !input.machineExec ||
    input.point.byteOffset < 0
  )
    return input.point.text
  const { rootRel, normalizedPath } = resolvePath(input.engine, input.filePath)
  const p = await execRewind(input.machineExec, input.machine, {
    action: 'read_line',
    rootRel,
    path: normalizedPath,
    byteOffset: input.point.byteOffset,
  })
  if (typeof p.line !== 'string' || !p.line) return input.point.text
  return (
    buildDiscoveredTranscriptPointsFromLines({
      engine: input.engine,
      sessionId: input.sessionId,
      rawLines: [p.line],
      lineByteOffsets: [input.point.byteOffset],
      fileSizeBytes: Buffer.byteLength(p.line, 'utf8'),
      idMode: 'line',
    }).points[0]?.text || input.point.text
  )
}

export async function forkRemoteJsonl(input: {
  machineExec: RemoteCheckpointExecFn
  machine: string
  engine: ForkEngine
  sourcePath: string
  cutByteOffset?: number
  targetEntryId?: string
  includeTarget?: boolean
  newSessionId?: string
  now?: Date
}): Promise<ForkedSessionFile> {
  const { rootRel, normalizedPath } = resolvePath(
    input.engine,
    input.sourcePath,
  )
  const newSessionId = input.newSessionId ?? randomUUID()
  if (!isValidSessionId(newSessionId))
    throw new Error(`Invalid new ${input.engine} session ID: ${newSessionId}`)
  const now = input.now ?? new Date()
  const p = await execRewind(input.machineExec, input.machine, {
    action: 'fork',
    engine: input.engine,
    rootRel,
    sourcePath: normalizedPath,
    newSessionId,
    ...(input.cutByteOffset !== undefined
      ? { cutByteOffset: input.cutByteOffset }
      : {}),
    ...(input.targetEntryId !== undefined
      ? { targetEntryId: input.targetEntryId }
      : {}),
    ...(input.includeTarget !== undefined
      ? { includeTarget: input.includeTarget }
      : {}),
    ...(input.engine === 'codex'
      ? { dateSegments: formatLocalDateSegments(now) }
      : {}),
    ...(input.engine === 'pi' ? { nowIso: now.toISOString() } : {}),
  })
  if (
    typeof p.sessionId !== 'string' ||
    !isValidSessionId(p.sessionId) ||
    typeof p.sessionArg !== 'string' ||
    !p.sessionArg ||
    typeof p.file !== 'string' ||
    !p.file
  )
    throw new Error(`Malformed fork payload from remote host ${input.machine}`)
  return { sessionId: p.sessionId, sessionArg: p.sessionArg, file: p.file }
}

export async function cleanupRemoteForkedFile(input: {
  machineExec: RemoteCheckpointExecFn
  machine: string
  engine: ForkEngine
  filePath: string
}): Promise<{ removed: boolean }> {
  const { rootRel, normalizedPath } = resolvePath(input.engine, input.filePath)
  const p = await execRewind(input.machineExec, input.machine, {
    action: 'cleanup',
    rootRel,
    filePath: normalizedPath,
  })
  return { removed: p.removed === true }
}

export async function discoverTranscriptPointsForSession(input: {
  machine: string | null
  machineExec?: RemoteCheckpointExecFn
  engine: TranscriptEngine
  sessionId: string
  filePath: string
  homeDir: string
  agyDataDir?: string
  idMode?: 'byte' | 'line'
}): Promise<DiscoveredTranscriptPoints> {
  if (input.machine !== null) {
    if (!input.machineExec)
      throw new Error(
        `Remote execution is unavailable for machine ${input.machine}`,
      )
    return discoverRemoteFileRewindPoints({
      ...input,
      machine: input.machine,
      machineExec: input.machineExec,
    })
  }
  return discoverFileRewindPoints({ ...input, idMode: input.idMode ?? 'byte' })
}

export async function forkTranscriptForSession(input: {
  machine: string | null
  machineExec?: RemoteCheckpointExecFn
  engine: ForkEngine
  sourcePath: string
  homeDir: string
  now: Date
  cutByteOffset?: number
  targetEntryId?: string
  includeTarget?: boolean
}): Promise<ForkedSessionFile> {
  if (input.machine !== null) {
    if (!input.machineExec)
      throw new Error(
        `Remote execution is unavailable for machine ${input.machine}`,
      )
    return forkRemoteJsonl({
      ...input,
      machine: input.machine,
      machineExec: input.machineExec,
    })
  }
  const driver = requireHerdrEngineAdapter(input.engine)
  if (!driver.rewind.forkLocalFile)
    throw new Error(`Engine ${input.engine} does not support local file fork`)
  return driver.rewind.forkLocalFile({
    sourcePath: input.sourcePath,
    homeDir: input.homeDir,
    cutByteOffset: input.cutByteOffset ?? 0,
    targetEntryId: input.targetEntryId,
    includeTarget: Boolean(input.includeTarget),
    now: input.now,
  })
}

export async function cleanupForkedSessionFile(input: {
  forkedFile: ForkedSessionFile | null
  engine: string
  machine: string | null
  machineExec?: RemoteCheckpointExecFn
}): Promise<void> {
  if (!input.forkedFile) return
  if (input.machine === null) {
    rmSync(input.forkedFile.file, { force: true })
    return
  }
  const d = getHerdrEngineAdapter(input.engine)
  if (
    !input.machineExec ||
    !d ||
    d.rewind.fileForkKind === 'none' ||
    (d.id !== 'claude' && d.id !== 'codex' && d.id !== 'pi')
  )
    return
  await cleanupRemoteForkedFile({
    machineExec: input.machineExec,
    machine: input.machine,
    engine: d.id,
    filePath: input.forkedFile.file,
  }).catch(() => {})
}
