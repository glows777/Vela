/**
 * Bounded, symlink-safe local and remote (SSH `python3` base64 over shared
 * `PYTHON_OPEN_SAFE_HELPER`) zstd `.jsonl.zst` transcript readers for archived
 * sessions across all file-backed engines. Strictly Electron-free.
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
import { isZstdTranscriptPath } from './addressing.ts'
import { readExactSync, withLocalRegularFd } from './local-fd.ts'
import type { ZstdFileIdentity } from './types.ts'

export { isZstdTranscriptPath }

export const MAX_ZSTD_COMPRESSED_BYTES = 16 * 1024 * 1024
/** Remote transfer cap below `hc exec`'s 8 MiB stdout ceiling after 4/3 base64 expansion. */
export const REMOTE_MAX_ZSTD_COMPRESSED_BYTES = 6 * 1024 * 1024 - 4096
export const MAX_ZSTD_DECOMPRESSED_BYTES = 32 * 1024 * 1024

const REMOTE_ZSTD_TIMEOUT_SEC = 20
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars in remote paths
const PATH_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const BASE64_RE = /^[A-Za-z0-9+/=]+$/
const DEFAULT_ZSTD_ROOT_REL = '.codex/sessions'

/**
 * Argv-only remote `.jsonl.zst` reader built directly on `PYTHON_OPEN_SAFE_HELPER`.
 * Accepts `argv[1] = rel`, `argv[2] = max_bytes`, optional `argv[3] = root_rel`
 * (defaults to `.codex/sessions` when omitted, restricted to known engine roots).
 */
export const REMOTE_READ_ZSTD_SCRIPT = `
import base64, os, stat, sys

${PYTHON_OPEN_SAFE_HELPER}

ALLOWED_ROOTS = frozenset({
  ".claude/projects",
  ".codex/sessions",
  ".pi/agent/sessions",
  ".gemini/antigravity-cli/brain",
})

rel = sys.argv[1] if len(sys.argv) > 1 else ""
max_bytes = int(sys.argv[2]) if len(sys.argv) > 2 else ${REMOTE_MAX_ZSTD_COMPRESSED_BYTES}
root_rel = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else "${DEFAULT_ZSTD_ROOT_REL}"

def fail(code):
  sys.stderr.write(code + "\\n")
  sys.exit(2)

if root_rel not in ALLOWED_ROOTS:
  fail("OUTSIDE_ROOT")
if not rel or rel.startswith("/") or "\\\\" in rel or any(ord(c) < 32 or ord(c) == 127 for c in rel):
  fail("INVALID_PATH")
if not rel.startswith(root_rel + "/") or not rel.lower().endswith(".jsonl.zst"):
  fail("OUTSIDE_ROOT")

fd, fst, err, reason = open_safe_transcript_detail(root_rel, rel)
if err == 11:
  sys.stdout.write("ENOENT\\n")
  sys.exit(0)
if err != 0 or fd is None or fst is None:
  fail(reason or "OPEN_ERROR")

try:
  if fst.st_size > max_bytes:
    fail(f"TOO_LARGE:{fst.st_size}")
  chunks = []
  total = 0
  while True:
    chunk = os.read(fd, 65536)
    if not chunk:
      break
    total += len(chunk)
    if total > max_bytes:
      fail(f"TOO_LARGE:{total}")
    chunks.append(chunk)
finally:
  os.close(fd)

sys.stdout.write(base64.b64encode(b"".join(chunks)).decode("ascii") + "\\n")
`.trim()

function identityFromStat(st: Stats): ZstdFileIdentity {
  return {
    dev: String(st.dev),
    ino: String(st.ino),
    size: st.size,
    mtimeMs: st.mtimeMs,
  }
}

