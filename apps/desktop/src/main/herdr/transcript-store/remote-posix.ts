/**
 * POSIX `sh` byte-window fallback transport for remote SSH hosts without
 * `python3` (argv-only, oversize-line salvage, 4 KiB trailing fingerprint).
 */

import { allowedRootRelative } from '../parsers/normalize.ts'
import type {
  IndexedLine,
  TranscriptEngine,
  TranscriptIO,
} from '../parsers/types.ts'
import {
  decodeWindowLineText,
  salvageTruncatedOversizedLine,
} from '../transcript-byte-salvage.ts'
import {
  type ByteWindowIdentity,
  type ByteWindowPage,
  type ByteWindowTailResult,
  LARGE_TRANSCRIPT_UNREADABLE_MESSAGE,
  OVERSIZE_HEAD_BYTES,
  OVERSIZE_TAIL_BYTES,
  REMOTE_MAX_SINGLE_LINE_BYTES,
  REMOTE_MAX_WINDOW_BYTES,
  TAIL_FINGERPRINT_BYTES,
} from './types.ts'

const TIMEOUT_SEC = 30
const MIN_WIN_BYTES = 512 * 1024
const MAX_SKIP_BYTES = 64 * 1024 * 1024
const POSIX_ID: ByteWindowIdentity = { dev: 'posix', ino: 'posix' }

