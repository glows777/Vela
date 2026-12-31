/**
 * Embedded argv-only `python3` incremental scanner executed on remote SSH hosts
 * in 1 RTT via `hc exec --on <host>` (reading JSON spec from stdin).
 */

import {
  PYTHON_OPEN_SAFE_HELPER,
  PYTHON_RO_SQLITE_HELPER,
  PYTHON_SAFE_DIR_HELPERS,
  PYTHON_ZSTD_DECOMPRESS_HELPER,
} from '../herdr/remote-probe/scripts.ts'

export const REMOTE_USAGE_PYTHON_SCRIPT = `
import json, os, re, sqlite3, stat, sys, time
from datetime import datetime
from urllib.parse import quote

${PYTHON_OPEN_SAFE_HELPER}

${PYTHON_SAFE_DIR_HELPERS}

${PYTHON_RO_SQLITE_HELPER}

${PYTHON_ZSTD_DECOMPRESS_HELPER}

spec = json.loads(sys.stdin.read() or "{}")
prev_wms = spec.get("watermarks", {})
vela_last_rowid = int(spec.get("velaLastRowid", 0) or 0)
vela_prev_ino = int(spec.get("velaIno", 0) or 0)
max_delta = max(65536, int(spec.get("maxFileDeltaBytes", 4194304)))
max_events = max(1, int(spec.get("maxEvents", 2000)))
time_budget_sec = float(spec.get("timeBudgetSec", 3.0) or 3.0)
deadline = time.monotonic() + max(0.2, time_budget_sec)

home = os.path.realpath(os.path.expanduser("~"))
events = []
out_wms = []
reset_files = []
purge_codex_fallback = []
has_more_work = False

FRAC_SEC_RE = re.compile(r"\\.(\\d+)")

def non_neg_int(v):
  return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0 else 0

def parse_ts(v, fb):
  if isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0:
    return int(v) if v > 1e11 else int(v * 1000)
  if isinstance(v, str) and v.strip():
    try:
      s = v.strip()
      if s.endswith("Z"):
        s = s[:-1] + "+00:00"
      s = FRAC_SEC_RE.sub(lambda m: "." + (m.group(1) + "000000")[:6], s, count=1)
      return int(datetime.fromisoformat(s).timestamp() * 1000)
    except Exception:
      pass
  return int(fb)

def is_transcript_name(name):
  return name.endswith(".jsonl") or name.endswith(".jsonl.zst")

def is_under_home(p):
  try:
    rp = os.path.realpath(p)
    return os.path.commonpath([home, rp]) == home and rp != home
  except (OSError, ValueError):
    return False

def discover():
  found = []
  def walk_rec(root, eng, depth=0):
    if depth > 6 or not is_safe_dir(root):
      return
    for name in sorted(safe_listdir(root)):
      full = os.path.join(root, name)
      est = safe_lstat(full)
      if not est or stat.S_ISLNK(est.st_mode):
        continue
      if stat.S_ISDIR(est.st_mode):
        walk_rec(full, eng, depth + 1)
      elif stat.S_ISREG(est.st_mode) and is_transcript_name(name):
        found.append((eng, full, est))

  if is_safe_chain(home, [".claude", "projects"]):
    c_root = os.path.join(home, ".claude", "projects")
    for pdir in sorted(safe_listdir(c_root)):
      pfull = os.path.join(c_root, pdir)
      if not is_safe_dir(pfull):
        continue
      for ent in sorted(safe_listdir(pfull)):
        efull = os.path.join(pfull, ent)
        est = safe_lstat(efull)
        if not est or stat.S_ISLNK(est.st_mode):
          continue
        if stat.S_ISREG(est.st_mode) and is_transcript_name(ent):
          found.append(("claude", efull, est))
        elif stat.S_ISDIR(est.st_mode):
          sdir = os.path.join(efull, "subagents")
          if not is_safe_dir(sdir):
            continue
          for sent in sorted(safe_listdir(sdir)):
            if not is_transcript_name(sent):
              continue
            sfull = os.path.join(sdir, sent)
            sfst = safe_lstat(sfull)
            if sfst and not stat.S_ISLNK(sfst.st_mode) and stat.S_ISREG(sfst.st_mode):
              found.append(("claude", sfull, sfst))

  if is_safe_chain(home, [".codex"]):
    walk_rec(os.path.join(home, ".codex", "sessions"), "codex")
    walk_rec(os.path.join(home, ".codex", "archived_sessions"), "codex")

  if is_safe_chain(home, [".gemini", "antigravity-cli", "brain"]):
    b_root = os.path.join(home, ".gemini", "antigravity-cli", "brain")
    for cid in sorted(safe_listdir(b_root)):
      cfull = os.path.join(b_root, cid)
      if not is_safe_chain(cfull, [".system_generated", "logs"]):
        continue
      tpath = os.path.join(cfull, ".system_generated", "logs", "transcript.jsonl")
      tst = safe_lstat(tpath)
      if tst and not stat.S_ISLNK(tst.st_mode) and stat.S_ISREG(tst.st_mode):
        found.append(("agy", tpath, tst))

  if is_safe_chain(home, [".pi", "agent", "sessions"]):
    pi_root = os.path.join(home, ".pi", "agent", "sessions")
    for bkt in sorted(safe_listdir(pi_root)):
      bfull = os.path.join(pi_root, bkt)
      if not is_safe_dir(bfull):
        continue
      for ent in sorted(safe_listdir(bfull)):
        if not is_transcript_name(ent):
          continue
        efull = os.path.join(bfull, ent)
        est = safe_lstat(efull)
        if est and not stat.S_ISLNK(est.st_mode) and stat.S_ISREG(est.st_mode):
          found.append(("pi", efull, est))
  # Prioritize newest modified transcripts so Today / 7D populate on the very first batch.
  found.sort(key=lambda item: (-item[2].st_mtime, item[1]))
  return found

def read_delta_lines(path, expected_st, offset, size):
  if not is_under_home(path):
    raise OSError("transcript path outside home")
  flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
  fd = os.open(path, flags)
  try:
    fst = os.fstat(fd)
    if not stat.S_ISREG(fst.st_mode) or fst.st_dev != expected_st.st_dev or fst.st_ino != expected_st.st_ino:
      raise OSError("transcript identity changed")
    if path.lower().endswith(".jsonl.zst"):
      if fst.st_nlink != 1:
        raise OSError("zstd transcript hardlink rejected")
      return read_zstd_delta_lines(fd, offset, max_delta)
    cur_off = offset
    while cur_off < size:
      end = min(size, cur_off + max_delta)
      buf = bytearray()
      pos = cur_off
      while pos < end:
        chunk = os.pread(fd, min(262144, end - pos), pos)
        if not chunk:
          break
        buf.extend(chunk)
        pos += len(chunk)
      last_nl = buf.rfind(b"\\n")
      if last_nl >= 0:
        lines_with_end = []
        cur = 0
        limit = last_nl + 1
        while cur < limit:
          nl = buf.find(b"\\n", cur, limit)
          if nl < 0:
            break
          raw_end = nl - 1 if nl > cur and buf[nl - 1] == 13 else nl
          lines_with_end.append((bytes(buf[cur:raw_end]).decode("utf-8", "replace"), cur_off + nl + 1))
          cur = nl + 1
        return lines_with_end, cur_off + limit, end < size
      if end >= size:
        return [], cur_off, False
      scan_pos = pos
      found_nl = -1
      while scan_pos < size:
        chunk = os.pread(fd, min(262144, size - scan_pos), scan_pos)
        if not chunk:
          break
        nl_idx = chunk.find(b"\\n")
        if nl_idx >= 0:
          found_nl = scan_pos + nl_idx
          break
        scan_pos += len(chunk)
      if found_nl < 0:
        return [], cur_off, False
      cur_off = found_nl + 1
    return [], cur_off, False
  finally:
    os.close(fd)

files_touched = 0
zstd_error = None
for eng, fpath, st in discover():
  if not st or stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
    continue
  rel = os.path.relpath(fpath, home)
  key = f"{eng}:{rel}"
  prev = prev_wms.get(key)
  mtime_ms = st.st_mtime * 1000.0
  if prev and prev.get("ino") == st.st_ino and prev.get("mtime_ms") == mtime_ms and prev.get("size") == st.st_size:
    continue
  budget = max_events - len(events)
  if budget <= 0:
    has_more_work = True
    break
  if files_touched > 0 and time.monotonic() >= deadline:
    has_more_work = True
    break
  is_zst = fpath.lower().endswith(".jsonl.zst")
  prev_sz = prev.get("size") if prev else None
  reset = bool(
    prev and (
      st.st_ino != prev.get("ino")
      or (is_zst and (prev.get("mtime_ms") != mtime_ms or (prev_sz is not None and prev_sz >= 0 and prev_sz != st.st_size)))
      or (not is_zst and st.st_size < prev.get("offset", 0))
    )
  )
  start_off = 0 if reset else int(prev.get("offset", 0) if prev else 0)
  carry = {"lastModel": None if reset else (prev.get("last_model") if prev else None), "cwd": None, "sessionId": None, "codexTotals": None}
  if not reset and prev and prev.get("last_total_json"):
    try:
      parsed_c = json.loads(prev["last_total_json"])
      if isinstance(parsed_c, dict):
        carry["cwd"] = parsed_c.get("cwd")
        carry["sessionId"] = parsed_c.get("sessionId")
        carry["codexTotals"] = parsed_c.get("codexTotals")
    except Exception:
      pass
  try:
    lines_with_end, full_next_off, has_more = read_delta_lines(fpath, st, start_off, st.st_size)
  except OSError as exc:
    if is_zst and zstd_error is None:
      zstd_error = f"{rel}: {exc}"
    continue
  files_touched += 1

  if reset:
    reset_files.append({"engine": eng, "filePath": rel})

  recs = []
  for idx, (ln, end_off) in enumerate(lines_with_end):
    s = ln.strip()
    if not s or s[0] != "{":
      recs.append((idx, None, end_off))
      continue
    try:
      r = json.loads(s)
      recs.append((idx, r if isinstance(r, dict) else None, end_off))
    except Exception:
      recs.append((idx, None, end_off))

  stem = os.path.basename(fpath)
  if stem.endswith(".jsonl.zst"):
    stem = stem[:-10]
  elif stem.endswith(".jsonl"):
    stem = stem[:-6]

  consumed_off = start_off
  budget_hit = False
  file_events = []

  if eng == "claude":
    dedup = {}
    for idx, r, end_off in recs:
      if r is None:
        consumed_off = end_off
        continue
      next_cwd = r["cwd"].strip() if isinstance(r.get("cwd"), str) and r["cwd"].strip() else carry["cwd"]
      next_sid = r["sessionId"].strip() if isinstance(r.get("sessionId"), str) and r["sessionId"].strip() else carry["sessionId"]
      if r.get("type") != "assistant":
        carry["cwd"], carry["sessionId"] = next_cwd, next_sid
        consumed_off = end_off
        continue
      msg = r.get("message")
      if not isinstance(msg, dict) or not isinstance(msg.get("usage"), dict):
        carry["cwd"], carry["sessionId"] = next_cwd, next_sid
        consumed_off = end_off
        continue
      u = msg["usage"]
      model = (msg.get("model").strip() if isinstance(msg.get("model"), str) and msg["model"].strip() else None) or carry["lastModel"] or "unknown"
      sid = next_sid or stem
      mid = msg.get("id") or r.get("uuid") or f"off-{start_off}-{idx}"
      ev_id = f"claude:{sid}:{mid}"
      inp = non_neg_int(u.get("input_tokens"))
      out_t = non_neg_int(u.get("output_tokens"))
      cr = non_neg_int(u.get("cache_read_input_tokens"))
      cw = non_neg_int(u.get("cache_creation_input_tokens"))
      det = u.get("output_tokens_details")
      reas = non_neg_int(det.get("thinking_tokens") if isinstance(det, dict) else 0)
      rc = r.get("costUSD")
      cost_raw = float(rc) if isinstance(rc, (int, float)) and not isinstance(rc, bool) and rc > 0 else None
      if inp + out_t + cr + cw <= 0 and cost_raw is None:
        carry["cwd"], carry["sessionId"] = next_cwd, next_sid
        if model != "unknown":
          carry["lastModel"] = model
        consumed_off = end_off
        continue
      if ev_id not in dedup and len(dedup) >= budget:
        budget_hit = True
        break
      carry["cwd"], carry["sessionId"] = next_cwd, next_sid
      if model != "unknown":
        carry["lastModel"] = model
      cand = {"id": ev_id, "engine": "claude", "sourceKind": "subagent" if r.get("isSidechain") is True else "main", "sessionId": sid, "filePath": rel, "cwd": carry["cwd"], "model": model, "tsMs": parse_ts(r.get("timestamp"), mtime_ms), "inputTokens": inp, "outputTokens": out_t, "cacheReadTokens": cr, "cacheWriteTokens": cw, "reasoningTokens": reas, "costUsdRaw": cost_raw}
      old = dedup.get(ev_id)
      if not old or cand["outputTokens"] > old["outputTokens"] or (cand["outputTokens"] == old["outputTokens"] and (inp + out_t + cr + cw) >= (old["inputTokens"] + old["outputTokens"] + old["cacheReadTokens"] + old["cacheWriteTokens"])):
        dedup[ev_id] = cand
      consumed_off = end_off
    file_events = list(dedup.values())

  elif eng == "codex":
    ct = dict(carry["codexTotals"] or {"hasTokenUsageRecord": False, "emittedTokenCount": False, "inputTokens": 0, "cachedInputTokens": 0, "cacheWriteTokens": 0, "outputTokens": 0, "reasoningTokens": 0})
    ct.setdefault("emittedTokenCount", False)
    if not ct.get("hasTokenUsageRecord"):
      if any(r is not None and r.get("type") == "token_usage_record" for _, r, _ in recs):
        ct["hasTokenUsageRecord"] = True
        if ct.get("emittedTokenCount"):
          purge_codex_fallback.append({"filePath": rel})
          ct["emittedTokenCount"] = False
    for idx, r, end_off in recs:
      if r is None:
        consumed_off = end_off
        continue
      p = r.get("payload")
      if not isinstance(p, dict):
        consumed_off = end_off
        continue
      rt = r.get("type")
      if rt == "session_meta":
        if isinstance(p.get("id"), str) and p["id"].strip():
          carry["sessionId"] = p["id"].strip()
        if isinstance(p.get("cwd"), str) and p["cwd"].strip():
          carry["cwd"] = p["cwd"].strip()
        consumed_off = end_off
      elif rt == "turn_context":
        if isinstance(p.get("model"), str) and p["model"].strip():
          carry["lastModel"] = p["model"].strip()
        if isinstance(p.get("cwd"), str) and p["cwd"].strip():
          carry["cwd"] = p["cwd"].strip()
        consumed_off = end_off
      elif rt == "token_usage_record":
        u = p.get("usage")
        if not isinstance(u, dict):
          consumed_off = end_off
          continue
        model = (p.get("model").strip() if isinstance(p.get("model"), str) and p["model"].strip() else None) or carry["lastModel"] or "unknown"
        sid = p.get("session_id") or p.get("thread_id") or carry["sessionId"] or stem
        rid = p.get("response_id") or f"{sid}:ord-{r.get('ordinal', f'{start_off}-{idx}')}"
        raw_in = non_neg_int(u.get("input_tokens"))
        cached = non_neg_int(u.get("cached_input_tokens"))
        inp = max(0, raw_in - cached)
        out_t = non_neg_int(u.get("output_tokens"))
        cw = non_neg_int(u.get("cache_write_input_tokens"))
        reas = non_neg_int(u.get("reasoning_output_tokens"))
        if inp + out_t + cached + cw > 0:
          if len(file_events) >= budget:
            budget_hit = True
            break
          file_events.append({"id": f"codex:{rid}", "engine": "codex", "sourceKind": "main", "sessionId": sid, "filePath": rel, "cwd": carry["cwd"], "model": model, "tsMs": parse_ts(r.get("timestamp"), mtime_ms), "inputTokens": inp, "outputTokens": out_t, "cacheReadTokens": cached, "cacheWriteTokens": cw, "reasoningTokens": reas, "costUsdRaw": None})
        if model != "unknown":
          carry["lastModel"] = model
        carry["sessionId"] = sid
        consumed_off = end_off
      elif rt == "event_msg" and p.get("type") == "token_count" and not ct.get("hasTokenUsageRecord"):
        info = p.get("info")
        tu = info.get("total_token_usage") if isinstance(info, dict) else None
        if not isinstance(tu, dict):
          consumed_off = end_off
          continue
        ci, cc, cw_t, co, cr_t = non_neg_int(tu.get("input_tokens")), non_neg_int(tu.get("cached_input_tokens")), non_neg_int(tu.get("cache_write_input_tokens")), non_neg_int(tu.get("output_tokens")), non_neg_int(tu.get("reasoning_output_tokens"))
        di, dc, dcw, do, dr = max(0, ci - ct["inputTokens"]), max(0, cc - ct["cachedInputTokens"]), max(0, cw_t - ct["cacheWriteTokens"]), max(0, co - ct["outputTokens"]), max(0, cr_t - ct["reasoningTokens"])
        if di + dc + dcw + do > 0:
          if len(file_events) >= budget:
            budget_hit = True
            break
          sid = carry["sessionId"] or stem
          tot_cnt = non_neg_int(tu.get("total_tokens")) or (ci + co)
          file_events.append({"id": f"codex-tc:{sid}:{tot_cnt}:{r.get('ordinal', f'{start_off}-{idx}')}", "engine": "codex", "sourceKind": "token_count_fallback", "sessionId": sid, "filePath": rel, "cwd": carry["cwd"], "model": carry["lastModel"] or "unknown", "tsMs": parse_ts(r.get("timestamp"), mtime_ms), "inputTokens": max(0, di - dc), "outputTokens": do, "cacheReadTokens": dc, "cacheWriteTokens": dcw, "reasoningTokens": dr, "costUsdRaw": None})
          ct["emittedTokenCount"] = True
        ct["inputTokens"], ct["cachedInputTokens"], ct["cacheWriteTokens"], ct["outputTokens"], ct["reasoningTokens"] = max(ct["inputTokens"], ci), max(ct["cachedInputTokens"], cc), max(ct["cacheWriteTokens"], cw_t), max(ct["outputTokens"], co), max(ct["reasoningTokens"], cr_t)
        consumed_off = end_off
      else:
        consumed_off = end_off
    carry["codexTotals"] = ct

  elif eng == "agy":
    parts = rel.split("/")
    cid = parts[parts.index("brain") + 1] if "brain" in parts and parts.index("brain") + 1 < len(parts) else stem
    for idx, r, end_off in recs:
      if r is None:
        consumed_off = end_off
        continue
      rt = r.get("type")
      if rt not in ("PLANNER_RESPONSE", "CHECKPOINT"):
        consumed_off = end_off
        continue
      if isinstance(r.get("status"), str) and r["status"] != "DONE":
        consumed_off = end_off
        continue
      em = r.get("model").strip() if isinstance(r.get("model"), str) and r["model"].strip() else None
      model = em or carry["lastModel"] or "unknown"
      rcwd = r.get("cwd") if isinstance(r.get("cwd"), str) and r["cwd"].strip() else (r.get("workspace") if isinstance(r.get("workspace"), str) and r["workspace"].strip() else None)
      inp = non_neg_int(r.get("input_tokens"))
      out_t = non_neg_int(r.get("output_tokens"))
      cr = non_neg_int(r.get("cache_read_tokens"))
      cw = non_neg_int(r.get("cache_write_tokens"))
      reas = non_neg_int(r.get("thinking_tokens"))
      if inp + out_t + cr + cw > 0:
        if len(file_events) >= budget:
          budget_hit = True
          break
        skey = str(int(r["step_index"])) if isinstance(r.get("step_index"), (int, float)) else f"off-{start_off}-{idx}"
        skind = "checkpoint" if rt == "CHECKPOINT" else "main"
        ts_ms = parse_ts(r.get("created_at"), mtime_ms)
        if rcwd:
          carry["cwd"] = rcwd.strip()
        file_events.append({"id": f"agy:{cid}:{skind}:{skey}:{ts_ms}", "engine": "agy", "sourceKind": skind, "sessionId": cid, "filePath": rel, "cwd": carry["cwd"], "model": model, "tsMs": ts_ms, "inputTokens": inp, "outputTokens": out_t, "cacheReadTokens": cr, "cacheWriteTokens": cw, "reasoningTokens": reas, "costUsdRaw": None})
      elif rcwd:
        carry["cwd"] = rcwd.strip()
      if rt == "PLANNER_RESPONSE" and em:
        carry["lastModel"] = em
      consumed_off = end_off

  elif eng == "pi":
    for idx, r, end_off in recs:
      if r is None:
        consumed_off = end_off
        continue
      if r.get("type") == "session":
        if isinstance(r.get("id"), str) and r["id"].strip():
          carry["sessionId"] = r["id"].strip()
        if isinstance(r.get("cwd"), str) and r["cwd"].strip():
          carry["cwd"] = r["cwd"].strip()
        consumed_off = end_off
        continue
      if r.get("type") != "message":
        consumed_off = end_off
        continue
      msg = r.get("message")
      if not isinstance(msg, dict) or msg.get("role") != "assistant" or not isinstance(msg.get("usage"), dict):
        consumed_off = end_off
        continue
      u = msg["usage"]
      model = (msg.get("model").strip() if isinstance(msg.get("model"), str) and msg["model"].strip() else None) or carry["lastModel"] or "unknown"
      inp, out_t, cr, cw, reas = non_neg_int(u.get("input")), non_neg_int(u.get("output")), non_neg_int(u.get("cacheRead")), non_neg_int(u.get("cacheWrite")), non_neg_int(u.get("reasoning"))
      cobj = u.get("cost")
      ctot = cobj.get("total") if isinstance(cobj, dict) else None
      cost_raw = float(ctot) if isinstance(ctot, (int, float)) and not isinstance(ctot, bool) and (ctot > 0 or (isinstance(cobj, dict) and cobj.get("totalFromProvider") is True)) else None
      if inp + out_t + cr + cw > 0 or (cost_raw and cost_raw > 0):
        if len(file_events) >= budget:
          budget_hit = True
          break
        eid = r.get("id") or f"off-{start_off}-{idx}"
        file_events.append({"id": f"pi:{stem}:{eid}", "engine": "pi", "sourceKind": "main", "sessionId": carry["sessionId"] or stem, "filePath": rel, "cwd": carry["cwd"], "model": model, "tsMs": parse_ts(r.get("timestamp") or msg.get("timestamp"), mtime_ms), "inputTokens": inp, "outputTokens": out_t, "cacheReadTokens": cr, "cacheWriteTokens": cw, "reasoningTokens": reas, "costUsdRaw": cost_raw})
      if model != "unknown":
        carry["lastModel"] = model
      consumed_off = end_off

  if has_more:
    has_more_work = True
  events.extend(file_events)
  if not budget_hit:
    consumed_off = full_next_off
  if not budget_hit or consumed_off > start_off or reset:
    c_payload = {}
    if carry["cwd"]:
      c_payload["cwd"] = carry["cwd"]
    if carry["sessionId"]:
      c_payload["sessionId"] = carry["sessionId"]
    if carry["codexTotals"]:
      c_payload["codexTotals"] = carry["codexTotals"]
    # When budget or maxFileDeltaBytes stopped mid-file, record a watermark size
    # guaranteed != st.st_size so the next sync resumes right at consumed_off.
    wm_size = (-1 if is_zst else consumed_off) if (budget_hit or has_more) else st.st_size
    out_wms.append({"engine": eng, "filePath": rel, "ino": st.st_ino, "mtime_ms": mtime_ms, "size": wm_size, "offset": consumed_off, "last_model": carry["lastModel"], "last_total_json": json.dumps(c_payload) if c_payload else None})
  if budget_hit:
    has_more_work = True
    break

vela_meta = None
vela_error = None
vela_dir = os.path.join(home, ".vela")
vela_path = os.path.join(vela_dir, "vela.db")
vst = safe_lstat(vela_path) if is_safe_dir(vela_dir) else None
if vst and not stat.S_ISLNK(vst.st_mode) and stat.S_ISREG(vst.st_mode) and is_under_home(vela_path) and (not has_more_work or (len(events) < max_events and time.monotonic() < deadline)):
  conn = None
  try:
    conn = open_ro_sqlite(vela_path, home)
    if conn is None:
      raise OSError("vela.db unavailable")
    cur = conn.cursor()
    cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_records'")
    if cur.fetchone():
      cur.execute("SELECT COALESCE(MAX(rowid), 0) FROM usage_records")
      max_rid = int(cur.fetchone()[0] or 0)
      v_reset = bool((vela_prev_ino > 0 and vela_prev_ino != vst.st_ino) or max_rid < vela_last_rowid)
      since = 0 if v_reset else vela_last_rowid
      limit = max(0, max_events - len(events))
      if limit == 0:
        if v_reset or max_rid > since:
          has_more_work = True
      else:
        cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'")
        has_sessions = bool(cur.fetchone())
        q = (
          "SELECT u.rowid, u.id, u.session_id, u.kind, u.model, u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_write_tokens, u.cost_usd, u.created_at, s.location_json FROM usage_records u LEFT JOIN sessions s ON u.session_id = s.id WHERE u.rowid > ? ORDER BY u.rowid ASC LIMIT ?"
          if has_sessions else
          "SELECT rowid, id, session_id, kind, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, created_at, NULL FROM usage_records WHERE rowid > ? ORDER BY rowid ASC LIMIT ?"
        )
        cur.execute(q, (since, limit))
        last_seen = since
        for row in cur.fetchall():
          last_seen = max(last_seen, int(row[0]))
          rcwd = None
          if isinstance(row[11], str) and row[11]:
            try:
              loc = json.loads(row[11])
              if isinstance(loc, dict) and isinstance(loc.get("cwd"), str) and loc["cwd"].strip():
                rcwd = loc["cwd"].strip()
            except Exception:
              pass
          events.append({"id": f"vela:{row[1]}", "engine": "vela", "sourceKind": row[3] or "main", "sessionId": row[2] or "vela", "filePath": None, "cwd": rcwd, "model": (row[4] or "unknown").strip(), "tsMs": parse_ts(row[10], vst.st_mtime * 1000.0), "inputTokens": non_neg_int(row[5]), "outputTokens": non_neg_int(row[6]), "cacheReadTokens": non_neg_int(row[7]), "cacheWriteTokens": non_neg_int(row[8]), "reasoningTokens": 0, "costUsdRaw": float(row[9]) if isinstance(row[9], (int, float)) and row[9] >= 0 else None})
        vela_meta = {"ino": vst.st_ino, "lastRowid": last_seen, "reset": v_reset}
        if last_seen < max_rid:
          has_more_work = True
  except Exception as exc:
    if os.path.exists(vela_path):
      vela_error = str(exc) or exc.__class__.__name__
  finally:
    if conn is not None:
      try:
        conn.close()
      except Exception:
        pass

print(json.dumps({"events": events, "watermarks": out_wms, "resetFiles": reset_files, "purgeCodexFallback": purge_codex_fallback, "velaMeta": vela_meta, "velaError": vela_error, "zstdError": zstd_error, "hasMore": has_more_work}, separators=(",", ":")))
`.trim()
