/**
 * Electron-free data-root resolution, strict slug validation, and symlink-safe
 * path containment for Vela Projects v2 (`~/.vela` vs isolated dev/test roots).
 */

import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path'
import { PROJECT_MEMORY_INDEX_FILE } from '../../shared/projects.ts'

type ProjectEntryEnvironmentLike = {
  name?: 'Vela' | 'Vela Dev' | 'Vela Test' | string
  agentDir: string
}

export type ProjectPathsOptions = {
  /** Explicit Vela data root (`agentDir`); takes highest precedence. */
  agentDir?: string
  /** Optional `EntryEnvironment` (aligned with `packages/vela/src/shared/environment.ts`). */
  entryEnvironment?: ProjectEntryEnvironmentLike | null
  /** Environment variables map (defaults to `process.env`). Honors `VELA_AGENT_DIR`, `VELA_DIR`, `VELA_TEST_ROOT`. */
  env?: Record<string, string | undefined>
  /** Override user home directory (defaults to `env.HOME` / `env.USERPROFILE` / `os.homedir()`). */
  homeDir?: string
  /** When true, enforces isolation away from production `~/.vela` into `~/.vela-dev/<checkoutId>`. */
  isDev?: boolean
  /** Deterministic checkout identifier used under `~/.vela-dev/<checkoutId>` when `isDev` is true. */
  checkoutId?: string
  /** Local repository checkout path hashed to derive `checkoutId` when `isDev` is true. */
  checkoutRoot?: string
}

export type VelaProjectsRootLayout = {
  agentDir: string
  projectsRoot: string
  accountMemoryDir: string
  accountMemoryIndexFile: string
  p2pGrantsFile: string
  projectsSockFile: string
  rpcTokensFile: string
}

export type ProjectLayout = {
  slug: string
  agentDir: string
  projectsRoot: string
  projectDir: string
  workspaceDir: string
  channelDir: string
  channelMessagesFile: string
  threadsMessagesDir: string
  projectLockFile: string
  memoryLockFile: string
  libraryLockFile: string
  channelLockFile: string
  subscriptionsLockFile: string
  projectFile: string
  instructionsFile: string
  activeWorkFile: string
  threadsFile: string
  proposalsFile: string
  routinesFile: string
  subscriptionsFile: string
  memoryDir: string
  managedMemoryDir: string
  memoryIndexFile: string
  libraryDir: string
  artifactsDir: string
  libraryManifestFile: string
}

const PROJECT_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
const RESERVED_SLUGS = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
  'p2p-grants',
])

const CHECKOUT_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/

function assertNoNullBytes(value: string, label: string): void {
  if (value.includes('\0')) {
    throw new Error(`Invalid ${label}: NUL bytes are not allowed.`)
  }
}

function expandLeadingTilde(rawPath: string, homeDir: string): string {
  return rawPath.replace(/^~(?=[/\\]|$)/, () => homeDir)
}

function resolveHomeDir(options?: ProjectPathsOptions): string {
  const env = options?.env ?? process.env
  const candidate =
    options?.homeDir?.trim() ||
    env.HOME?.trim() ||
    env.USERPROFILE?.trim() ||
    homedir()
  if (!candidate) {
    throw new Error('Cannot resolve home directory for Vela Projects storage.')
  }
  assertNoNullBytes(candidate, 'homeDir')
  return physicalPath(candidate)
}

/**
 * Detects Linux `/proc/self/fd` `realpath` responses where an unlinked path segment
 * gains a trailing `" (deleted)"` suffix not present in the original path.
 */
export function hasLinuxDeletedSegment(
  originalPath: string,
  resolvedPath: string,
): boolean {
  if (!resolvedPath.includes(' (deleted)')) return false
  const origSegments = new Set(originalPath.split(sep))
  return resolvedPath
    .split(sep)
    .some((seg) => seg.endsWith(' (deleted)') && !origSegments.has(seg))
}

/**
 * Resolves `targetPath` by canonicalizing its deepest existing ancestor via `realpathSync`,
 * preserving non-existent trailing segments. Rejects dangling symlinks cleanly.
 */
