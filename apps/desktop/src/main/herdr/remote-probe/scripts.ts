/**
 * Shared Python remote-probe containment preamble, directory/SQLite helpers,
 * zstd decompression helper, link-stub helper, and engine-agnostic bounded tail
 * pre-filter script for SSH `herdr-core` machines.
 */

/**
 * Standalone reusable Python helper defining:
 * - `resolve_safe_transcript_rel(root_rel, raw_path)` -> `(root, rel, reason)`
 * - `open_safe_transcript_detail(root_rel, raw_path)` -> `(fd, fstat_result, exit_code, reason)`
 * - `open_safe_transcript(root_rel, raw_path)` -> `(fd, fstat_result, exit_code)`
 *
 * Enforces:
 * - No NUL bytes, backslashes, control chars, empty/`..`/`.` segments, or leading-slash `rel`
 * - Allowed-root containment under `$HOME/<root_rel>` (supporting symlinked `$HOME`
 *   and `~/` prefix while rejecting any symlink inside `<root_rel>` or its descendants)
 * - Segment-by-segment `os.lstat` symlink rejection with `cand = cur` derived strictly
 *   from the validated walk
 * - `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, `S_ISREG`, `st_nlink == 1`, `fstat` dev/ino match,
 *   and `os.path.realpath` `commonpath` containment
 *
 * Exit codes: `0` = ok, `10` = policy/containment failure, `11` = missing file, `12` = other OS error.
 * Standalone-runnable with only `import os, stat, sys`.
 */
export const PYTHON_OPEN_SAFE_HELPER = `
def resolve_safe_transcript_rel(root_rel, raw_path):
  if not root_rel or not raw_path or "\\x00" in root_rel or "\\x00" in raw_path:
    return None, None, "INVALID_PATH"
  if "\\\\" in root_rel or "\\\\" in raw_path:
    return None, None, "INVALID_PATH"
  if any(ord(c) < 32 or ord(c) == 127 for c in root_rel) or any(ord(c) < 32 or ord(c) == 127 for c in raw_path):
    return None, None, "INVALID_PATH"
  if ".." in root_rel.split("/") or ".." in raw_path.split("/"):
    return None, None, "INVALID_SEGMENT"
  root_segs = [s for s in root_rel.split("/") if s]
  if not root_segs or any(s in (".", "..") for s in root_segs):
    return None, None, "INVALID_PATH"
  p = raw_path[2:] if raw_path.startswith("~/") else raw_path
  home_raw = os.path.expanduser("~")
  home = os.path.realpath(home_raw)
  raw_root = os.path.join(home, *root_segs)
  unres_root = os.path.join(home_raw, *root_segs)
  root = os.path.realpath(raw_root)
  if os.path.isabs(p):
    if p.startswith(root + os.sep):
      rel = p[len(root) + 1:]
    elif p.startswith(raw_root + os.sep):
      rel = p[len(raw_root) + 1:]
    elif p.startswith(unres_root + os.sep):
      rel = p[len(unres_root) + 1:]
    else:
      return None, None, "OUTSIDE_ROOT"
  else:
    if not p.startswith(root_rel + "/"):
      return None, None, "OUTSIDE_ROOT"
    rel = p[len(root_rel) + 1:]
  if not rel or rel.startswith("/") or os.path.isabs(rel):
    return None, None, "INVALID_SEGMENT"
  segs = rel.split("/")
  if any(not s or s in (".", "..") for s in segs):
    return None, None, "INVALID_SEGMENT"
  return root, rel, "OK"

def open_safe_transcript_detail(root_rel, raw_path):
  root, rel, reason = resolve_safe_transcript_rel(root_rel, raw_path)
  if reason != "OK":
    return None, None, 10, reason
  home = os.path.realpath(os.path.expanduser("~"))
  root_segs = [s for s in root_rel.split("/") if s]
  cur = home
  for seg in root_segs:
    cur = os.path.join(cur, seg)
    try:
      st = os.lstat(cur)
    except FileNotFoundError:
      return None, None, 11, "ENOENT"
    except OSError:
      return None, None, 12, "IO_ERROR"
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
      return None, None, 10, "UNSAFE_DIR"
  real_root = os.path.realpath(cur)
  segs = rel.split("/")
  cur = real_root
  for seg in segs[:-1]:
    cur = os.path.join(cur, seg)
    try:
      st = os.lstat(cur)
    except FileNotFoundError:
      return None, None, 11, "ENOENT"
    except OSError:
      return None, None, 12, "IO_ERROR"
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
      return None, None, 10, "UNSAFE_DIR"
  cand = os.path.join(cur, segs[-1])
  flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
  try:
    lst = os.lstat(cand)
    if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode):
      return None, None, 10, "NOT_REGULAR_FILE"
    if lst.st_nlink != 1:
      return None, None, 10, "HARDLINK_REJECTED"
    real_cand = os.path.realpath(cand)
    if os.path.commonpath([real_root, real_cand]) != real_root or real_cand == real_root:
      return None, None, 10, "ESCAPED_ROOT"
    fd = os.open(cand, flags)
  except FileNotFoundError:
    return None, None, 11, "ENOENT"
  except OSError:
    return None, None, 12, "IO_ERROR"
  try:
    fst = os.fstat(fd)
    if not stat.S_ISREG(fst.st_mode) or fst.st_dev != lst.st_dev or fst.st_ino != lst.st_ino:
      os.close(fd)
      return None, None, 10, "NOT_REGULAR_FILE"
    if fst.st_nlink != 1:
      os.close(fd)
      return None, None, 10, "HARDLINK_REJECTED"
    real_cand2 = os.path.realpath(cand)
    if os.path.commonpath([real_root, real_cand2]) != real_root or real_cand2 == real_root:
      os.close(fd)
      return None, None, 10, "ESCAPED_ROOT"
    return fd, fst, 0, "OK"
  except OSError:
    os.close(fd)
    return None, None, 12, "IO_ERROR"

def open_safe_transcript(root_rel, raw_path):
  fd, fst, err, _ = open_safe_transcript_detail(root_rel, raw_path)
  return fd, fst, err
`.trim()

