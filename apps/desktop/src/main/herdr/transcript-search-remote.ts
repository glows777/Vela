/**
 * Argv-only, zero-shell-injection remote transcript full-text search across
 * connected SSH `herdr-core` machines.
 *
 * - Primary path: 1-RTT per-machine `python3` batch script enforcing allowed-root
 *   containment, symlink rejection on every segment, `O_NOFOLLOW | O_NONBLOCK`,
 *   regular file + `nlink === 1`, bounded tail scan, and engine-aware JSONL chat
 *   message extraction.
 * - Fallback path (when `python3` is missing): bounded `readRemoteByteWindow`
 *   (which uses POSIX `sh` fallback) + local parsing.
 */

import { parseTranscript } from './parsers/index.ts'
import { allowedRootRelative } from './parsers/normalize.ts'
import type { TranscriptEngine, TranscriptIO } from './parsers/types.ts'
import { readRemoteByteWindow } from './transcript-byte-remote.ts'

const REMOTE_SEARCH_TIMEOUT_SEC = 5
const REMOTE_SEARCH_MAX_FILE_BYTES = 4 * 1024 * 1024
const REMOTE_SEARCH_MAX_TARGETS_PER_HOST = 24
const REMOTE_SEARCH_FALLBACK_PAGE_SIZE = 200
const PYTHON_MISSING_RE =
  /\bpython3\b.*(?:not found|no such file or directory)|\benoent\b/i

export type RemoteSearchTarget = {
  address: string
  engine: TranscriptEngine
  path: string
}

export type RemoteSearchRawHit = {
  address: string
  snippet: string
  role: 'user' | 'assistant'
}

export type LocalMatchFinder = (
  messages: ReadonlyArray<{ role: 'user' | 'assistant'; text: string }>,
  terms: readonly string[],
) => { snippet: string; role: 'user' | 'assistant' } | null

