/**
 * Batched 1-RTT Python script for remote SSH transcript discovery (`discover`),
 * atomic in-place session JSONL forking (`fork` for `claude`, `codex`, `pi`),
 * and orphan forked-file cleanup (`cleanup`).
 *
 * Reuses `PYTHON_OPEN_SAFE_HELPER` from `remote-probe/scripts.ts` so every read
 * and unlink enforces `$HOME/<root_rel>` containment, segment-by-segment symlink
 * rejection, `O_NOFOLLOW`, `S_ISREG`, `st_nlink == 1`, and `fstat` dev/ino checks.
 */

import { PYTHON_OPEN_SAFE_HELPER } from './remote-probe/scripts.ts'

export const REMOTE_REWIND_PYTHON_SCRIPT = `
import datetime, json, os, re, secrets, stat, sys

${PYTHON_OPEN_SAFE_HELPER}

SESSION_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
LINK_RE = re.compile(r'"(uuid|parentUuid|id|parentId)"\\s*:\\s*(null|"([^"\\\\]{1,128})")')
SIDECHAIN_RE = re.compile(r'"isSidechain"\\s*:\\s*true')
CODEX_ACTIVE_TYPE_RE = re.compile(r'"type"\\s*:\\s*"(?:function_call|custom_tool_call|local_shell_call|reasoning|web_search_call)"')
CODEX_ASSISTANT_RE = re.compile(r'"role"\\s*:\\s*"assistant"')
CODEX_EVENT_MSG_RE = re.compile(r'"type"\\s*:\\s*"event_msg"')

ALLOWED_ROOT_RELS = frozenset({
  ".claude/projects",
  ".codex/sessions",
  ".pi/agent/sessions",
  ".gemini/antigravity-cli/brain",
})
MAX_READ_BYTES = 256 * 1024 * 1024
MAX_READ_LINE_BYTES = 2 * 1024 * 1024
MAX_LINE_BYTES_DEFAULT = 256 * 1024
MAX_RESPONSE_BYTES_DEFAULT = 3 * 1024 * 1024
COMPACT_STRING_LIMIT = 16 * 1024
USER_PREFIX_LIMIT = 1024
BUDGET_NON_USER_STRING_LIMIT = 2048


class PolicyError(Exception):
  def __init__(self, code, message):
    super().__init__(message)
    self.code = code


def validate_session_id(val):
  return (
    isinstance(val, str)
    and bool(SESSION_ID_RE.match(val))
    and val not in (".", "..")
    and ".." not in val
  )


def resolve_root_and_rel(root_rel, raw_path):
  if not root_rel or not raw_path or "\\x00" in root_rel or "\\x00" in raw_path:
    return None, None
  if "\\\\" in root_rel or "\\\\" in raw_path:
    return None, None
  if ".." in root_rel.split("/") or ".." in raw_path.split("/"):
    return None, None
  p = raw_path[2:] if raw_path.startswith("~/") else raw_path
  home_raw = os.path.expanduser("~")
  home = os.path.realpath(home_raw)
  raw_root = os.path.join(home, root_rel)
  unres_root = os.path.join(home_raw, root_rel)
  root = os.path.realpath(raw_root)
  if os.path.isabs(p):
    if p.startswith(root + os.sep):
      rel = p[len(root) + 1:]
    elif p.startswith(raw_root + os.sep):
      rel = p[len(raw_root) + 1:]
    elif p.startswith(unres_root + os.sep):
      rel = p[len(unres_root) + 1:]
    else:
      return None, None
  else:
    if not p.startswith(root_rel + "/"):
      return None, None
    rel = p[len(root_rel) + 1:]
  if not rel or rel.startswith("/") or os.path.isabs(rel):
    return None, None
  segs = rel.split("/")
  if any(not s or s in (".", "..") for s in segs):
    return None, None
  return root, rel


def open_verified_source(root_rel, raw_path):
  if root_rel not in ALLOWED_ROOT_RELS:
    raise PolicyError("unsafe_path", f"Disallowed transcript root: {root_rel}")
  root, rel = resolve_root_and_rel(root_rel, raw_path)
  if root is None or rel is None:
    raise PolicyError("unsafe_path", f"Remote transcript path rejected by containment policy: {raw_path}")
  fd, fst, err = open_safe_transcript(root_rel, raw_path)
  if err == 10:
    raise PolicyError("unsafe_path", f"Remote transcript path rejected by containment policy: {raw_path}")
  if err == 11:
    raise PolicyError("not_found", f"Remote transcript file not found: {raw_path}")
  if err != 0 or fd is None or fst is None:
    raise PolicyError("io_error", f"Failed to open remote transcript file: {raw_path}")
  cand = os.path.join(root, *rel.split("/"))
  try:
    real_cand = os.path.realpath(cand)
    lst = os.lstat(real_cand)
    if (
      stat.S_ISLNK(lst.st_mode)
      or not stat.S_ISREG(lst.st_mode)
      or lst.st_dev != fst.st_dev
      or lst.st_ino != fst.st_ino
      or os.path.commonpath([root, real_cand]) != root
      or real_cand == root
    ):
      os.close(fd)
      raise PolicyError("unsafe_path", f"Remote transcript path failed identity verification: {raw_path}")
    return fd, fst, root, rel, real_cand
  except PolicyError:
    raise
  except OSError as exc:
    os.close(fd)
    raise PolicyError("io_error", str(exc))


def read_all_fd(fd, fst=None):
  if fst is not None and fst.st_size > MAX_READ_BYTES:
    raise PolicyError("file_too_large", f"Remote transcript exceeds {MAX_READ_BYTES} byte limit")
  chunks = []
  total = 0
  while True:
    chunk = os.read(fd, 262144)
    if not chunk:
      break
    total += len(chunk)
    if total > MAX_READ_BYTES:
      raise PolicyError("file_too_large", f"Remote transcript exceeds {MAX_READ_BYTES} byte limit")
    chunks.append(chunk)
  return b"".join(chunks)


def write_safe_under_root(root, dest_rel, payload_bytes):
  if not dest_rel or "\\x00" in dest_rel or "\\\\" in dest_rel or dest_rel.startswith("/"):
    raise PolicyError("unsafe_path", f"Unsafe destination path: {dest_rel}")
  segs = dest_rel.split("/")
  if any(not s or s in (".", "..") for s in segs):
    raise PolicyError("unsafe_path", f"Unsafe destination path: {dest_rel}")
  try:
    root_st = os.lstat(root)
  except OSError as exc:
    raise PolicyError("unsafe_path", f"Session root is missing or inaccessible: {exc}")
  if stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
    raise PolicyError("unsafe_path", f"Session root is not a real directory: {root}")
  cur = root
  for seg in segs[:-1]:
    cur = os.path.join(cur, seg)
    try:
      st = os.lstat(cur)
    except FileNotFoundError:
      try:
        os.mkdir(cur, 0o700)
      except FileExistsError:
        pass
      st = os.lstat(cur)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
      raise PolicyError("unsafe_path", f"Destination directory traverses symlink or non-directory: {cur}")
    real_cur = os.path.realpath(cur)
    if os.path.commonpath([root, real_cur]) != root:
      raise PolicyError("unsafe_path", f"Destination directory escapes session root: {cur}")
  dest = os.path.join(cur, segs[-1])
  try:
    dst_st = os.lstat(dest)
    if stat.S_ISLNK(dst_st.st_mode) or not stat.S_ISREG(dst_st.st_mode):
      raise PolicyError("unsafe_path", f"Refusing to overwrite symlink or non-regular destination: {dest}")
  except FileNotFoundError:
    pass
  tmp = f"{dest}.vela-tmp-{os.getpid()}-{secrets.token_hex(6)}"
  flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
  tfd = os.open(tmp, flags, 0o600)
  try:
    view = memoryview(payload_bytes)
    written = 0
    while written < len(payload_bytes):
      written += os.write(tfd, view[written:])
    os.fsync(tfd)
    os.close(tfd)
    tfd = -1
    os.replace(tmp, dest)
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
  return dest


def compact_agy_user_content(text, prefix_limit=USER_PREFIX_LIMIT, truncated_flag=None):
  stripped = text.lstrip()
  if stripped.startswith("<USER_REQUEST>"):
    body = stripped[len("<USER_REQUEST>"):]
    close_idx = body.rfind("</USER_REQUEST>")
    if close_idx >= 0:
      body = body[:close_idx]
    body = body.strip("\\r\\n")
    if len(body) > prefix_limit:
      body = body[:prefix_limit]
      if truncated_flag is not None:
        truncated_flag[0] = True
    return f"<USER_REQUEST>{body}</USER_REQUEST>"
  if len(text) > prefix_limit:
    if truncated_flag is not None:
      truncated_flag[0] = True
    return text[:prefix_limit] + "... [omitted large content]"
  return text


def compact_strings(obj, limit, preserve_prefix=0, key_name="", truncated_flag=None):
  if isinstance(obj, str):
    if len(obj) <= limit:
      return obj
    if preserve_prefix > 0 and key_name != "data":
      if truncated_flag is not None:
        truncated_flag[0] = True
      return obj[:preserve_prefix] + "... [omitted large content]"
    return "[omitted large content]"
  if isinstance(obj, list):
    return [compact_strings(item, limit, preserve_prefix, "", truncated_flag) for item in obj]
  if isinstance(obj, dict):
    return {k: compact_strings(v, limit, preserve_prefix, k, truncated_flag) for k, v in obj.items()}
  return obj


def compact_user_turn_record(rec, limit, truncated_flag=None):
  if not isinstance(rec, dict):
    return rec
  if rec.get("type") == "USER_INPUT" and isinstance(rec.get("content"), str) and len(rec["content"]) > limit:
    out = dict(rec)
    out["content"] = compact_agy_user_content(rec["content"], min(limit, USER_PREFIX_LIMIT), truncated_flag)
    return compact_strings(out, limit, preserve_prefix=USER_PREFIX_LIMIT, truncated_flag=truncated_flag)
  return compact_strings(rec, limit, preserve_prefix=USER_PREFIX_LIMIT, truncated_flag=truncated_flag)


def stub_oversized_link(raw_line_bytes):
  sample = raw_line_bytes[:65536].decode("utf-8", "ignore")
  if len(raw_line_bytes) > 65536:
    sample += "\\n" + raw_line_bytes[-16384:].decode("utf-8", "ignore")
  if SIDECHAIN_RE.search(sample):
    return ""
  found = {}
  for match in LINK_RE.finditer(sample):
    key = match.group(1)
    if key not in found:
      found[key] = None if match.group(2) == "null" else match.group(3)
  if found.get("uuid"):
    return json.dumps({"type": "progress", "uuid": found["uuid"], "parentUuid": found.get("parentUuid")}, separators=(",", ":"))
  if found.get("id"):
    return json.dumps({"type": "custom", "id": found["id"], "parentId": found.get("parentId")}, separators=(",", ":"))
  return ""


def compact_single_oversized_line(line_bytes, max_line_bytes):
  try:
    obj = json.loads(line_bytes.decode("utf-8", "replace"))
  except Exception:
    return stub_oversized_link(line_bytes), True
  if isinstance(obj, dict) and obj.get("isSidechain") is True:
    return "", False
  truncated_flag = [False]
  compacted = (
    compact_user_turn_record(obj, COMPACT_STRING_LIMIT, truncated_flag)
    if is_user_turn_record(obj)
    else compact_strings(obj, COMPACT_STRING_LIMIT)
  )
  encoded = json.dumps(compacted, ensure_ascii=False, separators=(",", ":"))
  if len(encoded.encode("utf-8")) <= max_line_bytes:
    return encoded, truncated_flag[0]
  if isinstance(obj, dict):
    if obj.get("type") == "compaction":
      out = {"type": "compaction"}
      for key in ("id", "parentId", "firstKeptEntryId", "timestamp"):
        if key in obj:
          out[key] = obj[key]
      return json.dumps(out, ensure_ascii=False, separators=(",", ":")), False
    if isinstance(obj.get("uuid"), str) and obj["uuid"]:
      return json.dumps({"type": "progress", "uuid": obj["uuid"], "parentUuid": obj.get("parentUuid")}, separators=(",", ":")), True
    if isinstance(obj.get("id"), str) and obj["id"]:
      return json.dumps({"type": "custom", "id": obj["id"], "parentId": obj.get("parentId")}, separators=(",", ":")), True
  return stub_oversized_link(line_bytes), True


def is_user_turn_record(rec):
  if not isinstance(rec, dict):
    return False
  if rec.get("isSidechain") is True:
    return False
  t = rec.get("type")
  if t == "USER_INPUT":
    return True
  msg = rec.get("message")
  if isinstance(msg, dict) and msg.get("role") == "user":
    content = msg.get("content")
    if isinstance(content, list):
      has_text = any(
        isinstance(item, dict) and item.get("type") == "text" and isinstance(item.get("text"), str) and item["text"].strip()
        for item in content
      )
      if not has_text:
        return False
    return True
  if t == "user":
    return True
  payload = rec.get("payload")
  if isinstance(payload, dict):
    if t == "event_msg" and payload.get("type") == "user_message":
      return True
    if t == "response_item" and payload.get("role") == "user":
      return True
  return False


def shrink_non_user_record_minimal(rec):
  if not isinstance(rec, dict):
    return ""
  if rec.get("isSidechain") is True:
    return ""
  t = rec.get("type")
  if t == "PLANNER_RESPONSE":
    out = {"type": t}
    for key in ("step_index", "status", "created_at"):
      if key in rec:
        out[key] = rec[key]
    out["content"] = "..."
    return json.dumps(out, ensure_ascii=False, separators=(",", ":"))
  if t == "compaction":
    out = {"type": "compaction"}
    for key in ("id", "parentId", "firstKeptEntryId", "timestamp"):
      if key in rec:
        out[key] = rec[key]
    return json.dumps(out, ensure_ascii=False, separators=(",", ":"))
  payload = rec.get("payload")
  if t == "event_msg" and isinstance(payload, dict):
    ev_type = payload.get("type")
    if ev_type == "thread_rolled_back":
      out = {"type": "event_msg", "payload": {"type": "thread_rolled_back", "num_turns": payload.get("num_turns")}}
      if "timestamp" in rec:
        out["timestamp"] = rec["timestamp"]
      return json.dumps(out, ensure_ascii=False, separators=(",", ":"))
    if ev_type == "agent_message":
      p_out = {"type": "agent_message", "message": "..."}
      if payload.get("phase") in ("commentary", "final_answer"):
        p_out["phase"] = payload["phase"]
      out = {"type": "event_msg", "payload": p_out}
      if "timestamp" in rec:
        out["timestamp"] = rec["timestamp"]
      return json.dumps(out, ensure_ascii=False, separators=(",", ":"))
    if ev_type == "task_started":
      out = {"type": "event_msg", "payload": {"type": "task_started"}}
      if "timestamp" in rec:
        out["timestamp"] = rec["timestamp"]
      return json.dumps(out, ensure_ascii=False, separators=(",", ":"))
  msg = rec.get("message")
  if isinstance(msg, dict) and msg.get("role") == "assistant":
    out = {}
    for key in ("type", "uuid", "parentUuid", "id", "parentId", "timestamp", "sessionId"):
      if key in rec:
        out[key] = rec[key]
    m_out = {"role": "assistant", "content": [{"type": "text", "text": "..."}]}
    if isinstance(msg.get("id"), str):
      m_out["id"] = msg["id"]
    out["message"] = m_out
    return json.dumps(out, ensure_ascii=False, separators=(",", ":"))
  if t == "response_item" and isinstance(payload, dict) and payload.get("role") == "assistant":
    out = {"type": t}
    if "timestamp" in rec:
      out["timestamp"] = rec["timestamp"]
    out["payload"] = {"type": payload.get("type", "message"), "role": "assistant", "content": [{"type": "output_text", "text": "..."}]}
    return json.dumps(out, ensure_ascii=False, separators=(",", ":"))
  if isinstance(rec.get("uuid"), str) and rec["uuid"]:
    return json.dumps({"type": "progress", "uuid": rec["uuid"], "parentUuid": rec.get("parentUuid")}, separators=(",", ":"))
  if isinstance(rec.get("id"), str) and rec["id"]:
    return json.dumps({"type": "custom", "id": rec["id"], "parentId": rec.get("parentId")}, separators=(",", ":"))
  if t in ("session", "session_meta"):
    return json.dumps(compact_strings(rec, 256), ensure_ascii=False, separators=(",", ":"))
  return ""


def handle_discover(spec):
  root_rel = spec.get("rootRel") or ""
  raw_path = spec.get("path") or ""
  max_line_bytes = max(16384, min(1024 * 1024, int(spec.get("maxLineBytes", MAX_LINE_BYTES_DEFAULT))))
  max_response_bytes = max(65536, min(4 * 1024 * 1024, int(spec.get("maxResponseBytes", MAX_RESPONSE_BYTES_DEFAULT))))

  fd, fst, _root, _rel, _real_cand = open_verified_source(root_rel, raw_path)
  try:
    data = read_all_fd(fd, fst)
  finally:
    os.close(fd)

  file_size = len(data)
  raw_lines = []
  offsets = []
  compacted_lines = set()
  start = 0
  n = file_size
  line_no = 0
  while start < n:
    line_no += 1
    nl = data.find(b"\\n", start)
    if nl < 0:
      end = n
      next_start = n
    else:
      end = nl
      next_start = nl + 1
    line_bytes = data[start : end - 1] if (end > start and data[end - 1] == 0x0D) else data[start:end]
    offsets.append(start)
    if len(line_bytes) > max_line_bytes:
      text_line, was_truncated = compact_single_oversized_line(line_bytes, max_line_bytes)
      raw_lines.append(text_line)
      if was_truncated:
        compacted_lines.add(line_no)
    else:
      raw_lines.append(line_bytes.decode("utf-8", "replace"))
    start = next_start

  def encode_response(lines, trunc_lines):
    out = {"ok": True, "fileSizeBytes": file_size, "offsets": offsets, "lines": lines}
    if trunc_lines:
      out["compactedLines"] = sorted(trunc_lines)
    return json.dumps(out, ensure_ascii=False, separators=(",", ":"))

  encoded = encode_response(raw_lines, compacted_lines)
  if len(encoded.encode("utf-8")) <= max_response_bytes:
    print(encoded)
    return

  # Pass 1: compact large strings (>2 KiB) in non-user / tool lines while keeping user prompts intact.
  pass1 = []
  for text in raw_lines:
    if len(text) <= BUDGET_NON_USER_STRING_LIMIT:
      pass1.append(text)
      continue
    try:
      rec = json.loads(text)
    except Exception:
      pass1.append("")
      continue
    if is_user_turn_record(rec):
      pass1.append(text)
    else:
      pass1.append(json.dumps(compact_strings(rec, BUDGET_NON_USER_STRING_LIMIT), ensure_ascii=False, separators=(",", ":")))
  encoded = encode_response(pass1, compacted_lines)
  if len(encoded.encode("utf-8")) <= max_response_bytes:
    print(encoded)
    return

  # Pass 2: shrink non-user lines to minimal role/timestamp/link stubs so all user turns and parent chains survive.
  pass2 = []
  pass2_compacted = set(compacted_lines)
  for idx, text in enumerate(pass1):
    if not text:
      pass2.append("")
      continue
    try:
      rec = json.loads(text)
    except Exception:
      pass2.append("")
      continue
    if is_user_turn_record(rec):
      truncated_flag = [False]
      pass2.append(json.dumps(compact_user_turn_record(rec, BUDGET_NON_USER_STRING_LIMIT, truncated_flag), ensure_ascii=False, separators=(",", ":")))
      if truncated_flag[0]:
        pass2_compacted.add(idx + 1)
    else:
      pass2.append(shrink_non_user_record_minimal(rec))
  encoded = encode_response(pass2, pass2_compacted)
  if len(encoded.encode("utf-8")) <= max_response_bytes:
    print(encoded)
    return

  raise PolicyError("response_too_large", "Remote transcript exceeds response budget")


def handle_read_line(spec):
  root_rel = spec.get("rootRel") or ""
  raw_path = spec.get("path") or ""
  byte_offset = spec.get("byteOffset")
  if not isinstance(byte_offset, int) or isinstance(byte_offset, bool) or byte_offset < 0:
    raise PolicyError("invalid_offset", "Invalid byteOffset for read_line")
  fd, fst, _root, _rel, _real_cand = open_verified_source(root_rel, raw_path)
  try:
    if byte_offset >= fst.st_size:
      raise PolicyError("invalid_offset", "byteOffset exceeds transcript size")
    buf = bytearray()
    pos = byte_offset
    truncated = False
    while len(buf) < MAX_READ_LINE_BYTES:
      want = min(65536, MAX_READ_LINE_BYTES - len(buf))
      chunk = os.pread(fd, want, pos)
      if not chunk:
        break
      nl = chunk.find(b"\\n")
      if nl >= 0:
        buf.extend(chunk[:nl])
        break
      buf.extend(chunk)
      pos += len(chunk)
    else:
      peek = os.pread(fd, 1, pos)
      if peek and peek != b"\\n":
        truncated = True
  finally:
    os.close(fd)
  if buf and buf[-1] == 0x0D:
    del buf[-1]
  print(json.dumps({"ok": True, "line": buf.decode("utf-8", "replace"), "truncated": truncated}, ensure_ascii=False, separators=(",", ":")))


def slice_line_spans(buf):
  spans = []
  pos = 0
  n = len(buf)
  while pos < n:
    nl = buf.find(b"\\n", pos)
    if nl < 0:
      nl = n
    if nl > pos:
      spans.append((pos, nl))
    pos = nl + 1
  return spans


def is_codex_active_line(line):
  if '"response_item"' not in line:
    return False
  return bool(CODEX_ACTIVE_TYPE_RE.search(line) or CODEX_ASSISTANT_RE.search(line))


def handle_fork(spec):
  engine = spec.get("engine") or ""
  root_rel = spec.get("rootRel") or ""
  source_path = spec.get("sourcePath") or ""
  new_id = spec.get("newSessionId") or ""
  if engine not in ("claude", "codex", "pi"):
    raise PolicyError("unsupported_agent", f"Unsupported remote fork engine: {engine}")
  if not validate_session_id(new_id):
    raise PolicyError("invalid_session_id", f"Invalid new {engine} session ID: {new_id}")

  fd, fst, root, rel, real_src = open_verified_source(root_rel, source_path)
  try:
    data = read_all_fd(fd, fst)
  finally:
    os.close(fd)

  rel_dir = os.path.dirname(rel)

  if engine == "claude":
    cut_byte = int(spec.get("cutByteOffset", len(data)))
    bounded = max(0, min(len(data), cut_byte))
    head = data[:bounded]
    spans = slice_line_spans(head)
    cut = len(spans)
    while cut > 0:
      start, end = spans[cut - 1]
      text = head[start:end].decode("utf-8", "replace").strip()
      try:
        parsed = json.loads(text)
      except Exception:
        break
      rec = parsed if isinstance(parsed, dict) else None
      rec_type = rec.get("type") if rec and isinstance(rec.get("type"), str) else ""
      if rec_type in ("file-history-snapshot", "queue-operation") or rec_type.startswith("api-request"):
        cut -= 1
        continue
      break
    out_lines = []
    for i in range(cut):
      start, end = spans[i]
      raw_line = head[start:end].decode("utf-8", "replace")
      trimmed = raw_line.strip()
      if not trimmed:
        continue
      try:
        parsed = json.loads(trimmed)
        if isinstance(parsed, dict) and isinstance(parsed.get("sessionId"), str):
          parsed["sessionId"] = new_id
          out_lines.append(json.dumps(parsed, ensure_ascii=False, separators=(",", ":")))
          continue
      except Exception:
        pass
      out_lines.append(raw_line)
    rewritten = ("\\n".join(out_lines) + "\\n").encode("utf-8") if out_lines else b""
    dest_rel = f"{rel_dir}/{new_id}.jsonl" if rel_dir else f"{new_id}.jsonl"
    dest = write_safe_under_root(root, dest_rel, rewritten)
    print(json.dumps({"ok": True, "sessionId": new_id, "sessionArg": new_id, "file": dest}, ensure_ascii=False, separators=(",", ":")))
    return

  if engine == "codex":
    cut_byte = int(spec.get("cutByteOffset", len(data)))
    bounded = max(0, min(len(data), cut_byte))
    head = data[:bounded]
    spans = slice_line_spans(head)
    if not spans:
      raise PolicyError("fork_failed", "Codex session has no session_meta header")
    cut = len(spans)
    for i in range(len(spans) - 1, 0, -1):
      line = head[spans[i][0] : spans[i][1]].decode("utf-8", "replace")
      if is_codex_active_line(line):
        break
      if '"task_started"' in line and CODEX_EVENT_MSG_RE.search(line):
        cut = i
        break
    first_raw = head[spans[0][0] : spans[0][1]].decode("utf-8", "replace")
    first_rec = json.loads(first_raw)
    payload = first_rec.get("payload") if isinstance(first_rec, dict) else None
    if not isinstance(first_rec, dict) or first_rec.get("type") != "session_meta" or not isinstance(payload, dict):
      raise PolicyError("fork_failed", "Codex session has no valid session_meta header")
    payload["id"] = new_id
    if "session_id" in payload:
      payload["session_id"] = new_id
    rest = head[spans[1][0] : spans[cut - 1][1]] + b"\\n" if cut > 1 else b""
    out_bytes = (json.dumps(first_rec, ensure_ascii=False, separators=(",", ":")) + "\\n").encode("utf-8") + rest
    date_seg = spec.get("dateSegments")
    if isinstance(date_seg, dict) and all(isinstance(date_seg.get(k), str) for k in ("yyyy", "mm", "dd", "stamp")):
      yyyy, mm, dd, stamp = date_seg["yyyy"], date_seg["mm"], date_seg["dd"], date_seg["stamp"]
    else:
      now = datetime.datetime.now()
      yyyy, mm, dd = f"{now.year:04d}", f"{now.month:02d}", f"{now.day:02d}"
      stamp = f"{yyyy}-{mm}-{dd}T{now.hour:02d}-{now.minute:02d}-{now.second:02d}"
    dest_rel = f"{yyyy}/{mm}/{dd}/rollout-{stamp}-{new_id}.jsonl"
    dest = write_safe_under_root(root, dest_rel, out_bytes)
    print(json.dumps({"ok": True, "sessionId": new_id, "sessionArg": new_id, "file": dest}, ensure_ascii=False, separators=(",", ":")))
    return

  # pi
  raw_text = data.decode("utf-8", "replace")
  lines = re.split(r"\\r?\\n", raw_text)
  header_idx = -1
  last_id = ""
  parsed_lines = [None] * len(lines)
  entries = {}
  for i, line in enumerate(lines):
    trimmed = line.strip()
    if not trimmed:
      continue
    try:
      val = json.loads(trimmed)
    except Exception:
      continue
    if not isinstance(val, dict):
      continue
    parsed_lines[i] = val
    if val.get("type") == "session" and header_idx < 0:
      header_idx = i
    elif isinstance(val.get("id"), str) and val["id"]:
      entries[val["id"]] = (i, val)
      last_id = val["id"]
  if header_idx < 0:
    raise PolicyError("fork_failed", "pi session file has no session header")
  req_target = spec.get("targetEntryId") or ""
  target_id = req_target or last_id
  include_target = bool(spec.get("includeTarget")) if req_target else True
  if not target_id:
    raise PolicyError("fork_failed", "pi session has no entries to branch from")
  if target_id not in entries:
    raise PolicyError("fork_failed", f"Entry {target_id} was not found in pi session")
  target_idx, target_rec = entries[target_id]
  chain = [target_idx] if include_target else []
  seen = {target_id}
  parent_id = target_rec.get("parentId") if isinstance(target_rec.get("parentId"), str) else ""
  while parent_id and parent_id not in seen:
    seen.add(parent_id)
    hit = entries.get(parent_id)
    if not hit:
      break
    chain.append(hit[0])
    parent_id = hit[1].get("parentId") if isinstance(hit[1].get("parentId"), str) else ""
  chain.sort()
  now_iso = spec.get("nowIso")
  if not isinstance(now_iso, str) or not now_iso:
    now_iso = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
  out_lines = []
  for i in range(header_idx):
    rec = parsed_lines[i]
    if rec is not None and "parentId" not in rec and rec.get("type") != "session":
      out_lines.append(lines[i])
  cloned_header = dict(parsed_lines[header_idx])
  cloned_header["id"] = new_id
  cloned_header["timestamp"] = now_iso
  cloned_header["parentSession"] = real_src
  out_lines.append(json.dumps(cloned_header, ensure_ascii=False, separators=(",", ":")))
  for idx in chain:
    out_lines.append(lines[idx])
  stamp = now_iso.replace(":", "-").replace(".", "-")
  dest_rel = f"{rel_dir}/{stamp}_{new_id}.jsonl" if rel_dir else f"{stamp}_{new_id}.jsonl"
  dest = write_safe_under_root(root, dest_rel, ("\\n".join(out_lines) + "\\n").encode("utf-8"))
  print(json.dumps({"ok": True, "sessionId": new_id, "sessionArg": dest, "file": dest}, ensure_ascii=False, separators=(",", ":")))


def handle_cleanup(spec):
  root_rel = spec.get("rootRel") or ""
  file_path = spec.get("filePath") or ""
  try:
    fd, _fst, _root, _rel, real_cand = open_verified_source(root_rel, file_path)
  except PolicyError as err:
    if err.code == "not_found":
      print(json.dumps({"ok": True, "removed": False}, separators=(",", ":")))
      return
    raise
  try:
    os.close(fd)
    fd = -1
    os.unlink(real_cand)
    print(json.dumps({"ok": True, "removed": True}, separators=(",", ":")))
  finally:
    if fd >= 0:
      try:
        os.close(fd)
      except OSError:
        pass


def main():
  spec = json.loads(sys.stdin.read() or "{}")
  action = spec.get("action")
  if action == "discover":
    handle_discover(spec)
    return
  if action == "read_line":
    handle_read_line(spec)
    return
  if action == "fork":
    handle_fork(spec)
    return
  if action == "cleanup":
    handle_cleanup(spec)
    return
  raise PolicyError("invalid_action", f"Unknown remote rewind action: {action}")


try:
  main()
except PolicyError as err:
  print(json.dumps({"ok": False, "code": err.code, "message": str(err)}, ensure_ascii=False, separators=(",", ":")))
except Exception as err:
  print(json.dumps({"ok": False, "code": "error", "message": str(err)}, ensure_ascii=False, separators=(",", ":")))
`.trim()
