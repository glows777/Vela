/**
 * Argv-only remote SSH Python probe scripts for Claude Code and `pi-subagents`
 * sidechain discovery, composed on top of shared `PYTHON_OPEN_SAFE_HELPER` and
 * `PYTHON_SAFE_DIR_HELPERS` (strictly symlink-safe, `O_NOFOLLOW`, `st_nlink == 1`,
 * and allowed-root confined).
 */

import {
  PYTHON_OPEN_SAFE_HELPER,
  PYTHON_SAFE_DIR_HELPERS,
} from './remote-probe/scripts.ts'

export const REMOTE_CLAUDE_SUBAGENTS_PY = `
import json,os,stat,sys
${PYTHON_OPEN_SAFE_HELPER}
${PYTHON_SAFE_DIR_HELPERS}
ROOT_REL=".claude/projects"
home=os.path.realpath(os.path.expanduser("~"))
parent,_=validate_safe_file_under(ROOT_REL,sys.argv[1])
if not parent or not parent.endswith(".jsonl"): print("[]"); sys.exit(0)
sub_dir=os.path.join(parent[:-6],"subagents")
real_root=os.path.realpath(os.path.join(home,".claude","projects"))
if not is_safe_dir(sub_dir) or not is_under_root(sub_dir,real_root): print("[]"); sys.exit(0)
real_sub=os.path.realpath(sub_dir); out=[]
for name in sorted(safe_listdir(real_sub))[:256]:
  if not name.endswith(".meta.json"): continue
  raw=read_safe_text(ROOT_REL,os.path.join(real_sub,name),65536)
  if not raw: continue
  try: meta=json.loads(raw)
  except Exception: continue
  if not isinstance(meta,dict): continue
  tid=meta.get("toolUseId")
  if not isinstance(tid,str) or not tid: continue
  jp=os.path.join(real_sub,name[:-10]+".jsonl")
  rjp,rel_jp,jst=validate_safe_file_stat(ROOT_REL,jp)
  has_j=rjp is not None and jst is not None
  out.append({"toolUseId":tid,"file":rel_jp or os.path.relpath(jp,home).replace(os.sep,"/"),"hasJsonl":has_j,"agentType":meta.get("agentType"),"description":meta.get("description"),"finished":meta.get("finished") is True,"mtimeMs":int(jst.st_mtime*1000) if has_j else None})
print(json.dumps(out))
`.trim()

export const REMOTE_PI_SUBAGENT_PY = `
import json,os,stat,sys
${PYTHON_OPEN_SAFE_HELPER}
${PYTHON_SAFE_DIR_HELPERS}
ROOT_REL=".pi/agent/sessions"
mode,rel,target=sys.argv[1],sys.argv[2],sys.argv[3]
home=os.path.realpath(os.path.expanduser("~"))
empty="[]" if mode=="list" else "null"
if not is_safe_chain(home,[".pi","agent","sessions"]): print(empty); sys.exit(0)
real_root=os.path.realpath(os.path.join(home,".pi","agent","sessions"))
safe_pi=lambda c:validate_safe_file_stat(ROOT_REL,c) if isinstance(c,str) and c else (None,None,None)
parent,_,_=safe_pi(rel)
raw=read_safe_text(ROOT_REL,parent,16*1024*1024) if parent else None
if raw is None: print(empty); sys.exit(0)
recs,cids,sid,args,ans,bg,aid={},{},"",None,False,False,""
for i,ln in enumerate(raw.splitlines()):
  if not ln.strip(): continue
  if i>0 and "subagents:record" not in ln and "background" not in ln and (not target or target not in ln): continue
  try: e=json.loads(ln)
  except Exception: continue
  if not isinstance(e,dict): continue
  if i==0 and e.get("type")=="session":
    if isinstance(e.get("id"),str): sid=e["id"]
    continue
  if e.get("type")=="custom" and e.get("customType")=="subagents:record":
    d=e.get("data")
    if isinstance(d,dict) and isinstance(d.get("id"),str) and d["id"]: recs[d["id"]]=d
    continue
  m=e.get("message")
  if not isinstance(m,dict): continue
  if target and m.get("role")=="assistant" and isinstance(m.get("content"),list):
    for c in m["content"]:
      if isinstance(c,dict) and c.get("type") in ("toolCall","tool_use") and c.get("id")==target:
        a=c.get("arguments") or c.get("input")
        if isinstance(a,dict): args=a
  elif m.get("role")=="toolResult":
    cid=m.get("toolCallId") or m.get("tool_use_id") or ""
    det=m.get("details") if isinstance(m.get("details"),dict) else {}
    rad=det.get("agentId") if isinstance(det.get("agentId"),str) else ""
    if cid and det.get("status")=="background": cids.setdefault(rad or cid,[]).append(cid)
    if target and cid==target:
      ans=True
      if rad: aid=rad
      bg=det.get("status")=="background"
if mode=="list":
  out=[]
  for k in dict.fromkeys(list(recs)+list(cids)):
    d=recs.get(k) or {}; sp,rp,st=safe_pi(d.get("sessionFile"))
    out.append({"id":k,"callIds":cids.get(k,[]),"status":str(d.get("status") or ""),"sessionFile":rp,"mtimeMs":int(st.st_mtime*1000) if st else None,"exists":sp is not None})
  print(json.dumps(out)); sys.exit(0)
if args is None and not ans: print("null"); sys.exit(0)
rid=aid or (args.get("resume") if isinstance(args,dict) and isinstance(args.get("resume"),str) else "")
rec=recs.get(rid) if rid else None
sp,rel_sp,sp_st=safe_pi(rec.get("sessionFile") if isinstance(rec,dict) else None)
if not sp and isinstance(args,dict) and isinstance(args.get("prompt"),str):
  pr=args["prompt"].strip()[:200]; want=json.dumps(pr)[1:-1] if pr else ""
  if want:
    pdir=os.path.dirname(parent); best=(None,None,None,-1)
    for d in ([os.path.join(pdir,sid)] if sid else [])+[pdir]:
      if not is_safe_dir(d) or not is_under_root(d,real_root): continue
      rd=os.path.realpath(d)
      for n in safe_listdir(rd):
        if not n.endswith(".jsonl"): continue
        fp,fr,fst=safe_pi(os.path.join(rd,n))
        if not fp or not fst or fp==parent: continue
        hd=read_safe_text(ROOT_REL,fp,262144)
        if not hd: continue
        try: hdr=json.loads(hd.split("\\n",1)[0])
        except Exception: continue
        ps=hdr.get("parentSession") if isinstance(hdr,dict) else None
        if isinstance(ps,str) and safe_pi(ps)[0]==parent and want in hd and fst.st_mtime>best[3]:
          best=(fp,fr,fst,fst.st_mtime)
    sp,rel_sp,sp_st=best[:3]
if not sp or not sp_st: print("null"); sys.exit(0)
fin=(rec.get("status") not in ("queued","running")) if isinstance(rec,dict) else (ans and not bg)
at=(rec.get("type") if isinstance(rec,dict) else None) or (args.get("subagent_type") if isinstance(args,dict) else None)
desc=(rec.get("description") if isinstance(rec,dict) else None) or (args.get("description") if isinstance(args,dict) else None)
print(json.dumps({"file":rel_sp,"agentType":at,"description":desc,"finished":fin,"mtimeMs":int(sp_st.st_mtime*1000)}))
`.trim()