const REMOTE_PYTHON_SEARCH_SCRIPT = `
import json, os, re, stat, sys, unicodedata

spec = json.loads(sys.argv[1])
targets = spec.get("targets", [])
terms = [t for t in spec.get("terms", []) if isinstance(t, str) and t]
max_bytes = max(65536, min(8 * 1024 * 1024, int(spec.get("maxFileBytes", 4194304))))
width = max(40, min(200, int(spec.get("width", 110))))
if not targets or not terms:
  print(json.dumps({"hits": []}))
  sys.exit(0)

home_raw = os.path.expanduser("~")
home = os.path.realpath(home_raw)
META_RE = re.compile(r"<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\\s\\S]*?</\\1>")
CODEX_CTX_RE = re.compile(r"^(?:# AGENTS\\.md instructions|<environment_context>|<permissions instructions>|<turn_aborted>|<subagent_notification>)")
SPACE_RE = re.compile(r"\\s+")

def fold(s):
  if s.isascii():
    return s.lower()
  return "".join(ch for ch in unicodedata.normalize("NFD", s) if not unicodedata.combining(ch)).lower()

def collapse(s):
  out = SPACE_RE.sub(" ", s).strip()
  return out[:4000] if len(out) > 4000 else out

def snippet_for(text, folded, first_term):
  at = folded.find(first_term) if len(folded) == len(text) else 0
  if at < 0:
    at = 0
  start = max(0, at - width // 3)
  end = min(len(text), start + width)
  out = text[start:end].strip()
  if start > 0:
    out = "\\u2026" + out
  if end < len(text):
    out = out + "\\u2026"
  return out

def text_of(content):
  if isinstance(content, str):
    return content
  if not isinstance(content, list):
    return ""
  parts = []
  for item in content:
    if isinstance(item, dict) and item.get("type") in ("text", "input_text", "output_text"):
      t = item.get("text")
      if isinstance(t, str) and t:
        parts.append(t)
  return "\\n".join(parts)

def strip_agy_user(raw):
  t = raw.lstrip()
  if t.startswith("<USER_REQUEST>"):
    end = t.rfind("</USER_REQUEST>")
    if end >= 0:
      raw = t[len("<USER_REQUEST>"):end].strip()
  return META_RE.sub("", raw).strip()

def extract_msgs(engine, rec):
  out = []
  if not isinstance(rec, dict):
    return out
  if engine == "claude":
    if rec.get("isSidechain") is True or rec.get("isMeta") is True:
      return out
    rtype = rec.get("type")
    if rtype not in ("user", "assistant"):
      return out
    msg = rec.get("message")
    if not isinstance(msg, dict):
      return out
    txt = collapse(text_of(msg.get("content")))
    if txt:
      out.append((rtype, txt))
  elif engine == "pi":
    if rec.get("type") != "message":
      return out
    msg = rec.get("message")
    if not isinstance(msg, dict):
      return out
    role = msg.get("role")
    if role not in ("user", "assistant"):
      return out
    txt = collapse(text_of(msg.get("content")))
    if txt:
      out.append((role, txt))
  elif engine == "codex":
    payload = rec.get("payload")
    if not isinstance(payload, dict):
      return out
    rtype = rec.get("type")
    ptype = payload.get("type")
    if rtype == "event_msg" and ptype in ("user_message", "agent_message"):
      raw = text_of(payload.get("message"))
      if raw and not CODEX_CTX_RE.match(raw.strip()):
        txt = collapse(raw)
        if txt:
          out.append(("user" if ptype == "user_message" else "assistant", txt))
    elif rtype == "response_item" and ptype == "message":
      role = payload.get("role")
      if role in ("user", "assistant"):
        raw = text_of(payload.get("content"))
        if raw and not CODEX_CTX_RE.match(raw.strip()):
          txt = collapse(raw)
          if txt:
            out.append((role, txt))
  elif engine == "agy":
    status = rec.get("status")
    if isinstance(status, str) and status != "DONE":
      return out
    rtype = rec.get("type")
    content = rec.get("content")
    if not isinstance(content, str) or not content:
      return out
    if rtype == "USER_INPUT":
      txt = collapse(strip_agy_user(content))
      if txt:
        out.append(("user", txt))
    elif rtype == "PLANNER_RESPONSE":
      txt = collapse(content)
      if txt:
        out.append(("assistant", txt))
  return out

def open_safe(root_rel, raw_path):
  if not root_rel or not raw_path or "\\x00" in root_rel or "\\x00" in raw_path:
    return None
  if "\\\\" in root_rel or "\\\\" in raw_path:
    return None
  if ".." in root_rel.split("/") or ".." in raw_path.split("/"):
    return None
  if raw_path.startswith("~/"):
    raw_path = raw_path[2:]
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
      return None
  else:
    if not raw_path.startswith(root_rel + "/"):
      return None
    rel = raw_path[len(root_rel) + 1:]
  if not rel:
    return None
  cand = os.path.join(root, rel)
  cur = root
  for seg in [s for s in rel.split("/") if s]:
    cur = os.path.join(cur, seg)
    try:
      st = os.lstat(cur)
    except OSError:
      return None
    if stat.S_ISLNK(st.st_mode):
      return None
  flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
  try:
    lst = os.lstat(cand)
    if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode) or lst.st_nlink != 1:
      return None
    fd = os.open(cand, flags)
  except OSError:
    return None
  try:
    fst = os.fstat(fd)
    if not stat.S_ISREG(fst.st_mode) or fst.st_nlink != 1 or fst.st_dev != lst.st_dev or fst.st_ino != lst.st_ino:
      os.close(fd)
      return None
    real_cand = os.path.realpath(cand)
    if os.path.commonpath([root, real_cand]) != root or real_cand == root:
      os.close(fd)
      return None
    return fd, fst.st_size
  except OSError:
    os.close(fd)
    return None

hits = []
for item in targets:
  addr = item.get("address", "")
  engine = item.get("engine", "")
  root_rel = item.get("rootRel", "")
  raw_path = item.get("path", "")
  opened = open_safe(root_rel, raw_path)
  if not opened:
    continue
  fd, size = opened
  try:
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
    msgs = []
    for raw_line in data.split(b"\\n"):
      raw_line = raw_line.strip()
      if not raw_line:
        continue
      try:
        rec = json.loads(raw_line.decode("utf-8", "replace"))
      except Exception:
        continue
      msgs.extend(extract_msgs(engine, rec))
    for role, text in reversed(msgs):
      folded = fold(text)
      if all(t in folded for t in terms):
        hits.append({"address": addr, "role": role, "snippet": snippet_for(text, folded, terms[0])})
        break
  finally:
    os.close(fd)

print(json.dumps({"hits": hits}, separators=(",", ":")))
`.trim()

