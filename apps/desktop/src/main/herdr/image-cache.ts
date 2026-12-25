/**
 * Electron-free local image containment, bounded `O_NOFOLLOW` reading, magic-byte
 * raster validation, 480px LRU thumbnail caching, and shared remote POSIX shell snippets.
 * Shared across `attachment-images.ts`, `assistant-images.ts`, and `workspace-images.ts`.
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
  type Stats,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path'
import type { HerdrExecOptions, HerdrExecResult } from '../../shared/herdr.ts'
import { HERDR_MAX_PUT_BYTES } from '../../shared/herdr.ts'
import type { ParsedHerdrAttachmentPath } from '../../shared/herdr-attachments.ts'
import { imageHeader, rasterDataUrl } from '../image-data.ts'
import { isStrictlyInside } from './safe-fs.ts'

const PREVIEW_EDGE = 480
const MAX_PREVIEW_PIXELS = 32_000_000
const MAX_THUMBNAIL_ENTRIES = 32
const MAX_THUMBNAIL_BYTES = 16 * 1024 * 1024
const REMOTE_READ_TIMEOUT_SEC = 10
const READ_CHUNK_BYTES = 256 * 1024
const SAFE_SESSION_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0/DEL control chars in root paths
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

export type ImageResizer = (
  bytes: Buffer,
  maxEdge: number,
) => string | undefined

/** Shared POSIX `sh` allowlist check for `herdr-core/(<session>/)?files/<tid>` directories. */
export const REMOTE_HERDR_FILES_ALLOW_SNIPPET = `uid=$(id -u 2>/dev/null || true); run_base=""
case "$uid" in ""|*[!0-9]*) ;; *) run_base="/run/user/$uid/herdr-core" ;; esac
for base in "\${HOME:+\${HOME}/.local/state/herdr-core}" "\${XDG_STATE_HOME:+\${XDG_STATE_HOME}/herdr-core}" "\${XDG_RUNTIME_DIR:+\${XDG_RUNTIME_DIR}/herdr-core}" "$run_base"; do
  case "$base" in /*) [ -d "$base" ] && [ ! -L "$base" ] || continue ;; *) continue ;; esac
  real_base=$(cd -P -- "$base" 2>/dev/null && pwd -P) || continue
  case "$real_parent" in "$real_base/files/"*|"$real_base/"*"/files/"*)
    rest=\${real_parent#"$real_base/"}
    case "$rest" in
      files/*/*|*/files/*/*) ;;
      files/*) [ -d "$base/files" ] && [ ! -L "$base/files" ] && [ -d "$base/$rest" ] && [ ! -L "$base/$rest" ] && [ ! -L "$parent" ] && { [ "$parent" = "$base/$rest" ] || [ "$parent" = "$real_parent" ]; } && allowed=1 && break ;;
      */files/*)
        sess=\${rest%%/files/*}
        case "$sess" in ""|*/*) ;; *)
          [ -d "$base/$sess" ] && [ ! -L "$base/$sess" ] && [ -d "$base/$sess/files" ] && [ ! -L "$base/$sess/files" ] && [ -d "$base/$rest" ] && [ ! -L "$base/$rest" ] && [ ! -L "$parent" ] && { [ "$parent" = "$base/$rest" ] || [ "$parent" = "$real_parent" ]; } && allowed=1 && break ;;
        esac ;;
    esac ;;
  esac
done`

/** Shared POSIX `sh` size cap check and streaming footer for `$real_path`. */
export const REMOTE_SIZE_AND_CAT_SNIPPET = `[ "$allowed" -eq 1 ] || exit 1
size=$( (stat -c%s -- "$real_path" 2>/dev/null || stat -f%z -- "$real_path" 2>/dev/null || wc -c < "$real_path") | tr -d "[:space:]" )
case "$size" in ""|*[!0-9]*) exit 1 ;; esac
[ "$size" -gt 0 ] && [ "$size" -le ${HERDR_MAX_PUT_BYTES} ] || exit 1
exec cat -- "$real_path"`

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

