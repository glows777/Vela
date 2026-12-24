/**
 * Remote (`io.exec`) byte-window fallback readers (`python3` primary with
 * POSIX `sh` fallback when `python3` is missing) for transcripts rejected by
 * `herdr-core`'s 64 MiB `file.read` cap. All paths and offsets pass strictly as argv.
 */

import { allowedRootRelative } from './parsers/normalize.ts'
import type {
  IndexedLine,
  TranscriptEngine,
  TranscriptIO,
} from './parsers/types.ts'
import {
  BYTE_WINDOW_TARGET_BYTES,
  type ByteWindowIdentity,
  type ByteWindowPage,
  type ByteWindowTailResult,
  LARGE_TRANSCRIPT_UNREADABLE_MESSAGE,
  REMOTE_MAX_SINGLE_LINE_BYTES,
  REMOTE_MAX_WINDOW_BYTES,
  TAIL_FINGERPRINT_BYTES,
} from './transcript-byte-io.ts'
import {
  compactOversizedLine,
  salvageTruncatedOversizedLine,
} from './transcript-byte-salvage.ts'

const REMOTE_EXEC_TIMEOUT_SEC = 30
const OVERSIZE_PROBE_MAX_STEPS = 64
const OVERSIZE_HEAD_BYTES = 64 * 1024
const OVERSIZE_TAIL_BYTES = 4 * 1024
const PYTHON_MISSING_RE =
  /\bpython3\b.*(?:not found|no such file or directory)|\benoent\b/i