export function physicalPath(targetPath: string): string {
  assertNoNullBytes(targetPath, 'path')
  const full = resolve(targetPath)
  const stat = lstatSync(full, { throwIfNoEntry: false })
  if (stat) {
    if (stat.isSymbolicLink()) {
      // Throw a clear error if a symlink is dangling instead of returning an uncanonicalized path.
      try {
        const resolvedLink = realpathSync(full)
        if (hasLinuxDeletedSegment(full, resolvedLink)) {
          throw new Error(`Cannot resolve symbolic link at ${full} (deleted).`)
        }
        return resolvedLink
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.startsWith('Cannot resolve symbolic link at ')
        ) {
          throw error
        }
        const code = (error as NodeJS.ErrnoException)?.code
        throw new Error(
          `Cannot resolve symbolic link at ${full}${code ? ` (${code})` : ''}.`,
        )
      }
    }
    if (!stat.isSocket()) {
      try {
        const resolved = realpathSync(full)
        if (!hasLinuxDeletedSegment(full, resolved)) {
          return resolved
        }
        // On Linux, /proc/self/fd realpath returns "<path> (deleted)" when unlinked concurrently.
        const after = lstatSync(full, { throwIfNoEntry: false })
        if (after?.isSymbolicLink()) {
          return resolved
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
        // Non-symlink path vanished concurrently (e.g. racing deleteProject): fall through to ancestor resolution.
      }
    }
  }
  const parent = dirname(full)
  if (parent === full) {
    throw new Error(`Cannot resolve filesystem path: ${targetPath}`)
  }
  return join(physicalPath(parent), basename(full))
}

/** Returns true when `candidate` equals `root` or is inside `root`. */
export function isPathInsideOrEqual(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  if (rel === '' || rel === '.') return true
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** Returns true when `candidate` is strictly inside `root` (never equal or outside). */
export function isPathStrictlyInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return (
    Boolean(rel) &&
    rel !== '.' &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  )
}

/** Rejects symlinks and hardlinked regular files (`nlink > 1`) on private Vela state paths. */
export function assertNotSymlinkOrHardlink(targetPath: string): void {
  assertNoNullBytes(targetPath, 'path')
  const stat = lstatSync(targetPath, { throwIfNoEntry: false })
  if (!stat) return
  if (stat.isSymbolicLink()) {
    throw new Error(
      `Refusing symbolic link at ${targetPath}. Vela Projects state must use private local paths.`,
    )
  }
  if (stat.isFile() && stat.nlink > 1) {
    throw new Error(
      `Refusing hard-linked file at ${targetPath}. Vela Projects state must use private local files.`,
    )
  }
}

/**
 * Verifies that `targetPath` stays strictly inside (or equal to, when `allowEqual` is true)
 * `rootBoundary` AND that no path component beneath `rootBoundary` is a symbolic link or
 * non-directory ancestor.
 */
