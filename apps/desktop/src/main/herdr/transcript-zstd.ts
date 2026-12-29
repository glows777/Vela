/**
 * Bounded, symlink-safe local and remote (SSH `python3` base64) zstd `.jsonl.zst`
 * transcript readers for archived Codex rollouts. Strictly Electron-free.
 */

import { readSync, type Stats } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import type { IndexedLine, TranscriptIO } from './parsers/types.ts'
import { withLocalRegularFd } from './transcript-byte-io.ts'

export const MAX_ZSTD_COMPRESSED_BYTES = 16 * 1024 * 1024
/** Remote transfer cap below `hc exec`'s 8 MiB stdout ceiling after 4/3 base64 expansion. */
export const REMOTE_MAX_ZSTD_COMPRESSED_BYTES = 6 * 1024 * 1024 - 4096
export const MAX_ZSTD_DECOMPRESSED_BYTES = 32 * 1024 * 1024

const REMOTE_ZSTD_TIMEOUT_SEC = 20
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars in remote paths
const PATH_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const BASE64_RE = /^[A-Za-z0-9+/=]+$/
const CODEX_SESSIONS_PREFIX = '.codex/sessions/'

export type ZstdFileIdentity = {
  dev: string
  ino: string
  size: number
  mtimeMs: number
}

export function isZstdTranscriptPath(filePath: string): boolean {
  return filePath.toLowerCase().endsWith('.jsonl.zst')
}

export const REMOTE_READ_ZSTD_SCRIPT = `
import base64, errno, os, stat, sys

rel = sys.argv[1] if len(sys.argv) > 1 else ""
max_bytes = int(sys.argv[2]) if len(sys.argv) > 2 else ${REMOTE_MAX_ZSTD_COMPRESSED_BYTES}

def fail(code):
  sys.stderr.write(code + "\\n")
  sys.exit(2)

if not rel or rel.startswith("/") or "\\\\" in rel or any(ord(c) < 32 or ord(c) == 127 for c in rel):
  fail("INVALID_PATH")
prefix = "${CODEX_SESSIONS_PREFIX}"
if not rel.startswith(prefix) or not rel.lower().endswith(".jsonl.zst"):
  fail("OUTSIDE_ROOT")
segs = rel[len(prefix):].split("/")
if not segs or any(not s or s in (".", "..") for s in segs):
  fail("INVALID_SEGMENT")

home = os.path.realpath(os.path.expanduser("~"))
cur = home
for seg in (".codex", "sessions") + tuple(segs[:-1]):
  cur = os.path.join(cur, seg)
  try:
    st = os.lstat(cur)
  except OSError as exc:
    if exc.errno == errno.ENOENT:
      sys.stdout.write("ENOENT\\n")
      sys.exit(0)
    fail(f"STAT_ERROR:{exc.errno}")
  if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
    fail("UNSAFE_DIR")

real_root = os.path.realpath(os.path.join(home, ".codex", "sessions"))
leaf = os.path.join(cur, segs[-1])
try:
  lst = os.lstat(leaf)
except OSError as exc:
  if exc.errno == errno.ENOENT:
    sys.stdout.write("ENOENT\\n")
    sys.exit(0)
  fail(f"STAT_ERROR:{exc.errno}")
if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode):
  fail("NOT_REGULAR_FILE")

real_leaf = os.path.realpath(leaf)
if os.path.commonpath([real_root, real_leaf]) != real_root or real_leaf == real_root:
  fail("ESCAPED_ROOT")

flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
try:
  fd = os.open(leaf, flags)
except OSError as exc:
  if exc.errno == errno.ENOENT:
    sys.stdout.write("ENOENT\\n")
    sys.exit(0)
  fail(f"OPEN_ERROR:{exc.errno}")

try:
  fst = os.fstat(fd)
  if not stat.S_ISREG(fst.st_mode) or fst.st_dev != lst.st_dev or fst.st_ino != lst.st_ino:
    fail("NOT_REGULAR_FILE")
  if fst.st_nlink != 1:
    fail("HARDLINK_REJECTED")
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

function decompressZstdToLines(compressed: Buffer): IndexedLine[] {
  if (compressed.length > MAX_ZSTD_COMPRESSED_BYTES) {
    throw new Error(
      `Compressed transcript exceeds maximum compressed size (${MAX_ZSTD_COMPRESSED_BYTES} bytes).`,
    )
  }
  if (compressed.length === 0) return []
  let raw: Buffer
  try {
    raw = zstdDecompressSync(compressed, {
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
  const text = raw.toString('utf8')
  if (!text) return []
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  if (!body && text === '\n') return []
  return body.split('\n').map((line, index) => ({
    lineNumber: index + 1,
    text: line.endsWith('\r') ? line.slice(0, -1) : line,
  }))
}

export function statLocalZstdIdentity(
  safePath: string,
): ZstdFileIdentity | null {
  return withLocalRegularFd(safePath, (_fd, st) => identityFromStat(st))
}

export function readLocalZstdTranscriptLines(
  safePath: string,
): { lines: IndexedLine[]; identity: ZstdFileIdentity } | null {
  return withLocalRegularFd(safePath, (fd, st) => {
    if (st.size > MAX_ZSTD_COMPRESSED_BYTES) {
      throw new Error(
        `Compressed transcript exceeds maximum compressed size (${MAX_ZSTD_COMPRESSED_BYTES} bytes): ${safePath}`,
      )
    }
    const identity = identityFromStat(st)
    if (st.size === 0) return { lines: [], identity }
    const buf = Buffer.allocUnsafe(st.size)
    let offset = 0
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset)
      if (n <= 0) break
      offset += n
    }
    return {
      lines: decompressZstdToLines(buf.subarray(0, offset)),
      identity,
    }
  })
}

function assertSafeRemoteZstdPath(relPath: string): void {
  if (
    !relPath ||
    relPath.startsWith('/') ||
    relPath.includes('\\') ||
    PATH_CONTROL_CHARS_RE.test(relPath) ||
    !relPath.startsWith(CODEX_SESSIONS_PREFIX) ||
    !isZstdTranscriptPath(relPath)
  ) {
    throw new Error(`Invalid remote compressed transcript path: ${relPath}`)
  }
  const segs = relPath.slice(CODEX_SESSIONS_PREFIX.length).split('/')
  if (segs.length === 0 || segs.some((s) => !s || s === '.' || s === '..')) {
    throw new Error(`Invalid remote compressed transcript path: ${relPath}`)
  }
}

export async function readRemoteZstdTranscriptLines(input: {
  on: string | null
  path: string
  io: TranscriptIO
}): Promise<IndexedLine[] | null> {
  if (!input.on) {
    throw new Error('Remote compressed transcript read requires a target host.')
  }
  assertSafeRemoteZstdPath(input.path)
  const res = await input.io.exec({
    on: input.on,
    argv: [
      'python3',
      '-c',
      REMOTE_READ_ZSTD_SCRIPT,
      input.path,
      String(REMOTE_MAX_ZSTD_COMPRESSED_BYTES),
    ],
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
  if (!payload) return []
  if (!BASE64_RE.test(payload)) {
    throw new Error(
      'Remote compressed transcript returned an invalid base64 payload.',
    )
  }
  return decompressZstdToLines(Buffer.from(payload, 'base64'))
}