const REMOTE_PYTHON_BYTE_WINDOW_SCRIPT = `
import base64, json, os, stat, sys
root_rel, raw_path, mode = sys.argv[1], sys.argv[2], sys.argv[3]
cursor_arg = int(sys.argv[4])
page_size = max(1, int(sys.argv[5]))
target_bytes = max(1024, int(sys.argv[6]))
max_line_bytes = max(65536, int(sys.argv[7]))
max_json_bytes = max(131072, int(sys.argv[8]))
fp_hex = sys.argv[9] if len(sys.argv) > 9 else ""
CHUNK, FP_BYTES, HEAD_BYTES, TAIL_BYTES = 262144, 4096, 65536, 4096
if not root_rel or not raw_path or "\\x00" in root_rel or "\\x00" in raw_path: sys.exit(10)
if "\\\\" in root_rel or "\\\\" in raw_path: sys.exit(10)
if ".." in root_rel.split("/") or ".." in raw_path.split("/"): sys.exit(10)
home = os.path.realpath(os.path.expanduser("~"))
raw_root = os.path.join(home, root_rel)
root = os.path.realpath(raw_root)
cand = raw_path if os.path.isabs(raw_path) else os.path.join(home, raw_path)
if os.path.isabs(raw_path):
  if cand.startswith(root + os.sep): rel = cand[len(root) + 1:]
  elif cand.startswith(raw_root + os.sep): rel = cand[len(raw_root) + 1:]
  else: sys.exit(10)
else:
  if not cand.startswith(raw_root + os.sep): sys.exit(10)
  rel = cand[len(raw_root) + 1:]
cand = os.path.join(root, rel)
cur = root
for seg in [s for s in rel.split("/") if s]:
  cur = os.path.join(cur, seg)
  try: st = os.lstat(cur)
  except FileNotFoundError: sys.exit(11)
  except OSError: sys.exit(12)
  if stat.S_ISLNK(st.st_mode): sys.exit(10)
flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
try:
  lst = os.lstat(cand)
  if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode) or lst.st_nlink != 1: sys.exit(10)
  fd = os.open(cand, flags)
except FileNotFoundError: sys.exit(11)
except OSError: sys.exit(12)
try:
  fst = os.fstat(fd)
  if not stat.S_ISREG(fst.st_mode) or fst.st_nlink != 1 or fst.st_dev != lst.st_dev or fst.st_ino != lst.st_ino: sys.exit(10)
  real_cand = os.path.realpath(cand)
  if os.path.commonpath([root, real_cand]) != root or real_cand == root: sys.exit(10)
  size, ident_dev, ident_ino = fst.st_size, str(fst.st_dev), str(fst.st_ino)
  def pread_exact(pos, length):
    out = bytearray()
    while len(out) < length:
      chunk = os.pread(fd, length - len(out), pos + len(out))
      if not chunk: break
      out.extend(chunk)
    return bytes(out)
  def read_fp(end_pos):
    return "" if end_pos <= 0 else pread_exact(end_pos - min(FP_BYTES, end_pos), min(FP_BYTES, end_pos)).hex()
  def find_last_nl(end_pos):
    pos = end_pos
    while pos > 0:
      st_pos = max(0, pos - CHUNK)
      buf = pread_exact(st_pos, pos - st_pos)
      if not buf: return -1
      idx = buf.rfind(b"\\n")
      if idx >= 0: return st_pos + idx
      pos = st_pos
    return -1
  def find_next_nl(start_pos):
    pos = start_pos
    while pos < size:
      buf = pread_exact(pos, min(CHUNK, size - pos))
      if not buf: return -1
      idx = buf.find(b"\\n")
      if idx >= 0: return pos + idx
      pos += len(buf)
    return -1
  def encode_oversized(s, e):
    ln = e - s
    head = pread_exact(s, min(HEAD_BYTES, ln))
    tail = pread_exact(e - min(TAIL_BYTES, ln), min(TAIL_BYTES, ln))
    item = {"byteStart": s, "byteEnd": e, "oversized": True, "head": base64.b64encode(head).decode("ascii"), "tail": base64.b64encode(tail).decode("ascii")}
    return item, len(json.dumps(item, separators=(",", ":")).encode("utf-8"))
  def encode_span(s, e):
    ln = e - s
    if ln <= 0: return None, 0
    if ln > max_line_bytes: return encode_oversized(s, e)
    raw = pread_exact(s, ln)
    if raw.endswith(b"\\r"): raw = raw[:-1]
    if not raw: return None, 0
    txt = raw.decode("utf-8", "replace")
    item = {"byteStart": s, "byteEnd": e, "text": txt}
    enc_len = len(json.dumps(item, separators=(",", ":")).encode("utf-8"))
    if enc_len > max_json_bytes - 512: return encode_oversized(s, e)
    return item, enc_len
  if mode == "after":
    if size < cursor_arg or (fp_hex and cursor_arg > 0 and read_fp(cursor_arg) != fp_hex):
      print(json.dumps({"reset": True})); sys.exit(0)
    if size == cursor_arg:
      print(json.dumps({"fileSize": size, "dev": ident_dev, "ino": ident_ino, "windowStartByte": cursor_arg, "windowEndByte": cursor_arg, "fingerprint": fp_hex or read_fp(cursor_arg), "lines": []})); sys.exit(0)
    lines, pos, used, count = [], cursor_arg, 0, 0
    while pos < size and count < page_size:
      nl = find_next_nl(pos)
      if nl < 0: break
      item, est = encode_span(pos, nl)
      if lines and (used + est + 256 > max_json_bytes or pos - cursor_arg >= target_bytes): break
      if item is not None: lines.append(item); used += est + 1
      pos, count = nl + 1, count + 1
      if pos - cursor_arg >= target_bytes: break
    print(json.dumps({"fileSize": size, "dev": ident_dev, "ino": ident_ino, "windowStartByte": cursor_arg, "windowEndByte": pos, "fingerprint": read_fp(pos), "lines": lines}, separators=(",", ":"))); sys.exit(0)
  if mode == "before" and size < cursor_arg:
    print(json.dumps({"reset": True})); sys.exit(0)
  win_end = (0 if size <= 0 else (find_last_nl(size) + 1)) if mode == "tail_open" else cursor_arg
  if win_end <= 0:
    print(json.dumps({"fileSize": size, "dev": ident_dev, "ino": ident_ino, "windowStartByte": 0, "windowEndByte": 0, "fingerprint": "", "lines": []})); sys.exit(0)
  lines_rev, pos, used, count = [], win_end, 0, 0
  while pos > 0 and count < page_size:
    line_end = pos - 1
    prev_nl = find_last_nl(line_end)
    line_start = prev_nl + 1 if prev_nl >= 0 else 0
    item, est = encode_span(line_start, line_end)
    if count > 0 and used + est + 256 > max_json_bytes: break
    if item is not None: lines_rev.append(item); used += est + 1
    pos, count = line_start, count + 1
    if win_end - pos >= target_bytes: break
  lines_rev.reverse()
  print(json.dumps({"fileSize": size, "dev": ident_dev, "ino": ident_ino, "windowStartByte": pos, "windowEndByte": win_end, "fingerprint": read_fp(win_end), "lines": lines_rev}, separators=(",", ":")))
finally:
  os.close(fd)
`.trim()

