/**
 * Host-side remote SSH shadow-git checkpoint backend powered by `runRemoteOp`.
 */

import type { HerdrExecOptions, HerdrExecResult } from '../../shared/herdr.ts'
import type {
  HerdrRewindFilePreview,
  HerdrRewindFileStatus,
  HerdrRewindPreview,
} from '../../shared/herdr-rewind.ts'
import { computeLineDiff } from '../../shared/line-diff.ts'
import {
  defineRemotePythonOp,
  rethrowDomainRemoteOpError,
  runRemoteOp,
} from './remote-probe/runner.ts'
import {
  MAX_DIFF_ROWS_PER_FILE,
  MAX_PREVIEW_FILE_BYTES,
  MAX_PREVIEW_FILES,
  WorkspaceContainmentError,
} from './workspace-path-guard.ts'
import { assertValidMachineName } from './worktree-exec.ts'

const [TIMEOUT_SEC, COALESCE_MS, NON_GIT_TTL, MAX_NON_GIT, MAX_RECENT] = [
  30, 1_500, 60_000, 256, 64,
]
export const TREE_HASH_RE = /^[0-9a-f]{40,64}$/

const CHECKPOINT_OP = defineRemotePythonOp<
  Record<string, unknown>,
  Record<string, unknown>
>({
  name: 'checkpoint',
  imports: 'import hashlib,json,math,os,re,secrets,shutil,stat,subprocess,time',
  libs: ['safe_dir'],
  body: `
TREE_RE,EXCL_RE,VANISH_RE=re.compile(r"^[0-9a-f]{40,64}$"),re.compile(r"([*?\\[\\]\\\\!#])"),re.compile(r"unable to (?:stat|index)|No such file",re.I)
BIG_B,MAX_UNTR,KEEP_CNT,KEEP_MS,GIT_TO,LOCK_TTL,MAX_PREV=8*1024*1024,20000,400,30*24*3600*1000,30,60,3*1024*1024
OK_MODES=("000000","100644","100755")
class UnsafePathError(Exception):
  def __init__(self,path,msg): super().__init__(msg); self.path=path
def git_env(ex=None):
  e=os.environ.copy()
  if ex: e.update(ex)
  e["GIT_TERMINAL_PROMPT"]="0"; e["GIT_OPTIONAL_LOCKS"]="0"; return e
def run_git(args,cwd,ex=None,check=True):
  cmd=args[0] if args else ""
  try: p=subprocess.run(["git",*args],cwd=cwd,env=git_env(ex),stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=GIT_TO)
  except subprocess.TimeoutExpired as exc: raise RuntimeError(f"git {cmd}: timed out after {GIT_TO}s") from exc
  if check and p.returncode!=0: raise RuntimeError(f"git {cmd}: {p.stderr.decode('utf-8','replace').strip() or f'exit code {p.returncode}'}")
  return p
def check_dir(path,create=False):
  try: st=os.lstat(path)
  except FileNotFoundError:
    if not create: return False
    try: os.mkdir(path,0o700)
    except FileExistsError: pass
    st=os.lstat(path)
  if stat.S_ISLNK(st.st_mode): raise UnsafePathError(path,f"Refusing to traverse symbolic link in shadow store: {path}")
  if not stat.S_ISDIR(st.st_mode): raise UnsafePathError(path,f"Shadow store path is not a directory: {path}")
  return True
def resolve_repo(cwd):
  if not cwd or "\\x00" in cwd or not os.path.isdir(cwd): return None
  p=run_git(["rev-parse","--show-toplevel","--git-dir","--git-common-dir"],cwd,check=False)
  lns=[l for l in p.stdout.decode("utf-8","replace").splitlines() if l] if p.returncode==0 else []
  if len(lns)<3: return None
  rp=lambda v:os.path.realpath(v if os.path.isabs(v) else os.path.join(cwd,v))
  root,gdir,cdir=rp(lns[0]),rp(lns[1]),rp(lns[2])
  vdir=os.path.join(os.path.realpath(os.path.expanduser("~")),".vela"); sdir=os.path.join(vdir,"rewind-shadows")
  return {"root":root,"gitDir":gdir,"commonDir":cdir,"velaDir":vdir,"shadowsDir":sdir,"shadow":os.path.join(sdir,hashlib.sha256(root.encode("utf-8")).hexdigest()[:20])}
senv=lambda r:{"GIT_DIR":r["shadow"],"GIT_WORK_TREE":r["root"],"GIT_INDEX_FILE":os.path.join(r["shadow"],"index")}
def rd_nf(path):
  lst=os.lstat(path)
  if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode) or lst.st_nlink!=1: raise UnsafePathError(path,f"Refusing unsafe shadow store file: {path}")
  fd=os.open(path,os.O_RDONLY|getattr(os,"O_NOFOLLOW",0)|getattr(os,"O_NONBLOCK",0))
  try:
    fst=os.fstat(fd)
    if not stat.S_ISREG(fst.st_mode) or fst.st_nlink!=1 or fst.st_dev!=lst.st_dev or fst.st_ino!=lst.st_ino: raise UnsafePathError(path,f"Refusing unsafe shadow store file: {path}")
    cs=[]
    while (b:=os.read(fd,65536)): cs.append(b)
    return b"".join(cs)
  finally: os.close(fd)
def app_nf(path,data,lbl):
  try:
    lst=os.lstat(path)
    if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode) or lst.st_nlink!=1: raise UnsafePathError(path,f"Refusing unsafe {lbl}: {path}")
  except FileNotFoundError: pass
  fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_APPEND|getattr(os,"O_NOFOLLOW",0),0o600)
  try:
    fst=os.fstat(fd)
    if not stat.S_ISREG(fst.st_mode) or fst.st_nlink!=1: raise UnsafePathError(path,f"Refusing unsafe {lbl}: {path}")
    write_all_fd(fd,data); return os.fstat(fd).st_size
  finally: os.close(fd)
def ensure_shadow(r):
  oum=os.umask(0o077)
  try:
    check_dir(r["velaDir"],True); check_dir(r["shadowsDir"],True); sh=r["shadow"]
    if check_dir(sh,False):
      hp=os.path.join(sh,"HEAD")
      try:
        hst=os.lstat(hp)
        if stat.S_ISLNK(hst.st_mode): raise UnsafePathError(hp,f"Refusing symbolic link in shadow store: {hp}")
        if stat.S_ISREG(hst.st_mode): return
      except FileNotFoundError: pass
    tmp=f"{sh}.tmp-{os.getpid()}-{secrets.token_hex(6)}"; shutil.rmtree(tmp,ignore_errors=True)
    try:
      run_git(["init","-q","--bare",tmp],r["shadowsDir"]); os.chmod(tmp,0o700)
      for k,v in (("core.bare","false"),("gc.auto","0")): run_git(["--git-dir",tmp,"config",k,v],r["shadowsDir"])
      os.makedirs(os.path.join(tmp,"objects","info"),mode=0o700,exist_ok=True); os.makedirs(os.path.join(tmp,"info"),mode=0o700,exist_ok=True)
      open(os.path.join(tmp,"objects","info","alternates"),"w",encoding="utf-8").write(os.path.join(r["commonDir"],"objects")+"\\n")
      et,bex="",os.path.join(r["commonDir"],"info","exclude")
      try:
        if stat.S_ISREG(os.lstat(bex).st_mode): et=open(bex,"r",encoding="utf-8",errors="replace").read()
      except OSError: pass
      open(os.path.join(tmp,"info","exclude"),"w",encoding="utf-8").write(et+("\\n" if et and not et.endswith("\\n") else ""))
      sidx=os.path.join(r["gitDir"],"index")
      try:
        if stat.S_ISREG(os.lstat(sidx).st_mode): open(os.path.join(tmp,"index"),"wb").write(open(sidx,"rb").read())
      except OSError: pass
      open(os.path.join(tmp,"vela-root"),"w",encoding="utf-8").write(r["root"]+"\\n")
      try: os.rename(tmp,sh)
      except OSError:
        shutil.rmtree(tmp,ignore_errors=True); check_dir(sh,False); hst=os.lstat(os.path.join(sh,"HEAD"))
        if stat.S_ISLNK(hst.st_mode) or not stat.S_ISREG(hst.st_mode): raise
    except Exception: shutil.rmtree(tmp,ignore_errors=True); raise
  finally: os.umask(oum)
def rd_log(sh):
  try: raw=rd_nf(os.path.join(sh,"vela-checkpoints.jsonl")).decode("utf-8","replace")
  except FileNotFoundError: return []
  out=[]
  for ln in raw.splitlines():
    if not ln.strip(): continue
    try: p=json.loads(ln)
    except Exception: continue
    if isinstance(p,dict) and isinstance(p.get("at"),(int,float)) and not isinstance(p["at"],bool) and math.isfinite(p["at"]) and isinstance(p.get("tree"),str) and TREE_RE.match(p["tree"]): out.append({"at":p["at"],"tree":p["tree"]})
  return out
def take_snap(r,log_it,now_ms):
  env=senv(r); untr=[t for t in run_git(["ls-files","-o","--exclude-standard","-z"],r["root"],env).stdout.split(b"\\x00") if t]
  if len(untr)>MAX_UNTR: return None
  rb,big=os.fsencode(r["root"]),[]
  for rel_b in untr:
    if b"\\n" in rel_b or b"\\r" in rel_b: continue
    st=safe_lstat(os.path.join(rb,rel_b))
    if st and stat.S_ISREG(st.st_mode) and st.st_size>BIG_B:
      try: big.append("/"+EXCL_RE.sub(r"\\\\\\1",rel_b.decode("utf-8")))
      except UnicodeDecodeError: pass
  if big:
    idir=os.path.join(r["shadow"],"info"); check_dir(idir,True); ep=os.path.join(idir,"exclude"); ex,tr=set(),True
    try: c=rd_nf(ep).decode("utf-8","replace"); tr=not c or c.endswith("\\n"); ex=set(c.splitlines())
    except FileNotFoundError: pass
    add=[]
    for pat in big:
      if not pat or "\\n" in pat or "\\r" in pat or "\\x00" in pat: raise UnsafePathError(ep,"Refusing unsafe exclude pattern")
      if pat not in ex: ex.add(pat); add.append(pat)
    if add: app_nf(ep,(("" if tr else "\\n")+"\\n".join(add)+"\\n").encode("utf-8"),"exclude path")
  lp=os.path.join(r["shadow"],"index.lock")
  try:
    lst=os.lstat(lp)
    if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode): raise UnsafePathError(lp,f"Refusing unsafe shadow lock file: {lp}")
    if time.time()-lst.st_mtime>LOCK_TTL:
      try: os.unlink(lp)
      except FileNotFoundError: pass
  except FileNotFoundError: pass
  ap=run_git(["add","-A","--ignore-errors","--","."],r["root"],env,check=False)
  if ap.returncode!=0 and not VANISH_RE.search(err:=ap.stderr.decode("utf-8","replace").strip()): raise RuntimeError(f"git add: {err or f'exit code {ap.returncode}'}")
  tree=run_git(["write-tree"],r["root"],env).stdout.decode("utf-8","replace").strip()
  if not TREE_RE.match(tree): return None
  cp={"at":now_ms,"tree":tree}
  if log_it:
    p=os.path.join(r["shadow"],"vela-checkpoints.jsonl")
    if app_nf(p,(json.dumps(cp,separators=(",",":"))+"\\n").encode("utf-8"),"checkpoint log path")>=KEEP_CNT*2*80:
      kept=[e for e in rd_log(r["shadow"]) if cp["at"]-e["at"]<KEEP_MS][-KEEP_CNT:]
      atomic_write_0600(p,("\\n".join(json.dumps(e,separators=(",",":")) for e in kept)+"\\n").encode("utf-8"),fsync=True)
  return cp
def assert_dir_rep(root,dabs,raw,dels):
  for wr,dns,fns in os.walk(dabs,followlinks=False):
    if not is_under_root(wr,root): raise UnsafePathError(raw,f"Resolved realpath escapes workspace root: {raw}")
    for nm in dns:
      p=os.path.join(wr,nm); st=os.lstat(p)
      if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode) or not is_under_root(p,root): raise UnsafePathError(raw,f"Refusing unsafe entry inside replaced directory: {raw}")
    for nm in fns:
      p=os.path.join(wr,nm); st=os.lstat(p); rp=os.path.realpath(p)
      if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or os.path.commonpath([root,rp])!=root or rp==root: raise UnsafePathError(raw,f"Refusing unsafe file inside replaced directory: {raw}")
      if (rel:=os.path.relpath(rp,root).replace(os.sep,"/")) not in dels: raise UnsafePathError(raw,f"Refusing to replace directory containing unremoved file: {rel}")
def assert_ws_path(root,raw,status=None,dels=None):
  if not raw or not raw.strip(): raise UnsafePathError(raw,"File path must not be empty")
  if "\\x00" in raw or "\\\\" in raw: raise UnsafePathError(raw,f"Unsafe file path rejected: {raw}")
  if raw.startswith("/") or os.path.isabs(raw): raise UnsafePathError(raw,f"File path escapes workspace root: {raw}")
  segs=raw.split("/")
  if any(not s or s in (".","..") for s in segs): raise UnsafePathError(raw,f"Path traversal outside workspace root is forbidden: {raw}")
  cur=root
  for i,seg in enumerate(segs):
    cur=os.path.join(cur,seg)
    try: st=os.lstat(cur)
    except FileNotFoundError: break
    if stat.S_ISLNK(st.st_mode): raise UnsafePathError(raw,f"Refusing to follow symbolic link inside workspace: {raw}")
    if not is_under_root(cur,root): raise UnsafePathError(raw,f"Resolved realpath escapes workspace root: {raw}")
    fin=i==len(segs)-1
    if not fin and not stat.S_ISDIR(st.st_mode):
      if stat.S_ISREG(st.st_mode) and dels is not None and "/".join(segs[:i+1]) in dels: break
      raise UnsafePathError(raw,f"Parent path is not a directory: {raw}")
    if fin and not stat.S_ISREG(st.st_mode):
      if stat.S_ISDIR(st.st_mode) and status=="added" and dels is not None: assert_dir_rep(root,cur,raw,dels); break
      raise UnsafePathError(raw,f"Target path is not a regular file: {raw}")
  return "/".join(segs)
def dec_gp(pb):
  try: p=pb.decode("utf-8")
  except UnicodeDecodeError: raise UnsafePathError(repr(pb),"Refusing non-UTF-8 file path in checkpoint tree")
  if "\\x00" in p or "\\n" in p or "\\r" in p: raise UnsafePathError(repr(p),f"Refusing control characters in checkpoint path: {p!r}")
  return p
def parse_raw_diff(buf):
  toks,out,i=buf.split(b"\\x00"),[],0
  while i+1<len(toks):
    mb,pb=toks[i],toks[i+1]; i+=2
    if not mb or not pb: continue
    m=mb.decode("utf-8","replace").lstrip(":").split(" "); c=m[4][0] if len(m)>4 and m[4] else "M"
    out.append({"oldMode":m[0] if m else "","newMode":m[1] if len(m)>1 else "","status":"added" if c=="A" else ("deleted" if c=="D" else "modified"),"path":dec_gp(pb)})
  return out
def parse_numstat(buf):
  out=[]
  for tok in buf.split(b"\\x00"):
    ps=tok.split(b"\\t",2)
    if len(ps)<3 or not ps[2]: continue
    bi=ps[0]==b"-" or ps[1]==b"-"
    out.append({"path":dec_gp(ps[2]),"added":0 if bi else int(ps[0]) if ps[0].isdigit() else 0,"removed":0 if bi else int(ps[1]) if ps[1].isdigit() else 0,"binary":bi})
  return out
def assert_safe_diffs(root,ents):
  dels={e["path"] for e in ents if e["status"]=="deleted"}; safe={}
  for e in ents:
    if e["oldMode"] not in OK_MODES or e["newMode"] not in OK_MODES: raise UnsafePathError(e["path"],f"Refusing unsupported git mode ({e['oldMode']} -> {e['newMode']}) in checkpoint tree: {e['path']}")
    safe[e["path"]]=assert_ws_path(root,e["path"],e["status"],dels)
  return safe,dels
def rd_blob(r,tree,rel,max_b):
  proc=subprocess.Popen(["git","cat-file","blob",f"{tree}:{rel}"],cwd=r["root"],env=git_env(senv(r)),stdout=subprocess.PIPE,stderr=subprocess.PIPE)
  try:
    cs,rem=[],max_b
    while rem>0 and (b:=proc.stdout.read(min(65536,rem))): cs.append(b); rem-=len(b)
    proc.stdout.close()
    if rem==0:
      try: proc.terminate()
      except OSError: pass
    try: proc.wait(timeout=5)
    except subprocess.TimeoutExpired: proc.kill(); proc.wait(timeout=5)
    return None if rem>0 and proc.returncode!=0 else b"".join(cs)
  finally:
    for f in (proc.stdout,proc.stderr):
      if f and not f.closed: f.close()
def run(spec):
  try:
    act,cwd,nr=spec.get("action"),spec.get("cwd") or "",spec.get("nowMs")
    now_ms=int(nr) if isinstance(nr,(int,float)) and not isinstance(nr,bool) and math.isfinite(nr) else int(time.time()*1000)
    if act=="probe_list":
      r=resolve_repo(cwd)
      if not r: return {"ok":True,"isGitRepo":False,"checkpoints":[]}
      return {"ok":True,"isGitRepo":True,"checkpoints":rd_log(r["shadow"]) if (check_dir(r["velaDir"]) and check_dir(r["shadowsDir"]) and check_dir(r["shadow"])) else []}
    if act=="snapshot":
      r=resolve_repo(cwd)
      if not r: return {"ok":True,"isGitRepo":False,"checkpoint":None}
      ensure_shadow(r); return {"ok":True,"isGitRepo":True,"checkpoint":take_snap(r,True,now_ms)}
    if act=="preview":
      tt=spec.get("targetTree") or ""
      if not isinstance(tt,str) or not TREE_RE.match(tt): return {"ok":True,"available":False,"error":"Invalid checkpoint tree hash."}
      r=resolve_repo(cwd)
      if not r: return {"ok":True,"available":False}
      ensure_shadow(r); cur=take_snap(r,False,now_ms)
      if not cur: return {"ok":True,"available":False}
      if cur["tree"]==tt: return {"ok":True,"available":True,"same":True}
      env=senv(r); ns=parse_numstat(run_git(["diff-tree","-r","--numstat","--no-renames","-z",cur["tree"],tt],r["root"],env).stdout)
      rl=parse_raw_diff(run_git(["diff-tree","-r","--raw","--no-renames","-z",cur["tree"],tt],r["root"],env).stdout)
      safe,dels=assert_safe_diffs(r["root"],rl); sts={e["path"]:e["status"] for e in rl}
      mf,mb,rem_b,files=max(1,min(50,int(spec.get("maxPreviewFiles",20)))),max(1024,min(512*1024,int(spec.get("maxPreviewFileBytes",256*1024)))),MAX_PREV,[]
      for e in ns[:mf]:
        st=sts.get(e["path"],"modified"); rp=safe.get(e["path"]) or assert_ws_path(r["root"],e["path"],st,dels)
        if e["binary"]: files.append({"path":rp,"status":st,"added":e["added"],"removed":e["removed"],"binary":True}); continue
        ob=None if st=="added" else rd_blob(r,cur["tree"],e["path"],mb+1); nb=None if st=="deleted" else rd_blob(r,tt,e["path"],mb+1)
        if (ob is not None and b"\\x00" in ob[:8192]) or (nb is not None and b"\\x00" in nb[:8192]): files.append({"path":rp,"status":st,"added":e["added"],"removed":e["removed"],"binary":True}); continue
        trunc=(ob is not None and len(ob)>mb) or (nb is not None and len(nb)>mb); cap=min(mb,max(0,rem_b//2))
        while True:
          if (ob is not None and len(ob)>cap) or (nb is not None and len(nb)>cap): trunc=True
          it={"path":rp,"status":st,"added":e["added"],"removed":e["removed"],**({"truncated":True} if trunc else {}),**({"oldText":ob[:cap].decode("utf-8","replace") if cap>0 else ""} if ob is not None else {}),**({"newText":nb[:cap].decode("utf-8","replace") if cap>0 else ""} if nb is not None else {})}
          el=len(json.dumps(it,ensure_ascii=False,separators=(",",":")).encode("utf-8"))
          if el<=rem_b or cap==0: rem_b=max(0,rem_b-(el+1)); files.append(it); break
          cap//=2
      return {"ok":True,"available":True,"same":False,"filesChanged":len(ns),"insertions":sum(x["added"] for x in ns),"deletions":sum(x["removed"] for x in ns),"files":files}
    if act=="restore":
      tt=spec.get("targetTree") or ""
      if not isinstance(tt,str) or not TREE_RE.match(tt): return {"ok":False,"code":"invalid_tree","message":"Invalid checkpoint tree hash"}
      r=resolve_repo(cwd)
      if not r: return {"ok":False,"code":"not_git_repo","message":"Workspace is not a git repository"}
      ensure_shadow(r); bef=take_snap(r,True,now_ms)
      if not bef: return {"ok":False,"code":"snapshot_failed","message":"Could not snapshot the workspace before restoring code"}
      if bef["tree"]==tt: return {"ok":True,"filesChanged":0,"before":bef}
      env=senv(r); rl=parse_raw_diff(run_git(["diff-tree","-r","--raw","--no-renames","-z",bef["tree"],tt],r["root"],env).stdout)
      assert_safe_diffs(r["root"],rl); run_git(["read-tree","--reset","-u",tt],r["root"],env)
      return {"ok":True,"filesChanged":len(rl),"before":bef}
    return {"ok":False,"code":"invalid_action","message":f"Unknown checkpoint action: {act}"}
  except UnsafePathError as err: return {"ok":False,"code":"unsafe_path","path":err.path,"message":str(err)}
  except Exception as err: return {"ok":False,"code":"error","message":str(err)}
`.trim(),
})