export function assertContainedPath(
  rootBoundary: string,
  targetPath: string,
  options?: { allowEqual?: boolean },
): string {
  assertNoNullBytes(rootBoundary, 'rootBoundary')
  assertNoNullBytes(targetPath, 'targetPath')
  const allowEqual = options?.allowEqual ?? false
  const resolvedRoot = resolve(rootBoundary)
  const resolvedTarget = resolve(targetPath)

  const checkLexical = allowEqual ? isPathInsideOrEqual : isPathStrictlyInside
  if (!checkLexical(resolvedRoot, resolvedTarget)) {
    throw new Error(`Path escapes boundary ${resolvedRoot}: ${targetPath}`)
  }

  const rootStat = lstatSync(resolvedRoot, { throwIfNoEntry: false })
  if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
    throw new Error(
      `Boundary path must be a real directory (not a symlink): ${resolvedRoot}`,
    )
  }

  const realRoot = physicalPath(resolvedRoot)
  const rel = relative(resolvedRoot, resolvedTarget)
  if (rel && rel !== '.') {
    const segments = rel.split(sep).filter(Boolean)
    let cur = resolvedRoot
    for (let i = 0; i < segments.length; i++) {
      cur = join(cur, segments[i]!)
      const stat = lstatSync(cur, { throwIfNoEntry: false })
      if (!stat) {
        // Non-existent tail is safe once lexical containment and existing ancestors are verified.
        break
      }
      if (stat.isSymbolicLink()) {
        throw new Error(
          `Refusing symbolic link inside boundary ${resolvedRoot}: ${cur}`,
        )
      }
      const isLast = i === segments.length - 1
      if (!isLast && !stat.isDirectory()) {
        throw new Error(
          `Expected directory ancestor inside ${resolvedRoot}, found non-directory: ${cur}`,
        )
      }
      if (isLast && stat.isFile() && stat.nlink > 1) {
        throw new Error(
          `Refusing hard-linked file inside boundary ${resolvedRoot}: ${cur}`,
        )
      }
      let realCur: string
      if (isLast && stat.isSocket()) {
        // On macOS, realpathSync fails with EOPNOTSUPP on Unix domain sockets;
        // ancestors were already realpath-verified and stat is proven non-symlink.
        realCur = join(physicalPath(dirname(cur)), basename(cur))
      } else {
        try {
          realCur = realpathSync(cur)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            // Non-symlink tail vanished concurrently (e.g. racing deleteProject); treat as non-existent tail.
            break
          }
          throw error
        }
      }
      if (hasLinuxDeletedSegment(cur, realCur)) {
        const after = lstatSync(cur, { throwIfNoEntry: false })
        if (!after?.isSymbolicLink()) {
          // Linux /proc/self/fd realpath returns "<path> (deleted)" when unlinked concurrently.
          break
        }
      }
      if (!isPathStrictlyInside(realRoot, realCur)) {
        throw new Error(
          `Resolved path escapes boundary ${realRoot}: ${cur} -> ${realCur}`,
        )
      }
    }
  }

  const physicalTarget = physicalPath(resolvedTarget)
  const checkPhysical = allowEqual ? isPathInsideOrEqual : isPathStrictlyInside
  if (!checkPhysical(realRoot, physicalTarget)) {
    throw new Error(
      `Resolved path escapes boundary ${realRoot}: ${targetPath} -> ${physicalTarget}`,
    )
  }
  return physicalTarget
}

/** Joins relative segments onto `rootBoundary` and enforces full symlink/traversal containment. */
export function resolveContainedPath(
  rootBoundary: string,
  ...segments: string[]
): string {
  for (const segment of segments) {
    assertNoNullBytes(segment, 'path segment')
    if (isAbsolute(segment)) {
      throw new Error(
        `Relative path segment required inside ${rootBoundary}, got absolute path: ${segment}`,
      )
    }
  }
  const candidate = resolve(rootBoundary, ...segments)
  return assertContainedPath(rootBoundary, candidate)
}

/** Validates a project slug (lowercase ASCII alphanumeric + single/internal hyphens, 1-64 chars). */
export function assertValidProjectSlug(slug: string): string {
  assertNoNullBytes(slug, 'project slug')
  if (
    typeof slug !== 'string' ||
    !PROJECT_SLUG_RE.test(slug) ||
    RESERVED_SLUGS.has(slug)
  ) {
    throw new Error(
      `Invalid project slug "${slug}": must be 1-64 lowercase ASCII letters, digits, or hyphens (no leading/trailing hyphen, slashes, or reserved names).`,
    )
  }
  return slug
}

/** Derives a valid, collision-resistant project slug from a display name. */
export function slugifyProjectName(name: string): string {
  assertNoNullBytes(name, 'project name')
  const trimmed = name.trim()
  if (!trimmed) {
    throw new Error('Project name cannot be empty.')
  }
  const ascii = trimmed
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
  const clipped = ascii.slice(0, 64).replace(/-+$/g, '')
  if (
    clipped &&
    PROJECT_SLUG_RE.test(clipped) &&
    !RESERVED_SLUGS.has(clipped)
  ) {
    return clipped
  }
  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 8)
  const prefix =
    clipped && !RESERVED_SLUGS.has(clipped)
      ? clipped.slice(0, 54).replace(/-+$/g, '')
      : 'project'
  const candidate = `${prefix}-${hash}`
  return assertValidProjectSlug(candidate)
}