const REMOTE_POSIX_BYTE_WINDOW_SCRIPT = `
root_rel="$1"
raw_path="$2"
mode="$3"
cursor="$4"
max_bytes="$5"
case "$root_rel" in ""|*\\\\*|..|*/..|../*|*/../*) exit 10 ;; esac
case "$raw_path" in ""|*\\\\*|..|*/..|../*|*/../*) exit 10 ;; esac
raw_root="$HOME/$root_rel"
case "$raw_path" in
  /*)
    case "$raw_path" in
      "$raw_root"/*) rel="\${raw_path#"$raw_root"/}" ;;
      *) exit 10 ;;
    esac
    ;;
  *)
    case "$raw_path" in
      "$root_rel"/*) rel="\${raw_path#"$root_rel"/}" ;;
      *) exit 10 ;;
    esac
    ;;
esac
[ -L "$raw_root" ] && exit 10
set -f
cur="$HOME"
IFS='/'
for seg in $root_rel; do
  [ -z "$seg" ] && continue
  cur="$cur/$seg"
  [ -L "$cur" ] && exit 10
done
for seg in $rel; do
  [ -z "$seg" ] && continue
  cur="$cur/$seg"
  [ -L "$cur" ] && exit 10
done
unset IFS
[ -e "$cur" ] || { set +f; exit 11; }
[ -f "$cur" ] || { set +f; exit 10; }
set -- $(ls -ld -- "$cur" 2>/dev/null)
set +f
[ "$2" = "1" ] || exit 10
size=$(wc -c < "$cur" | tr -d ' \\t\\r\\n')
if [ "$mode" = "raw_slice" ]; then
  s="$cursor"
  e=$((s + max_bytes))
  [ "$e" -gt "$size" ] && e="$size"
  [ "$s" -gt "$size" ] && s="$size"
  printf 'VELA_BYTE_WIN:%s:%s:%s:\\n' "$size" "$s" "$e"
  len=$((e - s))
  if [ "$len" -gt 0 ]; then
    tail -c "+$((s + 1))" "$cur" | head -c "$len" | base64 | tr -d '\\n'
  fi
  exit 0
fi
if [ "$mode" = "after" ]; then
  [ "$size" -lt "$cursor" ] && { printf 'VELA_BYTE_RESET\\n'; exit 0; }
  fp_start=$((cursor > 4096 ? cursor - 4096 : 0))
  fp_len=$((cursor - fp_start))
  fp_b64=""
  if [ "$fp_len" -gt 0 ]; then
    fp_b64=$(tail -c "+$((fp_start + 1))" "$cur" | head -c "$fp_len" | base64 | tr -d '\\n')
  fi
  s="$cursor"
  e=$((s + max_bytes))
  [ "$e" -gt "$size" ] && e="$size"
  printf 'VELA_BYTE_WIN:%s:%s:%s:%s\\n' "$size" "$s" "$e" "$fp_b64"
  len=$((e - s))
  if [ "$len" -gt 0 ]; then
    tail -c "+$((s + 1))" "$cur" | head -c "$len" | base64 | tr -d '\\n'
  fi
  exit 0
fi
if [ "$mode" = "before" ] && [ "$size" -lt "$cursor" ]; then
  printf 'VELA_BYTE_RESET\\n'
  exit 0
fi
if [ "$mode" = "tail_open" ]; then
  e="$size"
else
  e="$cursor"
fi
s=$((e > max_bytes ? e - max_bytes : 0))
printf 'VELA_BYTE_WIN:%s:%s:%s:\\n' "$size" "$s" "$e"
len=$((e - s))
if [ "$len" -gt 0 ]; then
  tail -c "+$((s + 1))" "$cur" | head -c "$len" | base64 | tr -d '\\n'
fi
`.trim()

const POSIX_IDENTITY: ByteWindowIdentity = { dev: 'posix', ino: 'posix' }

function isPythonUnavailable(code: number | null, stderr: string): boolean {
  return code === 127 || PYTHON_MISSING_RE.test(stderr)
}