export const unavailableRewindPreview = (
  error?: string,
): HerdrRewindPreview => ({
  available: false,
  filesChanged: 0,
  insertions: 0,
  deletions: 0,
  files: [],
  ...(error ? { error } : {}),
})
export type RemoteCheckpointExecFn = (
  opts: HerdrExecOptions,
) => Promise<HerdrExecResult>
export type RemoteWorktreeCheckpoint = { at: number; tree: string }

function parseCp(v: unknown): RemoteWorktreeCheckpoint | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const r = v as Record<string, unknown>
  return typeof r.at === 'number' &&
    Number.isFinite(r.at) &&
    typeof r.tree === 'string' &&
    TREE_HASH_RE.test(r.tree)
    ? { at: r.at, tree: r.tree }
    : null
}

/** Serializes async operations per key while auto-cleaning idle queue tails. */
export function enqueueByKey<T>(
  queues: Map<string, Promise<void>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  const tail = run.then(
    () => undefined,
    () => undefined,
  )
  queues.set(key, tail)
  void tail.finally(() => {
    if (queues.get(key) === tail) queues.delete(key)
  })
  return run
}

const putBounded = <V>(m: Map<string, V>, k: string, v: V, max: number) => {
  m.set(k, v)
  if (m.size > max) {
    const oldest = m.keys().next().value
    if (oldest && oldest !== k) m.delete(oldest)
  }
}

