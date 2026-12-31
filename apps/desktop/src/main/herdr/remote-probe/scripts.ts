/**
 * Shared Python remote-probe primitives (`safe_fs`, atomic `0600` I/O, read-only
 * SQLite, bounded zstd decompression, link stubbing, Pi skill title cleanup,
 * timestamp parsing) and bounded search prefilter script.
 */

/**
 * Standalone reusable helper defining `resolve_safe_transcript_rel`,
 * `open_safe_transcript_detail`, and `open_safe_transcript`.
 * Enforces `$HOME/<root_rel>` containment (supporting symlinked `$HOME`),
 * segment-by-segment `os.lstat` symlink rejection, `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`,
 * `S_ISREG`, `st_nlink == 1`, `fstat` dev/ino match, and `realpath` `commonpath`.
 * Exit codes: `0` ok, `10` policy failure, `11` missing, `12` OS error.
 */
export const PYTHON_OPEN_SAFE_HELPER = `
def _walk_safe_dirs(base,segs):
  cur=base
  for seg in segs:
    cur=os.path.join(cur,seg)
    try: st=os.lstat(cur)
    except FileNotFoundError: return None,11,"ENOENT"
    except OSError: return None,12,"IO_ERROR"
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode): return None,10,"UNSAFE_DIR"
  return cur,0,"OK"
def resolve_safe_transcript_rel(root_rel,raw_path):
  for v in (root_rel,raw_path):
    if not v or "\\x00" in v or "\\\\" in v or any(ord(c)<32 or ord(c)==127 for c in v): return None,None,"INVALID_PATH"
    if ".." in v.split("/"): return None,None,"INVALID_SEGMENT"
  rsegs=[s for s in root_rel.split("/") if s]
  if not rsegs or any(s in (".","..") for s in rsegs): return None,None,"INVALID_PATH"
  p=raw_path[2:] if raw_path.startswith("~/") else raw_path
  hraw=os.path.expanduser("~"); home=os.path.realpath(hraw)
  rroot,uroot=os.path.join(home,*rsegs),os.path.join(hraw,*rsegs); root=os.path.realpath(rroot)
  if os.path.isabs(p):
    rel=next((p[len(pf)+1:] for pf in (root,rroot,uroot) if p.startswith(pf+os.sep)),None)
    if rel is None: return None,None,"OUTSIDE_ROOT"
  else:
    if not p.startswith(root_rel+"/"): return None,None,"OUTSIDE_ROOT"
    rel=p[len(root_rel)+1:]
  if not rel or rel.startswith("/") or os.path.isabs(rel) or any(not s or s in (".","..") for s in rel.split("/")): return None,None,"INVALID_SEGMENT"
  return root,rel,"OK"
def open_safe_transcript_detail(root_rel,raw_path):
  root,rel,rsn=resolve_safe_transcript_rel(root_rel,raw_path)
  if rsn!="OK": return None,None,10,rsn
  home=os.path.realpath(os.path.expanduser("~"))
  cur,err,rsn=_walk_safe_dirs(home,[s for s in root_rel.split("/") if s])
  if err: return None,None,err,rsn
  rroot=os.path.realpath(cur); segs=rel.split("/")
  cur,err,rsn=_walk_safe_dirs(rroot,segs[:-1])
  if err: return None,None,err,rsn
  cand=os.path.join(cur,segs[-1]); fl=os.O_RDONLY|getattr(os,"O_NOFOLLOW",0)|getattr(os,"O_NONBLOCK",0)
  try:
    lst=os.lstat(cand)
    if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode): return None,None,10,"NOT_REGULAR_FILE"
    if lst.st_nlink!=1: return None,None,10,"HARDLINK_REJECTED"
    rc=os.path.realpath(cand)
    if os.path.commonpath([rroot,rc])!=rroot or rc==rroot: return None,None,10,"ESCAPED_ROOT"
    fd=os.open(cand,fl)
  except FileNotFoundError: return None,None,11,"ENOENT"
  except OSError: return None,None,12,"IO_ERROR"
  try:
    fst=os.fstat(fd)
    if not stat.S_ISREG(fst.st_mode) or fst.st_dev!=lst.st_dev or fst.st_ino!=lst.st_ino: os.close(fd); return None,None,10,"NOT_REGULAR_FILE"
    if fst.st_nlink!=1: os.close(fd); return None,None,10,"HARDLINK_REJECTED"
    rc2=os.path.realpath(cand)
    if os.path.commonpath([rroot,rc2])!=rroot or rc2==rroot: os.close(fd); return None,None,10,"ESCAPED_ROOT"
    return fd,fst,0,"OK"
  except OSError: os.close(fd); return None,None,12,"IO_ERROR"
open_safe_transcript=lambda rr,rp:open_safe_transcript_detail(rr,rp)[:3]
`.trim()

