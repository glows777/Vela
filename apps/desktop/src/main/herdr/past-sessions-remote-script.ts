/**
 * Embedded argv-only 1-RTT read-only Python 3 script for remote SSH 5-engine
 * past CLI session discovery (reads JSON spec from `stdin`, zero shell interpolation).
 */

export const REMOTE_PAST_SESSIONS_PYTHON_SCRIPT = `
import json, os, re, sqlite3, stat, sys
from datetime import datetime
from urllib.parse import quote, unquote, urlparse

spec = json.loads(sys.stdin.read() or "{}")
raw_workspaces = spec.get("workspaces", [])
cutoff_ms = int(spec.get("cutoffMs", 0) or 0)
limit = max(1, min(100, int(spec.get("limitPerWorkspace", 20) or 20)))
max_resp = max(65536, min(4 * 1024 * 1024, int(spec.get("maxResponseBytes", 1048576) or 1048576)))

home_raw = os.path.expanduser("~")
home = os.path.realpath(home_raw)

EXCLUDED_FIXED = ("/tmp", "/private/tmp", "/var/folders", "/private/var/folders")
EXCLUDED_HOME = (
  os.path.join(home, ".vela", "herdr-worktrees"),
  os.path.join(home, ".vela", "projects"),
)
CTRL_RE = re.compile(r"[\\x00-\\x1f\\x7f]+")
VELA_INTERNAL_RE = re.compile(r"(?:^|/)\\.vela/(?:herdr-worktrees|projects)(?:/|$)")
WS_RE = re.compile(r"[\\s\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]+")
IMG_RE = re.compile(r"\\[Image #\\d+\\]")
EP_RE = re.compile(r'"entrypoint"\\s*:\\s*"([^"]*)"')
CUT_TEXT_RE = re.compile(r'"text"\\s*:\\s*("(?:[^"\\\\]|\\\\[^\\n\\r\\u2028\\u2029])*")')
CUT_CWD_RE = re.compile(r'"cwd"\\s*:\\s*("(?:[^"\\\\]|\\\\[^\\n\\r\\u2028\\u2029])*")')
CODEX_DB_RE = re.compile(r"^state_(\\d+)\\.sqlite$")
FRAC_SEC_RE = re.compile(r"\\.(\\d+)")
PI_SKILL_NAME_RE = re.compile(r'\\bname=(?:"([^"\\s<>]+)"|\\'([^\\'\\s<>]+)\\')')

def norm_path(p):
  p = os.path.normpath(p)
  return p.rstrip("/") if len(p) > 1 else p

def try_realpath(p):
  try:
    return norm_path(os.path.realpath(p))
  except OSError:
    return norm_path(p)

def matches_prefix(cand, pref):
  pref = pref.rstrip("/")
  return cand == pref or cand.startswith(pref + "/")

def is_excluded(p):
  if not isinstance(p, str) or not p.startswith("/") or CTRL_RE.search(p):
    return True
  cands = {norm_path(p), try_realpath(p)}
  for c in cands:
    if not c or c == "/":
      return True
    for pref in EXCLUDED_FIXED + EXCLUDED_HOME:
      if matches_prefix(c, pref):
        return True
    if VELA_INTERNAL_RE.search(c):
      return True
  return False

def one_line(s, max_len=120):
  if not isinstance(s, str):
    return ""
  t = WS_RE.sub(" ", CTRL_RE.sub(" ", s)).strip()
  if not t:
    return ""
  return t if len(t) <= max_len else t[:max_len - 1].rstrip() + "\\u2026"

def java_hash(text):
  h = 0
  for ch in text:
    h = ((h << 5) - h + ord(ch)) & 0xFFFFFFFF
  return h - 0x100000000 if h >= 0x80000000 else h

def base36(n):
  digits = "0123456789abcdefghijklmnopqrstuvwxyz"
  n = abs(n)
  if n == 0:
    return "0"
  out = []
  while n:
    n, r = divmod(n, 36)
    out.append(digits[r])
  return "".join(reversed(out))

def encode_claude_cwd(cwd):
  name = re.sub(r"[^a-zA-Z0-9]", "-", cwd)
  if len(name) <= 200:
    return name
  return f"{name[:200]}-{base36(java_hash(cwd))}"

def encode_pi_cwd(cwd):
  cleaned = re.sub(r"[/\\\\]+$", "", cwd) if len(cwd) > 1 else cwd
  safe = re.sub(r"[/\\\\:]", "-", re.sub(r"^[/\\\\]", "", cleaned))
  return f"--{safe}--"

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

def validate_safe_file_under(root_rel, candidate_path):
  if not candidate_path or "\\x00" in candidate_path or "\\\\" in candidate_path:
    return None, None
  root_segs = [s for s in root_rel.split("/") if s]
  if not is_safe_chain(home, root_segs):
    return None, None
  root = os.path.join(home, *root_segs)
  real_root = os.path.realpath(root)
  unres_root = os.path.join(home_raw, *root_segs)
  if os.path.isabs(candidate_path):
    if candidate_path.startswith(real_root + "/"):
      rel = candidate_path[len(real_root) + 1:]
    elif candidate_path.startswith(root + "/"):
      rel = candidate_path[len(root) + 1:]
    elif candidate_path.startswith(unres_root + "/"):
      rel = candidate_path[len(unres_root) + 1:]
    else:
      return None, None
  else:
    if not candidate_path.startswith(root_rel + "/"):
      return None, None
    rel = candidate_path[len(root_rel) + 1:]
  segs = rel.split("/")
  if not segs or any(not s or s in (".", "..") for s in segs):
    return None, None
  cur = real_root
  for seg in segs[:-1]:
    cur = os.path.join(cur, seg)
    st = safe_lstat(cur)
    if not st or stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
      return None, None
  leaf = os.path.join(cur, segs[-1])
  lst = safe_lstat(leaf)
  if not lst or stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode):
    return None, None
  try:
    real_leaf = os.path.realpath(leaf)
    if os.path.commonpath([real_root, real_leaf]) != real_root or real_leaf == real_root:
      return None, None
  except (OSError, ValueError):
    return None, None
  return leaf, f"{root_rel}/{'/'.join(segs)}"

def read_head_nofollow(root_rel, candidate_path, max_bytes=65536):
  leaf, rel_home = validate_safe_file_under(root_rel, candidate_path)
  if not leaf:
    return None, None
  lst = safe_lstat(leaf)
  if not lst:
    return None, None
  flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
  try:
    fd = os.open(leaf, flags)
  except OSError:
    return None, None
  try:
    fst = os.fstat(fd)
    if not stat.S_ISREG(fst.st_mode) or fst.st_dev != lst.st_dev or fst.st_ino != lst.st_ino:
      return None, None
    buf = bytearray()
    pos = 0
    while pos < max_bytes:
      chunk = os.pread(fd, min(32768, max_bytes - pos), pos)
      if not chunk:
        break
      buf.extend(chunk)
      pos += len(chunk)
    return bytes(buf).decode("utf-8", "replace"), rel_home
  except OSError:
    return None, None
  finally:
    os.close(fd)

def open_ro_sqlite(db_path):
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

def parse_iso_ms(v):
  if not isinstance(v, str) or not v.strip():
    return None
  s = v.strip()
  if s.endswith("Z"):
    s = s[:-1] + "+00:00"
  s = FRAC_SEC_RE.sub(lambda m: "." + (m.group(1) + "000000")[:6], s, count=1)
  try:
    return int(datetime.fromisoformat(s).timestamp() * 1000)
  except Exception:
    return None

def extract_text_content(val):
  if isinstance(val, str):
    return val
  if isinstance(val, list):
    parts = []
    for p in val:
      if isinstance(p, dict) and p.get("type") == "text" and isinstance(p.get("text"), str):
        parts.append(p["text"])
    return "\\n".join(parts)
  return ""

def parse_claude_head(text):
  m = EP_RE.search(text)
  if m and m.group(1).startswith("sdk-"):
    return None, None
  custom_title, summary, ask, rec_cwd = "", "", "", None
  for line in text.split("\\n"):
    if not line.startswith("{"):
      continue
    try:
      rec = json.loads(line)
    except Exception:
      if rec_cwd is None:
        cm_cwd = CUT_CWD_RE.search(line)
        if cm_cwd:
          try:
            dec_cwd = json.loads(cm_cwd.group(1))
            if isinstance(dec_cwd, str) and dec_cwd.strip():
              rec_cwd = dec_cwd.strip()
          except Exception:
            pass
      if not ask and '"type":"user"' in line and '"isMeta":true' not in line and '"tool_result"' not in line:
        cm = CUT_TEXT_RE.search(line)
        if cm:
          try:
            dec = json.loads(cm.group(1))
            if isinstance(dec, str):
              cl = IMG_RE.sub("", dec).strip()
              if cl and not cl.startswith("<"):
                ask = cl
          except Exception:
            pass
      continue
    if not isinstance(rec, dict):
      continue
    if rec_cwd is None and isinstance(rec.get("cwd"), str) and rec["cwd"].strip():
      rec_cwd = rec["cwd"].strip()
    rt = rec.get("type")
    if rt == "custom-title" and isinstance(rec.get("customTitle"), str) and rec["customTitle"].strip():
      custom_title = rec["customTitle"].strip()
    elif rt == "summary" and isinstance(rec.get("summary"), str) and rec["summary"].strip() and not summary:
      summary = rec["summary"].strip()
    elif not ask and rt == "user" and not rec.get("isMeta") and not rec.get("isSidechain"):
      msg = rec.get("message")
      content = msg.get("content") if isinstance(msg, dict) else None
      utxt = ""
      skip_line = False
      if isinstance(content, str):
        utxt = content
      elif isinstance(content, list):
        for part in content:
          if not isinstance(part, dict):
            continue
          if part.get("type") == "tool_result":
            skip_line = True
            break
          if part.get("type") == "text" and isinstance(part.get("text"), str):
            utxt += part["text"] + " "
      if not skip_line:
        cl = IMG_RE.sub("", utxt).strip()
        if cl and not cl.startswith("<"):
          ask = cl
  if not ask:
    return None, None
  return (one_line(custom_title or summary or ask) or None), rec_cwd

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

def parse_pi_head(text):
  has_user = False
  sname = ""
  first_user = ""
  first_skill_fallback = ""
  rec_cwd = None
  for line in text.split("\\n"):
    s = line.strip()
    if not s.startswith("{"):
      continue
    try:
      rec = json.loads(s)
    except Exception:
      continue
    if not isinstance(rec, dict):
      continue
    if rec.get("type") == "session" and isinstance(rec.get("cwd"), str) and rec["cwd"].strip():
      rec_cwd = rec["cwd"].strip()
    elif rec_cwd is None and isinstance(rec.get("cwd"), str) and rec["cwd"].strip():
      rec_cwd = rec["cwd"].strip()
    if rec.get("type") == "session_info" and isinstance(rec.get("name"), str) and rec["name"].strip():
      sname = rec["name"].strip()
    elif rec.get("type") == "message":
      msg = rec.get("message")
      if isinstance(msg, dict) and msg.get("role") == "user":
        raw_t = extract_text_content(msg.get("content"))
        if raw_t.strip():
          has_user = True
          if not first_user:
            prompt, fallback = clean_pi_user_prompt(raw_t)
            if prompt:
              first_user = prompt
            elif not first_skill_fallback and fallback:
              first_skill_fallback = fallback
  if not has_user:
    return None, None
  return (one_line(sname or first_user or first_skill_fallback) or None), rec_cwd

def matches_bucket_cwd(rec_cwd, variants):
  if not isinstance(rec_cwd, str) or not rec_cwd.strip():
    return True
  cands = {norm_path(rec_cwd.strip()), try_realpath(rec_cwd.strip())}
  return bool(cands.intersection(variants))

buckets = []
by_path = {}
by_canon = {}
for w in raw_workspaces:
  if not isinstance(w, str) or is_excluded(w):
    continue
  raw = norm_path(w)
  canon = try_realpath(raw)
  b = by_canon.get(canon)
  if not b:
    b = {"cwd": raw, "variants": []}
    by_canon[canon] = b
    buckets.append(b)
  for v in (raw, canon):
    if v not in b["variants"]:
      b["variants"].append(v)
    by_path.setdefault(v, b)

if not buckets:
  print(json.dumps({"sessions": []}))
  sys.exit(0)

sessions = []

# 1. Claude
if is_safe_chain(home, [".claude", "projects"]):
  c_root = os.path.join(home, ".claude", "projects")
  for b in buckets:
    cands = []
    for enc in {encode_claude_cwd(v) for v in b["variants"]}:
      pdir = os.path.join(c_root, enc)
      if not is_safe_dir(pdir):
        continue
      for ent in safe_listdir(pdir):
        if not ent.endswith(".jsonl"):
          continue
        full = os.path.join(pdir, ent)
        st = safe_lstat(full)
        if not st or stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
          continue
        mtime_ms = int(st.st_mtime * 1000)
        if mtime_ms < cutoff_ms:
          continue
        cands.append((mtime_ms, ent[:-6], full))
    cands.sort(key=lambda x: x[0], reverse=True)
    seen = set()
    cnt = 0
    for mtime_ms, sid, full in cands:
      if cnt >= limit or not sid or sid.startswith("-") or sid.lower() in seen:
        continue
      head, rel = read_head_nofollow(".claude/projects", full)
      if head is None or not rel:
        continue
      title, rec_cwd = parse_claude_head(head)
      if not title or not matches_bucket_cwd(rec_cwd, b["variants"]):
        continue
      seen.add(sid.lower())
      cnt += 1
      sessions.append({"engine": "claude", "sessionId": sid, "title": title, "cwd": b["cwd"], "transcriptPath": rel, "updatedAtMs": mtime_ms})

# 2. Codex
if is_safe_chain(home, [".codex"]):
  codex_dir = os.path.join(home, ".codex")
  best_db, best_num = None, -1
  for ent in safe_listdir(codex_dir):
    m = CODEX_DB_RE.match(ent)
    if m:
      n = int(m.group(1))
      if best_db is None or n > best_num:
        best_db, best_num = os.path.join(codex_dir, ent), n
  if best_db:
    conn = None
    try:
      conn = open_ro_sqlite(best_db)
      if conn:
        cols = {r[1] for r in conn.execute("PRAGMA table_info(threads)").fetchall()}
        if "id" in cols and "cwd" in cols:
          col = lambda c: c if c in cols else "NULL"
          upd = "CASE WHEN updated_at_ms IS NOT NULL AND updated_at_ms > 0 THEN updated_at_ms ELSE updated_at * 1000 END" if "updated_at_ms" in cols else "updated_at * 1000"
          wheres = []
          if "archived" in cols:
            wheres.append("archived = 0")
          if "thread_source" in cols:
            wheres.append("(thread_source IS NULL OR thread_source NOT IN ('subagent','guardian_review','memory_consolidation'))")
          if "source" in cols:
            wheres.append("(source IS NULL OR (source NOT LIKE '{%' AND source NOT IN ('exec','mcp')))")
          folders = list(by_path.keys())
          marks = ",".join("?" for _ in folders)
          wheres.append(f"cwd IN ({marks})")
          wheres.append(f"{upd} >= ?")
          q = f"SELECT id, cwd, {col('name')}, {col('title')}, {col('first_user_message')}, {col('rollout_path')}, {upd} AS u FROM threads WHERE {' AND '.join(wheres)} ORDER BY u DESC"
          seen = set()
          counts = {}
          for row in conn.execute(q, folders + [cutoff_ms]).fetchall():
            sid = row[0] if isinstance(row[0], str) else ""
            rcwd = row[1] if isinstance(row[1], str) else ""
            if not sid or sid.startswith("-") or sid.lower() in seen:
              continue
            b = by_path.get(norm_path(rcwd)) or by_path.get(try_realpath(rcwd))
            if not b:
              continue
            bk = b["cwd"]
            if counts.get(bk, 0) >= limit:
              continue
            title = one_line(next((x for x in (row[2], row[3], row[4]) if isinstance(x, str) and x.strip()), ""))
            if not title:
              continue
            ums = int(row[6] or 0)
            if ums < cutoff_ms:
              continue
            rel = None
            if isinstance(row[5], str) and row[5].strip():
              rp = row[5].strip()
              _, rel = validate_safe_file_under(".codex/sessions", rp)
              if rel is None and rp.endswith(".jsonl"):
                _, rel = validate_safe_file_under(".codex/sessions", rp + ".zst")
            seen.add(sid.lower())
            counts[bk] = counts.get(bk, 0) + 1
            sessions.append({"engine": "codex", "sessionId": sid, "title": title, "cwd": bk, "transcriptPath": rel, "updatedAtMs": ums})
    except Exception:
      pass
    finally:
      if conn:
        try:
          conn.close()
        except Exception:
          pass

# 3. Agy
if is_safe_chain(home, [".gemini", "antigravity-cli"]):
  agy_dir = os.path.join(home, ".gemini", "antigravity-cli")
  agy_db = os.path.join(agy_dir, "conversation_summaries.db")
  conn = None
  try:
    conn = open_ro_sqlite(agy_db)
    if conn:
      cols = {r[1] for r in conn.execute("PRAGMA table_info(conversation_summaries)").fetchall()}
      if {"conversation_id", "workspace_uris", "last_modified_time"}.issubset(cols):
        upd = "CAST((julianday(last_modified_time) - 2440587.5) * 86400000 AS INTEGER)"
        wheres = ["parent_conversation_id = ''", "nesting_depth = 0", "step_count > 0", f"{upd} >= ?"]
        if "non_top_level" in cols:
          wheres.append("(non_top_level IS NULL OR non_top_level = 0)")
        q = f"SELECT conversation_id, title, preview, workspace_uris, {upd} AS u FROM conversation_summaries WHERE {' AND '.join(wheres)} ORDER BY u DESC"
        seen = set()
        counts = {}
        for row in conn.execute(q, [cutoff_ms]).fetchall():
          cid = row[0] if isinstance(row[0], str) else ""
          if not cid or cid.startswith("-") or cid.lower() in seen:
            continue
          uris_raw = row[3] if isinstance(row[3], str) else ""
          b = None
          try:
            uri_list = json.loads(uris_raw)
            if isinstance(uri_list, list):
              for u in uri_list:
                if isinstance(u, str) and u.startswith("file://"):
                  p = unquote(urlparse(u).path)
                  if p:
                    b = by_path.get(norm_path(p)) or by_path.get(try_realpath(p))
                    if b:
                      break
          except Exception:
            pass
          if not b:
            continue
          bk = b["cwd"]
          if counts.get(bk, 0) >= limit:
            continue
          title = one_line(next((x for x in (row[1], row[2]) if isinstance(x, str) and x.strip()), ""))
          if not title:
            continue
          ums = int(row[4] or 0)
          if ums < cutoff_ms:
            continue
          cand_rel = f".gemini/antigravity-cli/brain/{cid}/.system_generated/logs/transcript.jsonl"
          _, rel = validate_safe_file_under(".gemini/antigravity-cli/brain", cand_rel)
          seen.add(cid.lower())
          counts[bk] = counts.get(bk, 0) + 1
          sessions.append({"engine": "agy", "sessionId": cid, "title": title, "cwd": bk, "transcriptPath": rel, "updatedAtMs": ums})
  except Exception:
    pass
  finally:
    if conn:
      try:
        conn.close()
      except Exception:
        pass

# 4. Pi
if is_safe_chain(home, [".pi", "agent", "sessions"]):
  pi_root = os.path.join(home, ".pi", "agent", "sessions")
  for b in buckets:
    cands = []
    for enc in {encode_pi_cwd(v) for v in b["variants"]}:
      pdir = os.path.join(pi_root, enc)
      if not is_safe_dir(pdir):
        continue
      for ent in safe_listdir(pdir):
        if not ent.endswith(".jsonl"):
          continue
        stem = ent[:-6]
        sid = stem.rsplit("_", 1)[-1] if "_" in stem else stem
        if not sid:
          continue
        full = os.path.join(pdir, ent)
        st = safe_lstat(full)
        if not st or stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
          continue
        mtime_ms = int(st.st_mtime * 1000)
        if mtime_ms < cutoff_ms:
          continue
        cands.append((mtime_ms, sid, full))
    cands.sort(key=lambda x: x[0], reverse=True)
    seen = set()
    cnt = 0
    for mtime_ms, sid, full in cands:
      if cnt >= limit or sid.startswith("-") or sid.lower() in seen:
        continue
      head, rel = read_head_nofollow(".pi/agent/sessions", full)
      if head is None or not rel:
        continue
      title, rec_cwd = parse_pi_head(head)
      if not title or not matches_bucket_cwd(rec_cwd, b["variants"]):
        continue
      seen.add(sid.lower())
      cnt += 1
      sessions.append({"engine": "pi", "sessionId": sid, "title": title, "cwd": b["cwd"], "transcriptPath": rel, "updatedAtMs": mtime_ms})

# 5. Vela
if is_safe_chain(home, [".vela"]):
  v_db = os.path.join(home, ".vela", "vela.db")
  conn = None
  try:
    conn = open_ro_sqlite(v_db)
    if conn:
      cols = {r[1] for r in conn.execute("PRAGMA table_info(sessions)").fetchall()}
      if "id" in cols and "updated_at" in cols:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        legacy_ids = set()
        if "kv_meta" in tables:
          for (k,) in conn.execute("SELECT key FROM kv_meta WHERE key >= 'legacy_session_channel:' AND key < 'legacy_session_channel;'").fetchall():
            if isinstance(k, str):
              legacy_ids.add(k[len("legacy_session_channel:"):])
        wheres = [
          "driver = 'vela'",
          "project_id IS NULL",
          "kind IN ('chat', 'work')",
          "archived = 0",
          "(location_json IS NULL OR json_extract(location_json, '$.environment') = 'local')",
        ]
        if "parent_session_id" in cols:
          wheres.append("parent_session_id IS NULL")
        if "channel_bindings" in tables:
          wheres.append("NOT EXISTS (SELECT 1 FROM channel_bindings cb WHERE cb.session_id = sessions.id)")
        has_msgs = "vela_messages" in tables
        q = f"SELECT id, name, location_json, leaf_message_id, updated_at FROM sessions WHERE {' AND '.join(wheres)} ORDER BY updated_at DESC"
        seen = set()
        counts = {}
        for row in conn.execute(q).fetchall():
          sid = row[0] if isinstance(row[0], str) else ""
          if not sid or sid.startswith("-") or sid in seen or sid in legacy_ids:
            continue
          ums = parse_iso_ms(row[4])
          if ums is None or ums < cutoff_ms:
            continue
          rcwd = None
          if isinstance(row[2], str) and row[2].strip():
            try:
              loc = json.loads(row[2])
              if isinstance(loc, dict) and isinstance(loc.get("cwd"), str) and loc["cwd"].strip():
                rcwd = loc["cwd"].strip()
            except Exception:
              pass
          if not rcwd:
            continue
          b = by_path.get(norm_path(rcwd)) or by_path.get(try_realpath(rcwd))
          if not b:
            continue
          bk = b["cwd"]
          if counts.get(bk, 0) >= limit:
            continue
          raw_title = row[1].strip() if isinstance(row[1], str) and row[1].strip() else ""
          if not raw_title and has_msgs and isinstance(row[3], str) and row[3]:
            mrow = conn.execute(
              "WITH RECURSIVE branch(id) AS (SELECT leaf_message_id FROM sessions WHERE id = ? AND leaf_message_id IS NOT NULL UNION SELECT m.parent_id FROM vela_messages m JOIN branch b ON m.id = b.id WHERE m.session_id = ? AND m.parent_id IS NOT NULL) SELECT m.content_json FROM branch JOIN vela_messages m ON m.session_id = ? AND m.id = branch.id WHERE m.kind = 'message' AND m.role = 'user' ORDER BY m.seq ASC LIMIT 1",
              (sid, sid, sid),
            ).fetchone()
            if mrow and isinstance(mrow[0], str):
              try:
                cj = json.loads(mrow[0])
                inner = cj.get("content") if isinstance(cj, dict) and "content" in cj else cj
                raw_title = extract_text_content(inner).strip()
              except Exception:
                pass
          title = one_line(raw_title)
          if not title:
            continue
          seen.add(sid)
          counts[bk] = counts.get(bk, 0) + 1
          sessions.append({"engine": "vela", "sessionId": sid, "title": title, "cwd": bk, "transcriptPath": None, "updatedAtMs": ums})
  except Exception:
    pass
  finally:
    if conn:
      try:
        conn.close()
      except Exception:
        pass

sessions.sort(key=lambda x: x["updatedAtMs"], reverse=True)
bounded = []
used_bytes = 20
for item in sessions:
  enc = len(json.dumps(item, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
  if used_bytes + enc + 1 > max_resp:
    break
  used_bytes += enc + 1
  bounded.append(item)
print(json.dumps({"sessions": bounded}, ensure_ascii=False, separators=(",", ":")))
`.trim()