export class RemoteHerdrCheckpointBackend {
  private readonly queues = new Map<string, Promise<void>>()
  private readonly recent = new Map<
    string,
    { at: number; promise: Promise<RemoteWorktreeCheckpoint | null> }
  >()
  private readonly nonGit = new Map<string, number>()

  constructor(
    private readonly opts: {
      machineExec: RemoteCheckpointExecFn
      now: () => number
    },
  ) {}

  async listWithGitProbe(
    machine: string,
    cwd: string,
  ): Promise<{ isGitRepo: boolean; checkpoints: RemoteWorktreeCheckpoint[] }> {
    if (!cwd) return { isGitRepo: false, checkpoints: [] }
    const key = this.key(machine, cwd)
    if (this.isNonGit(key)) return { isGitRepo: false, checkpoints: [] }
    const p = await this.call(machine, cwd, {
      action: 'probe_list',
      cwd,
      nowMs: this.opts.now(),
    })
    if (p.isGitRepo !== true) {
      putBounded(this.nonGit, key, this.opts.now(), MAX_NON_GIT)
      return { isGitRepo: false, checkpoints: [] }
    }
    this.nonGit.delete(key)
    const checkpoints = Array.isArray(p.checkpoints)
      ? p.checkpoints
          .map(parseCp)
          .filter((x): x is RemoteWorktreeCheckpoint => x !== null)
      : []
    return { isGitRepo: true, checkpoints }
  }