/** Resolves and validates a local `herdr-core/(<session>/)?files/<tid>/<name>` attachment target. */
export function resolveLocalHerdrAttachmentTarget(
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

function safeRealpathDir(dir: string): string | null {
  const st = statSync(dir, { throwIfNoEntry: false })
  if (!st?.isDirectory()) return null
  try {
    return realpathSync(dir)
  } catch {
    return null
  }
}

function hasNoSymlinkHops(baseDir: string, targetPath: string): boolean {
  const rel = relative(baseDir, targetPath)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return false
  }
  let cur = baseDir
  for (const seg of rel.split(sep)) {
    if (!seg || seg === '.' || seg === '..') return false
    cur = join(cur, seg)
    const st = lstatSync(cur, { throwIfNoEntry: false })
    if (!st || st.isSymbolicLink()) return false
  }
  return true
}

/** Collects standard system temp directories without duplicates. */
export function collectSystemTempRoots(
  env: Record<string, string | undefined>,
  extra?: readonly string[],
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (dir: string | undefined) => {
    const trimmed = dir?.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }
  add('/tmp')
  add('/private/tmp')
  add(env.TMPDIR)
  add(tmpdir())
  if (extra) {
    for (const dir of extra) add(dir)
  }
  return out
}

/**
 * Resolves `rawPath` to a canonical non-symlink regular file strictly contained inside
 * at least one validated root in `allowedRoots`. Rejects `/`, bare `$HOME`, symlinks
 * anywhere below the matched root, and non-regular files (FIFOs, directories, devices).
 */
export function resolveContainedLocalImagePath(
  rawPath: string,
  allowedRoots: readonly string[],
  home: string,
): string | null {
  const expanded = expandLocalPath(rawPath, home)
  if (!expanded) return null

  const leafStat = lstatSync(expanded, { throwIfNoEntry: false })
  if (!leafStat || leafStat.isSymbolicLink() || !leafStat.isFile()) return null

  let realParent: string
  try {
    realParent = realpathSync(dirname(expanded))
  } catch {
    return null
  }
  const realTarget = join(realParent, basename(expanded))
  const realLeafStat = lstatSync(realTarget, { throwIfNoEntry: false })
  if (
    !realLeafStat ||
    realLeafStat.isSymbolicLink() ||
    !realLeafStat.isFile()
  ) {
    return null
  }

  const realHome = home ? safeRealpathDir(home) : null
  for (const root of allowedRoots) {
    if (!root || CONTROL_CHARS_RE.test(root)) continue
    if (root.split(/[/\\]/).includes('..')) continue
    const expandedRoot = expandLocalPath(root, home)
    if (!expandedRoot) continue
    const realRoot = safeRealpathDir(expandedRoot)
    if (!realRoot) continue
    // Never allow filesystem root `/` or bare `$HOME`.
    if (dirname(realRoot) === realRoot) continue
    if (realHome && realRoot === realHome) continue

    if (!isStrictlyInside(realRoot, realTarget)) continue
    if (!hasNoSymlinkHops(realRoot, realTarget)) continue
    const insideRaw =
      isStrictlyInside(expandedRoot, expanded) &&
      hasNoSymlinkHops(expandedRoot, expanded)
    const insideReal =
      isStrictlyInside(realRoot, expanded) &&
      hasNoSymlinkHops(realRoot, expanded)
    if (insideRaw || insideReal) return realTarget
  }
  return null
}