/** Decompresses a bounded zstd buffer with strict compressed and output length limits. */
function decompressZstdBuffer(compressed: Buffer): Buffer {
  if (compressed.length > MAX_ZSTD_COMPRESSED_BYTES) {
    throw new Error(
      `Compressed transcript exceeds maximum compressed size (${MAX_ZSTD_COMPRESSED_BYTES} bytes).`,
    )
  }
  if (compressed.length === 0) return Buffer.alloc(0)
  try {
    return zstdDecompressSync(compressed, {
      maxOutputLength: MAX_ZSTD_DECOMPRESSED_BYTES,
    })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error(
        `Compressed transcript exceeds maximum decompressed size (${MAX_ZSTD_DECOMPRESSED_BYTES} bytes).`,
      )
    }
    throw new Error(
      `Failed to decompress zstd transcript: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function bufferToIndexedLines(raw: Buffer): IndexedLine[] {
  const text = raw.toString('utf8')
  if (!text) return []
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  if (!body && text === '\n') return []
  return body.split('\n').map((line, index) => ({
    lineNumber: index + 1,
    text: line.endsWith('\r') ? line.slice(0, -1) : line,
  }))
}

function statLocalZstdIdentity(safePath: string): ZstdFileIdentity | null {
  return withLocalRegularFd(safePath, (_fd, st) => identityFromStat(st))
}

/** Reads and decompresses a local `.jsonl.zst` file into a UTF-8 buffer with identity metadata. */
export function readLocalZstdTranscriptBuffer(
  safePath: string,
): { buffer: Buffer; identity: ZstdFileIdentity } | null {
  return withLocalRegularFd(safePath, (fd, st) => {
    if (st.size > MAX_ZSTD_COMPRESSED_BYTES) {
      throw new Error(
        `Compressed transcript exceeds maximum compressed size (${MAX_ZSTD_COMPRESSED_BYTES} bytes): ${safePath}`,
      )
    }
    const identity = identityFromStat(st)
    if (st.size === 0) return { buffer: Buffer.alloc(0), identity }
    const buf = Buffer.allocUnsafe(st.size)
    const offset = readExactSync(fd, buf, 0, st.size)
    return {
      buffer: decompressZstdBuffer(buf.subarray(0, offset)),
      identity,
    }
  })
}

export function readLocalZstdTranscriptLines(
  safePath: string,
): { lines: IndexedLine[]; identity: ZstdFileIdentity } | null {
  const loaded = readLocalZstdTranscriptBuffer(safePath)
  if (!loaded) return null
  return {
    lines: bufferToIndexedLines(loaded.buffer),
    identity: loaded.identity,
  }
}

function assertSafeRemoteZstdPath(relPath: string, rootRel: string): void {
  const prefix = `${rootRel}/`
  if (
    !relPath ||
    relPath.startsWith('/') ||
    relPath.includes('\\') ||
    PATH_CONTROL_CHARS_RE.test(relPath) ||
    !relPath.startsWith(prefix) ||
    !isZstdTranscriptPath(relPath)
  ) {
    throw new Error(`Invalid remote compressed transcript path: ${relPath}`)
  }
  const segs = relPath.slice(prefix.length).split('/')
  if (segs.length === 0 || segs.some((s) => !s || s === '.' || s === '..')) {
    throw new Error(`Invalid remote compressed transcript path: ${relPath}`)
  }
}

/** Fetches and host-decompresses a remote `.jsonl.zst` transcript into a UTF-8 buffer. */
export async function readRemoteZstdTranscriptBuffer(input: {
  on: string | null
  path: string
  io: TranscriptIO
  engine?: TranscriptEngine
}): Promise<Buffer | null> {
  if (!input.on) {
    throw new Error('Remote compressed transcript read requires a target host.')
  }
  const rootRel = input.engine
    ? allowedRootRelative(input.engine)
    : DEFAULT_ZSTD_ROOT_REL
  assertSafeRemoteZstdPath(input.path, rootRel)
  const argv = [
    'python3',
    '-c',
    REMOTE_READ_ZSTD_SCRIPT,
    input.path,
    String(REMOTE_MAX_ZSTD_COMPRESSED_BYTES),
    ...(rootRel !== DEFAULT_ZSTD_ROOT_REL ? [rootRel] : []),
  ]
  const res = await input.io.exec({
    on: input.on,
    argv,
    timeout: REMOTE_ZSTD_TIMEOUT_SEC,
  })
  if (res.timedOut) {
    throw new Error('Remote compressed transcript read timed out.')
  }
  if (res.truncated) {
    throw new Error(
      'Remote compressed transcript exceeded transfer output limit.',
    )
  }
  if (res.code !== 0) {
    const detail = res.stderr.trim()
    if (detail.startsWith('TOO_LARGE:')) {
      throw new Error(
        `Compressed transcript exceeds maximum remote compressed size (${REMOTE_MAX_ZSTD_COMPRESSED_BYTES} bytes).`,
      )
    }
    throw new Error(
      `Unable to read remote compressed transcript (${detail || `exit ${res.code ?? 'unknown'}`}).`,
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
  return decompressZstdBuffer(Buffer.from(payload, 'base64'))
}

export async function readRemoteZstdTranscriptLines(input: {
  on: string | null
  path: string
  io: TranscriptIO
  engine?: TranscriptEngine
}): Promise<IndexedLine[] | null> {
  const buf = await readRemoteZstdTranscriptBuffer(input)
  if (buf === null) return null
  return bufferToIndexedLines(buf)
}

export interface ZstdTailSession {
  open(safePath: string): Promise<IndexedLine[] | null>
  isUnchanged(safePath: string): boolean
  readEarlier(
    forFirstLine: number,
    pageSize: number,
  ):
    | {
        kind: 'page'
        targetStart: number
        lines: IndexedLine[]
        totalLines: number
      }
    | { kind: 'shrunk' }
  reset(): void
}

/** Encapsulates cached local/remote `.jsonl.zst` paging state for `createTranscriptTailReader`. */
export function createZstdTailSession(input: {
  engine: TranscriptEngine
  path: string
  on: string | null
  io: TranscriptIO
}): ZstdTailSession {
  let cachedLines: IndexedLine[] | null = null
  let cachedIdentity: ZstdFileIdentity | null = null
  return {
    async open(safePath: string): Promise<IndexedLine[] | null> {
      if (input.io.isLocal(input.on)) {
        const loaded = readLocalZstdTranscriptLines(safePath)
        cachedLines = loaded ? loaded.lines : null
        cachedIdentity = loaded ? loaded.identity : null
        return cachedLines
      }
      cachedLines = await readRemoteZstdTranscriptLines({
        on: input.on,
        path: input.path,
        io: input.io,
        engine: input.engine,
      })
      cachedIdentity = null
      return cachedLines
    },
    isUnchanged(safePath: string): boolean {
      if (!input.io.isLocal(input.on)) return true
      const current = statLocalZstdIdentity(safePath)
      return (
        current !== null &&
        cachedIdentity !== null &&
        current.dev === cachedIdentity.dev &&
        current.ino === cachedIdentity.ino &&
        current.size === cachedIdentity.size &&
        current.mtimeMs === cachedIdentity.mtimeMs
      )
    },
    readEarlier(forFirstLine: number, pageSize: number) {
      if (!cachedLines || cachedLines.length < forFirstLine - 1) {
        return { kind: 'shrunk' as const }
      }
      const targetStart = Math.max(1, forFirstLine - pageSize)
      return {
        kind: 'page' as const,
        targetStart,
        lines: cachedLines.slice(targetStart - 1, forFirstLine - 1),
        totalLines: cachedLines.length,
      }
    },
    reset(): void {
      cachedLines = null
      cachedIdentity = null
    },
  }
}
