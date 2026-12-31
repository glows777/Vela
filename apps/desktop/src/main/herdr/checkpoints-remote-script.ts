/**
 * Batched 1-RTT Python script for remote SSH shadow-git worktree checkpoints
 * (`probe_list`, `snapshot`, `preview`, `restore`). Executed via `machineExec`
 * with `argv: ['python3', '-c', SCRIPT]` and JSON spec on `stdin` (zero shell
 * interpolation).
 */

export const REMOTE_SHADOW_GIT_PYTHON_SCRIPT = `
import hashlib, json, math, os, re, secrets, shutil, stat, subprocess, sys, time

TREE_HASH_RE = re.compile(r"^[0-9a-f]{40,64}$")
EXCLUDE_SPECIAL_RE = re.compile(r"([*?\\[\\]\\\\!#])")
ADD_VANISHED_RE = re.compile(r"unable to (?:stat|index)|No such file", re.I)

CHECKPOINT_BIG_FILE_BYTES = 8 * 1024 * 1024
CHECKPOINT_MAX_UNTRACKED = 20000
CHECKPOINT_KEEP_COUNT = 400
CHECKPOINT_KEEP_MS = 30 * 24 * 3600 * 1000
CHECKPOINT_GIT_TIMEOUT_SEC = 30
CHECKPOINT_STALE_LOCK_SEC = 60
MAX_PREVIEW_RESPONSE_BYTES = 3 * 1024 * 1024
ALLOWED_GIT_MODES = ("000000", "100644", "100755")


class UnsafePathError(Exception):
  def __init__(self, path, message):
    super().__init__(message)
    self.path = path


def git_base_env(extra=None):
  env = os.environ.copy()
  if extra:
    env.update(extra)
  env["GIT_TERMINAL_PROMPT"] = "0"
  env["GIT_OPTIONAL_LOCKS"] = "0"
  return env


def run_git(args, cwd, extra_env=None, check=True):
  cmd = args[0] if args else ""
  try:
    proc = subprocess.run(
      ["git", *args],
      cwd=cwd,
      env=git_base_env(extra_env),
      stdout=subprocess.PIPE,
      stderr=subprocess.PIPE,
      timeout=CHECKPOINT_GIT_TIMEOUT_SEC,
    )
  except subprocess.TimeoutExpired as exc:
    raise RuntimeError(f"git {cmd}: timed out after {CHECKPOINT_GIT_TIMEOUT_SEC}s") from exc
  if check and proc.returncode != 0:
    err = proc.stderr.decode("utf-8", "replace").strip()
    raise RuntimeError(f"git {cmd}: {err or f'exit code {proc.returncode}'}")
  return proc


def clear_stale_index_lock(shadow):
  lock_path = os.path.join(shadow, "index.lock")
  try:
    st = os.lstat(lock_path)
  except FileNotFoundError:
    return
  if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
    raise UnsafePathError(lock_path, f"Refusing unsafe shadow lock file: {lock_path}")
  if time.time() - st.st_mtime > CHECKPOINT_STALE_LOCK_SEC:
    try:
      os.unlink(lock_path)
    except FileNotFoundError:
      pass


def check_dir_no_symlink(path, create=False):
  try:
    st = os.lstat(path)
  except FileNotFoundError:
    if not create:
      return False
    try:
      os.mkdir(path, 0o700)
    except FileExistsError:
      pass
    st = os.lstat(path)
  if stat.S_ISLNK(st.st_mode):
    raise UnsafePathError(path, f"Refusing to traverse symbolic link in shadow store: {path}")
  if not stat.S_ISDIR(st.st_mode):
    raise UnsafePathError(path, f"Shadow store path is not a directory: {path}")
  return True


def resolve_shadow_paths(real_root):
  home = os.path.realpath(os.path.expanduser("~"))
  digest = hashlib.sha256(real_root.encode("utf-8")).hexdigest()[:20]
  vela_dir = os.path.join(home, ".vela")
  shadows_dir = os.path.join(vela_dir, "rewind-shadows")
  shadow = os.path.join(shadows_dir, digest)
  return vela_dir, shadows_dir, shadow


def resolve_git_repo(cwd):
  if not cwd or "\\x00" in cwd or not os.path.isdir(cwd):
    return None
  proc = run_git(
    ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"],
    cwd,
    check=False,
  )
  if proc.returncode != 0:
    return None
  lines = [ln for ln in proc.stdout.decode("utf-8", "replace").splitlines() if ln]
  if len(lines) < 3:
    return None
  raw_root, raw_git_dir, raw_common_dir = lines[0], lines[1], lines[2]
  real_root = os.path.realpath(raw_root if os.path.isabs(raw_root) else os.path.join(cwd, raw_root))
  real_git_dir = os.path.realpath(raw_git_dir if os.path.isabs(raw_git_dir) else os.path.join(cwd, raw_git_dir))
  real_common_dir = os.path.realpath(raw_common_dir if os.path.isabs(raw_common_dir) else os.path.join(cwd, raw_common_dir))
  vela_dir, shadows_dir, shadow = resolve_shadow_paths(real_root)
  return {
    "root": real_root,
    "gitDir": real_git_dir,
    "commonDir": real_common_dir,
    "velaDir": vela_dir,
    "shadowsDir": shadows_dir,
    "shadow": shadow,
  }


def shadow_env(repo):
  return {
    "GIT_DIR": repo["shadow"],
    "GIT_WORK_TREE": repo["root"],
    "GIT_INDEX_FILE": os.path.join(repo["shadow"], "index"),
  }


def ensure_shadow(repo):
  old_umask = os.umask(0o077)
  try:
    check_dir_no_symlink(repo["velaDir"], create=True)
    check_dir_no_symlink(repo["shadowsDir"], create=True)
    shadow = repo["shadow"]
    if check_dir_no_symlink(shadow, create=False):
      head_path = os.path.join(shadow, "HEAD")
      try:
        hst = os.lstat(head_path)
        if stat.S_ISLNK(hst.st_mode):
          raise UnsafePathError(head_path, f"Refusing symbolic link in shadow store: {head_path}")
        if stat.S_ISREG(hst.st_mode):
          return
      except FileNotFoundError:
        pass
    tmp = f"{shadow}.tmp-{os.getpid()}-{secrets.token_hex(6)}"
    shutil.rmtree(tmp, ignore_errors=True)
    try:
      run_git(["init", "-q", "--bare", tmp], repo["shadowsDir"])
      os.chmod(tmp, 0o700)
      run_git(["--git-dir", tmp, "config", "core.bare", "false"], repo["shadowsDir"])
      run_git(["--git-dir", tmp, "config", "gc.auto", "0"], repo["shadowsDir"])
      os.makedirs(os.path.join(tmp, "objects", "info"), mode=0o700, exist_ok=True)
      with open(os.path.join(tmp, "objects", "info", "alternates"), "w", encoding="utf-8") as fh:
        fh.write(os.path.join(repo["commonDir"], "objects") + "\\n")
      os.makedirs(os.path.join(tmp, "info"), mode=0o700, exist_ok=True)
      base_exclude = os.path.join(repo["commonDir"], "info", "exclude")
      exclude_text = ""
      try:
        st = os.lstat(base_exclude)
        if stat.S_ISREG(st.st_mode):
          with open(base_exclude, "r", encoding="utf-8", errors="replace") as fh:
            exclude_text = fh.read()
      except OSError:
        pass
      if exclude_text and not exclude_text.endswith("\\n"):
        exclude_text += "\\n"
      with open(os.path.join(tmp, "info", "exclude"), "w", encoding="utf-8") as fh:
        fh.write(exclude_text)
      src_index = os.path.join(repo["gitDir"], "index")
      try:
        ist = os.lstat(src_index)
        if stat.S_ISREG(ist.st_mode):
          with open(src_index, "rb") as sf, open(os.path.join(tmp, "index"), "wb") as df:
            df.write(sf.read())
      except OSError:
        pass
      with open(os.path.join(tmp, "vela-root"), "w", encoding="utf-8") as fh:
        fh.write(repo["root"] + "\\n")
      try:
        os.rename(tmp, shadow)
      except OSError:
        shutil.rmtree(tmp, ignore_errors=True)
        check_dir_no_symlink(shadow, create=False)
        hst = os.lstat(os.path.join(shadow, "HEAD"))
        if stat.S_ISLNK(hst.st_mode) or not stat.S_ISREG(hst.st_mode):
          raise
    except Exception:
      shutil.rmtree(tmp, ignore_errors=True)
      raise
  finally:
    os.umask(old_umask)


def checkpoint_log_path(shadow):
  return os.path.join(shadow, "vela-checkpoints.jsonl")


def read_regular_file_nofollow(path):
  flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
  lst = os.lstat(path)
  if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode) or lst.st_nlink != 1:
    raise UnsafePathError(path, f"Refusing unsafe shadow store file: {path}")
  fd = os.open(path, flags)
  try:
    fst = os.fstat(fd)
    if (
      not stat.S_ISREG(fst.st_mode)
      or fst.st_nlink != 1
      or fst.st_dev != lst.st_dev
      or fst.st_ino != lst.st_ino
    ):
      raise UnsafePathError(path, f"Refusing unsafe shadow store file: {path}")
    chunks = []
    while True:
      chunk = os.read(fd, 65536)
      if not chunk:
        break
      chunks.append(chunk)
    return b"".join(chunks)
  finally:
    os.close(fd)


def read_checkpoint_log(shadow):
  path = checkpoint_log_path(shadow)
  try:
    raw = read_regular_file_nofollow(path).decode("utf-8", "replace")
  except FileNotFoundError:
    return []
  out = []
  for line in raw.splitlines():
    trimmed = line.strip()
    if not trimmed:
      continue
    try:
      parsed = json.loads(trimmed)
    except Exception:
      continue
    if not isinstance(parsed, dict):
      continue
    at = parsed.get("at")
    tree = parsed.get("tree")
    if (
      isinstance(at, (int, float))
      and not isinstance(at, bool)
      and math.isfinite(at)
      and isinstance(tree, str)
      and TREE_HASH_RE.match(tree)
    ):
      out.append({"at": at, "tree": tree})
  return out


def append_checkpoint_log(shadow, cp):
  path = checkpoint_log_path(shadow)
  try:
    lst = os.lstat(path)
    if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode) or lst.st_nlink != 1:
      raise UnsafePathError(path, f"Refusing unsafe checkpoint log path: {path}")
  except FileNotFoundError:
    pass
  line_bytes = (json.dumps(cp, separators=(",", ":")) + "\\n").encode("utf-8")
  flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0)
  fd = os.open(path, flags, 0o600)
  try:
    fst = os.fstat(fd)
    if not stat.S_ISREG(fst.st_mode) or fst.st_nlink != 1:
      raise UnsafePathError(path, f"Refusing unsafe checkpoint log path: {path}")
    view = memoryview(line_bytes)
    written = 0
    while written < len(line_bytes):
      written += os.write(fd, view[written:])
    size = os.fstat(fd).st_size
  finally:
    os.close(fd)
  if size < CHECKPOINT_KEEP_COUNT * 2 * 80:
    return
  kept = [
    entry
    for entry in read_checkpoint_log(shadow)
    if cp["at"] - entry["at"] < CHECKPOINT_KEEP_MS
  ][-CHECKPOINT_KEEP_COUNT:]
  payload = ("\\n".join(json.dumps(e, separators=(",", ":")) for e in kept) + "\\n").encode("utf-8")
  tmp = f"{path}.tmp-{os.getpid()}-{secrets.token_hex(6)}"
  tflags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
  tfd = os.open(tmp, tflags, 0o600)
  try:
    view = memoryview(payload)
    written = 0
    while written < len(payload):
      written += os.write(tfd, view[written:])
    os.fsync(tfd)
    os.close(tfd)
    tfd = -1
    os.replace(tmp, path)
  except Exception:
    if tfd >= 0:
      try:
        os.close(tfd)
      except OSError:
        pass
    try:
      os.unlink(tmp)
    except OSError:
      pass
    raise


def append_unique_excludes(shadow, patterns):
  info_dir = os.path.join(shadow, "info")
  check_dir_no_symlink(info_dir, create=True)
  exclude_path = os.path.join(info_dir, "exclude")
  existing = set()
  has_trailing_nl = True
  try:
    content = read_regular_file_nofollow(exclude_path).decode("utf-8", "replace")
    has_trailing_nl = not content or content.endswith("\\n")
    existing = set(content.splitlines())
  except FileNotFoundError:
    pass
  new_lines = []
  for pat in patterns:
    if not pat or "\\n" in pat or "\\r" in pat or "\\x00" in pat:
      raise UnsafePathError(exclude_path, "Refusing unsafe exclude pattern")
    if pat not in existing:
      existing.add(pat)
      new_lines.append(pat)
  if not new_lines:
    return
  prefix = "" if has_trailing_nl else "\\n"
  data = (prefix + "\\n".join(new_lines) + "\\n").encode("utf-8")
  flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0)
  fd = os.open(exclude_path, flags, 0o600)
  try:
    fst = os.fstat(fd)
    if not stat.S_ISREG(fst.st_mode) or fst.st_nlink != 1:
      raise UnsafePathError(exclude_path, f"Refusing unsafe exclude path: {exclude_path}")
    view = memoryview(data)
    written = 0
    while written < len(data):
      written += os.write(fd, view[written:])
  finally:
    os.close(fd)


def take_snapshot(repo, log_entry, now_ms):
  env = shadow_env(repo)
  untracked_out = run_git(["ls-files", "-o", "--exclude-standard", "-z"], repo["root"], env).stdout
  untracked = [tok for tok in untracked_out.split(b"\\x00") if tok]
  if len(untracked) > CHECKPOINT_MAX_UNTRACKED:
    return None
  root_bytes = os.fsencode(repo["root"])
  big_excludes = []
  for rel_b in untracked:
    if b"\\n" in rel_b or b"\\r" in rel_b:
      continue
    try:
      st = os.lstat(os.path.join(root_bytes, rel_b))
    except OSError:
      continue
    if stat.S_ISREG(st.st_mode) and st.st_size > CHECKPOINT_BIG_FILE_BYTES:
      try:
        rel = rel_b.decode("utf-8")
      except UnicodeDecodeError:
        continue
      big_excludes.append("/" + EXCLUDE_SPECIAL_RE.sub(r"\\\\\\1", rel))
  if big_excludes:
    append_unique_excludes(repo["shadow"], big_excludes)
  clear_stale_index_lock(repo["shadow"])
  add_proc = run_git(["add", "-A", "--ignore-errors", "--", "."], repo["root"], env, check=False)
  if add_proc.returncode != 0:
    err = add_proc.stderr.decode("utf-8", "replace").strip()
    if not ADD_VANISHED_RE.search(err):
      raise RuntimeError(f"git add: {err or f'exit code {add_proc.returncode}'}")
  tree = run_git(["write-tree"], repo["root"], env).stdout.decode("utf-8", "replace").strip()
  if not TREE_HASH_RE.match(tree):
    return None
  cp = {"at": now_ms, "tree": tree}
  if log_entry:
    append_checkpoint_log(repo["shadow"], cp)
  return cp


def assert_safe_directory_replacement(real_root, dir_abs, raw_path, deleted_paths):
  for walk_root, dirnames, filenames in os.walk(dir_abs, followlinks=False):
    real_wr = os.path.realpath(walk_root)
    if os.path.commonpath([real_root, real_wr]) != real_root or real_wr == real_root:
      raise UnsafePathError(raw_path, f"Resolved realpath escapes workspace root: {raw_path}")
    for name in dirnames:
      p = os.path.join(walk_root, name)
      st = os.lstat(p)
      if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise UnsafePathError(raw_path, f"Refusing unsafe entry inside replaced directory: {raw_path}")
      real_p = os.path.realpath(p)
      if os.path.commonpath([real_root, real_p]) != real_root or real_p == real_root:
        raise UnsafePathError(raw_path, f"Resolved realpath escapes workspace root: {raw_path}")
    for name in filenames:
      p = os.path.join(walk_root, name)
      st = os.lstat(p)
      if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise UnsafePathError(raw_path, f"Refusing unsafe file inside replaced directory: {raw_path}")
      real_p = os.path.realpath(p)
      if os.path.commonpath([real_root, real_p]) != real_root or real_p == real_root:
        raise UnsafePathError(raw_path, f"Resolved realpath escapes workspace root: {raw_path}")
      rel_p = os.path.relpath(real_p, real_root).replace(os.sep, "/")
      if rel_p not in deleted_paths:
        raise UnsafePathError(raw_path, f"Refusing to replace directory containing unremoved file: {rel_p}")


def assert_safe_workspace_path(real_root, raw_path, entry_status=None, deleted_paths=None):
  if not raw_path or not raw_path.strip():
    raise UnsafePathError(raw_path, "File path must not be empty")
  if "\\x00" in raw_path or "\\\\" in raw_path:
    raise UnsafePathError(raw_path, f"Unsafe file path rejected: {raw_path}")
  if raw_path.startswith("/") or os.path.isabs(raw_path):
    raise UnsafePathError(raw_path, f"File path escapes workspace root: {raw_path}")
  segs = raw_path.split("/")
  if any(not seg or seg in (".", "..") for seg in segs):
    raise UnsafePathError(raw_path, f"Path traversal outside workspace root is forbidden: {raw_path}")
  cur = real_root
  for idx, seg in enumerate(segs):
    cur = os.path.join(cur, seg)
    try:
      st = os.lstat(cur)
    except FileNotFoundError:
      break
    if stat.S_ISLNK(st.st_mode):
      raise UnsafePathError(raw_path, f"Refusing to follow symbolic link inside workspace: {raw_path}")
    real_cur = os.path.realpath(cur)
    if os.path.commonpath([real_root, real_cur]) != real_root or real_cur == real_root:
      raise UnsafePathError(raw_path, f"Resolved realpath escapes workspace root: {raw_path}")
    is_final = idx == len(segs) - 1
    if not is_final and not stat.S_ISDIR(st.st_mode):
      parent_rel = "/".join(segs[: idx + 1])
      if stat.S_ISREG(st.st_mode) and deleted_paths is not None and parent_rel in deleted_paths:
        break
      raise UnsafePathError(raw_path, f"Parent path is not a directory: {raw_path}")
    if is_final and not stat.S_ISREG(st.st_mode):
      if stat.S_ISDIR(st.st_mode) and entry_status == "added" and deleted_paths is not None:
        assert_safe_directory_replacement(real_root, cur, raw_path, deleted_paths)
        break
      raise UnsafePathError(raw_path, f"Target path is not a regular file: {raw_path}")
  return "/".join(segs)


def decode_strict_git_path(path_b):
  try:
    path = path_b.decode("utf-8")
  except UnicodeDecodeError:
    raise UnsafePathError(repr(path_b), "Refusing non-UTF-8 file path in checkpoint tree")
  if "\\x00" in path or "\\n" in path or "\\r" in path:
    raise UnsafePathError(repr(path), f"Refusing control characters in checkpoint path: {path!r}")
  return path


def parse_z_raw_diff_tree(raw_bytes):
  tokens = raw_bytes.split(b"\\x00")
  entries = []
  i = 0
  while i + 1 < len(tokens):
    meta_b = tokens[i]
    path_b = tokens[i + 1]
    i += 2
    if not meta_b or not path_b:
      continue
    meta = meta_b.decode("utf-8", "replace")
    if meta.startswith(":"):
      meta = meta[1:]
    fields = meta.split(" ")
    old_mode = fields[0] if len(fields) > 0 else ""
    new_mode = fields[1] if len(fields) > 1 else ""
    code = fields[4][0] if len(fields) > 4 and fields[4] else "M"
    status = "added" if code == "A" else ("deleted" if code == "D" else "modified")
    entries.append({
      "oldMode": old_mode,
      "newMode": new_mode,
      "status": status,
      "path": decode_strict_git_path(path_b),
    })
  return entries


def parse_z_numstat(raw_bytes):
  entries = []
  for token in raw_bytes.split(b"\\x00"):
    if not token:
      continue
    parts = token.split(b"\\t", 2)
    if len(parts) < 3 or not parts[2]:
      continue
    add_raw, del_raw, path_b = parts
    binary = add_raw == b"-" or del_raw == b"-"
    try:
      added = 0 if binary else int(add_raw)
    except ValueError:
      added = 0
    try:
      removed = 0 if binary else int(del_raw)
    except ValueError:
      removed = 0
    entries.append({
      "path": decode_strict_git_path(path_b),
      "added": added,
      "removed": removed,
      "binary": binary,
    })
  return entries


def assert_safe_diff_entries(real_root, raw_entries):
  deleted_paths = {entry["path"] for entry in raw_entries if entry["status"] == "deleted"}
  safe_paths = {}
  for entry in raw_entries:
    if entry["oldMode"] not in ALLOWED_GIT_MODES or entry["newMode"] not in ALLOWED_GIT_MODES:
      raise UnsafePathError(
        entry["path"],
        f"Refusing unsupported git mode ({entry['oldMode']} -> {entry['newMode']}) in checkpoint tree: {entry['path']}",
      )
    safe_paths[entry["path"]] = assert_safe_workspace_path(
      real_root,
      entry["path"],
      entry_status=entry["status"],
      deleted_paths=deleted_paths,
    )
  return safe_paths, deleted_paths


def read_tree_blob_bounded(repo, tree, rel_path, max_bytes):
  proc = subprocess.Popen(
    ["git", "cat-file", "blob", f"{tree}:{rel_path}"],
    cwd=repo["root"],
    env=git_base_env(shadow_env(repo)),
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
  )
  try:
    chunks = []
    remaining = max_bytes
    while remaining > 0:
      chunk = proc.stdout.read(min(65536, remaining))
      if not chunk:
        break
      chunks.append(chunk)
      remaining -= len(chunk)
    proc.stdout.close()
    if remaining == 0:
      try:
        proc.terminate()
      except OSError:
        pass
    try:
      proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
      proc.kill()
      proc.wait(timeout=5)
    data = b"".join(chunks)
    if remaining > 0 and proc.returncode != 0:
      return None
    return data
  finally:
    if proc.stdout and not proc.stdout.closed:
      proc.stdout.close()
    if proc.stderr and not proc.stderr.closed:
      proc.stderr.close()


def is_binary_bytes(buf):
  return buf is not None and b"\\x00" in buf[:8192]


def main():
  spec = json.loads(sys.stdin.read() or "{}")
  action = spec.get("action")
  cwd = spec.get("cwd") or ""
  now_raw = spec.get("nowMs")
  now_ms = int(now_raw) if isinstance(now_raw, (int, float)) and not isinstance(now_raw, bool) and math.isfinite(now_raw) else int(time.time() * 1000)

  if action == "probe_list":
    repo = resolve_git_repo(cwd)
    if not repo:
      print(json.dumps({"ok": True, "isGitRepo": False, "checkpoints": []}, separators=(",", ":")))
      return
    if not check_dir_no_symlink(repo["velaDir"], create=False):
      print(json.dumps({"ok": True, "isGitRepo": True, "checkpoints": []}, separators=(",", ":")))
      return
    if not check_dir_no_symlink(repo["shadowsDir"], create=False):
      print(json.dumps({"ok": True, "isGitRepo": True, "checkpoints": []}, separators=(",", ":")))
      return
    if not check_dir_no_symlink(repo["shadow"], create=False):
      print(json.dumps({"ok": True, "isGitRepo": True, "checkpoints": []}, separators=(",", ":")))
      return
    checkpoints = read_checkpoint_log(repo["shadow"])
    print(json.dumps({"ok": True, "isGitRepo": True, "checkpoints": checkpoints}, separators=(",", ":")))
    return

  if action == "snapshot":
    repo = resolve_git_repo(cwd)
    if not repo:
      print(json.dumps({"ok": True, "isGitRepo": False, "checkpoint": None}, separators=(",", ":")))
      return
    ensure_shadow(repo)
    cp = take_snapshot(repo, True, now_ms)
    print(json.dumps({"ok": True, "isGitRepo": True, "checkpoint": cp}, separators=(",", ":")))
    return

  if action == "preview":
    target_tree = spec.get("targetTree") or ""
    if not isinstance(target_tree, str) or not TREE_HASH_RE.match(target_tree):
      print(json.dumps({"ok": True, "available": False, "error": "Invalid checkpoint tree hash."}, separators=(",", ":")))
      return
    repo = resolve_git_repo(cwd)
    if not repo:
      print(json.dumps({"ok": True, "available": False}, separators=(",", ":")))
      return
    ensure_shadow(repo)
    current = take_snapshot(repo, False, now_ms)
    if not current:
      print(json.dumps({"ok": True, "available": False}, separators=(",", ":")))
      return
    if current["tree"] == target_tree:
      print(json.dumps({"ok": True, "available": True, "same": True}, separators=(",", ":")))
      return
    env = shadow_env(repo)
    numstat_raw = run_git(["diff-tree", "-r", "--numstat", "--no-renames", "-z", current["tree"], target_tree], repo["root"], env).stdout
    raw_buf = run_git(["diff-tree", "-r", "--raw", "--no-renames", "-z", current["tree"], target_tree], repo["root"], env).stdout
    raw_entries = parse_z_raw_diff_tree(raw_buf)
    safe_paths, deleted_paths = assert_safe_diff_entries(repo["root"], raw_entries)
    statuses = {entry["path"]: entry["status"] for entry in raw_entries}
    numstat_entries = parse_z_numstat(numstat_raw)
    insertions = sum(entry["added"] for entry in numstat_entries)
    deletions = sum(entry["removed"] for entry in numstat_entries)
    max_files = max(1, min(50, int(spec.get("maxPreviewFiles", 20))))
    max_file_bytes = max(1024, min(512 * 1024, int(spec.get("maxPreviewFileBytes", 256 * 1024))))
    remaining_budget = MAX_PREVIEW_RESPONSE_BYTES
    files = []
    for entry in numstat_entries[:max_files]:
      status = statuses.get(entry["path"], "modified")
      rel_path = safe_paths.get(entry["path"]) or assert_safe_workspace_path(
        repo["root"],
        entry["path"],
        entry_status=status,
        deleted_paths=deleted_paths,
      )
      if entry["binary"]:
        files.append({
          "path": rel_path,
          "status": status,
          "added": entry["added"],
          "removed": entry["removed"],
          "binary": True,
        })
        continue
      old_buf = None if status == "added" else read_tree_blob_bounded(repo, current["tree"], entry["path"], max_file_bytes + 1)
      new_buf = None if status == "deleted" else read_tree_blob_bounded(repo, target_tree, entry["path"], max_file_bytes + 1)
      if is_binary_bytes(old_buf) or is_binary_bytes(new_buf):
        files.append({
          "path": rel_path,
          "status": status,
          "added": entry["added"],
          "removed": entry["removed"],
          "binary": True,
        })
        continue
      too_large = (old_buf is not None and len(old_buf) > max_file_bytes) or (new_buf is not None and len(new_buf) > max_file_bytes)
      cap = min(max_file_bytes, max(0, remaining_budget // 2))
      while True:
        if (old_buf is not None and len(old_buf) > cap) or (new_buf is not None and len(new_buf) > cap):
          too_large = True
        old_slice = old_buf[:cap] if old_buf is not None else None
        new_slice = new_buf[:cap] if new_buf is not None else None
        item = {
          "path": rel_path,
          "status": status,
          "added": entry["added"],
          "removed": entry["removed"],
        }
        if too_large:
          item["truncated"] = True
        if old_slice is not None and cap > 0:
          item["oldText"] = old_slice.decode("utf-8", "replace")
        elif old_buf is not None and cap == 0:
          item["oldText"] = ""
        if new_slice is not None and cap > 0:
          item["newText"] = new_slice.decode("utf-8", "replace")
        elif new_buf is not None and cap == 0:
          item["newText"] = ""
        enc_len = len(json.dumps(item, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        if enc_len <= remaining_budget or cap == 0:
          remaining_budget = max(0, remaining_budget - (enc_len + 1))
          files.append(item)
          break
        cap = cap // 2
    print(json.dumps({
      "ok": True,
      "available": True,
      "same": False,
      "filesChanged": len(numstat_entries),
      "insertions": insertions,
      "deletions": deletions,
      "files": files,
    }, ensure_ascii=False, separators=(",", ":")))
    return

  if action == "restore":
    target_tree = spec.get("targetTree") or ""
    if not isinstance(target_tree, str) or not TREE_HASH_RE.match(target_tree):
      print(json.dumps({"ok": False, "code": "invalid_tree", "message": "Invalid checkpoint tree hash"}, separators=(",", ":")))
      return
    repo = resolve_git_repo(cwd)
    if not repo:
      print(json.dumps({"ok": False, "code": "not_git_repo", "message": "Workspace is not a git repository"}, separators=(",", ":")))
      return
    ensure_shadow(repo)
    before = take_snapshot(repo, True, now_ms)
    if not before:
      print(json.dumps({"ok": False, "code": "snapshot_failed", "message": "Could not snapshot the workspace before restoring code"}, separators=(",", ":")))
      return
    if before["tree"] == target_tree:
      print(json.dumps({"ok": True, "filesChanged": 0, "before": before}, separators=(",", ":")))
      return
    env = shadow_env(repo)
    raw_buf = run_git(["diff-tree", "-r", "--raw", "--no-renames", "-z", before["tree"], target_tree], repo["root"], env).stdout
    raw_entries = parse_z_raw_diff_tree(raw_buf)
    assert_safe_diff_entries(repo["root"], raw_entries)
    run_git(["read-tree", "--reset", "-u", target_tree], repo["root"], env)
    print(json.dumps({"ok": True, "filesChanged": len(raw_entries), "before": before}, separators=(",", ":")))
    return

  print(json.dumps({"ok": False, "code": "invalid_action", "message": f"Unknown checkpoint action: {action}"}, separators=(",", ":")))


try:
  main()
except UnsafePathError as err:
  print(json.dumps({"ok": False, "code": "unsafe_path", "path": err.path, "message": str(err)}, ensure_ascii=False, separators=(",", ":")))
except Exception as err:
  print(json.dumps({"ok": False, "code": "error", "message": str(err)}, ensure_ascii=False, separators=(",", ":")))
`.trim()