export function readBoundedFd(
  fd: number,
  maxBytes = HERDR_MAX_PUT_BYTES,
): Buffer | null {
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

/**
 * Opens a local file with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, verifies regular file
 * within `maxBytes`, and passes `(fd, stat)` to `fn`, always closing `fd`.
 */
export async function withLocalImageFd<T>(
  targetPath: string,
  fn: (fd: number, stat: Stats) => Promise<T | undefined> | T | undefined,
  maxBytes = HERDR_MAX_PUT_BYTES,
): Promise<T | undefined> {
  const openFlags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0)
  let fd: number | undefined
  try {
    fd = openSync(targetPath, openFlags)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return undefined
    return await fn(fd, st)
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function encodeValidatedImage(
  bytes: Buffer,
  thumbnail: boolean,
  resizeImage?: ImageResizer,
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

/** Formats a local image thumbnail cache key stamped with `mtimeMs`, `size`, and `ino`. */
export function formatLocalImageCacheKey(
  targetPath: string,
  stat: Pick<Stats, 'mtimeMs' | 'size' | 'ino'>,
): string {
  return `local\0${targetPath}\0${stat.mtimeMs}\0${stat.size}\0${stat.ino}`
}

/**
 * Returns a fast `mtimeMs:size` stamp for a local non-symlink regular file so
 * in-place overwrites immediately bust in-flight and preview cache keys.
 */
export function statLocalImageStamp(
  rawPath: string,
  home: string,
): string | null {
  const expanded = expandLocalPath(rawPath, home)
  if (!expanded) return null
  const st = lstatSync(expanded, { throwIfNoEntry: false })
  if (!st || st.isSymbolicLink() || !st.isFile()) return null
  return `${st.mtimeMs}:${st.size}`
}

export type ImageThumbnailCache = {
  get(key: string | null): string | undefined
  encodeAndCache(
    bytes: Buffer,
    thumbnail: boolean,
    key: string | null,
  ): string | undefined
  readLocalFile(targetPath: string, thumbnail: boolean): string | undefined
  dedupeInFlight(
    flightKey: string,
    run: () => Promise<string | undefined>,
  ): Promise<string | undefined>
  readRemoteExec(
    exec: (opts: HerdrExecOptions) => Promise<HerdrExecResult>,
    options: {
      machine: string
      argv: string[]
      thumbnail: boolean
      cacheKey: string | null
    },
  ): Promise<string | undefined>
  clear(): void
}

/** Creates a bounded 480px LRU thumbnail cache + local `O_NOFOLLOW` image reader + in-flight deduplicator. */
export function createImageThumbnailCache(
  resizeImage?: ImageResizer,
): ImageThumbnailCache {
  const cache = new Map<string, { value: string; bytes: number }>()
  let cacheBytes = 0
  const inFlight = new Map<string, Promise<string | undefined>>()
  const openFlags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0)

  const get = (key: string | null): string | undefined => {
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
    const out = encodeValidatedImage(bytes, thumbnail, resizeImage)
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

  const evictStaleLocalVersions = (targetPath: string, keepKey: string) => {
    const prefix = `local\0${targetPath}\0`
    for (const [existingKey, entry] of cache) {
      if (existingKey !== keepKey && existingKey.startsWith(prefix)) {
        cacheBytes -= entry.bytes
        cache.delete(existingKey)
      }
    }
  }

  const readLocalFile = (
    targetPath: string,
    thumbnail: boolean,
  ): string | undefined => {
    let fd: number | undefined
    try {
      fd = openSync(targetPath, openFlags)
      const st = fstatSync(fd)
      if (!st.isFile() || st.size <= 0 || st.size > HERDR_MAX_PUT_BYTES) return
      const key = thumbnail ? formatLocalImageCacheKey(targetPath, st) : null
      const hit = get(key)
      if (hit !== undefined) return hit
      const bytes = readBoundedFd(fd, HERDR_MAX_PUT_BYTES)
      if (!bytes) return undefined
      const encoded = encodeAndCache(bytes, thumbnail, key)
      if (encoded && key) evictStaleLocalVersions(targetPath, key)
      return encoded
    } catch {
      return undefined
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  const dedupeInFlight = (
    flightKey: string,
    run: () => Promise<string | undefined>,
  ): Promise<string | undefined> => {
    const existing = inFlight.get(flightKey)
    if (existing) return existing
    const promise = run().finally(() => {
      if (inFlight.get(flightKey) === promise) inFlight.delete(flightKey)
    })
    inFlight.set(flightKey, promise)
    return promise
  }

  const readRemoteExec = async (
    exec: (opts: HerdrExecOptions) => Promise<HerdrExecResult>,
    options: {
      machine: string
      argv: string[]
      thumbnail: boolean
      cacheKey: string | null
    },
  ): Promise<string | undefined> => {
    const hit = get(options.cacheKey)
    if (hit !== undefined) return hit
    try {
      const res = await exec({
        on: options.machine,
        argv: options.argv,
        timeout: REMOTE_READ_TIMEOUT_SEC,
      })
      if (res.code !== 0 || res.timed_out || res.truncated) return undefined
      const raw = res.stdoutBytes
      const bytes = Buffer.isBuffer(raw)
        ? raw
        : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
      return encodeAndCache(bytes, options.thumbnail, options.cacheKey)
    } catch {
      return undefined
    }
  }

  return {
    get,
    encodeAndCache,
    readLocalFile,
    dedupeInFlight,
    readRemoteExec,
    clear() {
      cache.clear()
      cacheBytes = 0
      inFlight.clear()
    },
  }
}
