/**
 * Argv-only remote SSH Python probe scripts for Claude Code and `pi-subagents`
 * sidechain discovery, composed on top of shared `PYTHON_OPEN_SAFE_HELPER` and
 * `PYTHON_SAFE_DIR_HELPERS` (strictly symlink-safe, `O_NOFOLLOW`, `st_nlink == 1`,
 * and allowed-root confined).
 */

import {
  PYTHON_OPEN_SAFE_HELPER,
  PYTHON_SAFE_DIR_HELPERS,
} from './remote-probe/scripts.ts'

const PY_READ_SAFE_BOUNDED = `
def read_safe_text(root_rel, raw_path, max_bytes):
  fd, _fst, err = open_safe_transcript(root_rel, raw_path)
  if err != 0 or fd is None:
    return None
  try:
    chunks = []
    rem = max_bytes
    while rem > 0:
      chunk = os.read(fd, min(65536, rem))
      if not chunk:
        break
      chunks.append(chunk)
      rem -= len(chunk)
    return b"".join(chunks).decode("utf-8", "replace")
  except OSError:
    return None
  finally:
    os.close(fd)
`.trim()

export const REMOTE_CLAUDE_SUBAGENTS_PY = `
import json, os, stat, sys

${PYTHON_OPEN_SAFE_HELPER}

${PYTHON_SAFE_DIR_HELPERS}

${PY_READ_SAFE_BOUNDED}

ROOT_REL = ".claude/projects"
rel = sys.argv[1]
home = os.path.realpath(os.path.expanduser("~"))
parent, _ = validate_safe_file_under(ROOT_REL, rel)
if not parent or not parent.endswith(".jsonl"):
  print("[]"); sys.exit(0)
sub_dir = os.path.join(parent[:-6], "subagents")
if not is_safe_dir(sub_dir):
  print("[]"); sys.exit(0)
real_sub = os.path.realpath(sub_dir)
real_root = os.path.realpath(os.path.join(home, ".claude", "projects"))
try:
  if os.path.commonpath([real_root, real_sub]) != real_root:
    print("[]"); sys.exit(0)
except (OSError, ValueError):
  print("[]"); sys.exit(0)
out = []
for name in sorted(safe_listdir(real_sub))[:256]:
  if not name.endswith(".meta.json"):
    continue
  raw = read_safe_text(ROOT_REL, os.path.join(real_sub, name), 65536)
  if not raw:
    continue
  try:
    meta = json.loads(raw)
  except Exception:
    continue
  if not isinstance(meta, dict): continue
  tid = meta.get("toolUseId")
  if not isinstance(tid, str) or not tid: continue
  stem = name[:-10]
  jp = os.path.join(real_sub, stem + ".jsonl")
  rjp, rel_jp, jst = validate_safe_file_stat(ROOT_REL, jp)
  has_j = rjp is not None and jst is not None
  mtime = int(jst.st_mtime * 1000) if has_j else None
  out_rel = rel_jp or os.path.relpath(jp, home).replace(os.sep, "/")
  out.append({"toolUseId": tid, "file": out_rel, "hasJsonl": has_j, "agentType": meta.get("agentType"), "description": meta.get("description"), "finished": meta.get("finished") is True, "mtimeMs": mtime})
print(json.dumps(out))
`.trim()