function decodeRemoteLines(
  rawLines: unknown,
  engine: TranscriptEngine,
  targetBytes: number,
): IndexedLine[] {
  if (!Array.isArray(rawLines)) return []
  const lines: IndexedLine[] = []
  for (const item of rawLines) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const byteStart =
      typeof rec.byteStart === 'number' && Number.isSafeInteger(rec.byteStart)
        ? rec.byteStart
        : -1
    if (byteStart < 0) continue
    if (rec.oversized === true) {
      const head =
        typeof rec.head === 'string' ? Buffer.from(rec.head, 'base64') : null
      const tail =
        typeof rec.tail === 'string' ? Buffer.from(rec.tail, 'base64') : null
      if (!head || !tail) continue
      const salvaged = salvageTruncatedOversizedLine(head, tail, engine)
      if (salvaged) lines.push({ lineNumber: byteStart + 1, text: salvaged })
      continue
    }
    if (typeof rec.text === 'string' && rec.text.length > 0) {
      const text =
        Buffer.byteLength(rec.text, 'utf8') > targetBytes
          ? compactOversizedLine(rec.text, engine)
          : rec.text
      if (text) lines.push({ lineNumber: byteStart + 1, text })
    }
  }
  return lines
}

function collectBufferLines(
  buf: Buffer,
  baseByte: number,
  startOffset: number,
  engine: TranscriptEngine,
  targetBytes: number,
): { lines: IndexedLine[]; endOffset: number } {
  const lines: IndexedLine[] = []
  let pos = startOffset
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos)
    if (nl < 0) break
    let slice = buf.subarray(pos, nl)
    if (slice.length > 0 && slice[slice.length - 1] === 0x0d) {
      slice = slice.subarray(0, slice.length - 1)
    }
    if (slice.length > 0) {
      const text = slice.toString('utf8')
      const finalText =
        slice.length > targetBytes ? compactOversizedLine(text, engine) : text
      if (finalText) {
        lines.push({ lineNumber: baseByte + pos + 1, text: finalText })
      }
    }
    pos = nl + 1
  }
  return { lines, endOffset: pos }
}

function parsePosixHeader(stdout: string): {
  fileSize: number
  sliceStart: number
  sliceEnd: number
  fpB64: string
  buf: Buffer
} | null {
  const nlIdx = stdout.indexOf('\n')
  const header = nlIdx >= 0 ? stdout.slice(0, nlIdx) : stdout
  const match = /^VELA_BYTE_WIN:(\d+):(\d+):(\d+):([A-Za-z0-9+/=]*)$/.exec(
    header.trim(),
  )
  if (!match) return null
  const bodyB64 = nlIdx >= 0 ? stdout.slice(nlIdx + 1).trim() : ''
  return {
    fileSize: Number.parseInt(match[1]!, 10),
    sliceStart: Number.parseInt(match[2]!, 10),
    sliceEnd: Number.parseInt(match[3]!, 10),
    fpB64: match[4] ?? '',
    buf: bodyB64 ? Buffer.from(bodyB64, 'base64') : Buffer.alloc(0),
  }
}