  async list(
    machine: string,
    cwd: string,
  ): Promise<RemoteWorktreeCheckpoint[]> {
    return (await this.listWithGitProbe(machine, cwd)).checkpoints
  }

  async snapshot(
    machine: string,
    cwd: string,
    options?: { force?: boolean },
  ): Promise<RemoteWorktreeCheckpoint | null> {
    if (!cwd) return null
    const key = this.key(machine, cwd)
    const now = this.opts.now()
    if (!options?.force) {
      if (this.isNonGit(key)) return null
      const prev = this.recent.get(key)
      if (prev && now - prev.at < COALESCE_MS) return prev.promise
    }
    const promise = enqueueByKey(this.queues, key, async () => {
      const p = await this.call(machine, cwd, {
        action: 'snapshot',
        cwd,
        nowMs: this.opts.now(),
      })
      if (p.isGitRepo !== true) {
        putBounded(this.nonGit, key, this.opts.now(), MAX_NON_GIT)
        return null
      }
      this.nonGit.delete(key)
      return parseCp(p.checkpoint)
    })
    putBounded(this.recent, key, { at: now, promise }, MAX_RECENT)
    return promise
  }

  async previewRestore(
    machine: string,
    cwd: string,
    targetTree: string,
  ): Promise<HerdrRewindPreview> {
    if (!TREE_HASH_RE.test(targetTree))
      return unavailableRewindPreview('Invalid checkpoint tree hash.')
    if (!cwd) return unavailableRewindPreview()
    return enqueueByKey(this.queues, this.key(machine, cwd), async () => {
      const p = await this.call(machine, cwd, {
        action: 'preview',
        cwd,
        targetTree,
        nowMs: this.opts.now(),
        maxPreviewFiles: MAX_PREVIEW_FILES,
        maxPreviewFileBytes: MAX_PREVIEW_FILE_BYTES,
      })
      if (p.available !== true)
        return unavailableRewindPreview(
          typeof p.error === 'string' ? p.error : undefined,
        )
      if (p.same === true)
        return {
          available: true,
          source: 'git-shadow',
          filesChanged: 0,
          insertions: 0,
          deletions: 0,
          files: [],
        }
      const num = (v: unknown) =>
        typeof v === 'number' && Number.isFinite(v) ? v : 0
      const files: HerdrRewindFilePreview[] = []
      for (const it of Array.isArray(p.files) ? p.files : []) {
        if (!it || typeof it !== 'object' || typeof it.path !== 'string')
          continue
        const status: HerdrRewindFileStatus =
          it.status === 'added' || it.status === 'deleted'
            ? it.status
            : 'modified'
        const [added, removed] = [num(it.added), num(it.removed)]
        if (it.binary === true) {
          files.push({
            path: it.path,
            status,
            added,
            removed,
            binary: true,
            rows: [],
          })
          continue
        }
        const diff = computeLineDiff(it.oldText, it.newText, {
          maxRows: MAX_DIFF_ROWS_PER_FILE,
        })
        files.push({
          path: it.path,
          status,
          added,
          removed,
          ...(it.truncated || diff.truncated ? { truncated: true } : {}),
          rows: diff.rows,
        })
      }
      const filesChanged =
        typeof p.filesChanged === 'number' ? p.filesChanged : files.length
      return {
        available: true,
        source: 'git-shadow',
        filesChanged,
        insertions: typeof p.insertions === 'number' ? p.insertions : 0,
        deletions: typeof p.deletions === 'number' ? p.deletions : 0,
        files,
        ...(filesChanged > MAX_PREVIEW_FILES ? { truncatedFiles: true } : {}),
      }
    })
  }