/**
 * Reusable symlink-safe directory traversal and validated-file helpers shared across
 * remote past-sessions, usage sync, and subagent discovery scripts.
 * Compose after `PYTHON_OPEN_SAFE_HELPER` (uses `os`, `stat`, `resolve_safe_transcript_rel`).
 */
export const PYTHON_SAFE_DIR_HELPERS = `
def safe_lstat(p):
  try:
    return os.lstat(p)
  except OSError:
    return None

def safe_listdir(p):
  try:
    return os.listdir(p)
  except OSError:
    return []

def is_safe_dir(p):
  st = safe_lstat(p)
  return bool(st and not stat.S_ISLNK(st.st_mode) and stat.S_ISDIR(st.st_mode))

def is_safe_chain(base, segs):
  cur = base
  if not is_safe_dir(cur):
    return False
  for seg in segs:
    cur = os.path.join(cur, seg)
    if not is_safe_dir(cur):
      return False
  return True

def validate_safe_file_stat(root_rel, candidate_path):
  root, rel, reason = resolve_safe_transcript_rel(root_rel, candidate_path)
  if reason != "OK" or not root or not rel:
    return None, None, None
  home = os.path.realpath(os.path.expanduser("~"))
  root_segs = [s for s in root_rel.split("/") if s]
  if not is_safe_chain(home, root_segs):
    return None, None, None
  real_root = os.path.realpath(os.path.join(home, *root_segs))
  segs = rel.split("/")
  cur = real_root
  for seg in segs[:-1]:
    cur = os.path.join(cur, seg)
    if not is_safe_dir(cur):
      return None, None, None
  leaf = os.path.join(cur, segs[-1])
  lst = safe_lstat(leaf)
  if not lst or stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode) or lst.st_nlink != 1:
    return None, None, None
  try:
    real_leaf = os.path.realpath(leaf)
    if os.path.commonpath([real_root, real_leaf]) != real_root or real_leaf == real_root:
      return None, None, None
  except (OSError, ValueError):
    return None, None, None
  return leaf, f"{root_rel}/{rel}", lst

def validate_safe_file_under(root_rel, candidate_path):
  leaf, rel_out, _ = validate_safe_file_stat(root_rel, candidate_path)
  return leaf, rel_out
`.trim()

