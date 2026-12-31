/**
 * Unified remote SSH `ByteWindowSource`: fast `hc file.read` path (`<= 64 MiB`)
 * with remote Agy hydration, upgrading seamlessly to argv-only remote
 * byte-window (`python3` primary, POSIX `sh` fallback in `remote-posix.ts`).
 */

import {
  allowedRootRelative,
  assertUnderAllowedRoot,
  isMissingTranscriptError,
} from '../parsers/normalize.ts'
import type {
  FileSessionBinding,
  IndexedLine,
  TranscriptEngine,
  TranscriptIO,
  TranscriptReadResult,
} from '../parsers/types.ts'
import {
  isPythonUnavailable,
  isPythonUnavailableError,
} from '../remote-probe/exec.ts'
import { PYTHON_OPEN_SAFE_HELPER } from '../remote-probe/scripts.ts'
import {
  compactOversizedLine,
  salvageTruncatedOversizedLine,
} from '../transcript-byte-salvage.ts'
import { splitCompleteLines } from './addressing.ts'
import { readRemotePosixFallback } from './remote-posix.ts'
import {
  adaptiveFirstChunkBytes,
  type ByteWindowIdentity,
  type ByteWindowPage,
  type ByteWindowSource,
  type ByteWindowTailResult,
  createByteWindowAdapter,
  isOver64MbError,
  LARGE_TRANSCRIPT_UNREADABLE_MESSAGE,
  REMOTE_MAX_SINGLE_LINE_BYTES,
  REMOTE_MAX_WINDOW_BYTES,
  type WindowBounds,
  type WindowEarlierPage,
} from './types.ts'

const REMOTE_EXEC_TIMEOUT_SEC = 30
const OPEN_PROBE_LIMIT = 100
const MAX_HYDRATE_PER_READ = 50
const MAX_EARLIER_ROUNDS = 4
const OFFSET_OOR_RE = /offset\s+\d+:\s+the file has\s+(\d+)\s+lines/i