export const REMOTE_PI_SUBAGENT_PY = `
import json, os, stat, sys

${PYTHON_OPEN_SAFE_HELPER}

${PYTHON_SAFE_DIR_HELPERS}

${PY_READ_SAFE_BOUNDED}

ROOT_REL = ".pi/agent/sessions"
mode, rel, target = sys.argv[1], sys.argv[2], sys.argv[3]
home = os.path.realpath(os.path.expanduser("~"))
if not is_safe_chain(home, [".pi", "agent", "sessions"]):
  print("[]" if mode == "list" else "null"); sys.exit(0)
real_root = os.path.realpath(os.path.join(home, ".pi", "agent", "sessions"))

def safe_pi_stat(cand):
  if not isinstance(cand, str) or not cand:
    return None, None, None
  return validate_safe_file_stat(ROOT_REL, cand)

parent, _, _ = safe_pi_stat(rel)
if not parent:
  print("[]" if mode == "list" else "null"); sys.exit(0)
raw = read_safe_text(ROOT_REL, parent, 16 * 1024 * 1024)
if raw is None:
  print("[]" if mode == "list" else "null"); sys.exit(0)
records = {}; call_ids = {}; sess_id = ""; args = None; answered = False; bg = False; aid = ""
lines = raw.splitlines()
for i, line in enumerate(lines):
  if not line.strip(): continue
  if i > 0 and "subagents:record" not in line and "background" not in line and (not target or target not in line): continue
  try: e = json.loads(line)
  except Exception: continue
  if not isinstance(e, dict): continue
  if i == 0 and e.get("type") == "session":
    if isinstance(e.get("id"), str): sess_id = e["id"]
    continue
  if e.get("type") == "custom" and e.get("customType") == "subagents:record":
    d = e.get("data")
    if isinstance(d, dict) and isinstance(d.get("id"), str) and d["id"]: records[d["id"]] = d
    continue
  m = e.get("message")
  if not isinstance(m, dict): continue
  if target and m.get("role") == "assistant" and isinstance(m.get("content"), list):
    for c in m["content"]:
      if isinstance(c, dict) and c.get("type") in ("toolCall", "tool_use") and c.get("id") == target:
        a = c.get("arguments") or c.get("input")
        if isinstance(a, dict): args = a
  elif m.get("role") == "toolResult":
    cid = m.get("toolCallId") or m.get("tool_use_id") or ""
    det = m.get("details") if isinstance(m.get("details"), dict) else {}
    rad = det.get("agentId") if isinstance(det.get("agentId"), str) else ""
    if cid and det.get("status") == "background":
      k = rad or cid
      call_ids.setdefault(k, []).append(cid)
    if target and cid == target:
      answered = True
      if rad: aid = rad
      bg = det.get("status") == "background"
if mode == "list":
  out = []
  keys = list(dict.fromkeys(list(records.keys()) + list(call_ids.keys())))
  for k in keys:
    d = records.get(k) or {}
    sp, rel_p, sst = safe_pi_stat(d.get("sessionFile"))
    mt = int(sst.st_mtime * 1000) if sst else None
    out.append({"id": k, "callIds": call_ids.get(k, []), "status": str(d.get("status") or ""), "sessionFile": rel_p, "mtimeMs": mt, "exists": sp is not None})
  print(json.dumps(out)); sys.exit(0)
if args is None and not answered:
  print("null"); sys.exit(0)
rid = aid or (args.get("resume") if isinstance(args, dict) and isinstance(args.get("resume"), str) else "")
rec = records.get(rid) if rid else None
sp, rel_sp, sp_st = safe_pi_stat(rec.get("sessionFile") if isinstance(rec, dict) else None)
if not sp and isinstance(args, dict) and isinstance(args.get("prompt"), str):
  prompt = args["prompt"].strip()[:200]
  want = json.dumps(prompt)[1:-1] if prompt else ""
  if want:
    pdir = os.path.dirname(parent)
    dirs = ([os.path.join(pdir, sess_id)] if sess_id else []) + [pdir]
    best, best_rel, best_st, best_mt = None, None, None, -1
    for d in dirs:
      if not is_safe_dir(d): continue
      rd = os.path.realpath(d)
      try:
        if os.path.commonpath([real_root, rd]) != real_root: continue
      except (OSError, ValueError):
        continue
      for n in safe_listdir(rd):
        if not n.endswith(".jsonl"): continue
        fp, fp_rel, fp_st = safe_pi_stat(os.path.join(rd, n))
        if not fp or not fp_st or fp == parent: continue
        head = read_safe_text(ROOT_REL, fp, 262144)
        if not head: continue
        try:
          hdr = json.loads(head.split("\\n", 1)[0])
        except Exception: continue
        ps = hdr.get("parentSession") if isinstance(hdr, dict) else None
        if not isinstance(ps, str): continue
        rps, _, _ = safe_pi_stat(ps)
        if rps != parent: continue
        if want not in head: continue
        mt = fp_st.st_mtime
        if mt > best_mt: best, best_rel, best_st, best_mt = fp, fp_rel, fp_st, mt
    sp, rel_sp, sp_st = best, best_rel, best_st
if not sp or not sp_st:
  print("null"); sys.exit(0)
fin = answered and not bg
if isinstance(rec, dict): fin = rec.get("status") not in ("queued", "running")
at = (rec.get("type") if isinstance(rec, dict) else None) or (args.get("subagent_type") if isinstance(args, dict) else None)
desc = (rec.get("description") if isinstance(rec, dict) else None) or (args.get("description") if isinstance(args, dict) else None)
print(json.dumps({"file": rel_sp, "agentType": at, "description": desc, "finished": fin, "mtimeMs": int(sp_st.st_mtime * 1000)}))
`.trim()