/**
 * Reusable read-only SQLite opener rejecting symlinks/escapes outside `home` and
 * opening checkpointed DBs with `immutable=1` so zero `-wal`/`-shm` sidecars are created.
 * Compose after `PYTHON_SAFE_DIR_HELPERS` (requires `sqlite3` and `urllib.parse.quote`).
 */
export const PYTHON_RO_SQLITE_HELPER = `
def open_ro_sqlite(db_path, home):
  st = safe_lstat(db_path)
  if not st or stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
    return None
  try:
    rp = os.path.realpath(db_path)
    if os.path.commonpath([home, rp]) != home:
      return None
  except (OSError, ValueError):
    return None
  has_wal = os.path.exists(db_path + "-wal") or os.path.exists(db_path + "-shm")
  qpath = quote(db_path, safe="/")
  uri = f"file:{qpath}?mode=ro" if has_wal else f"file:{qpath}?mode=ro&immutable=1"
  conn = sqlite3.connect(uri, uri=True, timeout=1.5)
  if has_wal:
    try:
      conn.execute("PRAGMA query_only = ON")
    except Exception:
      pass
  return conn
`.trim()

/**
 * Reusable oversized-line branch-link stubber preserving Claude `uuid`/`parentUuid`
 * and Pi `id`/`parentId` chains across remote search prefilter and remote rewind discovery.
 * Requires `json`, `re`.
 */
export const PYTHON_LINK_STUB_HELPER = `
LINK_RE = re.compile(r'"(uuid|parentUuid|id|parentId)"\\s*:\\s*(null|"([^"\\\\]{1,128})")')
SIDECHAIN_RE = re.compile(r'"isSidechain"\\s*:\\s*true')

def stub_oversized_link(raw_line, skip_sidechain=False):
  sample = raw_line[:65536].decode("utf-8", "ignore")
  if len(raw_line) > 65536:
    sample += "\\n" + raw_line[-16384:].decode("utf-8", "ignore")
  if skip_sidechain and SIDECHAIN_RE.search(sample):
    return None
  found = {}
  for m in LINK_RE.finditer(sample):
    k = m.group(1)
    if k not in found:
      found[k] = None if m.group(2) == "null" else m.group(3)
  if "uuid" in found and found["uuid"]:
    stub = {"type": "progress", "uuid": found["uuid"], "parentUuid": found.get("parentUuid")}
    return json.dumps(stub, separators=(",", ":")).encode("utf-8")
  if "id" in found and found["id"]:
    stub = {"type": "custom", "id": found["id"], "parentId": found.get("parentId")}
    return json.dumps(stub, separators=(",", ":")).encode("utf-8")
  return None
`.trim()

/**
 * Reusable bounded `.jsonl.zst` reader helper for remote Python scripts that need
 * decompressed bytes on the remote host (search, rewind, usage). Tries Python 3.14
 * `compression.zstd`, then `zstandard`, then argv-only `zstd -dc --memory=32MB`
 * without ever invoking a shell, enforcing strict compressed & decompressed size caps
 * and feeding stdin on a daemon thread to avoid pipe deadlocks.
 * Requires `os`.
 */
