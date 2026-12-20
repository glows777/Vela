/**
 * Safe main-process reader for uploaded Herdr attachment images (local + remote).
 * Enforces multi-hop non-symlink `herdr-core/(<session>/)?files/<tid>/<filename>`
 * containment, FIFO/TOCTOU rejection, 8 MiB cap, magic-byte validation, and 480px LRU caching.
 */

import { Buffer } from 'node:buffer'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import {
  HERDR_MAX_PUT_BYTES,
  type HerdrExecOptions,
  type HerdrExecResult,
  type HerdrSnapshot,
} from '../../shared/herdr.ts'
import {
  isPreviewableRasterImageName,
  type ParsedHerdrAttachmentPath,
  parseHerdrAttachmentPath,
} from '../../shared/herdr-attachments.ts'
import { imageHeader, rasterDataUrl } from '../image-data.ts'

const PREVIEW_EDGE = 480
const MAX_PREVIEW_PIXELS = 32_000_000
const MAX_THUMBNAIL_ENTRIES = 32
const MAX_THUMBNAIL_BYTES = 16 * 1024 * 1024
const REMOTE_READ_TIMEOUT_SEC = 10
const READ_CHUNK_BYTES = 256 * 1024
const SAFE_SESSION_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/

/** POSIX `sh` script executed via `machine.exec` (`$1` only, zero interpolation). */
export const REMOTE_READ_IMAGE_SCRIPT = `set -eu
p="$1"; cr=$(printf '\\r'); nl='
'
case "$p" in ""|*"$nl"*|*"$cr"*|*"/.."|*"/../"*|"../"*|".."|"~//"*) exit 1 ;; esac
case "$p" in "~/"*) [ -n "\${HOME:-}" ] || exit 1; p="$HOME/\${p#\\~/}" ;; /*) ;; *) exit 1 ;; esac
[ -f "$p" ] && [ ! -L "$p" ] || exit 1
parent=$(dirname -- "$p"); name=$(basename -- "$p"); files_dir=$(dirname -- "$parent"); up_dir=$(dirname -- "$files_dir")
[ -n "$name" ] && [ "$name" != "." ] && [ "$name" != ".." ] && [ -d "$parent" ] && [ ! -L "$parent" ] && [ -d "$files_dir" ] && [ ! -L "$files_dir" ] && [ -d "$up_dir" ] && [ ! -L "$up_dir" ] || exit 1
real_parent=$(cd -P -- "$parent" 2>/dev/null && pwd -P) || exit 1
real_path="$real_parent/$name"; [ -f "$real_path" ] && [ ! -L "$real_path" ] || exit 1
uid=$(id -u 2>/dev/null || true); run_base=""
case "$uid" in ""|*[!0-9]*) ;; *) run_base="/run/user/$uid/herdr-core" ;; esac
allowed=0
for base in "\${HOME:+\${HOME}/.local/state/herdr-core}" "\${XDG_STATE_HOME:+\${XDG_STATE_HOME}/herdr-core}" "\${XDG_RUNTIME_DIR:+\${XDG_RUNTIME_DIR}/herdr-core}" "$run_base"; do
  case "$base" in /*) [ -d "$base" ] && [ ! -L "$base" ] || continue ;; *) continue ;; esac
  real_base=$(cd -P -- "$base" 2>/dev/null && pwd -P) || continue
  case "$real_parent" in "$real_base/files/"*|"$real_base/"*"/files/"*)
    rest=\${real_parent#"$real_base/"}
    case "$rest" in
      files/*/*|*/files/*/*) ;;
      files/*) [ -d "$base/files" ] && [ ! -L "$base/files" ] && [ -d "$base/$rest" ] && [ ! -L "$base/$rest" ] && allowed=1 && break ;;
      */files/*)
        sess=\${rest%%/files/*}
        case "$sess" in ""|*/*) ;; *)
          [ -d "$base/$sess" ] && [ ! -L "$base/$sess" ] && [ -d "$base/$sess/files" ] && [ ! -L "$base/$sess/files" ] && [ -d "$base/$rest" ] && [ ! -L "$base/$rest" ] && allowed=1 && break ;;
        esac ;;
    esac ;;
  esac
done
[ "$allowed" -eq 1 ] || exit 1
size=$( (stat -c%s -- "$real_path" 2>/dev/null || stat -f%z -- "$real_path" 2>/dev/null || wc -c < "$real_path") | tr -d "[:space:]" )
case "$size" in ""|*[!0-9]*) exit 1 ;; esac
[ "$size" -gt 0 ] && [ "$size" -le ${HERDR_MAX_PUT_BYTES} ] || exit 1
exec cat -- "$real_path"`

export type HerdrAttachmentImageClient = {
  getSnapshot(): Pick<HerdrSnapshot, 'socketPath' | 'terminals'>
  machineExec(opts: HerdrExecOptions): Promise<HerdrExecResult>
}

export type HerdrAttachmentImageReader = {
  read(
    terminalAddress: string,
    candidatePath: string,
    options?: { thumbnail?: boolean },
  ): Promise<string | undefined>
  clear(): void
}