/** Symlink-safe directory walk, validated file stat, bounded read, and atomic `0600` write helpers. */
export const PYTHON_SAFE_DIR_HELPERS = `
def safe_lstat(p):
  try: return os.lstat(p)
  except OSError: return None
def safe_listdir(p):
  try: return os.listdir(p)
  except OSError: return []
is_safe_dir=lambda p:bool((st:=safe_lstat(p)) and not stat.S_ISLNK(st.st_mode) and stat.S_ISDIR(st.st_mode))
def is_safe_chain(base,segs):
  cur=base
  if not is_safe_dir(cur): return False
  for s in segs:
    cur=os.path.join(cur,s)
    if not is_safe_dir(cur): return False
  return True
def is_under_root(p,root):
  try: rp=os.path.realpath(p); return os.path.commonpath([root,rp])==root and rp!=root
  except (OSError,ValueError): return False
def validate_safe_file_stat(root_rel,cand):
  root,rel,rsn=resolve_safe_transcript_rel(root_rel,cand)
  if rsn!="OK" or not root or not rel: return None,None,None
  home=os.path.realpath(os.path.expanduser("~")); rsegs=[s for s in root_rel.split("/") if s]
  if not is_safe_chain(home,rsegs): return None,None,None
  rroot=os.path.realpath(os.path.join(home,*rsegs)); segs=rel.split("/")
  cur,err,_=_walk_safe_dirs(rroot,segs[:-1])
  if err: return None,None,None
  leaf=os.path.join(cur,segs[-1]); lst=safe_lstat(leaf)
  if not lst or stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode) or lst.st_nlink!=1 or not is_under_root(leaf,rroot): return None,None,None
  return leaf,f"{root_rel}/{rel}",lst
validate_safe_file_under=lambda rr,c:validate_safe_file_stat(rr,c)[:2]
def read_safe_text(root_rel,raw_path,max_b):
  fd,_,err=open_safe_transcript(root_rel,raw_path)
  if err!=0 or fd is None: return None
  try:
    cs,rem=[],max_b
    while rem>0:
      ch=os.read(fd,min(65536,rem))
      if not ch: break
      cs.append(ch); rem-=len(ch)
    return b"".join(cs).decode("utf-8","replace")
  except OSError: return None
  finally: os.close(fd)
def write_all_fd(fd,data):
  mv,w=memoryview(data),0
  while w<len(data): w+=os.write(fd,mv[w:])
def atomic_write_0600(dest,data,fsync=False):
  tmp=f"{dest}.vela-tmp-{os.getpid()}-{os.urandom(6).hex()}"
  tfd=os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|getattr(os,"O_NOFOLLOW",0),0o600)
  try:
    write_all_fd(tfd,data)
    if fsync: os.fsync(tfd)
    os.close(tfd); tfd=-1; os.replace(tmp,dest)
  except Exception:
    if tfd>=0:
      try: os.close(tfd)
      except OSError: pass
    try: os.unlink(tmp)
    except OSError: pass
    raise
`.trim()

/** Read-only SQLite opener rejecting symlinks/escapes and avoiding `-wal`/`-shm` sidecars. */
export const PYTHON_RO_SQLITE_HELPER = `
def open_ro_sqlite(db_path,allowed_root=None):
  st=safe_lstat(db_path)
  if not st or stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode): return None
  if allowed_root is not None:
    try:
      if os.path.commonpath([allowed_root,os.path.realpath(db_path)])!=allowed_root: return None
    except (OSError,ValueError): return None
  hw=os.path.exists(db_path+"-wal") or os.path.exists(db_path+"-shm")
  try: conn=sqlite3.connect(f"file:{quote(db_path,safe='/')}?mode=ro"+("" if hw else "&immutable=1"),uri=True,timeout=1.5)
  except sqlite3.OperationalError:
    if hw and not (os.path.exists(db_path+"-wal") or os.path.exists(db_path+"-shm")): conn=sqlite3.connect(f"file:{quote(db_path,safe='/')}?mode=ro&immutable=1",uri=True,timeout=1.5); hw=False
    else: raise
  if hw:
    try: conn.execute("PRAGMA query_only = ON")
    except Exception: pass
  return conn
def run_ro_sqlite(db_path,allowed_root,fn):
  conn=None
  try:
    conn=open_ro_sqlite(db_path,allowed_root)
    if conn: fn(conn)
  except Exception: pass
  finally:
    if conn:
      try: conn.close()
      except Exception: pass
`.trim()