export const PYTHON_ZSTD_DECOMPRESS_HELPER = `
def read_fd_bounded(fd, max_bytes):
  chunks = []
  total = 0
  while True:
    chunk = os.read(fd, 65536)
    if not chunk:
      break
    total += len(chunk)
    if total > max_bytes:
      return None, total
    chunks.append(chunk)
  return b"".join(chunks), total

def decompress_zstd_bytes(compressed, max_out=32 * 1024 * 1024):
  if not compressed:
    return b""
  try:
    import io as _io
    from compression import zstd as _stdlib_zstd
  except Exception:
    _stdlib_zstd = None
  if _stdlib_zstd is not None:
    try:
      with _stdlib_zstd.ZstdFile(_io.BytesIO(compressed), "rb") as reader:
        out = bytearray()
        while True:
          chunk = reader.read(65536)
          if not chunk:
            break
          out.extend(chunk)
          if len(out) > max_out:
            return None
        return bytes(out)
    except Exception:
      return None
  try:
    import zstandard as _zstd_pkg
  except Exception:
    _zstd_pkg = None
  if _zstd_pkg is not None:
    try:
      dctx = _zstd_pkg.ZstdDecompressor()
      with dctx.stream_reader(compressed) as reader:
        out = bytearray()
        while True:
          chunk = reader.read(65536)
          if not chunk:
            break
          out.extend(chunk)
          if len(out) > max_out:
            return None
        return bytes(out)
    except Exception:
      return None
  try:
    import subprocess as _subprocess, threading as _threading
    proc = _subprocess.Popen(
      ["zstd", "-dc", "--memory=32MB"],
      stdin=_subprocess.PIPE,
      stdout=_subprocess.PIPE,
      stderr=_subprocess.DEVNULL,
    )
    def _feed():
      try:
        if proc.stdin is not None:
          proc.stdin.write(compressed)
          proc.stdin.close()
      except Exception:
        pass
    feeder = _threading.Thread(target=_feed, daemon=True)
    feeder.start()
    out = bytearray()
    try:
      if proc.stdout is not None:
        while True:
          chunk = proc.stdout.read(65536)
          if not chunk:
            break
          out.extend(chunk)
          if len(out) > max_out:
            proc.kill()
            proc.wait()
            feeder.join(timeout=1.0)
            return None
      rc = proc.wait(timeout=10)
      feeder.join(timeout=1.0)
      if rc != 0:
        return None
      return bytes(out)
    except Exception:
      try:
        proc.kill()
        proc.wait()
      except Exception:
        pass
      feeder.join(timeout=1.0)
      return None
  except Exception:
    return None

def read_zstd_delta_lines(fd, offset, max_delta, max_compressed=16 * 1024 * 1024, max_out=32 * 1024 * 1024):
  if os.fstat(fd).st_size > max_compressed:
    raise OSError("zstd transcript exceeds compressed size cap")
  compressed, _ = read_fd_bounded(fd, max_compressed)
  if compressed is None:
    raise OSError("zstd transcript exceeds compressed size cap")
  if not compressed:
    return [], 0, False
  raw = decompress_zstd_bytes(compressed, max_out)
  if raw is None:
    raise OSError("failed to decompress .jsonl.zst (install zstd or Python zstandard/3.14)")
  raw_len = len(raw)
  if offset >= raw_len:
    return [], raw_len, False
  end = min(raw_len, offset + max_delta)
  chunk_buf = raw[offset:end]
  if end < raw_len:
    last_nl = chunk_buf.rfind(b"\\n")
    if last_nl >= 0:
      limit = last_nl + 1
    else:
      next_nl = raw.find(b"\\n", end)
      if next_nl < 0:
        chunk_buf = raw[offset:]
        limit = len(chunk_buf)
      else:
        chunk_buf = raw[offset : next_nl + 1]
        limit = len(chunk_buf)
  else:
    limit = len(chunk_buf)
  lines_with_end = []
  cur = 0
  while cur < limit:
    nl = chunk_buf.find(b"\\n", cur, limit)
    if nl < 0:
      raw_end = limit - 1 if limit > cur and chunk_buf[limit - 1] == 13 else limit
      if raw_end > cur:
        lines_with_end.append((chunk_buf[cur:raw_end].decode("utf-8", "replace"), offset + limit))
      break
    raw_end = nl - 1 if nl > cur and chunk_buf[nl - 1] == 13 else nl
    lines_with_end.append((chunk_buf[cur:raw_end].decode("utf-8", "replace"), offset + nl + 1))
    cur = nl + 1
  return lines_with_end, offset + limit, (offset + limit) < raw_len
`.trim()

