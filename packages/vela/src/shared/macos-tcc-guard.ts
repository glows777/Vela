/**
 * macOS TCC-protected symlink traversal guard (`~/Documents`, `~/Desktop`,
 * `~/Downloads`, and iCloud `~/Library/Mobile Documents`).
 *
 * Inspects symlink chains purely via `lstat`/`readlink` before any `stat`,
 * `realpath`, or `readdir` touches a TCC-protected root. When a symlink targets
 * a protected root on macOS, runs a bounded isolated `/bin/ls -f` child-process
 * probe with TTL caching (and single-flight deduplication for async callers) so
 * screen-locked TCC prompts never freeze Node's event loop or exhaust the
 * 4-thread libuv I/O pool.
 */

import { spawn, spawnSync } from 'node:child_process'
import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { lstat, readlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

const MAX_SYMLINK_HOPS = 32
const DEFAULT_PROBE_TIMEOUT_MS = 2_000
const DEFAULT_CACHE_TTL_MS = 60_000
const MAX_CACHE_ENTRIES = 64

const TCC_RELATIVE_ROOTS: readonly (readonly string[])[] = [
  ['Documents'],
  ['Desktop'],
  ['Downloads'],
  ['Library', 'Mobile Documents'],
]

export type MacTccCacheEntry = {
  accessible: boolean
  expiresAt: number
}

export type MacTccGuardOptions = {
  platform?: NodeJS.Platform
  homeDir?: string
  checkDirectPath?: boolean
  timeoutMs?: number
  ttlMs?: number
  now?: () => number
  cache?: Map<string, MacTccCacheEntry>
  probeSync?: (tccRoot: string, timeoutMs: number) => boolean
  probeAsync?: (tccRoot: string, timeoutMs: number) => Promise<boolean>
}

const defaultCache = new Map<string, MacTccCacheEntry>()
const inflightByCache = new WeakMap<
  Map<string, MacTccCacheEntry>,
  Map<string, Promise<boolean>>
>()

function getInflightMap(
  cache: Map<string, MacTccCacheEntry>,
): Map<string, Promise<boolean>> {
  let map = inflightByCache.get(cache)
  if (!map) {
    map = new Map<string, Promise<boolean>>()
    inflightByCache.set(cache, map)
  }
  return map
}

type ProtectedRoot = {
  category: number
  root: string
  lower: string
}

function collectProtectedRoots(homeDir: string): ProtectedRoot[] {
  const bases = new Set<string>()
  const resolvedHome = path.resolve(homeDir)
  bases.add(resolvedHome)
  try {
    bases.add(realpathSync(resolvedHome))
  } catch {
    // Non-existent or virtual homeDir: match against the lexical path only.
  }
  const roots: ProtectedRoot[] = []
  for (const base of bases) {
    for (let i = 0; i < TCC_RELATIVE_ROOTS.length; i++) {
      const root = path.join(base, ...TCC_RELATIVE_ROOTS[i]!)
      roots.push({ category: i, root, lower: root.toLowerCase() })
    }
  }
  return roots
}

function matchProtectedRoot(
  targetPath: string,
  protectedRoots: readonly ProtectedRoot[],
): ProtectedRoot | null {
  const normalized = path.resolve(targetPath)
  const lower = normalized.toLowerCase()
  for (const entry of protectedRoots) {
    if (lower === entry.lower || lower.startsWith(`${entry.lower}/`)) {
      return entry
    }
  }
  return null
}

function resolveEffectiveHome(homeDir?: string): string {
  return homeDir?.trim() || process.env.HOME?.trim() || homedir()
}

function readCached(
  cache: Map<string, MacTccCacheEntry>,
  key: string,
  nowMs: number,
): boolean | undefined {
  const entry = cache.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= nowMs) {
    cache.delete(key)
    return undefined
  }
  return entry.accessible
}

