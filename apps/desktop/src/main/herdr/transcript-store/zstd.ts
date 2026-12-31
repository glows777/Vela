/**
 * Bounded, symlink-safe local and remote zstd `.jsonl.zst` transcript readers
 * and lazy-decoded `ByteWindowSource` over an in-memory decompressed `Buffer`.
 */

import type { Stats } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { allowedRootRelative } from '../parsers/normalize.ts'
import type {
  IndexedLine,
  TranscriptEngine,
  TranscriptIO,
} from '../parsers/types.ts'
import { PYTHON_OPEN_SAFE_HELPER } from '../remote-probe/scripts.ts'
import {
  isZstdTranscriptPath,
  resolveAllowedTranscriptPath,
} from './addressing.ts'
import { readExactSync, withLocalRegularFd } from './local-fd.ts'
import type {
  ByteWindowSource,
  WindowBounds,
  WindowEarlierPage,
  ZstdFileIdentity,
} from './types.ts'

export { isZstdTranscriptPath }

export const MAX_ZSTD_COMPRESSED_BYTES = 16 * 1024 * 1024
export const REMOTE_MAX_ZSTD_COMPRESSED_BYTES = 6 * 1024 * 1024 - 4096
export const MAX_ZSTD_DECOMPRESSED_BYTES = 32 * 1024 * 1024

const REMOTE_ZSTD_TIMEOUT_SEC = 20
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars in remote paths
const PATH_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const BASE64_RE = /^[A-Za-z0-9+/=]+$/
const DEFAULT_ZSTD_ROOT_REL = '.codex/sessions'

export const REMOTE_READ_ZSTD_SCRIPT = `
import base64, os, stat, sys
${PYTHON_OPEN_SAFE_HELPER}
ALLOWED_ROOTS = frozenset({".claude/projects", ".codex/sessions", ".pi/agent/sessions", ".gemini/antigravity-cli/brain"})
rel = sys.argv[1] if len(sys.argv) > 1 else ""
max_bytes = int(sys.argv[2]) if len(sys.argv) > 2 else ${REMOTE_MAX_ZSTD_COMPRESSED_BYTES}
root_rel = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else "${DEFAULT_ZSTD_ROOT_REL}"
def fail(code):
  sys.stderr.write(code + "\\n")
  sys.exit(2)
if root_rel not in ALLOWED_ROOTS: fail("OUTSIDE_ROOT")
if not rel or rel.startswith("/") or "\\\\" in rel or any(ord(c) < 32 or ord(c) == 127 for c in rel): fail("INVALID_PATH")
if not rel.startswith(root_rel + "/") or not rel.lower().endswith(".jsonl.zst"): fail("OUTSIDE_ROOT")
fd, fst, err, reason = open_safe_transcript_detail(root_rel, rel)
if err == 11:
  sys.stdout.write("ENOENT\\n")
  sys.exit(0)
if err != 0 or fd is None or fst is None: fail(reason or "OPEN_ERROR")
try:
  if fst.st_size > max_bytes: fail(f"TOO_LARGE:{fst.st_size}")
  chunks, total = [], 0
  while True:
    chunk = os.read(fd, 65536)
    if not chunk: break
    total += len(chunk)
    if total > max_bytes: fail(f"TOO_LARGE:{total}")
    chunks.append(chunk)
finally:
  os.close(fd)
sys.stdout.write(base64.b64encode(b"".join(chunks)).decode("ascii") + "\\n")
`.trim()

const idFromStat = (st: Stats): ZstdFileIdentity => ({
  dev: String(st.dev),
  ino: String(st.ino),
  size: st.size,
  mtimeMs: st.mtimeMs,
})