/**
 * Reusable Pi `<skill ...>...</skill>` linear title cleaner aligned 1:1 with host
 * `cleanPiUserPromptTitle`. Requires `re`.
 */
export const PYTHON_PI_SKILL_TITLE_HELPER = `
PI_SKILL_NAME_RE = re.compile(r'\\bname=(?:"([^"\\s<>]+)"|\\'([^\\'\\s<>]+)\\')')

def clean_pi_user_prompt(text):
  rest = text
  first_skill = ""
  while True:
    rest = rest.lstrip()
    if not rest.startswith("<skill") or len(rest) <= 6 or not rest[6].isspace():
      break
    gt = rest.find(">", 6)
    if gt < 0:
      if not first_skill:
        nm = PI_SKILL_NAME_RE.search(rest[6:])
        if nm:
          first_skill = (nm.group(1) or nm.group(2) or "").strip()
      rest = ""
      break
    if not first_skill:
      nm = PI_SKILL_NAME_RE.search(rest[6:gt])
      if nm:
        first_skill = (nm.group(1) or nm.group(2) or "").strip()
    close_idx = rest.find("</skill>", gt + 1)
    if close_idx < 0:
      rest = ""
      break
    rest = rest[close_idx + 8:]
  prompt = rest.strip()
  if prompt:
    return prompt, ""
  if first_skill:
    return "", f"/skill:{first_skill}"
  return "", ""
`.trim()

/**
 * Thin, engine-agnostic bounded tail pre-filter script for remote SSH transcript search.
 * Enforces `open_safe_transcript` containment, supports both `.jsonl` and `.jsonl.zst`,
 * filters oversized individual lines (e.g. base64 blobs), scans the bounded tail with
 * Unicode folding aligned to host `COMBINING_MARKS_RE` (`U+0300..U+036F`), budgets against
 * actual UTF-8 encoded JSON bytes with a per-target cap, and returns raw bounded JSONL tails
 * for matching files so the host runs canonical TypeScript `parseTranscript`.
 */
