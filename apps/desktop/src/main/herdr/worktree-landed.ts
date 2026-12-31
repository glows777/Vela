/**
 * Git worktree landed-commit verification with persistent on-disk `(headSha, baseSha)`
 * JSON caching. Detects fast-forward, merge-commit ancestry, and squash-merge / rebase
 * patch-equivalence (`git merge-tree --write-tree`, with `git cherry` fallback for Git < 2.38).
 * Strictly Electron-free so main, bridge, and tests can share it directly.
 */

import { randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { HerdrWorktreeLandedState } from '../../shared/herdr-worktree.ts'
import {
  type CacheableLandedReason,
  extractMergeTreeConflictPaths,
  HEX_SHA_RE,
  type LandedCheckComputation,
  MAX_EVIDENCE_PATHS,
  tryZeroWriteShortCircuit,
  type WorktreeGitExecResult,
  type WorktreeGitRunner,
} from './worktree-landed-probe.ts'

export type { WorktreeGitExecResult, WorktreeGitRunner }

type LandedCacheEntry = {
  landed: boolean
  reason: CacheableLandedReason
  updatedAtMs: number
  mergeBaseSha?: string
  evidencePaths?: string[]
}

type LandedCacheFile = {
  version: 1
  entries: Record<string, LandedCacheEntry>
}

export type WorktreeLandedCacheOptions = {
  cacheFilePath?: string
  home?: string
  userDataDir?: string
  maxEntries?: number
  now?: () => number
}

const DEFAULT_MAX_ENTRIES = 512
const CACHE_FILENAME = 'herdr-worktree-landed-cache.json'
const CACHEABLE_REASONS = new Set<CacheableLandedReason>([
  'same_commit',
  'ancestor',
  'patch_equivalent',
  'unmerged',
])

function resolveDefaultCachePath(options?: WorktreeLandedCacheOptions): string {
  if (options?.cacheFilePath?.trim()) {
    return path.resolve(options.cacheFilePath.trim())
  }
  const baseDir = options?.userDataDir?.trim()
    ? path.resolve(options.userDataDir.trim())
    : path.join(path.resolve(options?.home?.trim() || homedir()), '.vela')
  return path.join(baseDir, CACHE_FILENAME)
}

function cacheKey(headSha: string, baseSha: string): string {
  return `${headSha.toLowerCase()}:${baseSha.toLowerCase()}`
}

function isCacheableEntry(value: unknown): value is LandedCacheEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const rec = value as Record<string, unknown>
  if (
    typeof rec.landed !== 'boolean' ||
    typeof rec.reason !== 'string' ||
    !CACHEABLE_REASONS.has(rec.reason as CacheableLandedReason) ||
    typeof rec.updatedAtMs !== 'number' ||
    !Number.isFinite(rec.updatedAtMs)
  ) {
    return false
  }
  if (
    rec.mergeBaseSha !== undefined &&
    (typeof rec.mergeBaseSha !== 'string' || !HEX_SHA_RE.test(rec.mergeBaseSha))
  ) {
    return false
  }
  if (
    rec.evidencePaths !== undefined &&
    (!Array.isArray(rec.evidencePaths) ||
      rec.evidencePaths.length > MAX_EVIDENCE_PATHS ||
      !rec.evidencePaths.every(
        (item) => typeof item === 'string' && item.length > 0,
      ))
  ) {
    return false
  }
  return true
}

function readDiskEntries(filePath: string): Map<string, LandedCacheEntry> {
  const out = new Map<string, LandedCacheEntry>()
  const st = lstatSync(filePath, { throwIfNoEntry: false })
  if (!st) return out
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(
      `Refusing to read worktree landed cache from non-regular file or symlink: ${filePath}`,
    )
  }
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return out
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return out
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    (parsed as { version?: unknown }).version !== 1 ||
    typeof (parsed as { entries?: unknown }).entries !== 'object' ||
    (parsed as { entries?: unknown }).entries === null
  ) {
    return out
  }
  const entries = (parsed as { entries: Record<string, unknown> }).entries
  for (const [key, entry] of Object.entries(entries)) {
    const [head, base] = key.split(':')
    if (!head || !base || !HEX_SHA_RE.test(head) || !HEX_SHA_RE.test(base)) {
      continue
    }
    if (isCacheableEntry(entry)) {
      out.set(cacheKey(head, base), entry)
    }
  }
  return out
}