/** Oversized-line branch-link stubber preserving Claude `uuid`/`parentUuid` and Pi `id`/`parentId` chains. */
export const PYTHON_LINK_STUB_HELPER = `
LINK_RE,SIDECHAIN_RE=re.compile(r'"(uuid|parentUuid|id|parentId)"\\s*:\\s*(null|"([^"\\\\]{1,128})")'),re.compile(r'"isSidechain"\\s*:\\s*true')
def stub_oversized_link(raw_line,skip_sidechain=False):
  s=raw_line[:65536].decode("utf-8","ignore")+(("\\n"+raw_line[-16384:].decode("utf-8","ignore")) if len(raw_line)>65536 else "")
  if skip_sidechain and SIDECHAIN_RE.search(s): return None
  fd={}
  for m in LINK_RE.finditer(s):
    if m.group(1) not in fd: fd[m.group(1)]=None if m.group(2)=="null" else m.group(3)
  if fd.get("uuid"): return json.dumps({"type":"progress","uuid":fd["uuid"],"parentUuid":fd.get("parentUuid")},separators=(",",":")).encode("utf-8")
  if fd.get("id"): return json.dumps({"type":"custom","id":fd["id"],"parentId":fd.get("parentId")},separators=(",",":")).encode("utf-8")
  return None
`.trim()

/** Bounded `.jsonl.zst` reader trying Python 3.14 `compression.zstd`, `zstandard`, then argv-only `zstd -dc --memory=32MB`. */
export const PYTHON_ZSTD_DECOMPRESS_HELPER = `
def read_fd_bounded(fd,max_b):
  cs,tot=[],0
  while True:
    ch=os.read(fd,65536)
    if not ch: return b"".join(cs),tot
    tot+=len(ch)
    if tot>max_b: return None,tot
    cs.append(ch)
def _drain_stream(rfn,max_out):
  out=bytearray()
  while True:
    ch=rfn(65536)
    if not ch: return bytes(out)
    out.extend(ch)
    if len(out)>max_out: return None
def decompress_zstd_bytes(comp,max_out=32*1024*1024):
  if not comp: return b""
  try:
    import io as _io
    from compression import zstd as _sz
    with _sz.ZstdFile(_io.BytesIO(comp),"rb") as r: return _drain_stream(r.read,max_out)
  except ImportError: pass
  except Exception: return None
  try:
    import zstandard as _zp
    with _zp.ZstdDecompressor().stream_reader(comp) as r: return _drain_stream(r.read,max_out)
  except ImportError: pass
  except Exception: return None
  try:
    import subprocess as _sp,threading as _th
    proc=_sp.Popen(["zstd","-dc","--memory=32MB"],stdin=_sp.PIPE,stdout=_sp.PIPE,stderr=_sp.DEVNULL)
    def _feed():
      try:
        if proc.stdin: proc.stdin.write(comp); proc.stdin.close()
      except Exception: pass
    th=_th.Thread(target=_feed,daemon=True); th.start()
    try:
      out=_drain_stream(proc.stdout.read,max_out) if proc.stdout else b""
      if out is None: proc.kill(); proc.wait(); th.join(timeout=1.0); return None
      rc=proc.wait(timeout=10); th.join(timeout=1.0); return out if rc==0 else None
    except Exception:
      try: proc.kill(); proc.wait()
      except Exception: pass
      th.join(timeout=1.0); return None
  except Exception: return None
def read_zstd_delta_lines(fd,off,max_d,max_c=16*1024*1024,max_o=32*1024*1024):
  if os.fstat(fd).st_size>max_c: raise OSError("zstd transcript exceeds compressed size cap")
  comp,_=read_fd_bounded(fd,max_c)
  if comp is None: raise OSError("zstd transcript exceeds compressed size cap")
  if not comp: return [],0,False
  raw=decompress_zstd_bytes(comp,max_o)
  if raw is None: raise OSError("failed to decompress .jsonl.zst (install zstd or Python zstandard/3.14)")
  rlen=len(raw)
  if off>=rlen: return [],rlen,False
  end=min(rlen,off+max_d); cb=raw[off:end]
  if end<rlen:
    lnl=cb.rfind(b"\\n")
    if lnl>=0: lim=lnl+1
    else: nnl=raw.find(b"\\n",end); cb=raw[off:] if nnl<0 else raw[off:nnl+1]; lim=len(cb)
  else: lim=len(cb)
  out,cur=[],0
  while cur<lim:
    nl=cb.find(b"\\n",cur,lim)
    if nl<0:
      re_=lim-1 if lim>cur and cb[lim-1]==13 else lim
      if re_>cur: out.append((cb[cur:re_].decode("utf-8","replace"),off+lim))
      break
    out.append((cb[cur:(nl-1 if nl>cur and cb[nl-1]==13 else nl)].decode("utf-8","replace"),off+nl+1)); cur=nl+1
  return out,off+lim,(off+lim)<rlen
`.trim()