export const REMOTE_PYTHON_SEARCH_PREFILTER_SCRIPT = `
import json, os, re, stat, subprocess, sys, unicodedata

${PYTHON_OPEN_SAFE_HELPER}

${PYTHON_LINK_STUB_HELPER}

${PYTHON_ZSTD_DECOMPRESS_HELPER}

def fold(s):
  if s.isascii():
    return s.lower()
  return "".join(ch for ch in unicodedata.normalize("NFD", s) if not (0x0300 <= ord(ch) <= 0x036F)).lower()

def collect_json_strings(raw_lines):
  out = []
  for ln in raw_lines:
    try:
      obj = json.loads(ln.decode("utf-8", "replace"))
    except Exception:
      continue
    stack = [obj]
    while stack:
      cur = stack.pop()
      if isinstance(cur, str):
        if cur:
          out.append(cur)
      elif isinstance(cur, dict):
        for v in cur.values():
          if isinstance(v, (str, dict, list)):
            stack.append(v)
      elif isinstance(cur, list):
        for v in cur:
          if isinstance(v, (str, dict, list)):
            stack.append(v)
  return "\\n".join(out)

def matches_terms(raw_text, raw_lines, terms):
  if all(t in fold(raw_text) for t in terms):
    return True
  if "\\\\" not in raw_text:
    return False
  decoded = collect_json_strings(raw_lines)
  return bool(decoded) and all(t in fold(decoded) for t in terms)

spec = json.loads(sys.argv[1])
targets = spec.get("targets", [])
terms = [fold(t) for t in spec.get("terms", []) if isinstance(t, str) and t]
max_bytes = max(65536, min(8 * 1024 * 1024, int(spec.get("maxFileBytes", 4194304))))
max_response = max(131072, min(4 * 1024 * 1024, int(spec.get("maxResponseBytes", 3145728))))
max_line_bytes = max(16384, min(1024 * 1024, int(spec.get("maxLineBytes", 262144))))
per_target_cap = max(65536, min(max_response, int(spec.get("maxPerTargetBytes", 786432))))
if not targets or not terms:
  print(json.dumps({"candidates": []}))
  sys.exit(0)

def encoded_len(item):
  return len(json.dumps(item, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))

candidates = []
used_bytes = 32

for item in targets:
  remaining = max_response - used_bytes
  if remaining < 128:
    break
  addr = item.get("address", "")
  root_rel = item.get("rootRel", "")
  raw_path = item.get("path", "")
  fd, fst, err = open_safe_transcript(root_rel, raw_path)
  if err:
    continue
  try:
    size = fst.st_size
    if size <= 0:
      continue
    if raw_path.lower().endswith(".jsonl.zst"):
      if size > 16 * 1024 * 1024:
        continue
      compressed, _ = read_fd_bounded(fd, 16 * 1024 * 1024)
      if not compressed:
        continue
      full_data = decompress_zstd_bytes(compressed, 32 * 1024 * 1024)
      if not full_data:
        continue
      if len(full_data) > max_bytes:
        data = full_data[-max_bytes:]
        nl = data.find(b"\\n")
        if nl < 0:
          continue
        data = data[nl + 1:]
      else:
        data = full_data
    else:
      start = max(0, size - max_bytes)
      buf = bytearray()
      pos = start
      while pos < size:
        chunk = os.pread(fd, min(262144, size - pos), pos)
        if not chunk:
          break
        buf.extend(chunk)
        pos += len(chunk)
      data = bytes(buf)
      if start > 0:
        nl = data.find(b"\\n")
        if nl < 0:
          continue
        data = data[nl + 1:]
    if not data:
      continue
    lines = []
    for ln in data.split(b"\\n"):
      if not ln:
        continue
      if len(ln) <= max_line_bytes:
        lines.append(ln)
      else:
        stub = stub_oversized_link(ln)
        if stub:
          lines.append(stub)
    if not lines:
      continue
    text = b"\\n".join(lines).decode("utf-8", "replace")
    if not matches_terms(text, lines, terms):
      continue
    cap = min(remaining, per_target_cap)
    cand_item = {"address": addr, "text": text}
    enc = encoded_len(cand_item)
    if enc > cap:
      kept_rev = []
      approx = 0
      for ln in reversed(lines):
        if approx + len(ln) + 1 > cap:
          if kept_rev:
            break
          continue
        kept_rev.append(ln)
        approx += len(ln) + 1
      kept_rev.reverse()
      while kept_rev:
        text = b"\\n".join(kept_rev).decode("utf-8", "replace")
        cand_item = {"address": addr, "text": text}
        enc = encoded_len(cand_item)
        if enc <= cap:
          break
        drop = max(1, len(kept_rev) // 4)
        kept_rev = kept_rev[drop:]
      if not kept_rev or enc > cap:
        continue
      if not matches_terms(text, kept_rev, terms):
        continue
    used_bytes += enc + 1
    candidates.append(cand_item)
  finally:
    os.close(fd)

print(json.dumps({"candidates": candidates}, ensure_ascii=False, separators=(",", ":")))
`.trim()
