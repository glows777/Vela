/**
 * Fail-closed custom `.vela/guards/` discovery, `0600` trusted-repo allowlist
 * (`<velaDir>/guards/trusted-repos.json`), POSIX ownership/permission checks,
 * and shared atomic file-write primitives for Vela's 5-engine safety guard.
 *
 * Security invariants:
 * - Never auto-executes repository `.vela/guards/` unless the canonical repo
 *   root is explicitly registered in the user-owned `0600` allowlist
 *   `<velaDir>/guards/trusted-repos.json`.
 * - Never auto-scans untrusted non-git directories (such as `/tmp`).
 * - Enforces POSIX `stat.uid === process.getuid()`, `(stat.mode & 0o022) === 0`
 *   on guard directories, scripts, and the allowlist file, plus user execute
 *   bit `(stat.mode & 0o100) !== 0` on `.sh` guard scripts.
 * - Never reads, writes, or touches `~/.agents/`.
 */

import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import {
  hasControlCharacters,
  isAbsoluteOrTildeRepoPath,
} from '../../shared/protocol/integrations-contract.ts'
import { isStrictlyInside, readLocalBoundedNoFollow } from '../herdr/safe-fs.ts'
import {
  hasUnsafeParentChain,
  lstatSafe,
  realpathOrNull,
} from './intelligent-ui-skill-fs.ts'

export const SAFETY_GUARD_SENTINEL = 'vela-safety-guard'
export const TRUSTED_REPOS_FILENAME = 'trusted-repos.json'
const MANAGED_GUARD_PREFIX = `${SAFETY_GUARD_SENTINEL}.`
const CUSTOM_GUARD_EXT_RE = /\.(?:mjs|js|sh)$/i
const MAX_TRUSTED_REPOS_BYTES = 128 * 1024

export type CustomGuardDiscoveryResult = {
  executablePaths: string[]
  skippedUntrustedPaths: string[]
  trustedRepos: string[]
}

type TrustedReposReadResult =
  | { ok: true; path: string; repos: string[] }
  | { ok: false; path: string; repos: []; error: string }

export type TrustedRepoMutationResult = {
  ok: boolean
  path: string
  repoPath: string
  trustedRepos: string[]
  error?: string
}

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Verifies POSIX current-user ownership and rejects group/world-writable modes.
 * On non-POSIX platforms without `process.getuid`, returns `true`.
 */
function isPosixOwnedSafe(stat: Stats): boolean {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') {
    return true
  }
  return stat.uid === process.getuid() && (stat.mode & 0o022) === 0
}

function isSafeGuardScriptStat(stat: Stats, filename: string): boolean {
  if (!isPosixOwnedSafe(stat)) return false
  if (
    process.platform !== 'win32' &&
    filename.toLowerCase().endsWith('.sh') &&
    (stat.mode & 0o100) === 0
  ) {
    return false
  }
  return true
}

export function assertSafeTargetFile(
  filePath: string,
  rootBoundary: string,
): void {
  if (hasUnsafeParentChain(filePath, rootBoundary)) {
    throw new Error(
      `${filePath}: parent directory contains a symlink or non-directory; refusing to access.`,
    )
  }
  const info = lstatSafe(filePath)
  if (!info.ok) {
    throw new Error(`${filePath}: cannot inspect target path safely.`)
  }
  if (info.stat && (info.stat.isSymbolicLink() || !info.stat.isFile())) {
    throw new Error(`${filePath}: target path is a symlink or non-file.`)
  }
}

export function writeFileAtomicSafe(
  filePath: string,
  content: string,
  mode: number,
  rootBoundary: string,
): void {
  assertSafeTargetFile(filePath, rootBoundary)
  const parentDir = dirname(filePath)
  mkdirSync(parentDir, { recursive: true })
  assertSafeTargetFile(filePath, rootBoundary)
  const staged = join(parentDir, `.sg.${process.pid}.${randomUUID()}.tmp`)
  let moved = false
  try {
    writeFileSync(staged, content, { encoding: 'utf8', mode, flag: 'wx' })
    chmodSync(staged, mode)
    renameSync(staged, filePath)
    moved = true
  } finally {
    if (!moved) rmSync(staged, { force: true })
  }
}