/** Pi `<skill ...>...</skill>` linear title cleaner. Requires `re`. */
export const PYTHON_PI_SKILL_TITLE_HELPER = `
PI_SKILL_NAME_RE=re.compile(r'\\bname=(?:"([^"\\s<>]+)"|\\'([^\\'\\s<>]+)\\')')
def clean_pi_user_prompt(text):
  rest,fs=text,""
  while True:
    rest=rest.lstrip()
    if not rest.startswith("<skill") or len(rest)<=6 or not rest[6].isspace(): break
    gt=rest.find(">",6)
    if not fs:
      nm=PI_SKILL_NAME_RE.search(rest[6:] if gt<0 else rest[6:gt])
      if nm: fs=(nm.group(1) or nm.group(2) or "").strip()
    if gt<0: rest=""; break
    ci=rest.find("</skill>",gt+1)
    if ci<0: rest=""; break
    rest=rest[ci+8:]
  pr=rest.strip(); return (pr,"") if pr else (("",f"/skill:{fs}") if fs else ("",""))
`.trim()

/** Timestamp & non-negative int helpers shared by past-sessions and usage sync. Requires `re`, `datetime`. */
export const PYTHON_TIME_HELPER = `
FRAC_SEC_RE=re.compile(r"\\.(\\d+)")
non_neg_int=lambda v:int(v) if isinstance(v,(int,float)) and not isinstance(v,bool) and v>0 else 0
def parse_iso_ms(v):
  if not isinstance(v,str) or not v.strip(): return None
  s=v.strip(); s=s[:-1]+"+00:00" if s.endswith("Z") else s
  s=FRAC_SEC_RE.sub(lambda m:"."+(m.group(1)+"000000")[:6],s,count=1)
  try: return int(datetime.fromisoformat(s).timestamp()*1000)
  except Exception: return None
def parse_ts_ms(v,fb):
  if isinstance(v,(int,float)) and not isinstance(v,bool) and v>0: return int(v) if v>1e11 else int(v*1000)
  ms=parse_iso_ms(v); return int(fb) if ms is None else ms
`.trim()