function deriveDevCheckoutId(options: ProjectPathsOptions): string {
  const explicitId = options.checkoutId?.trim()
  if (explicitId) {
    assertNoNullBytes(explicitId, 'checkoutId')
    if (!CHECKOUT_ID_RE.test(explicitId)) {
      throw new Error(`Invalid dev checkoutId "${explicitId}".`)
    }
    return explicitId
  }
  const checkoutRoot = options.checkoutRoot?.trim()
  if (checkoutRoot) {
    const canonical = physicalPath(checkoutRoot)
    return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
  }
  throw new Error(
    'Dev mode requires agentDir, entryEnvironment, VELA_AGENT_DIR, VELA_DIR, checkoutId, or checkoutRoot to stay isolated from ~/.vela.',
  )
}

/**
 * Resolves the Vela data root (`agentDir`) while enforcing strict isolation between
 * packaged `~/.vela`, development `~/.vela-dev/<checkoutId>`, and test roots.
 */
export function resolveVelaDataRoot(options: ProjectPathsOptions = {}): string {
  const env = options.env ?? process.env
  const homeDir = resolveHomeDir(options)
  const prodDir = join(homeDir, '.vela')
  const devBaseDir = join(homeDir, '.vela-dev')

  const rawOverride =
    options.agentDir?.trim() ||
    options.entryEnvironment?.agentDir?.trim() ||
    env.VELA_AGENT_DIR?.trim() ||
    env.VELA_DIR?.trim()

  let candidate: string
  if (rawOverride) {
    assertNoNullBytes(rawOverride, 'agentDir')
    const expanded = resolve(expandLeadingTilde(rawOverride, homeDir))
    assertNotSymlinkOrHardlink(expanded)
    candidate = physicalPath(expanded)
  } else if (env.VELA_TEST_ROOT?.trim()) {
    const testRoot = env.VELA_TEST_ROOT.trim()
    assertNoNullBytes(testRoot, 'VELA_TEST_ROOT')
    const expanded = resolve(expandLeadingTilde(testRoot, homeDir))
    assertNotSymlinkOrHardlink(expanded)
    const testData = join(expanded, 'data')
    assertNotSymlinkOrHardlink(testData)
    candidate = physicalPath(testData)
  } else if (options.isDev || options.checkoutId || options.checkoutRoot) {
    const checkoutId = deriveDevCheckoutId(options)
    const devDir = join(devBaseDir, checkoutId)
    assertNotSymlinkOrHardlink(devBaseDir)
    assertNotSymlinkOrHardlink(devDir)
    candidate = physicalPath(devDir)
  } else {
    assertNotSymlinkOrHardlink(prodDir)
    candidate = physicalPath(prodDir)
  }

  const envName = options.entryEnvironment?.name
  const isIsolatedMode =
    Boolean(options.isDev) ||
    envName === 'Vela Dev' ||
    envName === 'Vela Test' ||
    (Boolean(env.VELA_TEST_ROOT?.trim()) && envName !== 'Vela')

  if (isIsolatedMode && isPathInsideOrEqual(prodDir, candidate)) {
    throw new Error(
      `Refusing to use production data directory ${prodDir} in isolated dev/test mode (resolved ${candidate}).`,
    )
  }

  if (envName === 'Vela' && isPathInsideOrEqual(devBaseDir, candidate)) {
    throw new Error(
      `Refusing to use reserved development directory ${devBaseDir} in production mode (resolved ${candidate}).`,
    )
  }

  assertNotSymlinkOrHardlink(candidate)
  const markerPath = join(candidate, '.vela-environment')
  assertNotSymlinkOrHardlink(markerPath)
  if (envName) {
    const markerStat = lstatSync(markerPath, { throwIfNoEntry: false })
    if (markerStat?.isFile()) {
      const markerOwner = readFileSync(markerPath, 'utf8').trim()
      if (markerOwner && markerOwner !== envName) {
        throw new Error(
          `Vela data directory ${candidate} belongs to "${markerOwner}", cannot open as "${envName}".`,
        )
      }
    }
  }

  return candidate
}