function findGitBoundaryRoot(startDir: string): string | null {
  let cur = resolve(startDir)
  for (let depth = 0; depth < 64; depth++) {
    const gitMarker = lstatSafe(join(cur, '.git'))
    if (gitMarker.ok && gitMarker.stat) return cur
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

function resolveVelaBoundary(velaDir: string, homeDir: string): string {
  const resolvedVela = resolve(velaDir)
  const resolvedHome = resolve(homeDir)
  return isStrictlyInside(resolvedHome, resolvedVela)
    ? resolvedHome
    : dirname(resolvedVela)
}

function resolveTrustedReposPath(velaDir: string): string {
  return join(resolve(velaDir), 'guards', TRUSTED_REPOS_FILENAME)
}

/**
 * Reads `<velaDir>/guards/trusted-repos.json` strictly fail-closed: rejects
 * symlinks, unsafe parents, foreign owners, group/world-writable modes, and
 * malformed JSON.
 */
function readTrustedGuardRepos(
  velaDir: string,
  homeDir: string,
): TrustedReposReadResult {
  const filePath = resolveTrustedReposPath(velaDir)
  const boundary = resolveVelaBoundary(velaDir, homeDir)
  if (hasUnsafeParentChain(filePath, boundary)) {
    return {
      ok: false,
      path: filePath,
      repos: [],
      error: `${filePath}: unsafe parent chain.`,
    }
  }
  const dirInfo = lstatSafe(dirname(filePath))
  if (
    dirInfo.ok &&
    dirInfo.stat &&
    (!dirInfo.stat.isDirectory() ||
      dirInfo.stat.isSymbolicLink() ||
      !isPosixOwnedSafe(dirInfo.stat))
  ) {
    return {
      ok: false,
      path: filePath,
      repos: [],
      error: `${dirname(filePath)}: unsafe guards directory ownership or permissions.`,
    }
  }
  const info = lstatSafe(filePath)
  if (!info.ok) {
    return {
      ok: false,
      path: filePath,
      repos: [],
      error: `${filePath}: cannot inspect allowlist safely.`,
    }
  }
  if (!info.stat) return { ok: true, path: filePath, repos: [] }
  if (
    info.stat.isSymbolicLink() ||
    !info.stat.isFile() ||
    !isPosixOwnedSafe(info.stat)
  ) {
    return {
      ok: false,
      path: filePath,
      repos: [],
      error: `${filePath}: allowlist must be a user-owned regular file not writable by group/others.`,
    }
  }
  const raw = readLocalBoundedNoFollow(filePath, MAX_TRUSTED_REPOS_BYTES, {
    rejectOversize: true,
  })
  if (raw === null) {
    return {
      ok: false,
      path: filePath,
      repos: [],
      error: `${filePath}: unreadable or oversized allowlist.`,
    }
  }
  try {
    const doc = JSON.parse(raw)
    if (
      !isPlainRecord(doc) ||
      doc.version !== 1 ||
      !Array.isArray(doc.trustedRepos) ||
      !doc.trustedRepos.every(
        (r) => typeof r === 'string' && r.trim().length > 0,
      )
    ) {
      return {
        ok: false,
        path: filePath,
        repos: [],
        error: `${filePath}: invalid trusted-repos.json schema.`,
      }
    }
    const normalized = Array.from(
      new Set(doc.trustedRepos.map((r) => resolve(r.trim()))),
    ).sort((a, b) => a.localeCompare(b))
    return { ok: true, path: filePath, repos: normalized }
  } catch (error) {
    return {
      ok: false,
      path: filePath,
      repos: [],
      error: `${filePath}: invalid JSON (${error instanceof Error ? error.message : String(error)}).`,
    }
  }
}

const MAX_REPO_PATH_LENGTH = 4096

function expandRepoPathStrict(
  trimmed: string,
  homeDir: string,
): { ok: true; expanded: string } | { ok: false; error: string } {
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return { ok: true, expanded: resolve(resolve(homeDir), trimmed.slice(2)) }
  }
  if (isAbsolute(trimmed) || isAbsoluteOrTildeRepoPath(trimmed)) {
    return { ok: true, expanded: resolve(trimmed) }
  }
  return {
    ok: false,
    error: `Repository path must be an absolute path or start with ~/: ${trimmed}`,
  }
}

function canonicalizeRepoTarget(
  rawRepoPath: string,
  requireExistingOwnedDir: boolean,
  homeDir: string,
):
  | { ok: true; canonical: string; expanded: string }
  | { ok: false; error: string } {
  if (
    typeof rawRepoPath !== 'string' ||
    rawRepoPath.length > MAX_REPO_PATH_LENGTH
  ) {
    return {
      ok: false,
      error: 'Repository path must be between 1 and 4096 characters.',
    }
  }
  if (hasControlCharacters(rawRepoPath)) {
    return {
      ok: false,
      error: 'Repository path contains invalid control characters.',
    }
  }
  const trimmed = rawRepoPath.trim()
  if (!trimmed) {
    return {
      ok: false,
      error: 'Repository path must be between 1 and 4096 characters.',
    }
  }
  const expandedRes = expandRepoPathStrict(trimmed, homeDir)
  if (!expandedRes.ok) return expandedRes
  const resolved = expandedRes.expanded
  const info = lstatSafe(resolved)
  if (!info.ok || !info.stat) {
    if (!requireExistingOwnedDir) {
      return { ok: true, canonical: resolved, expanded: resolved }
    }
    return { ok: false, error: `Repository path does not exist: ${resolved}` }
  }
  if (info.stat.isSymbolicLink() || !info.stat.isDirectory()) {
    if (!requireExistingOwnedDir) {
      return { ok: true, canonical: resolved, expanded: resolved }
    }
    return {
      ok: false,
      error: `Refusing to trust symlink or non-directory: ${resolved}`,
    }
  }
  if (requireExistingOwnedDir && !isPosixOwnedSafe(info.stat)) {
    return {
      ok: false,
      error: `Refusing to trust directory with unsafe ownership or permissions: ${resolved}`,
    }
  }
  const gitRoot = findGitBoundaryRoot(resolved)
  if (requireExistingOwnedDir && !gitRoot) {
    return {
      ok: false,
      error: `Directory is not inside a Git repository (.git not found): ${resolved}`,
    }
  }
  const targetDir = gitRoot ?? resolved
  if (requireExistingOwnedDir && gitRoot && gitRoot !== resolved) {
    const gitRootInfo = lstatSafe(gitRoot)
    if (
      !gitRootInfo.ok ||
      !gitRootInfo.stat ||
      gitRootInfo.stat.isSymbolicLink() ||
      !gitRootInfo.stat.isDirectory() ||
      !isPosixOwnedSafe(gitRootInfo.stat)
    ) {
      return {
        ok: false,
        error: `Refusing to trust Git repository root with unsafe ownership or permissions: ${gitRoot}`,
      }
    }
  }
  const real = realpathOrNull(targetDir)
  if (!real) {
    if (!requireExistingOwnedDir) {
      return { ok: true, canonical: resolved, expanded: resolved }
    }
    return { ok: false, error: `Cannot resolve realpath for ${targetDir}.` }
  }
  return { ok: true, canonical: real, expanded: resolved }
}

/**
 * Adds or removes a canonical repository root in `<velaDir>/guards/trusted-repos.json` (`0600`).
 */
export function updateTrustedGuardRepo(
  rawRepoPath: string,
  mode: 'trust' | 'untrust',
  options: { velaDir: string; homeDir: string },
): TrustedRepoMutationResult {
  const filePath = resolveTrustedReposPath(options.velaDir)
  const boundary = resolveVelaBoundary(options.velaDir, options.homeDir)
  const canonicalRes = canonicalizeRepoTarget(
    rawRepoPath,
    mode === 'trust',
    options.homeDir,
  )
  if (!canonicalRes.ok) {
    return {
      ok: false,
      path: filePath,
      repoPath: rawRepoPath,
      trustedRepos: [],
      error: canonicalRes.error,
    }
  }
  const current = readTrustedGuardRepos(options.velaDir, options.homeDir)
  if (!current.ok) {
    return {
      ok: false,
      path: filePath,
      repoPath: canonicalRes.canonical,
      trustedRepos: [],
      error: current.error,
    }
  }
  const set = new Set(current.repos)
  if (mode === 'trust') {
    set.add(canonicalRes.canonical)
  } else {
    set.delete(canonicalRes.canonical)
    set.delete(canonicalRes.expanded)
  }
  const next = [...set].sort((a, b) => a.localeCompare(b))
  try {
    writeFileAtomicSafe(
      filePath,
      `${JSON.stringify({ version: 1, trustedRepos: next }, null, 2)}\n`,
      0o600,
      boundary,
    )
    return {
      ok: true,
      path: filePath,
      repoPath: canonicalRes.canonical,
      trustedRepos: next,
    }
  } catch (error) {
    return {
      ok: false,
      path: filePath,
      repoPath: canonicalRes.canonical,
      trustedRepos: current.repos,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function collectCustomGuardsInDir(
  guardsDir: string,
  rootBoundary: string,
  seenDirs: Set<string>,
  enforceOwnership: boolean,
): string[] {
  if (hasUnsafeParentChain(guardsDir, rootBoundary)) return []
  const parentVela = dirname(guardsDir)
  if (
    enforceOwnership &&
    isStrictlyInside(resolve(rootBoundary), resolve(parentVela))
  ) {
    const parentStat = lstatSafe(parentVela)
    if (
      !parentStat.ok ||
      !parentStat.stat ||
      parentStat.stat.isSymbolicLink() ||
      !parentStat.stat.isDirectory() ||
      !isPosixOwnedSafe(parentStat.stat)
    ) {
      return []
    }
  }
  const dirStat = lstatSafe(guardsDir)
  if (
    !dirStat.ok ||
    !dirStat.stat ||
    dirStat.stat.isSymbolicLink() ||
    !dirStat.stat.isDirectory()
  ) {
    return []
  }
  if (enforceOwnership && !isPosixOwnedSafe(dirStat.stat)) return []
  const realDir = realpathOrNull(guardsDir)
  if (!realDir || seenDirs.has(realDir)) return []
  seenDirs.add(realDir)

  let entries: string[]
  try {
    entries = readdirSync(guardsDir).sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }

  const found: string[] = []
  for (const name of entries) {
    if (
      name.startsWith('.') ||
      name.startsWith(MANAGED_GUARD_PREFIX) ||
      !CUSTOM_GUARD_EXT_RE.test(name)
    ) {
      continue
    }
    const candidate = join(guardsDir, name)
    const fileStat = lstatSafe(candidate)
    if (
      !fileStat.ok ||
      !fileStat.stat ||
      fileStat.stat.isSymbolicLink() ||
      !fileStat.stat.isFile()
    ) {
      continue
    }
    if (enforceOwnership && !isSafeGuardScriptStat(fileStat.stat, name)) {
      continue
    }
    const realFile = realpathOrNull(candidate)
    if (!realFile || !isStrictlyInside(realDir, realFile)) continue
    found.push(candidate)
  }
  return found
}

/**
 * Pure read-only discovery of custom guard hooks in `<velaDir>/guards/` and
 * explicitly trusted repository `.vela/guards/` directories.
 *
 * Untrusted repository `.vela/guards/` scripts are reported in
 * `skippedUntrustedPaths` and NEVER included in `executablePaths`.
 */
export function discoverCustomGuards(options: {
  velaDir: string
  homeDir: string
  cwd?: string
}): CustomGuardDiscoveryResult {
  const seenDirs = new Set<string>()
  const resolvedVela = resolve(options.velaDir)
  const globalBoundary = resolveVelaBoundary(options.velaDir, options.homeDir)
  const executablePaths = [
    ...collectCustomGuardsInDir(
      join(resolvedVela, 'guards'),
      globalBoundary,
      seenDirs,
      true,
    ),
  ]

  const trustedRes = readTrustedGuardRepos(options.velaDir, options.homeDir)
  const trustedRepos = trustedRes.ok ? trustedRes.repos : []
  const trustedSet = new Set(trustedRepos)
  const skippedUntrustedPaths: string[] = []

  if (options.cwd?.trim()) {
    const resolvedCwd = resolve(options.cwd.trim())
    const cwdStat = lstatSafe(resolvedCwd)
    if (cwdStat.ok && cwdStat.stat?.isDirectory()) {
      const repoRoot = findGitBoundaryRoot(resolvedCwd)
      const realRepoRoot = repoRoot ? realpathOrNull(repoRoot) : null
      const realCwd = realpathOrNull(resolvedCwd)

      if (repoRoot && realRepoRoot) {
        const dirsToCheck: Array<{ dir: string; boundary: string }> = []
        let cur = resolvedCwd
        for (let depth = 0; depth < 64; depth++) {
          dirsToCheck.push({ dir: join(cur, '.vela', 'guards'), boundary: cur })
          if (cur === repoRoot) break
          const parent = dirname(cur)
          if (parent === cur) break
          cur = parent
        }
        dirsToCheck.reverse()
        const isTrusted = trustedSet.has(realRepoRoot)
        for (const item of dirsToCheck) {
          if (isTrusted) {
            executablePaths.push(
              ...collectCustomGuardsInDir(
                item.dir,
                item.boundary,
                seenDirs,
                true,
              ),
            )
          } else {
            skippedUntrustedPaths.push(
              ...collectCustomGuardsInDir(
                item.dir,
                item.boundary,
                seenDirs,
                false,
              ),
            )
          }
        }
      } else if (realCwd && trustedSet.has(realCwd)) {
        // Non-git directories are NEVER auto-scanned unless explicitly trusted.
        executablePaths.push(
          ...collectCustomGuardsInDir(
            join(resolvedCwd, '.vela', 'guards'),
            resolvedCwd,
            seenDirs,
            true,
          ),
        )
      }
    }
  }

  return { executablePaths, skippedUntrustedPaths, trustedRepos }
}