function pruneEntries(
  map: Map<string, LandedCacheEntry>,
  maxEntries: number,
): Map<string, LandedCacheEntry> {
  if (map.size <= maxEntries) return map
  const sorted = [...map.entries()].sort(
    (a, b) => b[1].updatedAtMs - a[1].updatedAtMs,
  )
  return new Map(sorted.slice(0, maxEntries))
}

export function atomicWritePrivateUtf8(
  filePath: string,
  content: string,
): void {
  const dir = path.dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const existing = lstatSync(filePath, { throwIfNoEntry: false })
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(
      `Refusing to overwrite symlink or non-regular file: ${filePath}`,
    )
  }
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  )
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0)
  let fd: number | undefined
  try {
    fd = openSync(tmpPath, flags, 0o600)
    writeFileSync(fd, content, 'utf8')
    closeSync(fd)
    fd = undefined
    renameSync(tmpPath, filePath)
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close cleanup failure.
      }
    }
    try {
      unlinkSync(tmpPath)
    } catch {
      // Ignore temp file cleanup failure.
    }
    throw error
  }
}

function atomicWriteJson0600(filePath: string, payload: LandedCacheFile): void {
  atomicWritePrivateUtf8(filePath, `${JSON.stringify(payload, null, 2)}\n`)
}

/**
 * Persistent bounded `(headSha, baseSha)` cache for Git landed-commit checks.
 * Reloads when the on-disk file changes so multiple instances share cached results.
 */
export class WorktreeLandedCache {
  readonly filePath: string
  private readonly maxEntries: number
  private readonly now: () => number
  private entries = new Map<string, LandedCacheEntry>()
  private loadedSig: string | null = null
  private writeChain: Promise<void> = Promise.resolve()

