/**
 * Shared Python remote-probe containment preamble and engine-agnostic bounded
 * tail pre-filter script for SSH `herdr-core` machines.
 */

/**
 * Reusable Python helper `open_safe_transcript(root_rel, raw_path)` enforcing:
 * - No NUL bytes, backslashes, or `..` segments
 * - Allowed-root containment under `$HOME/<root_rel>` (supporting symlinked `$HOME`
 *   and `~/` prefix while rejecting any symlink inside `<root_rel>` or its descendants)
 * - Segment-by-segment `os.lstat` symlink rejection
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
  if not rel:
    return None, None, 10
  cand = os.path.join(root, rel)
  cur = root
  for seg in [s for s in rel.split("/") if s]:
    cur = os.path.join(cur, seg)
    try:
      st = os.lstat(cur)
    except FileNotFoundError:
      return None, None, 11
    except OSError:
      return None, None, 12
    if stat.S_ISLNK(st.st_mode):
      return None, None, 10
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
 * Enforces `open_safe_transcript` containment, scans the bounded tail for case-insensitive /
 * diacritic-folded term hits, and returns raw bounded JSONL tails for matching files so the
 * host runs canonical TypeScript `parseTranscript` (inheriting rewind pruning, dedup, and
 * contract stripping with zero Python parser duplication).
 */
export const REMOTE_PYTHON_SEARCH_PREFILTER_SCRIPT = `
import json, os, stat, sys, unicodedata

${PYTHON_OPEN_SAFE_HELPER}

spec = json.loads(sys.argv[1])
targets = spec.get("targets", [])
terms = [t for t in spec.get("terms", []) if isinstance(t, str) and t]
max_bytes = max(65536, min(8 * 1024 * 1024, int(spec.get("maxFileBytes", 4194304))))
max_response = max(131072, min(6 * 1024 * 1024, int(spec.get("maxResponseBytes", 3145728))))
if not targets or not terms:
  print(json.dumps({"candidates": []}))
  sys.exit(0)

def fold(s):
  if s.isascii():
    return s.lower()
  return "".join(ch for ch in unicodedata.normalize("NFD", s) if not unicodedata.combining(ch)).lower()

candidates = []
used_bytes = 0

for item in targets:
  if used_bytes >= max_response:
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
    text = data.decode("utf-8", "replace")
    folded = fold(text)
    if not all(t in folded for t in terms):
      continue
    remaining = max_response - used_bytes
    if len(data) > remaining:
      sliced = data[-remaining:]
      nl = sliced.find(b"\\n")
      if nl < 0:
        continue
      data = sliced[nl + 1:]
      if not data:
        continue
      text = data.decode("utf-8", "replace")
    used_bytes += len(data)
    candidates.append({"address": addr, "text": text})
  finally:
    os.close(fd)

print(json.dumps({"candidates": candidates}, separators=(",", ":")))
`.trim()