function decompressZstd(compressed: Buffer): Buffer {
  if (compressed.length > MAX_ZSTD_COMPRESSED_BYTES) {
    throw new Error(
      `Compressed transcript exceeds maximum compressed size (${MAX_ZSTD_COMPRESSED_BYTES} bytes).`,
    )
  }
  if (!compressed.length) return Buffer.alloc(0)
  try {
    return zstdDecompressSync(compressed, {
      maxOutputLength: MAX_ZSTD_DECOMPRESSED_BYTES,
    })
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error(
        `Compressed transcript exceeds maximum decompressed size (${MAX_ZSTD_DECOMPRESSED_BYTES} bytes).`,
      )
    }
    throw new Error(
      `Failed to decompress zstd transcript: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

type IndexedBuffer = { raw: Buffer; starts: number[]; effectiveLen: number }

function indexLines(raw: Buffer): IndexedBuffer {
  if (!raw.length || (raw.length === 1 && raw[0] === 0x0a)) {
    return { raw, starts: [], effectiveLen: 0 }
  }
  const effectiveLen =
    raw[raw.length - 1] === 0x0a ? raw.length - 1 : raw.length
  const starts = [0]
  for (let pos = 0; pos < effectiveLen; ) {
    const nl = raw.indexOf(0x0a, pos)
    if (nl < 0 || nl >= effectiveLen) break
    starts.push(nl + 1)
    pos = nl + 1
  }
  return { raw, starts, effectiveLen }
}

function decodeRange(
  idx: IndexedBuffer,
  start: number,
  end: number,
): IndexedLine[] {
  const { raw, starts, effectiveLen } = idx
  const n = starts.length
  const out: IndexedLine[] = []
  for (let i = Math.max(1, start); i <= Math.min(n, end); i++) {
    const s = starts[i - 1]!
    const rEnd = i < n ? starts[i]! - 1 : effectiveLen
    const e = rEnd > s && raw[rEnd - 1] === 0x0d ? rEnd - 1 : rEnd
    out.push({ lineNumber: i, text: raw.subarray(s, e).toString('utf8') })
  }
  return out
}

const decodeAllLines = (buf: Buffer): IndexedLine[] => {
  const idx = indexLines(buf)
  return decodeRange(idx, 1, idx.starts.length)
}

export function readLocalZstdTranscriptBuffer(
  safePath: string,
): { buffer: Buffer; identity: ZstdFileIdentity } | null {
  return withLocalRegularFd(safePath, (fd, st) => {
    if (st.size > MAX_ZSTD_COMPRESSED_BYTES) {
      throw new Error(
        `Compressed transcript exceeds maximum compressed size (${MAX_ZSTD_COMPRESSED_BYTES} bytes): ${safePath}`,
      )
    }
    const identity = idFromStat(st)
    if (!st.size) return { buffer: Buffer.alloc(0), identity }
    const buf = Buffer.allocUnsafe(st.size)
    return {
      buffer: decompressZstd(
        buf.subarray(0, readExactSync(fd, buf, 0, st.size)),
      ),
      identity,
    }
  })
}

export function readLocalZstdTranscriptLines(safePath: string) {
  const loaded = readLocalZstdTranscriptBuffer(safePath)
  return loaded
    ? { lines: decodeAllLines(loaded.buffer), identity: loaded.identity }
    : null
}

export async function readRemoteZstdTranscriptBuffer(input: {
  on: string | null
  path: string
  io: TranscriptIO
  engine?: TranscriptEngine
}): Promise<Buffer | null> {
  if (!input.on)
    throw new Error('Remote compressed transcript read requires a target host.')
  const rootRel = input.engine
    ? allowedRootRelative(input.engine)
    : DEFAULT_ZSTD_ROOT_REL
  const segs = input.path.startsWith(`${rootRel}/`)
    ? input.path.slice(rootRel.length + 1).split('/')
    : []
  if (
    !input.path ||
    input.path.startsWith('/') ||
    input.path.includes('\\') ||
    PATH_CONTROL_CHARS_RE.test(input.path) ||
    !isZstdTranscriptPath(input.path) ||
    !segs.length ||
    segs.some((s) => !s || s === '.' || s === '..')
  ) {
    throw new Error(`Invalid remote compressed transcript path: ${input.path}`)
  }
  const res = await input.io.exec({
    on: input.on,
    argv: [
      'python3',
      '-c',
      REMOTE_READ_ZSTD_SCRIPT,
      input.path,
      String(REMOTE_MAX_ZSTD_COMPRESSED_BYTES),
      ...(rootRel !== DEFAULT_ZSTD_ROOT_REL ? [rootRel] : []),
    ],
    timeout: REMOTE_ZSTD_TIMEOUT_SEC,
  })
  if (res.timedOut)
    throw new Error('Remote compressed transcript read timed out.')
  if (res.truncated)
    throw new Error(
      'Remote compressed transcript exceeded transfer output limit.',
    )
  if (res.code !== 0) {
    const d = res.stderr.trim()
    throw new Error(
      d.startsWith('TOO_LARGE:')
        ? `Compressed transcript exceeds maximum remote compressed size (${REMOTE_MAX_ZSTD_COMPRESSED_BYTES} bytes).`
        : `Unable to read remote compressed transcript (${d || `exit ${res.code ?? 'unknown'}`}).`,
    )
  }
  const payload = res.stdout.trim()
  if (payload === 'ENOENT') return null
  if (!payload) return Buffer.alloc(0)
  if (!BASE64_RE.test(payload)) {
    throw new Error(
      'Remote compressed transcript returned an invalid base64 payload.',
    )
  }
  return decompressZstd(Buffer.from(payload, 'base64'))
}

export async function readRemoteZstdTranscriptLines(input: {
  on: string | null
  path: string
  io: TranscriptIO
  engine?: TranscriptEngine
}): Promise<IndexedLine[] | null> {
  const buf = await readRemoteZstdTranscriptBuffer(input)
  return buf === null ? null : decodeAllLines(buf)
}

/** Lazy-decoded in-memory `Buffer` `ByteWindowSource` for local & remote `.jsonl.zst` archives. */
export function createZstdByteWindowSource(input: {
  engine: TranscriptEngine
  path: string
  on: string | null
  io: TranscriptIO
  pageSize: number
}): ByteWindowSource {
  const { engine, path, on, io, pageSize } = input
  let indexed: IndexedBuffer | null = null
  let cachedId: ZstdFileIdentity | null = null
  let firstLine = 1
  let totalLines = 0

  const assertPath = () => resolveAllowedTranscriptPath(engine, path, on, io)
  const bounds = (): WindowBounds => ({
    firstLine,
    totalLines,
    nextOffset: totalLines + 1,
    hasEarlier: firstLine > 1 && totalLines > 0,
  })

  return {
    getIdMode: () => 'line',
    async open(isCancelled) {
      const safePath = assertPath()
      const loaded = io.isLocal(on)
        ? readLocalZstdTranscriptBuffer(safePath)
        : null
      const raw = io.isLocal(on)
        ? (loaded?.buffer ?? null)
        : await readRemoteZstdTranscriptBuffer({ on, path, io, engine })
      cachedId = loaded?.identity ?? null
      if (isCancelled()) return { kind: 'cancelled' }
      if (raw === null) {
        indexed = null
        firstLine = 1
        totalLines = 0
        return { kind: 'missing', opened: false }
      }
      indexed = indexLines(raw)
      totalLines = indexed.starts.length
      firstLine = totalLines ? Math.max(1, totalLines - pageSize + 1) : 1
      return {
        kind: 'loaded',
        lines: totalLines ? decodeRange(indexed, firstLine, totalLines) : [],
        bounds: bounds(),
      }
    },
    async tail() {
      if (io.isLocal(on)) {
        const c = withLocalRegularFd(assertPath(), (_fd, st) => idFromStat(st))
        if (
          !c ||
          !cachedId ||
          c.dev !== cachedId.dev ||
          c.ino !== cachedId.ino ||
          c.size !== cachedId.size ||
          c.mtimeMs !== cachedId.mtimeMs
        ) {
          return { kind: 'reset' }
        }
      }
      return { kind: 'unchanged', bounds: bounds() }
    },
    async readEarlier(forFirstLine) {
      assertPath()
      if (!indexed || indexed.starts.length < forFirstLine - 1)
        return { kind: 'shrunk' }
      const nextFirstLine = Math.max(1, forFirstLine - pageSize)
      return {
        kind: 'page',
        page: {
          forFirstLine,
          nextFirstLine,
          totalLines: indexed.starts.length,
          lines: decodeRange(indexed, nextFirstLine, forFirstLine - 1),
          complete: true,
        },
      }
    },
    applyEarlier(page: WindowEarlierPage): WindowBounds {
      totalLines = Math.max(totalLines, page.totalLines)
      firstLine = Math.min(firstLine, page.nextFirstLine)
      return bounds()
    },
    reset() {
      indexed = cachedId = null
      firstLine = 1
      totalLines = 0
    },
  }
}