function writeCached(
  cache: Map<string, MacTccCacheEntry>,
  key: string,
  accessible: boolean,
  expiresAt: number,
): void {
  cache.delete(key)
  cache.set(key, { accessible, expiresAt })
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

function defaultProbeSync(tccRoot: string, timeoutMs: number): boolean {
  const res = spawnSync('/bin/ls', ['-f', tccRoot], {
    stdio: 'ignore',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  })
  return !res.error && res.signal === null && res.status === 0
}

function defaultProbeAsync(
  tccRoot: string,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn('/bin/ls', ['-f', tccRoot], {
        stdio: 'ignore',
      })
    } catch {
      resolve(false)
      return
    }

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // Process already exited.
      }
      finish(false)
    }, timeoutMs)
    timer.unref?.()

    child.once('error', () => finish(false))
    child.once('close', (code, signal) => {
      finish(code === 0 && signal === null)
    })
  })
}

function isMissingOrNonDirError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function shouldProbeMatchedRoot(
  matched: ProtectedRoot | null,
  directCategory: number | null,
  checkDirectPath: boolean,
): matched is ProtectedRoot {
  if (!matched) return false
  if (checkDirectPath) return true
  return directCategory === null || matched.category !== directCategory
}

function resolveSymlinkStep(
  rawTarget: string,
  resolved: string,
  segments: string[],
  protectedRoots: readonly ProtectedRoot[],
  directCategory: number | null,
  checkDirectPath: boolean,
): { probeRoot: string | null } {
  const target = path.isAbsolute(rawTarget)
    ? path.resolve(rawTarget)
    : path.resolve(resolved, rawTarget)
  const fullTarget =
    segments.length > 0 ? path.resolve(target, ...segments) : target
  const matched =
    matchProtectedRoot(target, protectedRoots) ??
    matchProtectedRoot(fullTarget, protectedRoots)
  const probeRoot = shouldProbeMatchedRoot(
    matched,
    directCategory,
    checkDirectPath,
  )
    ? matched.root
    : null
  const nextSegments = fullTarget.split('/').filter(Boolean)
  segments.splice(0, segments.length, ...nextSegments)
  return { probeRoot }
}

function initGuardWalk(
  candidatePath: string,
  options?: MacTccGuardOptions,
): {
  protectedRoots: ProtectedRoot[]
  checkDirectPath: boolean
  directMatch: ProtectedRoot | null
  directCategory: number | null
  segments: string[]
} | null {
  const platform = options?.platform ?? process.platform
  if (platform !== 'darwin') return null
  const effectiveHome = resolveEffectiveHome(options?.homeDir)
  if (!effectiveHome) return null
  const protectedRoots = collectProtectedRoots(effectiveHome)
  const checkDirectPath = options?.checkDirectPath === true
  const initialPath = path.resolve(candidatePath)
  const directMatch = matchProtectedRoot(initialPath, protectedRoots)
  return {
    protectedRoots,
    checkDirectPath,
    directMatch,
    directCategory: directMatch?.category ?? null,
    segments: initialPath.split('/').filter(Boolean),
  }
}

/**
 * Synchronously checks whether traversing `candidatePath` is safe on macOS
 * without hanging on an ungranted TCC prompt.
 */