const REMOTE_POSIX_SCRIPT = `
root_rel="$1"; raw_path="$2"; mode="$3"; cursor="$4"; max_bytes="$5"
case "$root_rel" in ""|*\\\\*|..|*/..|../*|*/../*) exit 10 ;; esac
case "$raw_path" in ""|*\\\\*|..|*/..|../*|*/../*) exit 10 ;; esac
raw_root="$HOME/$root_rel"
case "$raw_path" in
  /*) case "$raw_path" in "$raw_root"/*) rel="\${raw_path#"$raw_root"/}" ;; *) exit 10 ;; esac ;;
  *) case "$raw_path" in "$root_rel"/*) rel="\${raw_path#"$root_rel"/}" ;; *) exit 10 ;; esac ;;
esac
[ -L "$raw_root" ] && exit 10
set -f; cur="$HOME"; IFS='/'
for seg in $root_rel; do [ -z "$seg" ] && continue; cur="$cur/$seg"; [ -L "$cur" ] && exit 10; done
for seg in $rel; do [ -z "$seg" ] && continue; cur="$cur/$seg"; [ -L "$cur" ] && exit 10; done
unset IFS
[ -e "$cur" ] || { set +f; exit 11; }
[ -f "$cur" ] || { set +f; exit 10; }
set -- $(ls -ld -- "$cur" 2>/dev/null); set +f
[ "$2" = "1" ] || exit 10
size=$(wc -c < "$cur" | tr -d ' \\t\\r\\n')
b64() { [ "$2" -gt 0 ] && tail -c "+$(($1 + 1))" "$cur" | head -c "$2" | base64 | tr -d '\\n'; }
if [ "$mode" = "raw_slice" ]; then
  s="$cursor"; e=$((s + max_bytes)); [ "$e" -gt "$size" ] && e="$size"; [ "$s" -gt "$size" ] && s="$size"
  printf 'VELA_BYTE_WIN:%s:%s:%s:\\n' "$size" "$s" "$e"; b64 "$s" $((e - s)); exit 0
fi
if [ "$mode" = "after" ]; then
  [ "$size" -lt "$cursor" ] && { printf 'VELA_BYTE_RESET\\n'; exit 0; }
  fp_s=$((cursor > 4096 ? cursor - 4096 : 0))
  fp_b64=$(b64 "$fp_s" $((cursor - fp_s)))
  s="$cursor"; e=$((s + max_bytes)); [ "$e" -gt "$size" ] && e="$size"
  printf 'VELA_BYTE_WIN:%s:%s:%s:%s\\n' "$size" "$s" "$e" "$fp_b64"; b64 "$s" $((e - s)); exit 0
fi
[ "$mode" = "before" ] && [ "$size" -lt "$cursor" ] && { printf 'VELA_BYTE_RESET\\n'; exit 0; }
e=$([ "$mode" = "tail_open" ] && echo "$size" || echo "$cursor")
s=$((e > max_bytes ? e - max_bytes : 0))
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
  identity: POSIX_ID,
  windowStartByte,
  windowEndByte,
  fingerprint,
  lines,
})

const lineFp = (tail: Buffer) =>
  tail.length
    ? Buffer.concat([tail, Buffer.from('\n')])
        .subarray(-TAIL_FINGERPRINT_BYTES)
        .toString('hex')
    : ''

function parseHeader(stdout: string) {
  const nl = stdout.indexOf('\n')
  const m = /^VELA_BYTE_WIN:(\d+):(\d+):(\d+):([A-Za-z0-9+/=]*)$/.exec(
    (nl >= 0 ? stdout.slice(0, nl) : stdout).trim(),
  )
  if (!m) return null
  const fileSize = Number.parseInt(m[1]!, 10)
  const sliceStart = Number.parseInt(m[2]!, 10)
  const sliceEnd = Number.parseInt(m[3]!, 10)
  if (sliceEnd < sliceStart) return null
  const body = nl >= 0 ? stdout.slice(nl + 1).trim() : ''
  const buf = body ? Buffer.from(body, 'base64') : Buffer.alloc(0)
  return buf.length === sliceEnd - sliceStart
    ? { fileSize, sliceStart, sliceEnd, fpB64: m[4] ?? '', buf }
    : null
}

function collectLines(
  buf: Buffer,
  base: number,
  startOff: number,
  engine: TranscriptEngine,
  cap: number,
) {
  const entries: Array<{ line: IndexedLine; s: number; e: number }> = []
  for (let pos = startOff; pos < buf.length; ) {
    const nl = buf.indexOf(0x0a, pos)
    if (nl < 0) break
    const text = decodeWindowLineText(buf.subarray(pos, nl), engine, cap)
    if (text)
      entries.push({
        line: { lineNumber: base + pos + 1, text },
        s: pos,
        e: nl + 1,
      })
    pos = nl + 1
  }
  return { entries, endOff: entries.at(-1)?.e ?? 0 }
}

function parseWindow(
  stdout: string,
  mode: 'tail_open' | 'before' | 'after',
  cursor: number,
  pageSize: number,
  engine: TranscriptEngine,
  cap: number,
  expectedFp?: string,
): ByteWindowTailResult | ByteWindowPage | 'retry' {
  if (stdout.startsWith('VELA_BYTE_RESET')) return { kind: 'reset' }
  const p = parseHeader(stdout)
  if (!p) throw new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
  const { fileSize, sliceStart, sliceEnd, fpB64, buf } = p
  const lim = Math.max(1, pageSize)

  if (mode === 'after') {
    const actualFp = fpB64 ? Buffer.from(fpB64, 'base64').toString('hex') : ''
    if (expectedFp && cursor > 0 && actualFp !== expectedFp)
      return { kind: 'reset' }
    if (fileSize === cursor) return { kind: 'unchanged', fileSize }
    const lastNl = buf.lastIndexOf(0x0a)
    if (lastNl < 0)
      return buf.length && sliceEnd < fileSize
        ? 'retry'
        : { kind: 'unchanged', fileSize }
    const { entries } = collectLines(buf, sliceStart, 0, engine, cap)
    const kept = entries.length > lim ? entries.slice(0, lim) : entries
    const keptEnd = entries.length > lim ? kept.at(-1)!.e : lastNl + 1
    const fpBuf =
      keptEnd >= TAIL_FINGERPRINT_BYTES
        ? buf.subarray(keptEnd - TAIL_FINGERPRINT_BYTES, keptEnd)
        : Buffer.concat([
            Buffer.from(fpB64, 'base64'),
            buf.subarray(0, keptEnd),
          ]).subarray(-TAIL_FINGERPRINT_BYTES)
    return {
      kind: 'append',
      page: mkPage(
        fileSize,
        sliceStart,
        sliceStart + keptEnd,
        fpBuf.toString('hex'),
        kept.map((x) => x.line),
      ),
    }
  }

  let end = sliceEnd
  if (mode === 'tail_open') {
    const lastNl = buf.lastIndexOf(0x0a)
    if (lastNl < 0)
      return sliceStart > 0 ? 'retry' : mkPage(fileSize, 0, 0, '', [])
    end = sliceStart + lastNl + 1
  }
  const usable = buf.subarray(0, Math.max(0, end - sliceStart))
  let firstOff = 0
  if (sliceStart > 0) {
    const nl = usable.indexOf(0x0a)
    if (nl < 0 || nl + 1 >= usable.length) return 'retry'
    firstOff = nl + 1
  }
  const { entries } = collectLines(usable, sliceStart, firstOff, engine, cap)
  const kept = entries.length > lim ? entries.slice(-lim) : entries
  return mkPage(
    fileSize,
    entries.length > lim ? sliceStart + kept[0]!.s : sliceStart + firstOff,
    end,
    usable.subarray(-TAIL_FINGERPRINT_BYTES).toString('hex'),
    kept.map((x) => x.line),
  )
}

/** Reads a remote byte window via POSIX `sh` fallback when `python3` is missing. */
export async function readRemotePosixFallback(input: {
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
  const unreadable = () => new Error(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)

  const runSh = async (op: string, cur: number, maxBytes: number) => {
    const res = await io.exec({
      on,
      argv: [
        'sh',
        '-c',
        REMOTE_POSIX_SCRIPT,
        'vela-byte-win',
        rootRel,
        path,
        op,
        String(cur),
        String(maxBytes),
      ],
      timeout: TIMEOUT_SEC,
    })
    if (res.code === 11) throw new Error('ENOENT: Transcript file not found')
    if (res.truncated === true) throw new TruncatedExecError()
    if (res.code !== 0) throw unreadable()
    return res.stdout
  }
  const slice = async (s: number, len: number) => {
    const c = parseHeader(await runSh('raw_slice', s, len))
    if (!c) throw unreadable()
    return c
  }
  const withFullFp = async (res: ByteWindowPage | ByteWindowTailResult) => {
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

  let maxBytes = targetBytes
  let capped = false
  let widened = false
  for (;;) {
    let stdout: string
    try {
      stdout = await runSh(mode, cursor, maxBytes)
    } catch (err) {
      if (!(err instanceof TruncatedExecError)) throw err
      capped = true
      if (maxBytes <= MIN_WIN_BYTES) throw unreadable()
      maxBytes = Math.max(MIN_WIN_BYTES, Math.floor(maxBytes / 2))
      continue
    }
    const parsed = parseWindow(
      stdout,
      mode,
      cursor,
      input.pageSize,
      engine,
      targetBytes,
      input.expectedFingerprint,
    )
    if (parsed !== 'retry') return withFullFp(parsed)
    if (!capped && !widened && maxBytes < REMOTE_MAX_WINDOW_BYTES) {
      widened = true
      maxBytes = REMOTE_MAX_WINDOW_BYTES
      continue
    }
    break
  }

  const step = Math.max(
    1,
    capped
      ? Math.min(REMOTE_MAX_SINGLE_LINE_BYTES, maxBytes)
      : REMOTE_MAX_SINGLE_LINE_BYTES,
  )
  const maxSteps = Math.ceil(MAX_SKIP_BYTES / step)
  const compactCap = Math.min(targetBytes, step)
  const acc: Buffer[] = []
  let accLen = 0
  let okAcc = true
  const pushAcc = (b: Buffer) => {
    if (okAcc && accLen + b.length <= REMOTE_MAX_SINGLE_LINE_BYTES) {
      acc.push(b)
      accLen += b.length
    } else {
      okAcc = false
      acc.length = 0
    }
  }
  const singleLine = (
    fileSize: number,
    start: number,
    end: number,
    tail: Buffer,
    exact: Buffer | null,
    head: Buffer,
  ) => {
    const text = exact
      ? decodeWindowLineText(exact, engine, compactCap)
      : salvageTruncatedOversizedLine(head, tail, engine)
    return mkPage(
      fileSize,
      start,
      end,
      lineFp(tail),
      text ? [{ lineNumber: start + 1, text }] : [],
    )
  }

  if (mode === 'after') {
    let pos = cursor
    let head = Buffer.alloc(0)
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
        return withFullFp({
          kind: 'append',
          page: singleLine(c.fileSize, cursor, end, tail, exact, head),
        })
      }
      if (c.sliceEnd >= c.fileSize)
        return { kind: 'unchanged', fileSize: c.fileSize }
      pushAcc(c.buf)
      pos = c.sliceEnd
    }
    throw unreadable()
  }

  let fileSize = cursor
  let winEnd = cursor
  if (mode === 'tail_open') {
    fileSize = (await slice(0, 0)).fileSize
    let end = fileSize
    let nlPos = -1
    for (let i = 0; i < maxSteps && end > 0; i++) {
      const s = Math.max(0, end - step)
      const nl = (await slice(s, end - s)).buf.lastIndexOf(0x0a)
      if (nl >= 0) {
        nlPos = s + nl
        break
      }
      end = s
    }
    if (nlPos < 0) {
      if (end > 0) throw unreadable()
      return mkPage(fileSize, 0, 0, '', [])
    }
    winEnd = nlPos + 1
  }

  const bodyEnd = Math.max(0, winEnd - 1)
  let end = bodyEnd
  let lineStart = 0
  let tail = Buffer.alloc(0)
  let head = Buffer.alloc(0)
  let exact: Buffer | null = null
  let found = end === 0
  for (let i = 0; i < maxSteps && end > 0; i++) {
    const s = Math.max(0, end - step)
    const c = await slice(s, end - s)
    fileSize = c.fileSize
    if (!i) tail = c.buf.subarray(-OVERSIZE_TAIL_BYTES)
    const nl = c.buf.lastIndexOf(0x0a)
    if (nl >= 0 || !s) {
      lineStart = nl >= 0 ? s + nl + 1 : 0
      const hs = nl >= 0 ? nl + 1 : 0
      if (
        bodyEnd - lineStart <= REMOTE_MAX_SINGLE_LINE_BYTES &&
        (!i || okAcc)
      ) {
        exact = i
          ? Buffer.concat([c.buf.subarray(hs), ...acc.reverse()])
          : c.buf.subarray(hs)
      } else {
        head = c.buf.subarray(hs, hs + OVERSIZE_HEAD_BYTES)
        if (
          head.length < OVERSIZE_HEAD_BYTES &&
          lineStart + head.length < bodyEnd
        )
          head = (
            await slice(
              lineStart,
              Math.min(OVERSIZE_HEAD_BYTES, bodyEnd - lineStart),
            )
          ).buf
      }
      found = true
      break
    }
    pushAcc(c.buf)
    end = s
  }
  if (!found) throw unreadable()
  return withFullFp(singleLine(fileSize, lineStart, winEnd, tail, exact, head))
}