/** Engine-agnostic bounded tail pre-filter script for remote SSH transcript search. */
export const REMOTE_PYTHON_SEARCH_PREFILTER_SCRIPT = `
import json,os,re,stat,sys,unicodedata
${PYTHON_OPEN_SAFE_HELPER}
${PYTHON_LINK_STUB_HELPER}
${PYTHON_ZSTD_DECOMPRESS_HELPER}
fold=lambda s:s.lower() if s.isascii() else "".join(c for c in unicodedata.normalize("NFD",s) if not(0x0300<=ord(c)<=0x036F)).lower()
def collect_strs(lns):
  out=[]
  for ln in lns:
    try: st=[json.loads(ln.decode("utf-8","replace"))]
    except Exception: continue
    while st:
      c=st.pop()
      if isinstance(c,str) and c: out.append(c)
      elif isinstance(c,dict): st.extend(v for v in c.values() if isinstance(v,(str,dict,list)))
      elif isinstance(c,list): st.extend(v for v in c if isinstance(v,(str,dict,list)))
  return "\\n".join(out)
matches=lambda rt,rl,ts:all(t in fold(rt) for t in ts) or ("\\\\" in rt and bool(dec:=collect_strs(rl)) and all(t in fold(dec) for t in ts))
spec=json.loads(sys.argv[1]); targets,terms=spec.get("targets",[]),[fold(t) for t in spec.get("terms",[]) if isinstance(t,str) and t]
mb,mr,ml=max(65536,min(8*1024*1024,int(spec.get("maxFileBytes",4194304)))),max(131072,min(4*1024*1024,int(spec.get("maxResponseBytes",3145728)))),max(16384,min(1024*1024,int(spec.get("maxLineBytes",262144))))
ptc=max(65536,min(mr,int(spec.get("maxPerTargetBytes",786432))))
if not targets or not terms: print('{"candidates":[]}'); sys.exit(0)
elen=lambda it:len(json.dumps(it,ensure_ascii=False,separators=(",",":")).encode("utf-8"))
cands,used=[],32
for it in targets:
  rem=mr-used
  if rem<128: break
  addr,rrel,rp=it.get("address",""),it.get("rootRel",""),it.get("path","")
  fd,fst,err=open_safe_transcript(rrel,rp)
  if err: continue
  try:
    sz=fst.st_size
    if sz<=0: continue
    if rp.lower().endswith(".jsonl.zst"):
      if sz>16*1024*1024: continue
      comp,_=read_fd_bounded(fd,16*1024*1024); full=decompress_zstd_bytes(comp,32*1024*1024) if comp else None
      if not full: continue
      data=full[-mb:] if len(full)>mb else full
      if len(full)>mb:
        nl=data.find(b"\\n")
        if nl<0: continue
        data=data[nl+1:]
    else:
      st,buf=max(0,sz-mb),bytearray(); pos=st
      while pos<sz:
        ch=os.pread(fd,min(262144,sz-pos),pos)
        if not ch: break
        buf.extend(ch); pos+=len(ch)
      data=bytes(buf)
      if st>0:
        nl=data.find(b"\\n")
        if nl<0: continue
        data=data[nl+1:]
    if not data: continue
    lns=[ln if len(ln)<=ml else stub_oversized_link(ln) for ln in data.split(b"\\n") if ln]
    lns=[ln for ln in lns if ln]
    if not lns: continue
    txt=b"\\n".join(lns).decode("utf-8","replace")
    if not matches(txt,lns,terms): continue
    cap,ci=min(rem,ptc),{"address":addr,"text":txt}; enc=elen(ci)
    if enc>cap:
      kr,ap=[],0
      for ln in reversed(lns):
        if ap+len(ln)+1>cap:
          if kr: break
          continue
        kr.append(ln); ap+=len(ln)+1
      kr.reverse()
      while kr:
        txt=b"\\n".join(kr).decode("utf-8","replace"); ci={"address":addr,"text":txt}; enc=elen(ci)
        if enc<=cap: break
        kr=kr[max(1,len(kr)//4):]
      if not kr or enc>cap or not matches(txt,kr,terms): continue
    used+=enc+1; cands.append(ci)
  finally: os.close(fd)
print(json.dumps({"candidates":cands},ensure_ascii=False,separators=(",",":")))
`.trim()

