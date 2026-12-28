/**
 * Shared Python remote-probe containment preamble and engine-agnostic bounded
 * tail pre-filter script for SSH `herdr-core` machines.
 */

/**
 * Reusable Python helper `open_safe_transcript(root_rel, raw_path)` enforcing:
 * - No NUL bytes, backslashes, empty/`..`/`.` segments, or leading-slash `rel`
 * - Allowed-root containment under `$HOME/<root_rel>` (supporting symlinked `$HOME`
 *   and `~/` prefix while rejecting any symlink inside `<root_rel>` or its descendants)
 * - Segment-by-segment `os.lstat` symlink rejection with `cand = cur` derived strictly
 *   from the validated walk
 * - `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, `S_ISREG`, `st_nlink == 1`, `fstat` dev/ino match,
 *   and `os.path.realpath` `commonpath` containment
 *
 * Returns `(fd, fstat_result, 0)` on success or `(None, None, exit_code)` where
 * `10` = policy/containment failure, `11` = missing file, `12` = other OS error.
 */
export const PYTHON_OPEN_SAFE_HELPER = `
def open_safe_transcript(root_rel, raw_path):
  if not root_rel or not raw_path or "\\x00" in root_rel or "\\x00" in raw_path:
    return None, None, 10
  if "\\\\" in root_rel or "\\\\" in raw_path:
    return None, None, 10
  if ".." in root_rel.split("/") or ".." in raw_path.split("/"):
    return None, None, 10
  if raw_path.startswith("~/"):
    raw_path = raw_path[2:]
  home_raw = os.path.expanduser("~")
  home = os.path.realpath(home_raw)
  raw_root = os.path.join(home, root_rel)
  unres_root = os.path.join(home_raw, root_rel)
  root = os.path.realpath(raw_root)
  if os.path.isabs(raw_path):
    if raw_path.startswith(root + os.sep):
      rel = raw_path[len(root) + 1:]
    elif raw_path.startswith(raw_root + os.sep):
      rel = raw_path[len(raw_root) + 1:]
    elif raw_path.startswith(unres_root + os.sep):
      rel = raw_path[len(unres_root) + 1:]
    else:
      return None, None, 10
  else:
    if not raw_path.startswith(root_rel + "/"):
      return None, None, 10
    rel = raw_path[len(root_rel) + 1:]
  if not rel or rel.startswith("/") or os.path.isabs(rel):
    return None, None, 10
  segs = rel.split("/")
  if any(not s or s in (".", "..") for s in segs):
    return None, None, 10
  cur = root
  for seg in segs:
    cur = os.path.join(cur, seg)
    try:
      st = os.lstat(cur)
    except FileNotFoundError:
      return None, None, 11
    except OSError:
      return None, None, 12
    if stat.S_ISLNK(st.st_mode):
      return None, None, 10
  cand = cur
  flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
  try:
    lst = os.lstat(cand)
    if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode) or lst.st_nlink != 1:
      return None, None, 10
    fd = os.open(cand, flags)
  except FileNotFoundError:
    return None, None, 11
  except OSError:
    return None, None, 12
  try:
    fst = os.fstat(fd)
    if not stat.S_ISREG(fst.st_mode) or fst.st_nlink != 1 or fst.st_dev != lst.st_dev or fst.st_ino != lst.st_ino:
      os.close(fd)
      return None, None, 10
    real_cand = os.path.realpath(cand)
    if os.path.commonpath([root, real_cand]) != root or real_cand == root:
      os.close(fd)
      return None, None, 10
    return fd, fst, 0
  except OSError:
    os.close(fd)
    return None, None, 12
`.trim()

/**
 * Thin, engine-agnostic bounded tail pre-filter script for remote SSH transcript search.
 * Enforces `open_safe_transcript` containment, filters oversized individual lines (e.g. base64
 * blobs), scans the bounded tail with Unicode folding aligned to host `COMBINING_MARKS_RE`
 * (`U+0300..U+036F`), budgets against actual UTF-8 encoded JSON bytes with a per-target cap,
 * and returns raw bounded JSONL tails for matching files so the host runs canonical TypeScript
 * `parseTranscript` (inheriting rewind pruning, dedup, and contract stripping).
 */
export const REMOTE_PYTHON_SEARCH_PREFILTER_SCRIPT = `
import json, os, re, stat, sys, unicodedata

${PYTHON_OPEN_SAFE_HELPER}

LINK_RE = re.compile(r'"(uuid|parentUuid|id|parentId)"\\s*:\\s*(null|"([^"\\\\]{1,128})")')

def fold(s):
  if s.isascii():
    return s.lower()
  return "".join(ch for ch in unicodedata.normalize("NFD", s) if not (0x0300 <= ord(ch) <= 0x036F)).lower()

def stub_oversized_link(raw_line):
  sample = raw_line[:65536].decode("utf-8", "ignore")
  if len(raw_line) > 65536:
    sample += "\\n" + raw_line[-16384:].decode("utf-8", "ignore")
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
      # Keep newest lines that fit comfortably within cap, then refine against exact JSON byte length.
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