type ReaderOptions = {
  client: HerdrAttachmentImageClient
  home?: string
  env?: Record<string, string | undefined>
  resizeImage?: (bytes: Buffer, maxEdge: number) => string | undefined
}

function realNonSymlinkDir(dir: string): string | null {
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return null
  try {
    return realpathSync(dir)
  } catch {
    return null
  }
}

/** Verifies every hop from `baseDir` through `segments` is a real non-symlink child directory. */
function realNonSymlinkChain(
  baseDir: string,
  segments: readonly string[],
): string | null {
  let realCur = realNonSymlinkDir(baseDir)
  if (!realCur) return null
  let cur = baseDir
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null
    cur = join(cur, seg)
    const realNext = realNonSymlinkDir(cur)
    if (
      !realNext ||
      dirname(realNext) !== realCur ||
      basename(realNext) !== seg
    ) {
      return null
    }
    realCur = realNext
  }
  return realCur
}

function expandLocalPath(rawPath: string, home: string): string | null {
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    const rest = rawPath.slice(2)
    if (!rest || rest.startsWith('/') || rest.startsWith('\\')) return null
    return resolve(home, rest)
  }
  return isAbsolute(rawPath) ? resolve(rawPath) : null
}

function resolveLocalTarget(
  socketPath: string | null,
  parsed: ParsedHerdrAttachmentPath,
  home: string,
  env: Record<string, string | undefined>,
): string | null {
  const expanded = expandLocalPath(parsed.path, home)
  if (!expanded) return null
  const tidDir = dirname(expanded)
  const filesDir = dirname(tidDir)
  if (
    basename(expanded) !== parsed.name ||
    basename(tidDir) !== parsed.terminalId ||
    basename(filesDir) !== 'files'
  ) {
    return null
  }
  const candHops = parsed.session
    ? [parsed.session, 'files', parsed.terminalId]
    : ['files', parsed.terminalId]
  const candBase = parsed.session
    ? dirname(dirname(filesDir))
    : dirname(filesDir)
  if (basename(candBase) !== 'herdr-core') return null
  const realParent = realNonSymlinkChain(candBase, candHops)
  if (!realParent) return null

  const rootChains: Array<[string, readonly string[]]> = []
  const fileHops = parsed.session ? [parsed.session, 'files'] : ['files']
  if (socketPath && isAbsolute(socketPath) && socketPath.endsWith('.sock')) {
    const dir = dirname(socketPath)
    const sockSession = basename(socketPath, '.sock')
    const ok = SAFE_SESSION_RE.test(sockSession)
    if (
      ok &&
      basename(dirname(dir)) === 'herdr-core' &&
      basename(dir) === sockSession
    ) {
      rootChains.push([dirname(dir), [sockSession, 'files']])
    } else if (basename(dir) === 'herdr-core') {
      rootChains.push([dir, ['files']])
      if (ok) rootChains.push([dir, [sockSession, 'files']])
    } else if (ok) {
      rootChains.push([dir, ['files']])
    }
  }
  const state = env.XDG_STATE_HOME?.trim() || join(home, '.local', 'state')
  rootChains.push([join(state, 'herdr-core'), fileHops])
  const rt = env.XDG_RUNTIME_DIR?.trim()
  if (rt && isAbsolute(rt)) rootChains.push([join(rt, 'herdr-core'), fileHops])
  const uid = process.getuid?.()
  if (uid !== undefined) {
    rootChains.push([`/run/user/${uid}/herdr-core`, fileHops])
  }

  for (const [base, segs] of rootChains) {
    const realRoot = realNonSymlinkChain(base, segs)
    if (
      realRoot &&
      dirname(realParent) === realRoot &&
      basename(realParent) === parsed.terminalId
    ) {
      return join(realParent, parsed.name)
    }
  }
  return null
}

function readBoundedFd(fd: number, maxBytes: number): Buffer | null {
  const chunks: Buffer[] = []
  let total = 0
  while (true) {
    const left = maxBytes + 1 - total
    if (left <= 0) return null
    const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, left))
    const n = readSync(fd, buf, 0, buf.length, null)
    if (n <= 0) break
    total += n
    if (total > maxBytes) return null
    chunks.push(n === buf.length ? buf : buf.subarray(0, n))
  }
  return total <= 0
    ? null
    : chunks.length === 1
      ? chunks[0]!
      : Buffer.concat(chunks, total)
}

function encodeValidatedImage(
  bytes: Buffer,
  thumbnail: boolean,
  resizeImage?: ReaderOptions['resizeImage'],
): string | undefined {
  if (bytes.length <= 0 || bytes.length > HERDR_MAX_PUT_BYTES) return undefined
  const h = imageHeader(bytes)
  if (!h?.width || !h.height || h.width * h.height > MAX_PREVIEW_PIXELS) {
    return undefined
  }
  if (thumbnail && resizeImage && Math.max(h.width, h.height) > PREVIEW_EDGE) {
    const resized = resizeImage(bytes, PREVIEW_EDGE)
    if (resized?.startsWith('data:image/')) return resized
  }
  return rasterDataUrl(bytes)
}