function parsePosixWindowStdout(input: {
  stdout: string
  mode: 'tail_open' | 'before' | 'after'
  cursor: number
  expectedFingerprint?: string
  engine: TranscriptEngine
  targetBytes: number
}): ByteWindowTailResult | ByteWindowPage | 'retry_wider' {
  const { stdout, mode, cursor, expectedFingerprint, engine, targetBytes } =
    input
  if (stdout.startsWith('VELA_BYTE_RESET')) return { kind: 'reset' }
  const parsed = parsePosixHeader(stdout)
  if (!parsed) throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  const { fileSize, sliceStart, sliceEnd, fpB64, buf } = parsed
  if (mode === 'after') {
    const actualFp = fpB64 ? Buffer.from(fpB64, 'base64').toString('hex') : ''
    if (expectedFingerprint && cursor > 0 && actualFp !== expectedFingerprint) {
      return { kind: 'reset' }
    }
    if (fileSize === cursor) return { kind: 'unchanged', fileSize }
    const { lines, endOffset } = collectBufferLines(
      buf,
      sliceStart,
      0,
      engine,
      targetBytes,
    )
    if (endOffset === 0) {
      if (buf.length > 0 && sliceEnd < fileSize) return 'retry_wider'
      return { kind: 'unchanged', fileSize }
    }
    const windowEndByte = sliceStart + endOffset
    const fpSliceStart = Math.max(0, endOffset - TAIL_FINGERPRINT_BYTES)
    const fpBuf =
      windowEndByte - cursor >= TAIL_FINGERPRINT_BYTES
        ? buf.subarray(fpSliceStart, endOffset)
        : Buffer.concat([
            Buffer.from(fpB64, 'base64'),
            buf.subarray(0, endOffset),
          ]).subarray(-TAIL_FINGERPRINT_BYTES)
    return {
      kind: 'append',
      page: {
        fileSize,
        identity: POSIX_IDENTITY,
        windowStartByte: sliceStart,
        windowEndByte,
        fingerprint: fpBuf.toString('hex'),
        lines,
      },
    }
  }

  let windowEndByte = sliceEnd
  if (mode === 'tail_open') {
    const lastNl = buf.lastIndexOf(0x0a)
    if (lastNl < 0) {
      if (sliceStart > 0) return 'retry_wider'
      return {
        fileSize,
        identity: POSIX_IDENTITY,
        windowStartByte: 0,
        windowEndByte: 0,
        fingerprint: '',
        lines: [],
      }
    }
    windowEndByte = sliceStart + lastNl + 1
  }
  const usable = buf.subarray(0, Math.max(0, windowEndByte - sliceStart))
  let firstOffset = 0
  if (sliceStart > 0) {
    const firstNl = usable.indexOf(0x0a)
    if (firstNl < 0 || firstNl + 1 >= usable.length) return 'retry_wider'
    firstOffset = firstNl + 1
  }
  const { lines } = collectBufferLines(
    usable,
    sliceStart,
    firstOffset,
    engine,
    targetBytes,
  )
  const fpStart = Math.max(0, usable.length - TAIL_FINGERPRINT_BYTES)
  return {
    fileSize,
    identity: POSIX_IDENTITY,
    windowStartByte: sliceStart + firstOffset,
    windowEndByte,
    fingerprint: usable.subarray(fpStart).toString('hex'),
    lines,
  }
}

async function execPosixScript(
  io: TranscriptIO,
  on: string,
  rootRel: string,
  path: string,
  mode: 'tail_open' | 'before' | 'after' | 'raw_slice',
  cursor: number,
  maxBytes: number,
): Promise<string> {
  const res = await io.exec({
    on,
    argv: [
      'sh',
      '-c',
      REMOTE_POSIX_BYTE_WINDOW_SCRIPT,
      'vela-byte-win',
      rootRel,
      path,
      mode,
      String(cursor),
      String(maxBytes),
    ],
    timeout: REMOTE_EXEC_TIMEOUT_SEC,
  })
  if (res.code === 11) throw new Error('ENOENT: Transcript file not found')
  if (res.code !== 0) throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  return res.stdout
}

async function readPosixChunk(
  io: TranscriptIO,
  on: string,
  rootRel: string,
  path: string,
  start: number,
  len: number,
) {
  const out = await execPosixScript(
    io,
    on,
    rootRel,
    path,
    'raw_slice',
    start,
    len,
  )
  const chunk = parsePosixHeader(out)
  if (!chunk) throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  return chunk
}