const REMOTE_PYTHON_SCRIPT = `
import base64, json, os, stat, sys
${PYTHON_OPEN_SAFE_HELPER}
root_rel, raw_path, mode = sys.argv[1], sys.argv[2], sys.argv[3]
cursor_arg = int(sys.argv[4])
page_size = max(1, int(sys.argv[5]))
target_bytes = max(1024, int(sys.argv[6]))
max_line_bytes = max(65536, int(sys.argv[7]))
max_json_bytes = max(131072, int(sys.argv[8]))
fp_hex = sys.argv[9] if len(sys.argv) > 9 else ""
CHUNK, FP_BYTES, HEAD_BYTES, TAIL_BYTES = 262144, 4096, 65536, 4096
fd, fst, err = open_safe_transcript(root_rel, raw_path)
if err: sys.exit(err)
try:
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
    item = {"byteStart": s, "byteEnd": e, "text": raw.decode("utf-8", "replace")}
    enc_len = len(json.dumps(item, separators=(",", ":")).encode("utf-8"))
    return encode_oversized(s, e) if enc_len > max_json_bytes - 512 else (item, enc_len)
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

function parseOor(error: unknown): number | null {
  const m = OFFSET_OOR_RE.exec(
    error instanceof Error ? error.message : String(error),
  )
  const n = m?.[1] ? Number.parseInt(m[1], 10) : -1
  return Number.isSafeInteger(n) && n >= 0 ? n : null
}

function decodePythonLines(
  rawLines: unknown,
  engine: TranscriptEngine,
  targetBytes: number,
): IndexedLine[] {
  if (!Array.isArray(rawLines)) return []
  const out: IndexedLine[] = []
  for (const item of rawLines) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const s =
      typeof r.byteStart === 'number' && Number.isSafeInteger(r.byteStart)
        ? r.byteStart
        : -1
    if (s < 0) continue
    const text =
      r.oversized === true
        ? typeof r.head === 'string' && typeof r.tail === 'string'
          ? salvageTruncatedOversizedLine(
              Buffer.from(r.head, 'base64'),
              Buffer.from(r.tail, 'base64'),
              engine,
            )
          : ''
        : typeof r.text === 'string' && r.text
          ? Buffer.byteLength(r.text, 'utf8') > targetBytes
            ? compactOversizedLine(r.text, engine)
            : r.text
          : ''
    if (text) out.push({ lineNumber: s + 1, text })
  }
  return out
}

/** Reads a bounded remote byte window via `io.exec` (`python3` primary, POSIX `sh` fallback). */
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
  const targetBytes =
    input.targetBytes ?? adaptiveFirstChunkBytes(input.pageSize)
  let pyRes: Awaited<ReturnType<TranscriptIO['exec']>> | null = null
  let pyMissing = false
  try {
    pyRes = await input.io.exec({
      on: input.on,
      argv: [
        'python3',
        '-c',
        REMOTE_PYTHON_SCRIPT,
        allowedRootRelative(input.engine),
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
    if (isPythonUnavailableError(err)) pyMissing = true
    else throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  }

  if (pyMissing || (pyRes && isPythonUnavailable(pyRes.code, pyRes.stderr))) {
    return readRemotePosixFallback({ ...input, targetBytes })
  }
  if (!pyRes || pyRes.code === 11)
    throw new Error('ENOENT: Transcript file not found')
  if (pyRes.truncated === true || pyRes.code !== 0)
    throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)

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
    input.mode !== 'tail_open' &&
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
    lines: decodePythonLines(data.lines, input.engine, targetBytes),
  }
  return input.mode === 'after'
    ? !page.lines.length && page.windowEndByte === input.cursor
      ? { kind: 'unchanged', fileSize }
      : { kind: 'append', page }
    : page
}

type ReadOutcome =
  | { kind: 'ok'; res: TranscriptReadResult }
  | { kind: 'cancelled' }
  | { kind: 'over64' }
  | { kind: 'missing' }
  | { kind: 'oor'; lines: number }

export function createRemoteByteWindowSource(input: {
  binding: FileSessionBinding
  on: string
  io: TranscriptIO
  pageSize: number
  targetBytes?: number
}): ByteWindowSource {
  const { binding, on, io, pageSize, targetBytes } = input
  let byteMode = false
  let firstLine = 1
  let totalLines = 0
  let nextOffset = 1

  const assertPath = () =>
    assertUnderAllowedRoot(binding.engine, binding.path, io.homeDir, {
      verifyLocal: false,
    })
  const lineBounds = (): WindowBounds => ({
    firstLine,
    totalLines,
    nextOffset,
    hasEarlier: firstLine > 1 && totalLines > 0,
  })
  const readSafe = async (
    offset: number,
    limit: number,
    isCancelled?: () => boolean,
  ): Promise<ReadOutcome> => {
    try {
      const res = await io.readLines({ on, path: binding.path, offset, limit })
      return isCancelled?.() ? { kind: 'cancelled' } : { kind: 'ok', res }
    } catch (err) {
      if (isCancelled?.()) return { kind: 'cancelled' }
      if (isOver64MbError(err)) return { kind: 'over64' }
      if (isMissingTranscriptError(err)) return { kind: 'missing' }
      const n = parseOor(err)
      if (n !== null) return { kind: 'oor', lines: n }
      throw err
    }
  }
  const callByte = async (
    mode: 'tail_open' | 'before' | 'after',
    cursor: number,
    expectedIdentity?: ByteWindowIdentity,
    expectedFingerprint?: string,
  ): Promise<ByteWindowPage | ByteWindowTailResult | 'missing'> => {
    try {
      return await readRemoteByteWindow({
        io,
        on,
        engine: binding.engine,
        path: binding.path,
        mode,
        cursor,
        pageSize,
        targetBytes,
        expectedIdentity,
        expectedFingerprint,
      })
    } catch (err) {
      if (isMissingTranscriptError(err)) return 'missing'
      throw err
    }
  }

  const byteSource = createByteWindowAdapter({
    open: async () => {
      const r = await callByte('tail_open', 0)
      return r === 'missing' || 'kind' in r ? 'missing' : r
    },
    tail: async (cur, id, fp) => {
      const r = await callByte('after', cur, id, fp)
      return r === 'missing' ? 'missing' : 'kind' in r ? r : { kind: 'reset' }
    },
    before: async (cur, id) => {
      const r = await readRemoteByteWindow({
        io,
        on,
        engine: binding.engine,
        path: binding.path,
        mode: 'before',
        cursor: cur,
        pageSize,
        targetBytes,
        ...(id ? { expectedIdentity: id } : {}),
      })
      if (!('kind' in r)) return r
      return r.kind === 'reset'
        ? 'shrunk'
        : {
            fileSize: cur,
            identity: id ?? { dev: '', ino: '' },
            windowStartByte: 0,
            windowEndByte: cur,
            fingerprint: '',
            lines: [],
          }
    },
  })

  const reset = () => {
    byteMode = false
    firstLine = nextOffset = 1
    totalLines = 0
    byteSource.reset()
  }

  return {
    getIdMode: () => (byteMode ? 'byte' : 'line'),

    async open(isCancelled) {
      assertPath()
      reset()
      const first = await readSafe(
        1,
        Math.max(1, Math.min(Math.floor(pageSize / 2), OPEN_PROBE_LIMIT)),
        isCancelled,
      )
      if (first.kind === 'cancelled') return { kind: 'cancelled' }
      if (first.kind === 'over64') {
        byteMode = true
        return byteSource.open(isCancelled)
      }
      if (first.kind === 'missing') return { kind: 'missing', opened: false }
      if (first.kind === 'oor') {
        if (first.lines === 0) return { kind: 'missing', opened: true }
        throw new Error(`offset 1: the file has ${first.lines} lines`)
      }
      const probe = first.res
      if (!probe.lines) return { kind: 'missing', opened: true }

      const start = Math.max(1, probe.lines - pageSize + 1)
      if (start === 1 && probe.last >= probe.lines) {
        const s = splitCompleteLines(probe, 1)
        firstLine = 1
        totalLines = probe.lines
        nextOffset = s.nextOffset
        return { kind: 'loaded', lines: s.lines, bounds: lineBounds() }
      }
      const pSplit = start <= probe.last ? splitCompleteLines(probe, 1) : null
      const reuse = Boolean(
        pSplit?.lines.length &&
          start < pSplit.nextOffset &&
          pSplit.nextOffset <= probe.lines,
      )
      const off = reuse ? pSplit!.nextOffset : start
      const second = await readSafe(
        off,
        reuse ? Math.max(1, start + pageSize - off) : pageSize,
        isCancelled,
      )
      if (second.kind === 'cancelled') return { kind: 'cancelled' }
      if (second.kind === 'over64') {
        byteMode = true
        return byteSource.open(isCancelled)
      }
      if (second.kind === 'oor' && reuse) return { kind: 'reopen' }
      if (second.kind !== 'ok')
        throw new Error(`Failed reading transcript at offset ${off}`)
      if (reuse && (second.res.lines < off || second.res.lines < probe.lines))
        return { kind: 'reopen' }
      const lines = reuse
        ? pSplit!.lines.filter((l) => l.lineNumber >= start)
        : []
      const s = splitCompleteLines(second.res, off)
      lines.push(...s.lines)
      firstLine = start
      totalLines = second.res.lines
      nextOffset = s.nextOffset
      return { kind: 'loaded', lines, bounds: lineBounds() }
    },

    async tail(getExpectedOverlap, isCancelled) {
      assertPath()
      if (byteMode) return byteSource.tail(getExpectedOverlap, isCancelled)
      const readOff = Math.max(1, nextOffset - 1)
      const read = await readSafe(
        readOff,
        pageSize + (readOff < nextOffset ? 1 : 0),
        isCancelled,
      )
      if (read.kind === 'cancelled') return { kind: 'cancelled' }
      if (read.kind === 'over64') return { kind: 'reset' }
      if (read.kind === 'missing') return { kind: 'empty', opened: false }
      if (read.kind === 'oor')
        return read.lines === 0 ? { kind: 'empty' } : { kind: 'reset' }

      let res = read.res
      if (!res.lines) return { kind: 'empty' }
      if (res.lines < readOff) return { kind: 'reset' }

      const exp = readOff < nextOffset ? getExpectedOverlap(readOff) : undefined
      if (
        readOff < nextOffset &&
        res.last === readOff &&
        res.lines >= nextOffset
      ) {
        if (
          exp !== undefined &&
          !(res.text.endsWith('\n')
            ? res.text.replace(/\r?\n$/, '') === exp
            : exp.startsWith(res.text))
        )
          return { kind: 'reset' }
        res = await io.readLines({
          on,
          path: binding.path,
          offset: nextOffset,
          limit: pageSize,
        })
        if (isCancelled()) return { kind: 'cancelled' }
        const s = splitCompleteLines(res, nextOffset)
        totalLines = res.lines
        nextOffset = s.nextOffset
        return {
          kind: 'append',
          lines: s.lines,
          bounds: lineBounds(),
          forceRebuild: true,
        }
      }

      const s = splitCompleteLines(res, readOff)
      if (exp !== undefined) {
        const f = s.lines[0]
        const bad =
          f?.lineNumber === readOff
            ? f.text !== exp
            : !s.lines.length &&
              res.first === readOff &&
              res.last >= readOff &&
              !res.text.endsWith('\n') &&
              !exp.startsWith(res.text)
        if (bad) return { kind: 'reset' }
      }
      const prevTotal = totalLines
      const prevNext = nextOffset
      totalLines = res.lines
      nextOffset = Math.max(nextOffset, s.nextOffset)
      const delta = s.lines.filter((l) => l.lineNumber >= prevNext)
      return !delta.length &&
        totalLines === prevTotal &&
        nextOffset === prevNext
        ? { kind: 'unchanged', bounds: lineBounds() }
        : { kind: 'append', lines: delta, bounds: lineBounds() }
    },

    async readEarlier(forFirstLine, shouldContinue) {
      assertPath()
      if (byteMode) return byteSource.readEarlier(forFirstLine, shouldContinue)
      const start = Math.max(1, forFirstLine - pageSize)
      const end = forFirstLine - 1
      let cur = start
      let obs = totalLines
      const lines: IndexedLine[] = []
      const stopped = () => Boolean(shouldContinue && !shouldContinue())
      for (let r = 0; r < MAX_EARLIER_ROUNDS && cur <= end; r++) {
        if (stopped()) return { kind: 'cancelled' }
        const read = await readSafe(cur, end - cur + 1, stopped)
        if (read.kind === 'cancelled') return { kind: 'cancelled' }
        if (read.kind === 'over64') return { kind: 'shrunk' }
        if (read.kind !== 'ok')
          throw new Error(`Failed reading earlier lines at offset ${cur}`)
        if (read.res.lines < end || read.res.lines < totalLines)
          return { kind: 'shrunk' }
        obs = Math.max(obs, read.res.lines)
        if (read.res.last < read.res.first) break
        for (const l of splitCompleteLines(read.res, cur).lines)
          if (l.lineNumber <= end) lines.push(l)
        if (read.res.last + 1 <= cur) break
        cur = read.res.last + 1
      }
      return {
        kind: 'page',
        page: {
          forFirstLine,
          nextFirstLine: start,
          totalLines: obs,
          lines,
          complete: cur > end,
        },
      }
    },

    applyEarlier(page: WindowEarlierPage): WindowBounds {
      if (byteMode) return byteSource.applyEarlier(page)
      totalLines = Math.max(totalLines, page.totalLines)
      if (page.complete) firstLine = page.nextFirstLine
      return lineBounds()
    },

    async hydrateAgy({ truncatedContentLines, buffer }) {
      if (byteMode || binding.engine !== 'agy' || !binding.fullPath)
        return { changed: false, hasPending: false }
      assertUnderAllowedRoot('agy', binding.fullPath, io.homeDir, {
        verifyLocal: false,
      })
      let changed = false
      await Promise.all(
        truncatedContentLines
          .filter((n) => !buffer.hydrated.has(n))
          .slice(0, MAX_HYDRATE_PER_READ)
          .map(async (n) => {
            const r = await io
              .readLines({ on, path: binding.fullPath!, offset: n, limit: 1 })
              .catch(() => null)
            const full =
              r && r.last >= n && r.text ? r.text.replace(/\r?\n$/, '') : ''
            if (full) {
              buffer.hydrated.add(n)
              if (buffer.storeHydrated(n, full)) changed = true
            }
          }),
      )
      return {
        changed,
        hasPending: truncatedContentLines.some((n) => !buffer.hydrated.has(n)),
      }
    },

    reset,
  }
}