  constructor(options?: WorktreeLandedCacheOptions) {
    this.filePath = resolveDefaultCachePath(options)
    this.maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_ENTRIES)
    this.now = options?.now ?? Date.now
  }

  private syncFromDisk(): void {
    let sig: string | null = null
    try {
      const st = statSync(this.filePath)
      sig = `${st.mtimeMs}:${st.size}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (this.loadedSig !== null) {
          this.entries.clear()
          this.loadedSig = null
        }
        return
      }
      throw error
    }
    if (sig === this.loadedSig) return
    this.entries = pruneEntries(readDiskEntries(this.filePath), this.maxEntries)
    this.loadedSig = sig
  }

  get(
    headSha: string,
    baseSha: string,
  ): { landed: boolean; reason: CacheableLandedReason } | null {
    if (!HEX_SHA_RE.test(headSha) || !HEX_SHA_RE.test(baseSha)) return null
    this.syncFromDisk()
    const entry = this.entries.get(cacheKey(headSha, baseSha))
    if (!entry) return null
    return { landed: entry.landed, reason: entry.reason }
  }

  /**
   * Finds the newest cached unmerged conflict-evidence record for `headSha` so
   * subsequent `main` advances that do not touch those evidence paths skip
   * `merge-tree` and `merge-file` completely.
   */
  findLatestUnmergedEvidence(headSha: string): {
    baseSha: string
    mergeBaseSha: string
    evidencePaths: string[]
  } | null {
    if (!HEX_SHA_RE.test(headSha)) return null
    this.syncFromDisk()
    const prefix = `${headSha.toLowerCase()}:`
    let best: {
      baseSha: string
      mergeBaseSha: string
      evidencePaths: string[]
      updatedAtMs: number
    } | null = null
    for (const [key, entry] of this.entries) {
      if (
        !key.startsWith(prefix) ||
        entry.landed ||
        entry.reason !== 'unmerged' ||
        !entry.mergeBaseSha ||
        !entry.evidencePaths ||
        entry.evidencePaths.length === 0
      ) {
        continue
      }
      const baseSha = key.slice(prefix.length)
      if (!HEX_SHA_RE.test(baseSha)) continue
      if (!best || entry.updatedAtMs > best.updatedAtMs) {
        best = {
          baseSha,
          mergeBaseSha: entry.mergeBaseSha,
          evidencePaths: [...entry.evidencePaths],
          updatedAtMs: entry.updatedAtMs,
        }
      }
    }
    return best
      ? {
          baseSha: best.baseSha,
          mergeBaseSha: best.mergeBaseSha,
          evidencePaths: best.evidencePaths,
        }
      : null
  }

  async set(
    headSha: string,
    baseSha: string,
    value: LandedCheckComputation,
  ): Promise<void> {
    if (!HEX_SHA_RE.test(headSha) || !HEX_SHA_RE.test(baseSha)) return
    const key = cacheKey(headSha, baseSha)
    const normalizedEvidence =
      value.evidencePaths && value.evidencePaths.length > 0
        ? value.evidencePaths.slice(0, MAX_EVIDENCE_PATHS)
        : undefined
    const entry: LandedCacheEntry = {
      landed: value.landed,
      reason: value.reason,
      updatedAtMs: this.now(),
      ...(value.mergeBaseSha && HEX_SHA_RE.test(value.mergeBaseSha)
        ? { mergeBaseSha: value.mergeBaseSha.toLowerCase() }
        : {}),
      ...(normalizedEvidence ? { evidencePaths: normalizedEvidence } : {}),
    }
    const run = this.writeChain.then(() => {
      const merged = readDiskEntries(this.filePath)
      for (const [k, existing] of this.entries) {
        const disk = merged.get(k)
        if (!disk || existing.updatedAtMs > disk.updatedAtMs) {
          merged.set(k, existing)
        }
      }
      merged.set(key, entry)
      const pruned = pruneEntries(merged, this.maxEntries)
      const record: Record<string, LandedCacheEntry> = {}
      for (const [k, v] of pruned) record[k] = v
      atomicWriteJson0600(this.filePath, { version: 1, entries: record })
      this.entries = pruned
      try {
        const st = statSync(this.filePath)
        this.loadedSig = `${st.mtimeMs}:${st.size}`
      } catch {
        this.loadedSig = null
      }
    })
    this.writeChain = run.catch(() => undefined)
    await run
  }
}

function isMergeTreeUnsupportedError(stderr: string): boolean {
  const lower = stderr.toLowerCase()
  return (
    lower.includes('unknown option') ||
    lower.includes('unrecognized option') ||
    lower.includes('usage: git merge-tree')
  )
}

async function checkPatchEquivalence(
  runGit: WorktreeGitRunner,
  worktreePath: string,
  headSha: string,
  baseSha: string,
  cache?: WorktreeLandedCache,
): Promise<LandedCheckComputation | null> {
  // Read-only merge-base lookup enables both cached evidence reuse and zero-write short-circuits.
  let mergeBaseSha: string | undefined
  const mbRes = await runGit(['merge-base', baseSha, headSha], worktreePath)
  if (!mbRes.timedOut && mbRes.code === 0) {
    const candidate = mbRes.stdout.trim()
    if (HEX_SHA_RE.test(candidate)) {
      mergeBaseSha = candidate.toLowerCase()
    }
  }

  if (mergeBaseSha && cache) {
    const prevEvidence = cache.findLatestUnmergedEvidence(headSha)
    if (
      prevEvidence &&
      prevEvidence.mergeBaseSha.toLowerCase() === mergeBaseSha &&
      prevEvidence.baseSha.toLowerCase() !== baseSha.toLowerCase()
    ) {
      const diffEvidence = await runGit(
        [
          'diff',
          '--name-only',
          '-z',
          prevEvidence.baseSha,
          baseSha,
          '--',
          ...prevEvidence.evidencePaths,
        ],
        worktreePath,
      )
      if (
        !diffEvidence.timedOut &&
        diffEvidence.code === 0 &&
        diffEvidence.stdout === ''
      ) {
        return {
          landed: false,
          reason: 'unmerged',
          mergeBaseSha,
          evidencePaths: prevEvidence.evidencePaths,
        }
      }
    }
  }

  if (mergeBaseSha) {
    const shortCircuit = await tryZeroWriteShortCircuit(
      runGit,
      worktreePath,
      headSha,
      baseSha,
      mergeBaseSha,
    )
    if (shortCircuit) return shortCircuit
  }

  const baseTreeRes = await runGit(
    ['rev-parse', '--verify', `${baseSha}^{tree}`],
    worktreePath,
  )
  if (baseTreeRes.timedOut || baseTreeRes.code !== 0) return null
  const baseTree = baseTreeRes.stdout.trim()
  if (!HEX_SHA_RE.test(baseTree)) return null

  let mergeRes = await runGit(
    ['merge-tree', '--write-tree', '--no-messages', baseSha, headSha],
    worktreePath,
  )
  if (
    !mergeRes.timedOut &&
    mergeRes.code !== 0 &&
    mergeRes.code !== 1 &&
    isMergeTreeUnsupportedError(mergeRes.stderr)
  ) {
    // Older Git 2.38+ without --no-messages, or Git < 2.38 without --write-tree.
    const retry = await runGit(
      ['merge-tree', '--write-tree', baseSha, headSha],
      worktreePath,
    )
    if (
      !retry.timedOut &&
      retry.code !== 0 &&
      retry.code !== 1 &&
      isMergeTreeUnsupportedError(retry.stderr)
    ) {
      const cherryRes = await runGit(['cherry', baseSha, headSha], worktreePath)
      if (cherryRes.timedOut || cherryRes.code !== 0) return null
      const hasUnlandedCommit = cherryRes.stdout
        .split(/\r?\n/)
        .some((line) => line.startsWith('+ '))
      return hasUnlandedCommit
        ? { landed: false, reason: 'unmerged' }
        : { landed: true, reason: 'patch_equivalent' }
    }
    mergeRes = retry
  }

  if (mergeRes.timedOut) return null
  if (mergeRes.code === 1) {
    // Merge conflict means headSha introduces changes not already present in baseSha.
    const conflictPaths = extractMergeTreeConflictPaths(mergeRes.stdout)
    return {
      landed: false,
      reason: 'unmerged',
      ...(mergeBaseSha && conflictPaths.length > 0
        ? { mergeBaseSha, evidencePaths: conflictPaths }
        : {}),
    }
  }
  if (mergeRes.code !== 0) return null

  const mergedTree = mergeRes.stdout.split(/\r?\n/, 1)[0]?.trim() ?? ''
  if (!HEX_SHA_RE.test(mergedTree)) return null
  return mergedTree.toLowerCase() === baseTree.toLowerCase()
    ? { landed: true, reason: 'patch_equivalent' }
    : { landed: false, reason: 'unmerged' }
}

/**
 * Checks whether a Git worktree's state is completely landed on `baseRef` (`baseSha`).
 * Clean tree is mandatory; caches immutable `(headSha, baseSha)` results on disk.
 */
export async function checkWorktreeLanded(input: {
  runGit: WorktreeGitRunner
  worktreePath: string
  dirty: boolean
  headSha: string | null
  baseRef: string | null
  baseSha: string | null
  cache?: WorktreeLandedCache
}): Promise<HerdrWorktreeLandedState> {
  const { runGit, worktreePath, dirty, headSha, baseRef, baseSha, cache } =
    input
  if (dirty) {
    return {
      landed: false,
      reason: 'dirty',
      headSha,
      baseRef,
      baseSha,
      cached: false,
    }
  }
  if (!headSha || !HEX_SHA_RE.test(headSha)) {
    return {
      landed: false,
      reason: 'unknown',
      headSha,
      baseRef,
      baseSha,
      cached: false,
    }
  }
  if (!baseRef || !baseSha || !HEX_SHA_RE.test(baseSha)) {
    return {
      landed: false,
      reason: 'no_base',
      headSha,
      baseRef,
      baseSha,
      cached: false,
    }
  }

  const cached = cache?.get(headSha, baseSha)
  if (cached) {
    return {
      landed: cached.landed,
      reason: cached.reason,
      headSha,
      baseRef,
      baseSha,
      cached: true,
    }
  }

  if (headSha.toLowerCase() === baseSha.toLowerCase()) {
    const result = { landed: true, reason: 'same_commit' as const }
    await cache?.set(headSha, baseSha, result)
    return { ...result, headSha, baseRef, baseSha, cached: false }
  }

  const ancestorRes = await runGit(
    ['merge-base', '--is-ancestor', headSha, baseSha],
    worktreePath,
  )
  if (ancestorRes.timedOut) {
    return {
      landed: false,
      reason: 'unknown',
      headSha,
      baseRef,
      baseSha,
      cached: false,
    }
  }
  if (ancestorRes.code === 0) {
    const result = { landed: true, reason: 'ancestor' as const }
    await cache?.set(headSha, baseSha, result)
    return { ...result, headSha, baseRef, baseSha, cached: false }
  }
  if (ancestorRes.code !== 1) {
    return {
      landed: false,
      reason: 'unknown',
      headSha,
      baseRef,
      baseSha,
      cached: false,
    }
  }

  const patchResult = await checkPatchEquivalence(
    runGit,
    worktreePath,
    headSha,
    baseSha,
    cache,
  )
  if (!patchResult) {
    return {
      landed: false,
      reason: 'unknown',
      headSha,
      baseRef,
      baseSha,
      cached: false,
    }
  }
  await cache?.set(headSha, baseSha, patchResult)
  return {
    landed: patchResult.landed,
    reason: patchResult.reason,
    headSha,
    baseRef,
    baseSha,
    cached: false,
  }
}