async function skipOversizePosixBackward(input: {
  io: TranscriptIO
  on: string
  rootRel: string
  engine: TranscriptEngine
  path: string
  mode: 'tail_open' | 'before'
  cursor: number
}): Promise<ByteWindowPage> {
  const { io, on, rootRel, engine, path, mode, cursor } = input
  const step = REMOTE_MAX_SINGLE_LINE_BYTES
  let fileSize = cursor
  let windowEndByte = cursor

  if (mode === 'tail_open') {
    const meta = await readPosixChunk(io, on, rootRel, path, 0, 0)
    fileSize = meta.fileSize
    let scanEnd = fileSize
    let foundNl = -1
    for (let i = 0; i < OVERSIZE_PROBE_MAX_STEPS && scanEnd > 0; i++) {
      const s = Math.max(0, scanEnd - step)
      const chunk = await readPosixChunk(io, on, rootRel, path, s, scanEnd - s)
      const nl = chunk.buf.lastIndexOf(0x0a)
      if (nl >= 0) {
        foundNl = s + nl
        break
      }
      scanEnd = s
    }
    if (foundNl < 0) {
      return {
        fileSize,
        identity: POSIX_IDENTITY,
        windowStartByte: 0,
        windowEndByte: 0,
        fingerprint: '',
        lines: [],
      }
    }
    windowEndByte = foundNl + 1
  }

  let scanEnd = Math.max(0, windowEndByte - 1)
  let lineStart = 0
  let tailBuf: Buffer = Buffer.alloc(0)
  let headBuf: Buffer = Buffer.alloc(0)
  let foundBoundary = scanEnd === 0
  for (let i = 0; i < OVERSIZE_PROBE_MAX_STEPS && scanEnd > 0; i++) {
    const s = Math.max(0, scanEnd - step)
    const chunk = await readPosixChunk(io, on, rootRel, path, s, scanEnd - s)
    fileSize = chunk.fileSize
    if (i === 0)
      tailBuf = chunk.buf.subarray(
        Math.max(0, chunk.buf.length - OVERSIZE_TAIL_BYTES),
      )
    const nl = chunk.buf.lastIndexOf(0x0a)
    if (nl >= 0 || s === 0) {
      lineStart = nl >= 0 ? s + nl + 1 : 0
      const headStart = nl >= 0 ? nl + 1 : 0
      headBuf = chunk.buf.subarray(
        headStart,
        Math.min(chunk.buf.length, headStart + OVERSIZE_HEAD_BYTES),
      )
      foundBoundary = true
      break
    }
    scanEnd = s
  }
  if (!foundBoundary) throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  const salvaged = salvageTruncatedOversizedLine(headBuf, tailBuf, engine)
  const fpBuf =
    tailBuf.length > 0
      ? Buffer.concat([tailBuf, Buffer.from('\n')]).subarray(
          -TAIL_FINGERPRINT_BYTES,
        )
      : Buffer.alloc(0)
  return {
    fileSize,
    identity: POSIX_IDENTITY,
    windowStartByte: lineStart,
    windowEndByte,
    fingerprint: fpBuf.toString('hex'),
    lines: salvaged ? [{ lineNumber: lineStart + 1, text: salvaged }] : [],
  }
}

async function skipOversizePosixForward(input: {
  io: TranscriptIO
  on: string
  rootRel: string
  engine: TranscriptEngine
  path: string
  cursor: number
}): Promise<ByteWindowTailResult> {
  const { io, on, rootRel, engine, path, cursor } = input
  const step = REMOTE_MAX_SINGLE_LINE_BYTES
  let scanStart = cursor
  let headBuf: Buffer = Buffer.alloc(0)
  let tailBuf: Buffer = Buffer.alloc(0)
  let fileSize = cursor
  for (let i = 0; i < OVERSIZE_PROBE_MAX_STEPS; i++) {
    const chunk = await readPosixChunk(io, on, rootRel, path, scanStart, step)
    fileSize = chunk.fileSize
    if (i === 0)
      headBuf = chunk.buf.subarray(
        0,
        Math.min(chunk.buf.length, OVERSIZE_HEAD_BYTES),
      )
    const nl = chunk.buf.indexOf(0x0a)
    if (nl >= 0) {
      tailBuf = chunk.buf.subarray(Math.max(0, nl - OVERSIZE_TAIL_BYTES), nl)
      const windowEndByte = scanStart + nl + 1
      const salvaged = salvageTruncatedOversizedLine(headBuf, tailBuf, engine)
      const fpBuf = Buffer.concat([tailBuf, Buffer.from('\n')]).subarray(
        -TAIL_FINGERPRINT_BYTES,
      )
      return {
        kind: 'append',
        page: {
          fileSize,
          identity: POSIX_IDENTITY,
          windowStartByte: cursor,
          windowEndByte,
          fingerprint: fpBuf.toString('hex'),
          lines: salvaged ? [{ lineNumber: cursor + 1, text: salvaged }] : [],
        },
      }
    }
    if (chunk.sliceEnd >= fileSize) return { kind: 'unchanged', fileSize }
    scanStart = chunk.sliceEnd
  }
  throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
}