/** Mode-dispatched Python helper (`cx`, `agy-linux`, `agy-darwin`) for 1-RTT `LookScript`. */
export const REMOTE_LOOK_PYTHON_HELPER = (
  maxCodexLocks: number,
  maxFdEntries: number,
  maxLsofBytes: number,
): string =>
  `
import errno,json,os,re,stat,subprocess,sys
mode,args=sys.argv[1],sys.argv[2:]
hraw=os.path.expanduser("~"); home=os.path.realpath(hraw)
ok_reg=lambda st:not stat.S_ISLNK(st.st_mode) and stat.S_ISREG(st.st_mode) and st.st_nlink==1
if mode=="cx":
  root=os.path.join(home,".codex"); croot=os.path.realpath(root) if os.path.isabs(home) and os.path.lexists(root) else None
  if not os.path.isabs(home) or (croot and not croot.startswith(home+"/")): print("CX_DAEMON\\terror\\nCX_LM_ERR\\t1"); sys.exit(0)
  def rd_d():
    if not croot: print("CX_DAEMON\\tnone"); return
    for nm in ("app-server.pid","daemon.pid"):
      p=os.path.join(root,"app-server-daemon",nm)
      if not os.path.lexists(p): continue
      try:
        st=os.lstat(p)
        if not ok_reg(st) or os.path.realpath(p)!=p or not(0<st.st_size<=4096): print("CX_DAEMON\\terror"); return
        with os.fdopen(os.open(p,os.O_RDONLY|getattr(os,"O_NOFOLLOW",0)|os.O_NONBLOCK),"rb") as f: raw=f.read(4097).decode("utf-8","replace")
        pid=(rec.get("pid") if isinstance(rec:=json.loads(raw),dict) else None) if len(raw.encode("utf-8"))<=4096 else None
        print(f"CX_DAEMON\\tpid\\t{pid}" if isinstance(pid,int) and not isinstance(pid,bool) and 0<pid<=2147483647 else "CX_DAEMON\\terror"); return
      except Exception: print("CX_DAEMON\\terror"); return
    print("CX_DAEMON\\tnone")
  def rd_l():
    ld=os.path.join(root,"thread-writer-locks")
    if not croot or not os.path.isdir(ld): print("CX_LM_OK\\t1"); return
    try:
      if os.path.islink(ld) or not (al:=os.path.realpath(ld)).startswith(croot+"/") or len(nms:=[n for n in os.listdir(ld) if n.endswith(".lock")])>${maxCodexLocks}: print("CX_LM_ERR\\t1"); return
      rows=[]
      for n in nms:
        rp=os.path.join(hraw,".codex","thread-writer-locks",n); st=os.lstat(rp); rl=os.path.realpath(rp)
        if not ok_reg(st) or os.path.dirname(rl)!=al or os.path.basename(rl)!=n: print("CX_LM_ERR\\t1"); return
        ms=max(st.st_mtime_ns,st.st_ctime_ns)/1e6; rows.append(f"CX_LM\\t{ms:.3f}\\t{rp}")
        if rl!=rp: rows.append(f"CX_LM\\t{ms:.3f}\\t{rl}")
      for r in rows: print(r)
      print("CX_LM_OK\\t1")
    except Exception: print("CX_LM_ERR\\t1")
  rd_d(); rd_l(); sys.exit(0)
if not os.path.isabs(hraw):
  for a in args: print(f"AGY_ERR\\t{a}")
  sys.exit(0)
al_p,al_db=os.path.realpath(os.path.join(hraw,".gemini","antigravity-cli","presence")),os.path.realpath(os.path.join(hraw,".gemini","antigravity-cli","conversations"))
up=r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
l_re,d_re=re.compile(rf"^{up}\\.lock$",re.I),re.compile(rf"^{up}\\.db(?:-wal|-shm)?$",re.I)
is_p=lambda p:os.path.basename(os.path.dirname(p))=="presence" and bool(l_re.match(os.path.basename(p)))
is_d=lambda p:os.path.basename(os.path.dirname(p))=="conversations" and bool(d_re.match(os.path.basename(p)))
def emit_a(pid,lks,dbs,bad):
  if lks: print("\\n".join(f"AGY_LOCK\\t{pid}\\t{v}" for v in lks))
  elif bad: print(f"AGY_ERR\\t{pid}")
  elif dbs: print("\\n".join(f"AGY_DB\\t{pid}\\t{v}" for v in dbs))
  else: print(f"AGY_NONE\\t{pid}")
def chk_db(p,hs=None):
  pr=os.path.realpath(os.path.dirname(p)) if hs is None else os.path.dirname(os.path.abspath(p))
  if os.path.islink(p): return (None,pr==al_db)
  try:
    fs=os.lstat(p); rl=os.path.realpath(p); bs=os.path.basename(rl)
    if os.path.dirname(rl)!=al_db: return (None,False)
    if ok_reg(fs) and (hs is None or (fs.st_dev==hs.st_dev and fs.st_ino==hs.st_ino)) and d_re.match(bs): return (f".gemini/antigravity-cli/conversations/{bs}",False)
    return (None,True)
  except OSError: return (None,pr==al_db)
if mode=="agy-linux":
  for a in args:
    if not a.isdigit(): continue
    pid=int(a)
    try: ents=os.listdir(f"/proc/{pid}/fd")
    except OSError: print(f"AGY_ERR\\t{pid}"); continue
    if len(ents)>${maxFdEntries}: print(f"AGY_ERR\\t{pid}"); continue
    out,dbs,db_bad,err=[],[],False,False
    for fd in ents:
      fp=f"/proc/{pid}/fd/{fd}"
      try: tgt=os.readlink(fp)
      except OSError as e:
        if e.errno==errno.ENOENT: continue
        err=True; break
      if tgt.endswith(" (deleted)"):
        dp=tgt[:-10]
        if is_p(dp): err=True; break
        if is_d(dp) and os.path.dirname(dp)==al_db: db_bad=True
        continue
      if not is_p(tgt):
        if is_d(tgt):
          try: hs=os.stat(fp)
          except OSError: hs=None
          if hs is not None:
            v,bad=chk_db(tgt,hs)
            if v: dbs.append(v)
            elif bad: db_bad=True
          elif os.path.dirname(os.path.abspath(tgt))==al_db: db_bad=True
        continue
      try:
        hs,fs=os.stat(fp),os.stat(tgt)
        if not ok_reg(fs) or fs.st_dev!=hs.st_dev or fs.st_ino!=hs.st_ino or not re.search(rf"^lock:\\s+\\d+:\\s+(?:FLOCK|POSIX)\\s+ADVISORY\\s+WRITE\\s+{pid}\\s+[0-9a-fA-F]+:[0-9a-fA-F]+:{fs.st_ino}\\s+0\\s+EOF\\s*$",open(f"/proc/{pid}/fdinfo/{fd}").read(),re.M) or os.readlink(fp)!=tgt or os.path.islink(tgt) or os.path.dirname(rl:=os.path.realpath(tgt))!=al_p: err=True; break
        out.append(f".gemini/antigravity-cli/presence/{os.path.basename(rl)}")
      except OSError: err=True; break
    print(f"AGY_ERR\\t{pid}") if err else emit_a(pid,out,dbs,db_bad)
  sys.exit(0)
def parse_lsof(txt):
  if not txt or len(txt)>${maxLsofBytes} or not txt.endswith("\\n"): return None
  recs,pid,cur=[],None,None
  def fl():
    nonlocal cur
    if cur is None: return True
    if cur["fd"].isdigit() and "n" not in cur: return False
    recs.append(cur); cur=None; return len(recs)<=${maxFdEntries}*16
  for ln in txt[:-1].split("\\n"):
    if not ln: continue
    t,v=ln[0],ln[1:]
    if t=="p":
      if not fl() or not v.isdigit(): return None
      pid=int(v)
    elif t=="f":
      if pid is None or not fl(): return None
      cur={"pid":pid,"fd":v}
    elif cur is not None and t in ("D","i","n"): cur[t]=v
  return recs if fl() else None
def chk_dlk(p,ds,is_):
  try:
    ls=os.lstat(p)
    if not ok_reg(ls) or ls.st_dev!=int(ds,0) or ls.st_ino!=int(is_,10): return None
    try: os.close(os.open(p,os.O_RDONLY|getattr(os,"O_NOFOLLOW",0)|os.O_NONBLOCK|0x10)); return None
    except OSError as e:
      if e.errno!=errno.EAGAIN: return None
    rl=os.path.realpath(p); return f".gemini/antigravity-cli/presence/{os.path.basename(rl)}" if os.path.dirname(rl)==al_p else None
  except Exception: return None
pids=[a for a in args if a.isdigit()]
if not pids: sys.exit(0)
try: res=subprocess.run(["/usr/sbin/lsof","-nPwX","-FpfDin","-a","-p",",".join(pids),"-d","0-9999"],capture_output=True,text=True,timeout=3)
except Exception: res=None
all_r=((parse_lsof(res.stdout) if res.stdout else []) if res and res.returncode in (0,1) else None)
if all_r is None:
  for a in pids: print(f"AGY_ERR\\t{a}")
  sys.exit(0)
by_pid={}
for r in all_r: by_pid.setdefault(r["pid"],[]).append(r)
for a in pids:
  pid=int(a); recs=by_pid.get(pid)
  if not recs or len(recs)>${maxFdEntries}: print(f"AGY_ERR\\t{pid}"); continue
  lks=[r for r in recs if r["fd"].isdigit() and "n" in r and is_p(r["n"])]
  if lks:
    ver,ok=[],True
    for r in lks:
      nm,ds,is_=r.get("n"),r.get("D"),r.get("i"); c1=chk_dlk(nm,ds,is_) if nm and ds and is_ else None
      if not c1: ok=False; break
      try: ow=subprocess.run(["/usr/sbin/lsof","-nPwX","-FpfDin","--",nm],capture_output=True,text=True,timeout=3)
      except Exception: ok=False; break
      ows=parse_lsof(ow.stdout) if ow.returncode==0 else None
      if (c2:=chk_dlk(nm,ds,is_) if ows and len(ows)==1 and ows[0]==r else None)!=c1: ok=False; break
      ver.append(c2)
    emit_a(pid,ver if ok else [],[],not (ok and ver)); continue
  dps=sorted({r["n"] for r in recs if r["fd"].isdigit() and "n" in r and is_d(r["n"])})
  if len(dps)>128: print(f"AGY_ERR\\t{pid}"); continue
  dbs,ok=[],True
  for p in dps:
    if not os.path.isabs(p): continue
    v,bad=chk_db(p)
    if bad: ok=False; break
    if v: dbs.append(v)
  emit_a(pid,[],dbs,not ok)
`.trim()