export function isMacTccSymlinkSafeSync(
  candidatePath: string,
  options?: MacTccGuardOptions,
): boolean {
  const walk = initGuardWalk(candidatePath, options)
  if (!walk) return true
  const {
    protectedRoots,
    checkDirectPath,
    directMatch,
    directCategory,
    segments,
  } = walk
  const probeRoot = (tccRoot: string): boolean => {
    const cache = options?.cache ?? defaultCache
    const now = options?.now ?? Date.now
    const nowMs = now()
    const key = tccRoot.toLowerCase()
    const cached = readCached(cache, key, nowMs)
    if (cached !== undefined) return cached
    const timeoutMs = Math.max(
      10,
      options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
    )
    const ttlMs = Math.max(0, options?.ttlMs ?? DEFAULT_CACHE_TTL_MS)
    const accessible = (options?.probeSync ?? defaultProbeSync)(
      tccRoot,
      timeoutMs,
    )
    writeCached(cache, key, accessible, nowMs + ttlMs)
    return accessible
  }

  if (checkDirectPath && directMatch && !probeRoot(directMatch.root)) {
    return false
  }

  let resolved = '/'
  let hops = 0
  while (segments.length > 0) {
    const seg = segments.shift()!
    const nextPath = resolved === '/' ? `/${seg}` : `${resolved}/${seg}`

    let info: ReturnType<typeof lstatSync>
    try {
      info = lstatSync(nextPath)
    } catch (error) {
      return isMissingOrNonDirError(error)
    }

    if (!info.isSymbolicLink()) {
      resolved = nextPath
      continue
    }

    if (++hops > MAX_SYMLINK_HOPS) return false
    let rawTarget: string
    try {
      rawTarget = readlinkSync(nextPath)
    } catch {
      return false
    }
    const step = resolveSymlinkStep(
      rawTarget,
      resolved,
      segments,
      protectedRoots,
      directCategory,
      checkDirectPath,
    )
    if (step.probeRoot && !probeRoot(step.probeRoot)) return false
    resolved = '/'
  }

  return true
}

/**
 * Asynchronously checks whether traversing `candidatePath` is safe on macOS
 * without blocking Node's event loop or libuv worker threads on a TCC prompt.
 */
export async function isMacTccSymlinkSafe(
  candidatePath: string,
  options?: MacTccGuardOptions,
): Promise<boolean> {
  const walk = initGuardWalk(candidatePath, options)
  if (!walk) return true
  const {
    protectedRoots,
    checkDirectPath,
    directMatch,
    directCategory,
    segments,
  } = walk
  const probeRoot = async (tccRoot: string): Promise<boolean> => {
    const cache = options?.cache ?? defaultCache
    const now = options?.now ?? Date.now
    const nowMs = now()
    const key = tccRoot.toLowerCase()
    const cached = readCached(cache, key, nowMs)
    if (cached !== undefined) return cached

    const inflight = getInflightMap(cache)
    const existing = inflight.get(key)
    if (existing) return existing

    const timeoutMs = Math.max(
      10,
      options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
    )
    const ttlMs = Math.max(0, options?.ttlMs ?? DEFAULT_CACHE_TTL_MS)
    const runProbe = (options?.probeAsync ?? defaultProbeAsync)(
      tccRoot,
      timeoutMs,
    ).then((accessible) => {
      writeCached(cache, key, accessible, now() + ttlMs)
      return accessible
    })

    inflight.set(key, runProbe)
    try {
      return await runProbe
    } finally {
      if (inflight.get(key) === runProbe) {
        inflight.delete(key)
      }
    }
  }

  if (checkDirectPath && directMatch && !(await probeRoot(directMatch.root))) {
    return false
  }

  let resolved = '/'
  let hops = 0
  while (segments.length > 0) {
    const seg = segments.shift()!
    const nextPath = resolved === '/' ? `/${seg}` : `${resolved}/${seg}`

    let info: Awaited<ReturnType<typeof lstat>>
    try {
      info = await lstat(nextPath)
    } catch (error) {
      return isMissingOrNonDirError(error)
    }

    if (!info.isSymbolicLink()) {
      resolved = nextPath
      continue
    }

    if (++hops > MAX_SYMLINK_HOPS) return false
    let rawTarget: string
    try {
      rawTarget = await readlink(nextPath)
    } catch {
      return false
    }
    const step = resolveSymlinkStep(
      rawTarget,
      resolved,
      segments,
      protectedRoots,
      directCategory,
      checkDirectPath,
    )
    if (step.probeRoot && !(await probeRoot(step.probeRoot))) return false
    resolved = '/'
  }

  return true
}