function isPythonMissing(code: number | null, stderr: string): boolean {
  return code === 127 || PYTHON_MISSING_RE.test(stderr)
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars in remote transcript paths
const REMOTE_PATH_CTRL_RE = /[\x00-\x1f\x7f]/

/**
 * Validates and normalizes a remote transcript path for both `python3` and
 * POSIX `sh` scripts:
 * - Home-relative `${rootRel}/...` (as produced by `boundTranscriptPath`) passes as-is.
 * - Tilde `~/${rootRel}/...` normalizes to home-relative `${rootRel}/...`.
 * - Absolute `/.../${rootRel}/...` passes as-is (verified against remote `$HOME` on host).
 */
function normalizeRemoteTranscriptPath(
  rawPath: string,
  rootRel: string,
): string | null {
  if (!rawPath || REMOTE_PATH_CTRL_RE.test(rawPath) || rawPath.includes('\\')) {
    return null
  }
  const parts = rawPath.split('/')
  if (parts.includes('..')) return null

  const strippedTilde = rawPath.startsWith('~/') ? rawPath.slice(2) : rawPath
  if (!strippedTilde.startsWith('/')) {
    const prefix = `${rootRel}/`
    if (
      !strippedTilde.startsWith(prefix) ||
      strippedTilde.length <= prefix.length
    ) {
      return null
    }
    return strippedTilde
  }

  const marker = `/${rootRel}/`
  const idx = strippedTilde.indexOf(marker)
  if (idx < 0 || idx + marker.length >= strippedTilde.length) return null
  return strippedTilde
}

/**
 * Searches up to `REMOTE_SEARCH_MAX_TARGETS_PER_HOST` validated transcript files
 * on one remote machine in a single `python3` RTT, falling back cleanly to
 * `readRemoteByteWindow` (POSIX `sh` safe) when `python3` is unavailable.
 */
export async function searchRemoteMachineTranscripts(input: {
  on: string
  io: TranscriptIO
  targets: readonly RemoteSearchTarget[]
  terms: readonly string[]
  findMatch: LocalMatchFinder
  signal?: AbortSignal
  timeoutSec?: number
}): Promise<RemoteSearchRawHit[]> {
  const { on, io, terms, findMatch, signal } = input
  if (signal?.aborted || terms.length === 0 || input.targets.length === 0) {
    return []
  }

  const safeTargets: Array<RemoteSearchTarget & { rootRel: string }> = []
  for (const target of input.targets) {
    if (safeTargets.length >= REMOTE_SEARCH_MAX_TARGETS_PER_HOST) break
    const rootRel = allowedRootRelative(target.engine)
    const normalizedPath = normalizeRemoteTranscriptPath(target.path, rootRel)
    if (!normalizedPath) continue
    safeTargets.push({
      ...target,
      path: normalizedPath,
      rootRel,
    })
  }
  if (safeTargets.length === 0) return []

  const specJson = JSON.stringify({
    targets: safeTargets.map((t) => ({
      address: t.address,
      engine: t.engine,
      rootRel: t.rootRel,
      path: t.path,
    })),
    terms,
    maxFileBytes: REMOTE_SEARCH_MAX_FILE_BYTES,
    width: 110,
  })

  let pyRes: Awaited<ReturnType<TranscriptIO['exec']>> | null = null
  let pythonUnavailable = false
  try {
    pyRes = await io.exec({
      on,
      argv: ['python3', '-c', REMOTE_PYTHON_SEARCH_SCRIPT, specJson],
      timeout: input.timeoutSec ?? REMOTE_SEARCH_TIMEOUT_SEC,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (PYTHON_MISSING_RE.test(msg)) pythonUnavailable = true
    else return []
  }

  if (signal?.aborted) return []

  if (
    pythonUnavailable ||
    (pyRes && isPythonMissing(pyRes.code, pyRes.stderr))
  ) {
    // Fallback for minimal POSIX hosts without python3: bounded remote byte-window tail.
    const hits: RemoteSearchRawHit[] = []
    for (const target of safeTargets.slice(0, 8)) {
      if (signal?.aborted) break
      try {
        const res = await readRemoteByteWindow({
          io,
          on,
          engine: target.engine,
          path: target.path,
          mode: 'tail_open',
          cursor: 0,
          pageSize: REMOTE_SEARCH_FALLBACK_PAGE_SIZE,
        })
        if ('kind' in res) continue
        const parsed = parseTranscript(target.engine, res.lines, target.address)
        const chatMsgs = parsed.messages
          .filter(
            (m): m is typeof m & { role: 'user' | 'assistant' } =>
              (m.role === 'user' || m.role === 'assistant') &&
              Boolean(m.text.trim()),
          )
          .map((m) => ({ role: m.role, text: m.text }))
        const found = findMatch(chatMsgs, terms)
        if (found) {
          hits.push({
            address: target.address,
            role: found.role,
            snippet: found.snippet,
          })
        }
      } catch {
        // Ignore unreadable remote transcripts in best-effort search.
      }
    }
    return hits
  }

  if (pyRes?.code !== 0 || pyRes.timedOut || !pyRes.stdout.trim()) {
    return []
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(pyRes.stdout)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const rawHits = (parsed as { hits?: unknown }).hits
  if (!Array.isArray(rawHits)) return []
  const allowedAddresses = new Set(safeTargets.map((t) => t.address))
  const out: RemoteSearchRawHit[] = []
  for (const item of rawHits) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const address = typeof rec.address === 'string' ? rec.address : ''
    const snippet = typeof rec.snippet === 'string' ? rec.snippet.trim() : ''
    const role = rec.role === 'user' ? 'user' : 'assistant'
    if (address && snippet && allowedAddresses.has(address)) {
      out.push({ address, snippet, role })
    }
  }
  return out
}
