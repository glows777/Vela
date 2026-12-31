/**
 * Unified remote SSH `ByteWindowSource`: fast `hc file.read` (`<= 64 MiB`) with
 * remote Agy hydration, upgrading seamlessly to content-hashed remote Python
 * byte-window (`runRemoteOp`, argv transport) with POSIX `sh` fallback.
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
  defineRemotePythonOp,
  RemoteOpError,
  runRemoteOp,
} from '../remote-probe/runner.ts'
import { REMOTE_BYTE_WINDOW_PYTHON_BODY } from '../remote-probe/scripts.ts'
import {
  compactOversizedLine,
  decodeWindowLineText,
  salvageTruncatedOversizedLine,
} from '../transcript-byte-salvage.ts'
import { splitCompleteLines } from './addressing.ts'
import {
  adaptiveFirstChunkBytes,
  type ByteWindowIdentity,
  type ByteWindowPage,
  type ByteWindowSource,
  type ByteWindowTailResult,
  createByteWindowAdapter,
  isOver64MbError,
  LARGE_TRANSCRIPT_UNREADABLE_MESSAGE,
  OVERSIZE_HEAD_BYTES,
  OVERSIZE_TAIL_BYTES,
  REMOTE_MAX_SINGLE_LINE_BYTES,
  REMOTE_MAX_WINDOW_BYTES,
  TAIL_FINGERPRINT_BYTES,
  type WindowBounds,
  type WindowEarlierPage,
} from './types.ts'

const [EXEC_TO, PROBE_LIM, MAX_HYD, MAX_EARL] = [30, 100, 50, 4]
const [MIN_WIN, MAX_SKIP] = [512 * 1024, 64 * 1024 * 1024]
const OOR_RE = /offset\s+\d+:\s+the file has\s+(\d+)\s+lines/i
const EMPTY_PAGE = (c: number, id?: ByteWindowIdentity): ByteWindowPage => ({
  fileSize: c,
  identity: id ?? { dev: '', ino: '' },
  windowStartByte: 0,
  windowEndByte: c,
  fingerprint: '',
  lines: [],
})

const BYTE_WINDOW_OP = defineRemotePythonOp<
  Record<string, unknown>,
  Record<string, unknown>
>({
  name: 'byte_window',
  imports: 'import base64,json,os,stat',
  libs: ['open_safe'],
  body: REMOTE_BYTE_WINDOW_PYTHON_BODY,
})

const POSIX_SH = `
root_rel="$1"; raw_path="$2"; mode="$3"; cursor="$4"; max_bytes="$5"
case "$root_rel" in ""|*\\\\*|..|*/..|../*|*/../*) exit 10 ;; esac
case "$raw_path" in ""|*\\\\*|..|*/..|../*|*/../*) exit 10 ;; esac
raw_root="$HOME/$root_rel"
case "$raw_path" in /*) case "$raw_path" in "$raw_root"/*) rel="\${raw_path#"$raw_root"/}" ;; *) exit 10 ;; esac ;; *) case "$raw_path" in "$root_rel"/*) rel="\${raw_path#"$root_rel"/}" ;; *) exit 10 ;; esac ;; esac
[ -L "$raw_root" ] && exit 10; set -f; cur="$HOME"; IFS='/'
for seg in $root_rel $rel; do [ -z "$seg" ] && continue; cur="$cur/$seg"; [ -L "$cur" ] && exit 10; done
unset IFS; [ -e "$cur" ] || { set +f; exit 11; }; [ -f "$cur" ] || { set +f; exit 10; }
set -- $(ls -ld -- "$cur" 2>/dev/null); set +f; [ "$2" = "1" ] || exit 10
size=$(wc -c < "$cur" | tr -d ' \\t\\r\\n')
b64() { [ "$2" -gt 0 ] && tail -c "+$(($1 + 1))" "$cur" | head -c "$2" | base64 | tr -d '\\n'; }
if [ "$mode" = "raw_slice" ]; then s="$cursor"; e=$((s + max_bytes)); [ "$e" -gt "$size" ] && e="$size"; [ "$s" -gt "$size" ] && s="$size"; printf 'VELA_BYTE_WIN:%s:%s:%s:\\n' "$size" "$s" "$e"; b64 "$s" $((e - s)); exit 0; fi
if [ "$mode" = "after" ]; then [ "$size" -lt "$cursor" ] && { printf 'VELA_BYTE_RESET\\n'; exit 0; }; fp_s=$((cursor > 4096 ? cursor - 4096 : 0)); fp_b64=$(b64 "$fp_s" $((cursor - fp_s))); s="$cursor"; e=$((s + max_bytes)); [ "$e" -gt "$size" ] && e="$size"; printf 'VELA_BYTE_WIN:%s:%s:%s:%s\\n' "$size" "$s" "$e" "$fp_b64"; b64 "$s" $((e - s)); exit 0; fi
[ "$mode" = "before" ] && [ "$size" -lt "$cursor" ] && { printf 'VELA_BYTE_RESET\\n'; exit 0; }
e=$([ "$mode" = "tail_open" ] && echo "$size" || echo "$cursor"); s=$((e > max_bytes ? e - max_bytes : 0))
printf 'VELA_BYTE_WIN:%s:%s:%s:\\n' "$size" "$s" "$e"; b64 "$s" $((e - s))
`.trim()

class TruncatedExecError extends Error {}
const mkPage = (
  fileSize: number,
  windowStartByte: number,
  windowEndByte: number,
  fingerprint: string,
  lines: IndexedLine[],
): ByteWindowPage => ({
  fileSize,
  identity: { dev: 'posix', ino: 'posix' },
  windowStartByte,
  windowEndByte,
  fingerprint,
  lines,
})

function parseHdr(out: string) {
  const nl = out.indexOf('\n')
  const m = /^VELA_BYTE_WIN:(\d+):(\d+):(\d+):([A-Za-z0-9+/=]*)$/.exec(
    (nl >= 0 ? out.slice(0, nl) : out).trim(),
  )
  const [fileSize, s, e] = m
    ? [Number(m[1]), Number(m[2]), Number(m[3])]
    : [-1, 0, -1]
  if (!m || e < s) return null
  const body = nl >= 0 ? out.slice(nl + 1).trim() : ''
  const buf = body ? Buffer.from(body, 'base64') : Buffer.alloc(0)
  return buf.length === e - s
    ? { fileSize, s, e, fpB64: m[4] ?? '', buf }
    : null
}

function splitBufLines(
  buf: Buffer,
  base: number,
  off: number,
  eng: TranscriptEngine,
  cap: number,
) {
  const out: Array<{ line: IndexedLine; s: number; e: number }> = []
  for (let p = off; p < buf.length; ) {
    const nl = buf.indexOf(0x0a, p)
    if (nl < 0) break
    const text = decodeWindowLineText(buf.subarray(p, nl), eng, cap)
    if (text)
      out.push({ line: { lineNumber: base + p + 1, text }, s: p, e: nl + 1 })
    p = nl + 1
  }
  return out
}

function parsePosixWin(
  out: string,
  mode: 'tail_open' | 'before' | 'after',
  cur: number,
  ps: number,
  eng: TranscriptEngine,
  cap: number,
  expFp?: string,
): ByteWindowTailResult | ByteWindowPage | 'retry' {
  if (out.startsWith('VELA_BYTE_RESET')) return { kind: 'reset' }
  const h = parseHdr(out)
  if (!h) throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  const { fileSize, s, e, fpB64, buf } = h
  const lim = Math.max(1, ps)
  if (mode === 'after') {
    const fp = fpB64 ? Buffer.from(fpB64, 'base64').toString('hex') : ''
    if (expFp && cur > 0 && fp !== expFp) return { kind: 'reset' }
    if (fileSize === cur) return { kind: 'unchanged', fileSize }
    const lastNl = buf.lastIndexOf(0x0a)
    if (lastNl < 0)
      return buf.length && e < fileSize
        ? 'retry'
        : { kind: 'unchanged', fileSize }
    const ents = splitBufLines(buf, s, 0, eng, cap)
    const kept = ents.slice(0, lim)
    const kEnd = ents.length > lim ? kept.at(-1)!.e : lastNl + 1
    const fpBuf =
      kEnd >= TAIL_FINGERPRINT_BYTES
        ? buf.subarray(kEnd - TAIL_FINGERPRINT_BYTES, kEnd)
        : Buffer.concat([
            Buffer.from(fpB64, 'base64'),
            buf.subarray(0, kEnd),
          ]).subarray(-TAIL_FINGERPRINT_BYTES)
    return {
      kind: 'append',
      page: mkPage(
        fileSize,
        s,
        s + kEnd,
        fpBuf.toString('hex'),
        kept.map((x) => x.line),
      ),
    }
  }
  let end = e
  if (mode === 'tail_open') {
    const lastNl = buf.lastIndexOf(0x0a)
    if (lastNl < 0) return s > 0 ? 'retry' : mkPage(fileSize, 0, 0, '', [])
    end = s + lastNl + 1
  }
  const usable = buf.subarray(0, Math.max(0, end - s))
  let firstOff = 0
  if (s > 0) {
    const nl = usable.indexOf(0x0a)
    if (nl < 0 || nl + 1 >= usable.length) return 'retry'
    firstOff = nl + 1
  }
  const ents = splitBufLines(usable, s, firstOff, eng, cap)
  const kept = ents.length > lim ? ents.slice(-lim) : ents
  return mkPage(
    fileSize,
    ents.length > lim ? s + kept[0]!.s : s + firstOff,
    end,
    usable.subarray(-TAIL_FINGERPRINT_BYTES).toString('hex'),
    kept.map((x) => x.line),
  )
}

async function readPosixFallback(input: {
  io: TranscriptIO
  on: string
  engine: TranscriptEngine
  path: string
  mode: 'tail_open' | 'before' | 'after'
  cursor: number
  pageSize: number
  expectedFingerprint?: string
  targetBytes: number
}): Promise<ByteWindowPage | ByteWindowTailResult> {
  const { io, on, engine, path, mode, cursor, targetBytes } = input
  const rootRel = allowedRootRelative(engine)
  const fail = () => new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  const runSh = async (op: string, cur: number, maxB: number) => {
    const argv = [
      'sh',
      '-c',
      POSIX_SH,
      'vela-byte-win',
      rootRel,
      path,
      op,
      String(cur),
      String(maxB),
    ]
    const r = await io.exec({ on, argv, timeout: EXEC_TO })
    if (r.code === 11) throw new Error('ENOENT: Transcript file not found')
    if (r.truncated === true) throw new TruncatedExecError()
    if (r.code !== 0) throw fail()
    return r.stdout
  }
  const slice = async (s: number, len: number) => {
    const c = parseHdr(await runSh('raw_slice', s, len))
    if (!c) throw fail()
    return c
  }
  const withFp = async (res: ByteWindowPage | ByteWindowTailResult) => {
    if (mode === 'before') return res
    const p = 'kind' in res ? (res.kind === 'append' ? res.page : null) : res
    const need = p ? Math.min(TAIL_FINGERPRINT_BYTES, p.windowEndByte) : 0
    if (!p || !need || p.fingerprint.length === need * 2) return res
    const next = {
      ...p,
      fingerprint: (await slice(p.windowEndByte - need, need)).buf.toString(
        'hex',
      ),
    }
    return 'kind' in res ? ({ kind: 'append', page: next } as const) : next
  }

  let [maxB, capped, widened] = [targetBytes, false, false]
  for (;;) {
    let out: string
    try {
      out = await runSh(mode, cursor, maxB)
    } catch (err) {
      if (!(err instanceof TruncatedExecError)) throw err
      capped = true
      if (maxB <= MIN_WIN) throw fail()
      maxB = Math.max(MIN_WIN, Math.floor(maxB / 2))
      continue
    }
    const parsed = parsePosixWin(
      out,
      mode,
      cursor,
      input.pageSize,
      engine,
      targetBytes,
      input.expectedFingerprint,
    )
    if (parsed !== 'retry') return withFp(parsed)
    if (!capped && !widened && maxB < REMOTE_MAX_WINDOW_BYTES) {
      widened = true
      maxB = REMOTE_MAX_WINDOW_BYTES
      continue
    }
    break
  }

  const step = Math.max(
    1,
    capped
      ? Math.min(REMOTE_MAX_SINGLE_LINE_BYTES, maxB)
      : REMOTE_MAX_SINGLE_LINE_BYTES,
  )
  const maxSteps = Math.ceil(MAX_SKIP / step)
  const acc: Buffer[] = []
  let [accLen, okAcc] = [0, true]
  const pushAcc = (b: Buffer) => {
    if (okAcc && accLen + b.length <= REMOTE_MAX_SINGLE_LINE_BYTES) {
      acc.push(b)
      accLen += b.length
    } else {
      okAcc = false
      acc.length = 0
    }
  }
  const oneLine = (
    sz: number,
    s: number,
    e: number,
    tail: Buffer,
    exact: Buffer | null,
    head: Buffer,
  ) => {
    const text = exact
      ? decodeWindowLineText(exact, engine, Math.min(targetBytes, step))
      : salvageTruncatedOversizedLine(head, tail, engine)
    const fp = tail.length
      ? Buffer.concat([tail, Buffer.from('\n')])
          .subarray(-TAIL_FINGERPRINT_BYTES)
          .toString('hex')
      : ''
    return mkPage(sz, s, e, fp, text ? [{ lineNumber: s + 1, text }] : [])
  }

  if (mode === 'after') {
    let [pos, head] = [cursor, Buffer.alloc(0)]
    for (let i = 0; i < maxSteps; i++) {
      const c = await slice(pos, step)
      if (!i) head = c.buf.subarray(0, OVERSIZE_HEAD_BYTES)
      const nl = c.buf.indexOf(0x0a)
      if (nl >= 0) {
        const end = pos + nl + 1
        const tLen = Math.min(end - 1, OVERSIZE_TAIL_BYTES)
        const tail =
          nl < OVERSIZE_TAIL_BYTES && tLen > 0
            ? (await slice(end - 1 - tLen, tLen)).buf
            : c.buf.subarray(Math.max(0, nl - OVERSIZE_TAIL_BYTES), nl)
        const exact =
          end - 1 - cursor <= REMOTE_MAX_SINGLE_LINE_BYTES && (!i || okAcc)
            ? i
              ? Buffer.concat([...acc, c.buf.subarray(0, nl)])
              : c.buf.subarray(0, nl)
            : null
        return withFp({
          kind: 'append',
          page: oneLine(c.fileSize, cursor, end, tail, exact, head),
        })
      }
      if (c.e >= c.fileSize) return { kind: 'unchanged', fileSize: c.fileSize }
      pushAcc(c.buf)
      pos = c.e
    }
    throw fail()
  }

  let [sz, winEnd] = [cursor, cursor]
  const findLastNl = async (from: number) => {
    let end = from
    for (let i = 0; i < maxSteps && end > 0; i++) {
      const s = Math.max(0, end - step)
      const nl = (await slice(s, end - s)).buf.lastIndexOf(0x0a)
      if (nl >= 0) return s + nl
      end = s
    }
    if (end > 0) throw fail()
    return -1
  }
  if (mode === 'tail_open') {
    sz = (await slice(0, 0)).fileSize
    const nlPos = await findLastNl(sz)
    if (nlPos < 0) return mkPage(sz, 0, 0, '', [])
    winEnd = nlPos + 1
  }

  const bodyEnd = Math.max(0, winEnd - 1)
  let [end, lineStart, found] = [bodyEnd, 0, bodyEnd === 0]
  let [tail, head] = [Buffer.alloc(0), Buffer.alloc(0)]
  let exact: Buffer | null = null
  for (let i = 0; i < maxSteps && end > 0; i++) {
    const s = Math.max(0, end - step)
    const c = await slice(s, end - s)
    sz = c.fileSize
    if (!i) tail = c.buf.subarray(-OVERSIZE_TAIL_BYTES)
    const nl = c.buf.lastIndexOf(0x0a)
    if (nl < 0 && s > 0) {
      pushAcc(c.buf)
      end = s
      continue
    }
    lineStart = nl >= 0 ? s + nl + 1 : 0
    const hs = nl >= 0 ? nl + 1 : 0
    if (bodyEnd - lineStart <= REMOTE_MAX_SINGLE_LINE_BYTES && (!i || okAcc)) {
      exact = i
        ? Buffer.concat([c.buf.subarray(hs), ...acc.reverse()])
        : c.buf.subarray(hs)
    } else {
      head = c.buf.subarray(hs, hs + OVERSIZE_HEAD_BYTES)
      const remHead = Math.min(OVERSIZE_HEAD_BYTES, bodyEnd - lineStart)
      if (
        head.length < OVERSIZE_HEAD_BYTES &&
        lineStart + head.length < bodyEnd
      )
        head = (await slice(lineStart, remHead)).buf
    }
    found = true
    break
  }
  if (!found) throw fail()
  return withFp(oneLine(sz, lineStart, winEnd, tail, exact, head))
}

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
  const tb = input.targetBytes ?? adaptiveFirstChunkBytes(input.pageSize)
  let d: Record<string, unknown>
  try {
    d = await runRemoteOp({
      op: BYTE_WINDOW_OP,
      machine: input.on,
      req: {
        rootRel: allowedRootRelative(input.engine),
        path: input.path,
        mode: input.mode,
        cursor: input.cursor,
        pageSize: input.pageSize,
        targetBytes: tb,
        maxLineBytes: REMOTE_MAX_SINGLE_LINE_BYTES,
        maxJsonBytes: REMOTE_MAX_WINDOW_BYTES,
        fpHex: input.expectedFingerprint ?? '',
      },
      exec: ({ on, argv, timeout }) => input.io.exec({ on, argv, timeout }),
      cacheKey: input.io,
      transport: 'argv',
      timeoutSec: EXEC_TO,
    })
  } catch (err) {
    if (err instanceof RemoteOpError && err.kind === 'python_unavailable')
      return readPosixFallback({ ...input, targetBytes: tb })
    if (err instanceof RemoteOpError && err.exitCode === 11)
      throw new Error('ENOENT: Transcript file not found')
    throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  }
  if (d.enoent === true) throw new Error('ENOENT: Transcript file not found')
  if (typeof d.err === 'number')
    throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  if (d.reset === true) return { kind: 'reset' }
  const fileSize = typeof d.fileSize === 'number' ? d.fileSize : input.cursor
  const [dev, ino] = [
    typeof d.dev === 'string' ? d.dev : '',
    typeof d.ino === 'string' ? d.ino : '',
  ]
  if (
    input.mode !== 'tail_open' &&
    input.expectedIdentity &&
    (dev !== input.expectedIdentity.dev || ino !== input.expectedIdentity.ino)
  )
    return { kind: 'reset' }
  const decodeLine = (item: unknown): IndexedLine[] => {
    if (!item || typeof item !== 'object') return []
    const r = item as Record<string, unknown>
    const bs = r.byteStart
    if (typeof bs !== 'number' || !Number.isSafeInteger(bs) || bs < 0) return []
    const text =
      r.oversized === true
        ? typeof r.head === 'string' && typeof r.tail === 'string'
          ? salvageTruncatedOversizedLine(
              Buffer.from(r.head, 'base64'),
              Buffer.from(r.tail, 'base64'),
              input.engine,
            )
          : ''
        : typeof r.text === 'string' && r.text
          ? Buffer.byteLength(r.text, 'utf8') > tb
            ? compactOversizedLine(r.text, input.engine)
            : r.text
          : ''
    return text ? [{ lineNumber: bs + 1, text }] : []
  }
  const lines = (Array.isArray(d.lines) ? d.lines : []).flatMap(decodeLine)
  const page: ByteWindowPage = {
    fileSize,
    identity: { dev, ino },
    windowStartByte:
      typeof d.windowStartByte === 'number' ? d.windowStartByte : 0,
    windowEndByte: typeof d.windowEndByte === 'number' ? d.windowEndByte : 0,
    fingerprint: typeof d.fingerprint === 'string' ? d.fingerprint : '',
    lines,
  }
  return input.mode === 'after'
    ? !lines.length && page.windowEndByte === input.cursor
      ? { kind: 'unchanged', fileSize }
      : { kind: 'append', page }
    : page
}

type ReadRes =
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
  const { binding, on, io, pageSize } = input
  let [byteMode, firstLine, totalLines, nextOffset] = [false, 1, 0, 1]
  const assertPath = () =>
    assertUnderAllowedRoot(binding.engine, binding.path, io.homeDir, {
      verifyLocal: false,
    })
  const bounds = (): WindowBounds => ({
    firstLine,
    totalLines,
    nextOffset,
    hasEarlier: firstLine > 1 && totalLines > 0,
  })
  const readSafe = async (
    offset: number,
    limit: number,
    cancelled?: () => boolean,
  ): Promise<ReadRes> => {
    try {
      const res = await io.readLines({ on, path: binding.path, offset, limit })
      return cancelled?.() ? { kind: 'cancelled' } : { kind: 'ok', res }
    } catch (err) {
      if (cancelled?.()) return { kind: 'cancelled' }
      if (isOver64MbError(err)) return { kind: 'over64' }
      if (isMissingTranscriptError(err)) return { kind: 'missing' }
      const m = OOR_RE.exec(err instanceof Error ? err.message : String(err))
      const n = m?.[1] ? Number(m[1]) : -1
      if (Number.isSafeInteger(n) && n >= 0) return { kind: 'oor', lines: n }
      throw err
    }
  }
  const runWin = (
    mode: 'tail_open' | 'before' | 'after',
    cursor: number,
    expectedIdentity?: ByteWindowIdentity,
    expectedFingerprint?: string,
  ) =>
    readRemoteByteWindow({
      ...input,
      engine: binding.engine,
      path: binding.path,
      mode,
      cursor,
      expectedIdentity,
      expectedFingerprint,
    })
  const onMissing = (e: unknown) => {
    if (isMissingTranscriptError(e)) return 'missing' as const
    throw e
  }
  const byteSrc = createByteWindowAdapter({
    open: () =>
      runWin('tail_open', 0).then(
        (r) => ('kind' in r ? 'missing' : r),
        onMissing,
      ),
    tail: (c, id, fp) =>
      runWin('after', c, id ?? undefined, fp).then(
        (r) => ('kind' in r ? r : { kind: 'reset' }),
        onMissing,
      ),
    before: async (c, id) => {
      const r = await runWin('before', c, id ?? undefined)
      return !('kind' in r)
        ? r
        : r.kind === 'reset'
          ? 'shrunk'
          : EMPTY_PAGE(c, id ?? undefined)
    },
  })
  const reset = () => {
    byteMode = false
    firstLine = nextOffset = 1
    totalLines = 0
    byteSrc.reset()
  }

  return {
    getIdMode: () => (byteMode ? 'byte' : 'line'),
    async open(isCancelled) {
      assertPath()
      reset()
      const r1 = await readSafe(
        1,
        Math.max(1, Math.min(Math.floor(pageSize / 2), PROBE_LIM)),
        isCancelled,
      )
      if (r1.kind === 'cancelled') return { kind: 'cancelled' }
      if (r1.kind === 'over64') {
        byteMode = true
        return byteSrc.open(isCancelled)
      }
      if (r1.kind === 'missing') return { kind: 'missing', opened: false }
      if (r1.kind === 'oor') {
        if (r1.lines === 0) return { kind: 'missing', opened: true }
        throw new Error(`offset 1: the file has ${r1.lines} lines`)
      }
      const p = r1.res
      if (!p.lines) return { kind: 'missing', opened: true }
      const start = Math.max(1, p.lines - pageSize + 1)
      if (start === 1 && p.last >= p.lines) {
        const s = splitCompleteLines(p, 1)
        ;[firstLine, totalLines, nextOffset] = [1, p.lines, s.nextOffset]
        return { kind: 'loaded', lines: s.lines, bounds: bounds() }
      }
      const ps = start <= p.last ? splitCompleteLines(p, 1) : null
      const reuse = Boolean(
        ps?.lines.length && start < ps.nextOffset && ps.nextOffset <= p.lines,
      )
      const off = reuse ? ps!.nextOffset : start
      const r2 = await readSafe(
        off,
        reuse ? Math.max(1, start + pageSize - off) : pageSize,
        isCancelled,
      )
      if (r2.kind === 'cancelled') return { kind: 'cancelled' }
      if (r2.kind === 'over64') {
        byteMode = true
        return byteSrc.open(isCancelled)
      }
      if (r2.kind === 'oor' && reuse) return { kind: 'reopen' }
      if (r2.kind !== 'ok')
        throw new Error(`Failed reading transcript at offset ${off}`)
      if (reuse && (r2.res.lines < off || r2.res.lines < p.lines))
        return { kind: 'reopen' }
      const s = splitCompleteLines(r2.res, off)
      ;[firstLine, totalLines, nextOffset] = [start, r2.res.lines, s.nextOffset]
      const lines = reuse
        ? [...ps!.lines.filter((l) => l.lineNumber >= start), ...s.lines]
        : s.lines
      return { kind: 'loaded', lines, bounds: bounds() }
    },
    async tail(getExp, isCancelled) {
      assertPath()
      if (byteMode) return byteSrc.tail(getExp, isCancelled)
      const off = Math.max(1, nextOffset - 1)
      const rd = await readSafe(
        off,
        pageSize + (off < nextOffset ? 1 : 0),
        isCancelled,
      )
      if (rd.kind === 'cancelled') return { kind: 'cancelled' }
      if (rd.kind === 'over64') return { kind: 'reset' }
      if (rd.kind === 'missing') return { kind: 'empty', opened: false }
      if (rd.kind === 'oor')
        return rd.lines === 0 ? { kind: 'empty' } : { kind: 'reset' }
      let res = rd.res
      if (!res.lines) return { kind: 'empty' }
      if (res.lines < off) return { kind: 'reset' }
      const exp = off < nextOffset ? getExp(off) : undefined
      if (off < nextOffset && res.last === off && res.lines >= nextOffset) {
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
        ;[totalLines, nextOffset] = [res.lines, s.nextOffset]
        return {
          kind: 'append',
          lines: s.lines,
          bounds: bounds(),
          forceRebuild: true,
        }
      }
      const s = splitCompleteLines(res, off)
      if (exp !== undefined) {
        const f = s.lines[0]
        const bad =
          f?.lineNumber === off
            ? f.text !== exp
            : !s.lines.length &&
              res.first === off &&
              res.last >= off &&
              !res.text.endsWith('\n') &&
              !exp.startsWith(res.text)
        if (bad) return { kind: 'reset' }
      }
      const [pTot, pNext] = [totalLines, nextOffset]
      ;[totalLines, nextOffset] = [
        res.lines,
        Math.max(nextOffset, s.nextOffset),
      ]
      const delta = s.lines.filter((l) => l.lineNumber >= pNext)
      return !delta.length && totalLines === pTot && nextOffset === pNext
        ? { kind: 'unchanged', bounds: bounds() }
        : { kind: 'append', lines: delta, bounds: bounds() }
    },
    async readEarlier(forFirstLine, shouldContinue) {
      assertPath()
      if (byteMode) return byteSrc.readEarlier(forFirstLine, shouldContinue)
      const [start, end] = [
        Math.max(1, forFirstLine - pageSize),
        forFirstLine - 1,
      ]
      let [cur, obs] = [start, totalLines]
      const lines: IndexedLine[] = []
      const stopped = () => Boolean(shouldContinue && !shouldContinue())
      for (let r = 0; r < MAX_EARL && cur <= end; r++) {
        if (stopped()) return { kind: 'cancelled' }
        const rd = await readSafe(cur, end - cur + 1, stopped)
        if (rd.kind === 'cancelled') return { kind: 'cancelled' }
        if (rd.kind === 'over64') return { kind: 'shrunk' }
        if (rd.kind !== 'ok')
          throw new Error(`Failed reading earlier lines at offset ${cur}`)
        if (rd.res.lines < end || rd.res.lines < totalLines)
          return { kind: 'shrunk' }
        obs = Math.max(obs, rd.res.lines)
        if (rd.res.last < rd.res.first) break
        for (const l of splitCompleteLines(rd.res, cur).lines)
          if (l.lineNumber <= end) lines.push(l)
        if (rd.res.last + 1 <= cur) break
        cur = rd.res.last + 1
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
      if (byteMode) return byteSrc.applyEarlier(page)
      totalLines = Math.max(totalLines, page.totalLines)
      if (page.complete) firstLine = page.nextFirstLine
      return bounds()
    },
    async hydrateAgy({ truncatedContentLines, buffer }) {
      if (byteMode || binding.engine !== 'agy' || !binding.fullPath)
        return { changed: false, hasPending: false }
      const fp = binding.fullPath
      assertUnderAllowedRoot('agy', fp, io.homeDir, { verifyLocal: false })
      let changed = false
      const todo = truncatedContentLines
        .filter((n) => !buffer.hydrated.has(n))
        .slice(0, MAX_HYD)
      await Promise.all(
        todo.map(async (n) => {
          const r = await io
            .readLines({ on, path: fp, offset: n, limit: 1 })
            .catch(() => null)
          const full =
            r && r.last >= n && r.text ? r.text.replace(/\r?\n$/, '') : ''
          if (!full) return
          buffer.hydrated.add(n)
          if (buffer.storeHydrated(n, full)) changed = true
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