  async restore(
    machine: string,
    cwd: string,
    targetTree: string,
  ): Promise<{ filesChanged: number; before: RemoteWorktreeCheckpoint }> {
    if (!TREE_HASH_RE.test(targetTree))
      throw new Error('Invalid checkpoint tree hash')
    if (!cwd) throw new Error('Workspace is not a git repository')
    const key = this.key(machine, cwd)
    return enqueueByKey(this.queues, key, async () => {
      const p = await this.call(machine, cwd, {
        action: 'restore',
        cwd,
        targetTree,
        nowMs: this.opts.now(),
      })
      const before = parseCp(p.before)
      if (!before)
        throw new Error(
          'Remote checkpoint restore did not return a valid backup snapshot',
        )
      this.recent.delete(key)
      this.nonGit.delete(key)
      return {
        filesChanged:
          typeof p.filesChanged === 'number' && Number.isFinite(p.filesChanged)
            ? p.filesChanged
            : 0,
        before,
      }
    })
  }

  private key(machine: string, cwd: string): string {
    const valid = assertValidMachineName(machine)
    if (!valid) throw new TypeError(`Invalid remote machine name: ${machine}`)
    return `${valid}\0${cwd}`
  }

  private isNonGit(key: string): boolean {
    const at = this.nonGit.get(key)
    if (at === undefined) return false
    if (this.opts.now() - at < NON_GIT_TTL) return true
    this.nonGit.delete(key)
    return false
  }

  private async call(
    machine: string,
    cwd: string,
    spec: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const valid = assertValidMachineName(machine)
    if (!valid) throw new TypeError(`Invalid remote machine name: ${machine}`)
    let p: Record<string, unknown>
    try {
      const parsed = await runRemoteOp({
        op: CHECKPOINT_OP,
        machine: valid,
        req: spec,
        exec: this.opts.machineExec,
        timeoutSec: TIMEOUT_SEC,
        now: this.opts.now,
      })
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error(
          `Malformed response from remote checkpoint on ${machine}`,
        )
      p = parsed
    } catch (err) {
      rethrowDomainRemoteOpError(err, 'checkpoint', machine)
    }
    if (p.ok === false) {
      const msg =
        typeof p.message === 'string' && p.message
          ? p.message
          : 'Remote shadow-git checkpoint operation failed'
      if (p.code === 'unsafe_path')
        throw new WorkspaceContainmentError(
          typeof p.path === 'string' && p.path ? p.path : cwd,
          msg,
        )
      throw new Error(msg)
    }
    return p
  }
}