/** Creates a stateful Herdr attachment image reader with a bounded 480px LRU thumbnail cache. */
export function createHerdrAttachmentImageReader(
  options: ReaderOptions,
): HerdrAttachmentImageReader {
  const cache = new Map<string, { value: string; bytes: number }>()
  let cacheBytes = 0
  const inFlight = new Map<string, Promise<string | undefined>>()
  const env = options.env ?? process.env
  const home = options.home ?? (env.HOME || env.USERPROFILE || homedir())
  const openFlags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0)

  const getCached = (key: string | null): string | undefined => {
    const entry = key ? cache.get(key) : undefined
    if (!key || !entry) return undefined
    cache.delete(key)
    cache.set(key, entry)
    return entry.value
  }

  const encodeAndCache = (
    bytes: Buffer,
    thumbnail: boolean,
    key: string | null,
  ): string | undefined => {
    const out = encodeValidatedImage(bytes, thumbnail, options.resizeImage)
    if (!out || !key) return out
    const size = Buffer.byteLength(out, 'utf8')
    if (size > MAX_THUMBNAIL_BYTES) return out
    const prev = cache.get(key)
    if (prev) {
      cacheBytes -= prev.bytes
      cache.delete(key)
    }
    while (
      cache.size > 0 &&
      (cache.size >= MAX_THUMBNAIL_ENTRIES ||
        cacheBytes + size > MAX_THUMBNAIL_BYTES)
    ) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cacheBytes -= cache.get(oldest)?.bytes ?? 0
      cache.delete(oldest)
    }
    cache.set(key, { value: out, bytes: size })
    cacheBytes += size
    return out
  }

  const readLocal = (
    socketPath: string | null,
    parsed: ParsedHerdrAttachmentPath,
    thumbnail: boolean,
  ): string | undefined => {
    const targetPath = resolveLocalTarget(socketPath, parsed, home, env)
    if (!targetPath) return undefined
    let fd: number | undefined
    try {
      fd = openSync(targetPath, openFlags)
      const st = fstatSync(fd)
      if (!st.isFile() || st.size <= 0 || st.size > HERDR_MAX_PUT_BYTES) return
      const key = thumbnail
        ? `local\0${targetPath}\0${st.mtimeMs}\0${st.size}\0${st.ino}`
        : null
      const hit = getCached(key)
      if (hit !== undefined) return hit
      const bytes = readBoundedFd(fd, HERDR_MAX_PUT_BYTES)
      return bytes ? encodeAndCache(bytes, thumbnail, key) : undefined
    } catch {
      return undefined
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  const readRemote = async (
    machine: string,
    parsed: ParsedHerdrAttachmentPath,
    thumbnail: boolean,
  ): Promise<string | undefined> => {
    const key = thumbnail ? `remote\0${machine}\0${parsed.path}` : null
    const hit = getCached(key)
    if (hit !== undefined) return hit
    try {
      const res = await options.client.machineExec({
        on: machine,
        argv: ['sh', '-c', REMOTE_READ_IMAGE_SCRIPT, '_', parsed.path],
        timeout: REMOTE_READ_TIMEOUT_SEC,
      })
      if (res.code !== 0 || res.timed_out || res.truncated) return undefined
      const raw = res.stdoutBytes
      const bytes = Buffer.isBuffer(raw)
        ? raw
        : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
      return encodeAndCache(bytes, thumbnail, key)
    } catch {
      return undefined
    }
  }

  return {
    read(terminalAddress, candidatePath, opts) {
      const thumbnail = opts?.thumbnail === true
      const parsed = parseHerdrAttachmentPath(candidatePath)
      if (!parsed || !isPreviewableRasterImageName(parsed.name)) {
        return Promise.resolve(undefined)
      }
      const snapshot = options.client.getSnapshot()
      const terminal = snapshot.terminals.find(
        (t) => t.address === terminalAddress,
      )
      if (!terminal) return Promise.resolve(undefined)
      const flightKey = `${terminalAddress}\0${parsed.path}\0${thumbnail ? '1' : '0'}`
      const existing = inFlight.get(flightKey)
      if (existing) return existing
      const promise = (
        terminal.machine === null
          ? Promise.resolve(readLocal(snapshot.socketPath, parsed, thumbnail))
          : readRemote(terminal.machine, parsed, thumbnail)
      ).finally(() => {
        if (inFlight.get(flightKey) === promise) inFlight.delete(flightKey)
      })
      inFlight.set(flightKey, promise)
      return promise
    },
    clear() {
      cache.clear()
      cacheBytes = 0
      inFlight.clear()
    },
  }
}

/** One-shot helper for reading a single Herdr attachment image without a long-lived cache. */
export function readHerdrAttachmentImage(
  client: HerdrAttachmentImageClient,
  terminalAddress: string,
  candidatePath: string,
  options?: Omit<ReaderOptions, 'client'> & { thumbnail?: boolean },
): Promise<string | undefined> {
  return createHerdrAttachmentImageReader({ client, ...options }).read(
    terminalAddress,
    candidatePath,
    { thumbnail: options?.thumbnail },
  )
}