async function readRemotePosixFallback(input: {
  io: TranscriptIO
  on: string
  engine: TranscriptEngine
  path: string
  mode: 'tail_open' | 'before' | 'after'
  cursor: number
  expectedFingerprint?: string
  targetBytes: number
}): Promise<ByteWindowPage | ByteWindowTailResult> {
  const rootRel = allowedRootRelative(input.engine)
  for (const maxBytes of [input.targetBytes, REMOTE_MAX_WINDOW_BYTES]) {
    const stdout = await execPosixScript(
      input.io,
      input.on,
      rootRel,
      input.path,
      input.mode,
      input.cursor,
      maxBytes,
    )
    const parsed = parsePosixWindowStdout({
      stdout,
      mode: input.mode,
      cursor: input.cursor,
      expectedFingerprint: input.expectedFingerprint,
      engine: input.engine,
      targetBytes: input.targetBytes,
    })
    if (parsed !== 'retry_wider') return parsed
  }
  if (input.mode === 'after') {
    return skipOversizePosixForward({
      io: input.io,
      on: input.on,
      rootRel,
      engine: input.engine,
      path: input.path,
      cursor: input.cursor,
    })
  }
  return skipOversizePosixBackward({
    io: input.io,
    on: input.on,
    rootRel,
    engine: input.engine,
    path: input.path,
    mode: input.mode,
    cursor: input.cursor,
  })
}

/**
 * Reads a bounded remote byte window via `io.exec` (`python3` primary, POSIX `sh`
 * fallback when `python3` is missing). All paths and offsets pass strictly as argv.
 */
export async function readRemoteByteWindow(input: {
  io: TranscriptIO
  on: string
  engine: TranscriptEngine
  path: string
  mode: 'tail_open' | 'before' | 'after'
  cursor: number
  pageSize: number
  expectedIdentity?: ByteWindowIdentity
  expectedFingerprint?: string
  targetBytes?: number
}): Promise<ByteWindowPage | ByteWindowTailResult> {
  const targetBytes = input.targetBytes ?? BYTE_WINDOW_TARGET_BYTES
  const rootRel = allowedRootRelative(input.engine)
  let pyRes: Awaited<ReturnType<TranscriptIO['exec']>> | null = null
  let pythonMissing = false
  try {
    pyRes = await input.io.exec({
      on: input.on,
      argv: [
        'python3',
        '-c',
        REMOTE_PYTHON_BYTE_WINDOW_SCRIPT,
        rootRel,
        input.path,
        input.mode,
        String(input.cursor),
        String(input.pageSize),
        String(targetBytes),
        String(REMOTE_MAX_SINGLE_LINE_BYTES),
        String(REMOTE_MAX_WINDOW_BYTES),
        input.expectedFingerprint ?? '',
      ],
      timeout: REMOTE_EXEC_TIMEOUT_SEC,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (PYTHON_MISSING_RE.test(msg)) pythonMissing = true
    else throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  }

  if (
    pythonMissing ||
    (pyRes && isPythonUnavailable(pyRes.code, pyRes.stderr))
  ) {
    return readRemotePosixFallback({
      io: input.io,
      on: input.on,
      engine: input.engine,
      path: input.path,
      mode: input.mode,
      cursor: input.cursor,
      expectedFingerprint: input.expectedFingerprint,
      targetBytes,
    })
  }

  if (!pyRes || pyRes.code === 11) {
    throw new Error('ENOENT: Transcript file not found')
  }
  if (pyRes.code !== 0) throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)

  let data: Record<string, unknown>
  try {
    data = JSON.parse(pyRes.stdout) as Record<string, unknown>
  } catch {
    throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  }
  if (data.reset === true) return { kind: 'reset' }
  const fileSize =
    typeof data.fileSize === 'number' ? data.fileSize : input.cursor
  const dev = typeof data.dev === 'string' ? data.dev : ''
  const ino = typeof data.ino === 'string' ? data.ino : ''
  if (
    (input.mode === 'after' || input.mode === 'before') &&
    input.expectedIdentity &&
    (dev !== input.expectedIdentity.dev || ino !== input.expectedIdentity.ino)
  ) {
    return { kind: 'reset' }
  }
  const page: ByteWindowPage = {
    fileSize,
    identity: { dev, ino },
    windowStartByte:
      typeof data.windowStartByte === 'number' ? data.windowStartByte : 0,
    windowEndByte:
      typeof data.windowEndByte === 'number' ? data.windowEndByte : 0,
    fingerprint: typeof data.fingerprint === 'string' ? data.fingerprint : '',
    lines: decodeRemoteLines(data.lines, input.engine, targetBytes),
  }
  if (input.mode === 'after') {
    return page.lines.length === 0 && page.windowEndByte === input.cursor
      ? { kind: 'unchanged', fileSize }
      : { kind: 'append', page }
  }
  return page
}