/** Resolves top-level Projects v2 root paths under `agentDir`. */
export function resolveProjectsRootLayout(
  options: ProjectPathsOptions = {},
): VelaProjectsRootLayout {
  const agentDir = resolveVelaDataRoot(options)
  const projectsRoot = assertContainedPath(agentDir, join(agentDir, 'projects'))
  const accountMemoryDir = assertContainedPath(
    agentDir,
    join(agentDir, 'memory'),
  )
  const accountMemoryIndexFile = assertContainedPath(
    accountMemoryDir,
    join(accountMemoryDir, PROJECT_MEMORY_INDEX_FILE),
  )
  const p2pGrantsFile = assertContainedPath(
    projectsRoot,
    join(projectsRoot, 'p2p-grants.json'),
  )
  const projectsSockFile = assertContainedPath(
    agentDir,
    join(agentDir, 'projects.sock'),
  )
  const rpcTokensFile = assertContainedPath(
    agentDir,
    join(agentDir, '.projects-rpc-tokens.json'),
  )
  return {
    agentDir,
    projectsRoot,
    accountMemoryDir,
    accountMemoryIndexFile,
    p2pGrantsFile,
    projectsSockFile,
    rpcTokensFile,
  }
}

/** Resolves and containment-checks all canonical paths for a single project slug. */
export function resolveProjectLayout(
  root: VelaProjectsRootLayout | ProjectPathsOptions,
  slug: string,
): ProjectLayout {
  const layout = 'projectsRoot' in root ? root : resolveProjectsRootLayout(root)
  const safeSlug = assertValidProjectSlug(slug)
  const projectDir = resolveContainedPath(layout.projectsRoot, safeSlug)
  const workspaceDir = resolveContainedPath(projectDir, 'workspace')
  const channelDir = resolveContainedPath(projectDir, 'channel')
  const threadsMessagesDir = resolveContainedPath(projectDir, 'threads')
  const memoryDir = resolveContainedPath(projectDir, 'memory')
  const managedMemoryDir = resolveContainedPath(memoryDir, 'managed')
  const libraryDir = resolveContainedPath(projectDir, 'library')
  return {
    slug: safeSlug,
    agentDir: layout.agentDir,
    projectsRoot: layout.projectsRoot,
    projectDir,
    workspaceDir,
    channelDir,
    channelMessagesFile: resolveContainedPath(channelDir, 'messages.jsonl'),
    threadsMessagesDir,
    projectLockFile: resolveContainedPath(
      layout.projectsRoot,
      `.project-${safeSlug}.lock`,
    ),
    memoryLockFile: resolveContainedPath(
      layout.projectsRoot,
      `.memory-${safeSlug}.lock`,
    ),
    libraryLockFile: resolveContainedPath(
      layout.projectsRoot,
      `.library-${safeSlug}.lock`,
    ),
    channelLockFile: resolveContainedPath(
      layout.projectsRoot,
      `.channel-${safeSlug}.lock`,
    ),
    subscriptionsLockFile: resolveContainedPath(
      layout.projectsRoot,
      `.subscriptions-${safeSlug}.lock`,
    ),
    projectFile: resolveContainedPath(projectDir, 'project.json'),
    instructionsFile: resolveContainedPath(projectDir, 'instructions.md'),
    activeWorkFile: resolveContainedPath(projectDir, 'active-work.md'),
    threadsFile: resolveContainedPath(projectDir, 'threads.json'),
    proposalsFile: resolveContainedPath(projectDir, 'proposals.json'),
    routinesFile: resolveContainedPath(projectDir, 'routines.json'),
    subscriptionsFile: resolveContainedPath(projectDir, 'subscriptions.json'),
    memoryDir,
    managedMemoryDir,
    memoryIndexFile: resolveContainedPath(memoryDir, PROJECT_MEMORY_INDEX_FILE),
    libraryDir,
    artifactsDir: resolveContainedPath(libraryDir, 'Artifacts'),
    libraryManifestFile: resolveContainedPath(libraryDir, '.manifest.json'),
  }
}