/** Remote Python byte-window reader body (uses `open_safe_transcript` from `open_safe`). */
export const REMOTE_BYTE_WINDOW_PYTHON_BODY = `
def run(spec):
  fd,fst,err=open_safe_transcript(spec["rootRel"],spec["path"])
  if err==11: return {"enoent":True}
  if err: return {"err":err}
  mode,cur,ps=spec["mode"],int(spec["cursor"]),max(1,int(spec["pageSize"]))
  tb,mlb,mjb,fph=max(1024,int(spec["targetBytes"])),max(65536,int(spec["maxLineBytes"])),max(131072,int(spec["maxJsonBytes"])),spec.get("fpHex") or ""
  CH,FP,HB,TB=262144,4096,65536,4096
  try:
    sz,dev,ino=fst.st_size,str(fst.st_dev),str(fst.st_ino)
    def pread(pos,ln):
      out=bytearray()
      while len(out)<ln and (ch:=os.pread(fd,ln-len(out),pos+len(out))): out.extend(ch)
      return bytes(out)
    rfp=lambda ep:"" if ep<=0 else pread(ep-min(FP,ep),min(FP,ep)).hex()
    def fnl(p,rev):
      while (p>0 if rev else p<sz):
        s=max(0,p-CH) if rev else p; b=pread(s,(p-s) if rev else min(CH,sz-p))
        if not b: return -1
        if (i:=b.rfind(b"\\n") if rev else b.find(b"\\n"))>=0: return s+i
        p=s if rev else p+len(b)
      return -1
    def enc_ov(s,e):
      ln=e-s; it={"byteStart":s,"byteEnd":e,"oversized":True,"head":base64.b64encode(pread(s,min(HB,ln))).decode("ascii"),"tail":base64.b64encode(pread(e-min(TB,ln),min(TB,ln))).decode("ascii")}
      return it,len(json.dumps(it,separators=(",",":")).encode("utf-8"))
    def enc_sp(s,e):
      if e<=s: return None,0
      if e-s>mlb: return enc_ov(s,e)
      if not (raw:=pread(s,e-s).rstrip(b"\\r")): return None,0
      it={"byteStart":s,"byteEnd":e,"text":raw.decode("utf-8","replace")}; el=len(json.dumps(it,separators=(",",":")).encode("utf-8"))
      return enc_ov(s,e) if el>mjb-512 else (it,el)
    if mode=="after":
      if sz<cur or (fph and cur>0 and rfp(cur)!=fph): return {"reset":True}
      if sz==cur: return {"fileSize":sz,"dev":dev,"ino":ino,"windowStartByte":cur,"windowEndByte":cur,"fingerprint":fph or rfp(cur),"lines":[]}
      lns,pos,used,cnt=[],cur,0,0
      while pos<sz and cnt<ps and (nl:=fnl(pos,False))>=0:
        it,est=enc_sp(pos,nl)
        if lns and (used+est+256>mjb or pos-cur>=tb): break
        if it is not None: lns.append(it); used+=est+1
        pos,cnt=nl+1,cnt+1
        if pos-cur>=tb: break
      return {"fileSize":sz,"dev":dev,"ino":ino,"windowStartByte":cur,"windowEndByte":pos,"fingerprint":rfp(pos),"lines":lns}
    if mode=="before" and sz<cur: return {"reset":True}
    wend=(0 if sz<=0 else (fnl(sz,True)+1)) if mode=="tail_open" else cur
    if wend<=0: return {"fileSize":sz,"dev":dev,"ino":ino,"windowStartByte":0,"windowEndByte":0,"fingerprint":"","lines":[]}
    rev,pos,used,cnt=[],wend,0,0
    while pos>0 and cnt<ps:
      le=pos-1; ls=(pnl+1 if (pnl:=fnl(le,True))>=0 else 0); it,est=enc_sp(ls,le)
      if cnt>0 and used+est+256>mjb: break
      if it is not None: rev.append(it); used+=est+1
      pos,cnt=ls,cnt+1
      if wend-pos>=tb: break
    rev.reverse()
    return {"fileSize":sz,"dev":dev,"ino":ino,"windowStartByte":pos,"windowEndByte":wend,"fingerprint":rfp(wend),"lines":rev}
  finally: os.close(fd)
`.trim()
