/**
 * Embedded argv-only `python3` incremental scanner executed on remote SSH hosts
 * in 1 RTT via `hc exec --on <host>`.
 */

export const REMOTE_USAGE_PYTHON_SCRIPT = `
import json, os, sqlite3, stat, sys
from datetime import datetime

spec = json.loads(sys.argv[1])
prev_wms = spec.get("watermarks", {})
vela_last_rowid = int(spec.get("velaLastRowid", 0) or 0)
vela_prev_ino = int(spec.get("velaIno", 0) or 0)
max_delta = max(65536, int(spec.get("maxFileDeltaBytes", 16777216)))
max_events = max(100, int(spec.get("maxEvents", 10000)))

home = os.path.realpath(os.path.expanduser("~"))
events = []
out_wms = []
reset_files = []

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
      return int(datetime.fromisoformat(s).timestamp() * 1000)
    except Exception:
      pass
  return int(fb)

def safe_lstat(p):
  try:
    return os.lstat(p)
  except OSError:
    return None

def discover():
  found = []
  def walk_rec(root, eng, depth=0):
    if depth > 6:
      return
    st = safe_lstat(root)
    if not st or stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
      return
    try:
      names = os.listdir(root)
    except OSError:
      return
    for name in names:
      full = os.path.join(root, name)
      est = safe_lstat(full)
      if not est or stat.S_ISLNK(est.st_mode):
        continue
      if stat.S_ISDIR(est.st_mode):
        walk_rec(full, eng, depth + 1)
      elif stat.S_ISREG(est.st_mode) and name.endswith(".jsonl"):
        found.append((eng, full))

  c_root = os.path.join(home, ".claude", "projects")
  st = safe_lstat(c_root)
  if st and not stat.S_ISLNK(st.st_mode) and stat.S_ISDIR(st.st_mode):
    for pdir in os.listdir(c_root):
      pfull = os.path.join(c_root, pdir)
      pst = safe_lstat(pfull)
      if not pst or stat.S_ISLNK(pst.st_mode) or not stat.S_ISDIR(pst.st_mode):
        continue
      for ent in os.listdir(pfull):
        efull = os.path.join(pfull, ent)
        est = safe_lstat(efull)
        if not est or stat.S_ISLNK(est.st_mode):
          continue
        if stat.S_ISREG(est.st_mode) and ent.endswith(".jsonl"):
          found.append(("claude", efull))
        elif stat.S_ISDIR(est.st_mode):
          sdir = os.path.join(efull, "subagents")
          sst = safe_lstat(sdir)
          if sst and not stat.S_ISLNK(sst.st_mode) and stat.S_ISDIR(sst.st_mode):
            for sent in os.listdir(sdir):
              if not sent.endswith(".jsonl"):
                continue
              sfull = os.path.join(sdir, sent)
              sfst = safe_lstat(sfull)
              if sfst and not stat.S_ISLNK(sfst.st_mode) and stat.S_ISREG(sfst.st_mode):
                found.append(("claude", sfull))

  walk_rec(os.path.join(home, ".codex", "sessions"), "codex")
  walk_rec(os.path.join(home, ".codex", "archived_sessions"), "codex")

  b_root = os.path.join(home, ".gemini", "antigravity-cli", "brain")
  bst = safe_lstat(b_root)
  if bst and not stat.S_ISLNK(bst.st_mode) and stat.S_ISDIR(bst.st_mode):
    for cid in os.listdir(b_root):
      tpath = os.path.join(b_root, cid, ".system_generated", "logs", "transcript.jsonl")
      tst = safe_lstat(tpath)
      if tst and not stat.S_ISLNK(tst.st_mode) and stat.S_ISREG(tst.st_mode):
        found.append(("agy", tpath))

  pi_root = os.path.join(home, ".pi", "agent", "sessions")
  pst = safe_lstat(pi_root)
  if pst and not stat.S_ISLNK(pst.st_mode) and stat.S_ISDIR(pst.st_mode):
    for bkt in os.listdir(pi_root):
      bfull = os.path.join(pi_root, bkt)
      bst2 = safe_lstat(bfull)
      if not bst2 or stat.S_ISLNK(bst2.st_mode) or not stat.S_ISDIR(bst2.st_mode):
        continue
      for ent in os.listdir(bfull):
        if not ent.endswith(".jsonl"):
          continue
        efull = os.path.join(bfull, ent)
        est = safe_lstat(efull)
        if est and not stat.S_ISLNK(est.st_mode) and stat.S_ISREG(est.st_mode):
          found.append(("pi", efull))
  return found

def read_delta_lines(path, offset, size):
  flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
  fd = os.open(path, flags)
  try:
    end = min(size, offset + max_delta)
    if end <= offset:
      return [], offset
    buf = bytearray()
    pos = offset
    while pos < end:
      chunk = os.pread(fd, min(262144, end - pos), pos)
      if not chunk:
        break
      buf.extend(chunk)
      pos += len(chunk)
    last_nl = buf.rfind(b"\\n")
    if last_nl < 0:
      return [], offset
    complete = bytes(buf[:last_nl + 1])
    return complete.decode("utf-8", "replace").splitlines(), offset + last_nl + 1
  finally:
    os.close(fd)

for eng, fpath in discover():
  if len(events) >= max_events:
    break
  st = safe_lstat(fpath)
  if not st or not stat.S_ISREG(st.st_mode):
    continue
  rel = os.path.relpath(fpath, home)
  key = f"{eng}:{rel}"
  prev = prev_wms.get(key)
  mtime_ms = st.st_mtime * 1000.0
  if prev and prev.get("ino") == st.st_ino and prev.get("mtime_ms") == mtime_ms and prev.get("size") == st.st_size and prev.get("offset") == st.st_size:
    continue
  reset = bool(prev and (st.st_size < prev.get("offset", 0) or st.st_ino != prev.get("ino")))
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
    lines, next_off = read_delta_lines(fpath, start_off, st.st_size)
  except OSError:
    continue

  if reset:
    reset_files.append({"engine": eng, "filePath": rel})

  recs = []
  for idx, ln in enumerate(lines):
    s = ln.strip()
    if not s or s[0] != "{":
      continue
    try:
      r = json.loads(s)
      if isinstance(r, dict):
        recs.append((idx, r))
    except Exception:
      pass

  stem = os.path.basename(fpath)
  if stem.endswith(".jsonl"):
    stem = stem[:-6]

  if eng == "claude":
    dedup = {}
    for idx, r in recs:
      if isinstance(r.get("cwd"), str) and r["cwd"].strip():
        carry["cwd"] = r["cwd"].strip()
      if isinstance(r.get("sessionId"), str) and r["sessionId"].strip():
        carry["sessionId"] = r["sessionId"].strip()
      if r.get("type") != "assistant":
        continue
      msg = r.get("message")
      if not isinstance(msg, dict) or not isinstance(msg.get("usage"), dict):
        continue
      u = msg["usage"]
      model = (msg.get("model") if isinstance(msg.get("model"), str) and msg["model"].strip() else None) or carry["lastModel"] or "unknown"
      if model != "unknown":
        carry["lastModel"] = model
      sid = carry["sessionId"] or stem
      mid = msg.get("id") or r.get("uuid") or f"off-{start_off}-{idx}"
      ev_id = f"claude:{sid}:{mid}"
      inp = non_neg_int(u.get("input_tokens"))
      out_t = non_neg_int(u.get("output_tokens"))
      cr = non_neg_int(u.get("cache_read_input_tokens"))
      cw = non_neg_int(u.get("cache_creation_input_tokens"))
      det = u.get("output_tokens_details")
      reas = non_neg_int(det.get("thinking_tokens") if isinstance(det, dict) else 0)
      if inp + out_t + cr + cw <= 0:
        continue
      cand = {"id": ev_id, "engine": "claude", "sourceKind": "subagent" if r.get("isSidechain") is True else "main", "sessionId": sid, "filePath": rel, "cwd": carry["cwd"], "model": model, "tsMs": parse_ts(r.get("timestamp"), mtime_ms), "inputTokens": inp, "outputTokens": out_t, "cacheReadTokens": cr, "cacheWriteTokens": cw, "reasoningTokens": reas, "costUsdRaw": None}
      old = dedup.get(ev_id)
      if not old or cand["outputTokens"] > old["outputTokens"] or (cand["outputTokens"] == old["outputTokens"] and (inp + out_t + cr + cw) >= (old["inputTokens"] + old["outputTokens"] + old["cacheReadTokens"] + old["cacheWriteTokens"])):
        dedup[ev_id] = cand
    events.extend(dedup.values())

  elif eng == "codex":
    ct = carry["codexTotals"] or {"hasTokenUsageRecord": False, "inputTokens": 0, "cachedInputTokens": 0, "cacheWriteTokens": 0, "outputTokens": 0, "reasoningTokens": 0}
    if not ct.get("hasTokenUsageRecord"):
      if any(r.get("type") == "token_usage_record" for _, r in recs):
        ct["hasTokenUsageRecord"] = True
    for idx, r in recs:
      p = r.get("payload")
      if not isinstance(p, dict):
        continue
      rt = r.get("type")
      if rt == "session_meta":
        if isinstance(p.get("id"), str) and p["id"].strip():
          carry["sessionId"] = p["id"].strip()
        if isinstance(p.get("cwd"), str) and p["cwd"].strip():
          carry["cwd"] = p["cwd"].strip()
      elif rt == "turn_context":
        if isinstance(p.get("model"), str) and p["model"].strip():
          carry["lastModel"] = p["model"].strip()
        if isinstance(p.get("cwd"), str) and p["cwd"].strip():
          carry["cwd"] = p["cwd"].strip()
      elif rt == "token_usage_record":
        u = p.get("usage")
        if not isinstance(u, dict):
          continue
        model = (p.get("model") if isinstance(p.get("model"), str) and p["model"].strip() else None) or carry["lastModel"] or "unknown"
        if model != "unknown":
          carry["lastModel"] = model
        sid = p.get("session_id") or p.get("thread_id") or carry["sessionId"] or stem
        carry["sessionId"] = sid
        rid = p.get("response_id") or f"{sid}:ord-{r.get('ordinal', f'{start_off}-{idx}')}"
        raw_in = non_neg_int(u.get("input_tokens"))
        cached = non_neg_int(u.get("cached_input_tokens"))
        inp = max(0, raw_in - cached)
        out_t = non_neg_int(u.get("output_tokens"))
        cw = non_neg_int(u.get("cache_write_input_tokens"))
        reas = non_neg_int(u.get("reasoning_output_tokens"))
        if inp + out_t + cached + cw > 0:
          events.append({"id": f"codex:{rid}", "engine": "codex", "sourceKind": "main", "sessionId": sid, "filePath": rel, "cwd": carry["cwd"], "model": model, "tsMs": parse_ts(r.get("timestamp"), mtime_ms), "inputTokens": inp, "outputTokens": out_t, "cacheReadTokens": cached, "cacheWriteTokens": cw, "reasoningTokens": reas, "costUsdRaw": None})
      elif rt == "event_msg" and p.get("type") == "token_count" and not ct.get("hasTokenUsageRecord"):
        info = p.get("info")
        tu = info.get("total_token_usage") if isinstance(info, dict) else None
        if not isinstance(tu, dict):
          continue
        ci = non_neg_int(tu.get("input_tokens"))
        cc = non_neg_int(tu.get("cached_input_tokens"))
        cw_t = non_neg_int(tu.get("cache_write_input_tokens"))
        co = non_neg_int(tu.get("output_tokens"))
        cr_t = non_neg_int(tu.get("reasoning_output_tokens"))
        di, dc, dcw, do, dr = max(0, ci - ct["inputTokens"]), max(0, cc - ct["cachedInputTokens"]), max(0, cw_t - ct["cacheWriteTokens"]), max(0, co - ct["outputTokens"]), max(0, cr_t - ct["reasoningTokens"])
        ct["inputTokens"], ct["cachedInputTokens"], ct["cacheWriteTokens"], ct["outputTokens"], ct["reasoningTokens"] = max(ct["inputTokens"], ci), max(ct["cachedInputTokens"], cc), max(ct["cacheWriteTokens"], cw_t), max(ct["outputTokens"], co), max(ct["reasoningTokens"], cr_t)
        if di + dc + dcw + do <= 0:
          continue
        sid = carry["sessionId"] or stem
        tot_cnt = non_neg_int(tu.get("total_tokens")) or (ci + co)
        events.append({"id": f"codex-tc:{sid}:{tot_cnt}:{r.get('ordinal', f'{start_off}-{idx}')}", "engine": "codex", "sourceKind": "main", "sessionId": sid, "filePath": rel, "cwd": carry["cwd"], "model": carry["lastModel"] or "unknown", "tsMs": parse_ts(r.get("timestamp"), mtime_ms), "inputTokens": max(0, di - dc), "outputTokens": do, "cacheReadTokens": dc, "cacheWriteTokens": dcw, "reasoningTokens": dr, "costUsdRaw": None})
    carry["codexTotals"] = ct

  elif eng == "agy":
    parts = rel.split("/")
    cid = parts[parts.index("brain") + 1] if "brain" in parts and parts.index("brain") + 1 < len(parts) else stem
    for idx, r in recs:
      rt = r.get("type")
      if rt not in ("PLANNER_RESPONSE", "CHECKPOINT"):
        continue
      if isinstance(r.get("status"), str) and r["status"] != "DONE":
        continue
      em = r.get("model").strip() if isinstance(r.get("model"), str) and r["model"].strip() else None
      if rt == "PLANNER_RESPONSE" and em:
        carry["lastModel"] = em
      model = em or carry["lastModel"] or "unknown"
      inp = non_neg_int(r.get("input_tokens"))
      out_t = non_neg_int(r.get("output_tokens"))
      cr = non_neg_int(r.get("cache_read_tokens"))
      cw = non_neg_int(r.get("cache_write_tokens"))
      reas = non_neg_int(r.get("thinking_tokens"))
      if inp + out_t + cr + cw <= 0:
        continue
      skey = str(int(r["step_index"])) if isinstance(r.get("step_index"), (int, float)) else f"off-{start_off}-{idx}"
      events.append({"id": f"agy:{cid}:{skey}", "engine": "agy", "sourceKind": "checkpoint" if rt == "CHECKPOINT" else "main", "sessionId": cid, "filePath": rel, "cwd": carry["cwd"], "model": model, "tsMs": parse_ts(r.get("created_at"), mtime_ms), "inputTokens": inp, "outputTokens": out_t, "cacheReadTokens": cr, "cacheWriteTokens": cw, "reasoningTokens": reas, "costUsdRaw": None})

  elif eng == "pi":
    for idx, r in recs:
      if r.get("type") == "session":
        if isinstance(r.get("id"), str) and r["id"].strip():
          carry["sessionId"] = r["id"].strip()
        if isinstance(r.get("cwd"), str) and r["cwd"].strip():
          carry["cwd"] = r["cwd"].strip()
        continue
      if r.get("type") != "message":
        continue
      msg = r.get("message")
      if not isinstance(msg, dict) or msg.get("role") != "assistant" or not isinstance(msg.get("usage"), dict):
        continue
      u = msg["usage"]
      model = (msg.get("model").strip() if isinstance(msg.get("model"), str) and msg["model"].strip() else None) or carry["lastModel"] or "unknown"
      if model != "unknown":
        carry["lastModel"] = model
      inp = non_neg_int(u.get("input"))
      out_t = non_neg_int(u.get("output"))
      cr = non_neg_int(u.get("cacheRead"))
      cw = non_neg_int(u.get("cacheWrite"))
      reas = non_neg_int(u.get("reasoning"))
      cobj = u.get("cost")
      ctot = cobj.get("total") if isinstance(cobj, dict) else None
      cost_raw = float(ctot) if isinstance(ctot, (int, float)) and not isinstance(ctot, bool) and (ctot > 0 or (isinstance(cobj, dict) and cobj.get("totalFromProvider") is True)) else None
      if inp + out_t + cr + cw <= 0 and not (cost_raw and cost_raw > 0):
        continue
      eid = r.get("id") or f"off-{start_off}-{idx}"
      events.append({"id": f"pi:{stem}:{eid}", "engine": "pi", "sourceKind": "main", "sessionId": carry["sessionId"] or stem, "filePath": rel, "cwd": carry["cwd"], "model": model, "tsMs": parse_ts(r.get("timestamp") or msg.get("timestamp"), mtime_ms), "inputTokens": inp, "outputTokens": out_t, "cacheReadTokens": cr, "cacheWriteTokens": cw, "reasoningTokens": reas, "costUsdRaw": cost_raw})

  c_payload = {}
  if carry["cwd"]:
    c_payload["cwd"] = carry["cwd"]
  if carry["sessionId"]:
    c_payload["sessionId"] = carry["sessionId"]
  if carry["codexTotals"]:
    c_payload["codexTotals"] = carry["codexTotals"]
  out_wms.append({"engine": eng, "filePath": rel, "ino": st.st_ino, "mtime_ms": mtime_ms, "size": st.st_size, "offset": next_off, "last_model": carry["lastModel"], "last_total_json": json.dumps(c_payload) if c_payload else None})

vela_meta = None
vela_path = os.path.join(home, ".vela", "vela.db")
vst = safe_lstat(vela_path)
if vst and not stat.S_ISLNK(vst.st_mode) and stat.S_ISREG(vst.st_mode) and len(events) < max_events:
  try:
    conn = sqlite3.connect(f"file:{vela_path}?mode=ro", uri=True, timeout=1.5)
    cur = conn.cursor()
    cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_records'")
    if cur.fetchone():
      cur.execute("SELECT COALESCE(MAX(rowid), 0) FROM usage_records")
      max_rid = int(cur.fetchone()[0] or 0)
      v_reset = bool((vela_prev_ino > 0 and vela_prev_ino != vst.st_ino) or max_rid < vela_last_rowid)
      since = 0 if v_reset else vela_last_rowid
      limit = max(0, max_events - len(events))
      cur.execute("SELECT rowid, id, session_id, kind, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, created_at FROM usage_records WHERE rowid > ? ORDER BY rowid ASC LIMIT ?", (since, limit))
      last_seen = since
      for row in cur.fetchall():
        last_seen = max(last_seen, int(row[0]))
        events.append({"id": f"vela:{row[1]}", "engine": "vela", "sourceKind": row[3] or "main", "sessionId": row[2] or "vela", "filePath": None, "cwd": None, "model": (row[4] or "unknown").strip(), "tsMs": parse_ts(row[10], vst.st_mtime * 1000.0), "inputTokens": non_neg_int(row[5]), "outputTokens": non_neg_int(row[6]), "cacheReadTokens": non_neg_int(row[7]), "cacheWriteTokens": non_neg_int(row[8]), "reasoningTokens": 0, "costUsdRaw": float(row[9]) if isinstance(row[9], (int, float)) and row[9] >= 0 else None})
      vela_meta = {"ino": vst.st_ino, "lastRowid": last_seen, "reset": v_reset}
    conn.close()
  except Exception:
    pass

print(json.dumps({"events": events[:max_events], "watermarks": out_wms, "resetFiles": reset_files, "velaMeta": vela_meta}, separators=(",", ":")))
`.trim()
