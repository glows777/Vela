/**
 * Filesystem helpers for the cross-engine `intelligent-ui` skill manager:
 * bundled SKILL.md resolution, dotfile metadata sidecar validation,
 * symlink-safe parent chain checks, and atomic staging/swap writes.
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isStrictlyInside, readLocalBoundedNoFollow } from '../herdr/safe-fs.ts'

export const INTELLIGENT_UI_SKILL_NAME = 'intelligent-ui'
export const INTELLIGENT_UI_SKILL_META_FILE = '.vela-skill-meta.json'
const MAX_SKILL_BYTES = 256 * 1024
const ALLOWED_MANAGED_ENTRIES = new Set([
  'SKILL.md',
  INTELLIGENT_UI_SKILL_META_FILE,
  '.DS_Store',
])

export type IntelligentUiSkillFsOptions = {
  home?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  isPackaged?: boolean
  resourcesPath?: string
  devSearchFrom?: string
  bundledSkillPath?: string
  appVersion?: string
}

export type InspectedSkillDirState =
  | 'absent'
  | 'installed'
  | 'outdated'
  | 'external_current'
  | 'external_outdated'
  | 'unmanaged'

export type IntelligentUiSkillReasonCode =
  | 'unsafe_parent'
  | 'inspect_failed'
  | 'unmanaged_entry'
  | 'missing_skill_file'
  | 'unreadable_dir'
  | 'locally_modified'
  | 'extra_files'
  | 'external_current'
  | 'external_outdated'
  | 'external_unavailable'
  | 'shared_blocked'
  | 'native_shared'
  | 'shared_outdated'
  | 'linked_shared'
  | 'linked_outdated'
  | 'linked_external_outdated'
  | 'external_symlink_current'
  | 'external_symlink_outdated'
  | 'external_symlink_unmanaged'

type SkillMetaRecord = {
  managedBy: 'vela-desktop'
  skill: typeof INTELLIGENT_UI_SKILL_NAME
  sha256: string
  appVersion: string | null
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

export function resolveUserHome(options?: IntelligentUiSkillFsOptions): string {
  return resolve(
    options?.home?.trim() ||
      options?.env?.HOME?.trim() ||
      options?.env?.USERPROFILE?.trim() ||
      process.env.HOME?.trim() ||
      homedir(),
  )
}

function expandLeadingTilde(rawPath: string, homeDir: string): string {
  if (rawPath === '~') return homeDir
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(homeDir, rawPath.slice(2))
  }
  return rawPath
}

function resolveVelaSkillsDir(
  homeDir: string,
  env: Record<string, string | undefined>,
): string {
  const explicitVelaDir = env.VELA_DIR?.trim()
  const baseDir = explicitVelaDir
    ? resolve(expandLeadingTilde(explicitVelaDir, homeDir))
    : join(homeDir, '.vela')
  return join(baseDir, 'skills')
}

export function lstatSafe(
  targetPath: string,
): { ok: true; stat: Stats | null } | { ok: false } {
  try {
    return { ok: true, stat: lstatSync(targetPath) }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return { ok: true, stat: null }
    if (code === 'ENOTDIR' || code === 'ELOOP' || code === 'EACCES') {
      return { ok: false }
    }
    throw error
  }
}

export function realpathOrNull(targetPath: string): string | null {
  try {
    return realpathSync(targetPath)
  } catch {
    return null
  }
}

/**
 * Walks top-down from `rootBoundary` to `dirname(targetPath)` so any regular
 * file or symlink ancestor is caught on the first segment without triggering
 * `ENOTDIR` on deeper segments.
 */
export function hasUnsafeParentChain(
  targetPath: string,
  rootBoundary: string,
): boolean {
  const resolvedRoot = resolve(rootBoundary)
  const resolvedParent = dirname(resolve(targetPath))
  const rel = relative(resolvedRoot, resolvedParent)
  if (!rel || rel === '.' || rel.startsWith('..')) return false
  const realRoot = realpathOrNull(resolvedRoot) ?? resolvedRoot
  let cur = resolvedRoot
  for (const segment of rel.split(sep).filter(Boolean)) {
    cur = join(cur, segment)
    const res = lstatSafe(cur)
    if (!res.ok) return true
    if (!res.stat) return false
    if (res.stat.isSymbolicLink() || !res.stat.isDirectory()) return true
    const realCur = realpathOrNull(cur)
    if (!realCur || !isStrictlyInside(realRoot, realCur)) return true
  }
  return false
}

/**
 * Resolves the bundled `examples/skills/intelligent-ui/SKILL.md` path in
 * packaged `Vela.app` (`<resourcesPath>/examples/...`) or dev checkouts.
 */
export function resolveBundledIntelligentUiSkillPath(
  options?: IntelligentUiSkillFsOptions,
): string | null {
  if (options?.bundledSkillPath?.trim()) {
    const explicit = resolve(options.bundledSkillPath.trim())
    return existsSync(explicit) ? explicit : null
  }
  const relSkill = join(
    'examples',
    'skills',
    INTELLIGENT_UI_SKILL_NAME,
    'SKILL.md',
  )
  if (options?.resourcesPath?.trim()) {
    const packaged = join(resolve(options.resourcesPath.trim()), relSkill)
    if (existsSync(packaged)) return packaged
    if (options.isPackaged) return null
  }
  if (options?.isPackaged) return null

  const startDir = options?.devSearchFrom?.trim()
    ? resolve(options.devSearchFrom.trim())
    : dirname(fileURLToPath(import.meta.url))
  let cur = startDir
  for (let depth = 0; depth < 8; depth++) {
    const candidate = join(cur, relSkill)
    if (existsSync(candidate)) return candidate
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

export function readBundledSkill(options?: IntelligentUiSkillFsOptions): {
  path: string | null
  content: string | null
  hash: string | null
  error?: string
} {
  const bundledPath = resolveBundledIntelligentUiSkillPath(options)
  if (!bundledPath) {
    return {
      path: null,
      content: null,
      hash: null,
      error: 'Bundled intelligent-ui SKILL.md could not be located.',
    }
  }
  try {
    const content = readFileSync(bundledPath, 'utf8')
    if (
      !content.trim() ||
      Buffer.byteLength(content, 'utf8') > MAX_SKILL_BYTES
    ) {
      return {
        path: bundledPath,
        content: null,
        hash: null,
        error: 'Bundled intelligent-ui SKILL.md is empty or oversized.',
      }
    }
    return { path: bundledPath, content, hash: sha256Hex(content) }
  } catch (error) {
    return {
      path: bundledPath,
      content: null,
      hash: null,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function parseMetaSidecar(raw: string | null): SkillMetaRecord | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      parsed.managedBy === 'vela-desktop' &&
      parsed.skill === INTELLIGENT_UI_SKILL_NAME &&
      typeof parsed.sha256 === 'string' &&
      /^[0-9a-f]{64}$/.test(parsed.sha256)
    ) {
      return {
        managedBy: 'vela-desktop',
        skill: INTELLIGENT_UI_SKILL_NAME,
        sha256: parsed.sha256,
        appVersion:
          typeof parsed.appVersion === 'string' && parsed.appVersion.trim()
            ? parsed.appVersion.trim()
            : null,
      }
    }
  } catch {
    // Malformed metadata is treated as unmanaged.
  }
  return null
}

export function inspectRegularSkillDir(
  dirPath: string,
  rootBoundary: string,
  bundledHash: string | null,
): {
  state: InspectedSkillDirState
  managed: boolean
  installedHash: string | null
  installedAppVersion: string | null
  reasonCode?: IntelligentUiSkillReasonCode
} {
  if (hasUnsafeParentChain(dirPath, rootBoundary)) {
    return {
      state: 'unmanaged',
      managed: false,
      installedHash: null,
      installedAppVersion: null,
      reasonCode: 'unsafe_parent',
    }
  }
  const infoRes = lstatSafe(dirPath)
  if (!infoRes.ok) {
    return {
      state: 'unmanaged',
      managed: false,
      installedHash: null,
      installedAppVersion: null,
      reasonCode: 'inspect_failed',
    }
  }
  const info = infoRes.stat
  if (!info) {
    return {
      state: 'absent',
      managed: false,
      installedHash: null,
      installedAppVersion: null,
    }
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    return {
      state: 'unmanaged',
      managed: false,
      installedHash: null,
      installedAppVersion: null,
      reasonCode: 'unmanaged_entry',
    }
  }

  const skillRaw = readLocalBoundedNoFollow(
    join(dirPath, 'SKILL.md'),
    MAX_SKILL_BYTES,
    { rejectOversize: true },
  )
  const metaRaw = readLocalBoundedNoFollow(
    join(dirPath, INTELLIGENT_UI_SKILL_META_FILE),
    16 * 1024,
    { rejectOversize: true },
  )
  const meta = parseMetaSidecar(metaRaw)

  if (skillRaw === null) {
    return {
      state: 'unmanaged',
      managed: false,
      installedHash: null,
      installedAppVersion: null,
      reasonCode: 'missing_skill_file',
    }
  }

  const diskHash = sha256Hex(skillRaw)
  let onlyAllowed = false
  try {
    onlyAllowed = readdirSync(dirPath).every((entry) =>
      ALLOWED_MANAGED_ENTRIES.has(entry),
    )
  } catch {
    return {
      state: 'unmanaged',
      managed: false,
      installedHash: diskHash,
      installedAppVersion: meta?.appVersion ?? null,
      reasonCode: 'unreadable_dir',
    }
  }

  if (meta) {
    if (!onlyAllowed || diskHash !== meta.sha256) {
      return {
        state: 'unmanaged',
        managed: false,
        installedHash: diskHash,
        installedAppVersion: meta.appVersion,
        reasonCode: 'locally_modified',
      }
    }
    const upToDate = bundledHash === null || diskHash === bundledHash
    return {
      state: upToDate ? 'installed' : 'outdated',
      managed: true,
      installedHash: diskHash,
      installedAppVersion: meta.appVersion,
    }
  }

  if (!onlyAllowed) {
    return {
      state: 'unmanaged',
      managed: false,
      installedHash: diskHash,
      installedAppVersion: null,
      reasonCode: 'extra_files',
    }
  }

  if (bundledHash === null) {
    return {
      state: 'external_current',
      managed: false,
      installedHash: diskHash,
      installedAppVersion: null,
      reasonCode: 'external_unavailable',
    }
  }
  const matchesBundled = diskHash === bundledHash
  return {
    state: matchesBundled ? 'external_current' : 'external_outdated',
    managed: false,
    installedHash: diskHash,
    installedAppVersion: null,
    reasonCode: matchesBundled ? 'external_current' : 'external_outdated',
  }
}

export function writeManagedSkillDirAtomic(
  targetDir: string,
  rootBoundary: string,
  content: string,
  hash: string,
  appVersion: string | null,
  allowOverwriteExisting: boolean,
): void {
  if (hasUnsafeParentChain(targetDir, rootBoundary)) {
    throw new Error(
      `Parent path of ${targetDir} contains a symlink or non-directory; refusing to write.`,
    )
  }
  const existingRes = lstatSafe(targetDir)
  if (!existingRes.ok) {
    throw new Error(`Cannot inspect ${targetDir} safely; refusing to write.`)
  }
  const existing = existingRes.stat
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`Refusing to overwrite non-directory at ${targetDir}.`)
    }
    if (!allowOverwriteExisting) {
      throw new Error(`Skill directory already exists at ${targetDir}.`)
    }
  }

  const parentDir = dirname(targetDir)
  mkdirSync(parentDir, { recursive: true })
  const stageDir = join(
    parentDir,
    `.${INTELLIGENT_UI_SKILL_NAME}.tmp.${process.pid}.${randomUUID()}`,
  )
  const backupDir = join(
    parentDir,
    `.${INTELLIGENT_UI_SKILL_NAME}.bak.${process.pid}.${randomUUID()}`,
  )
  const meta: SkillMetaRecord = {
    managedBy: 'vela-desktop',
    skill: INTELLIGENT_UI_SKILL_NAME,
    sha256: hash,
    appVersion,
  }

  try {
    mkdirSync(stageDir, { recursive: true })
    writeFileSync(join(stageDir, 'SKILL.md'), content, {
      encoding: 'utf8',
      mode: 0o644,
    })
    writeFileSync(
      join(stageDir, INTELLIGENT_UI_SKILL_META_FILE),
      `${JSON.stringify(meta, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o644 },
    )
    if (!existing) {
      renameSync(stageDir, targetDir)
    } else {
      renameSync(targetDir, backupDir)
      try {
        renameSync(stageDir, targetDir)
      } catch (swapError) {
        try {
          renameSync(backupDir, targetDir)
        } catch {
          // Best-effort rollback.
        }
        throw swapError
      }
      try {
        rmSync(backupDir, { recursive: true, force: true })
      } catch {
        // Best-effort post-swap backup cleanup; new skill is already live.
      }
    }
  } catch (error) {
    try {
      rmSync(stageDir, { recursive: true, force: true })
    } catch {
      // Ignore staging cleanup error.
    }
    throw error
  }
}

export function linkOrCopyToEngine(
  targetPath: string,
  sharedPath: string,
  rootBoundary: string,
  platform: NodeJS.Platform,
  bundled: { content: string; hash: string },
  appVersion: string | null,
): void {
  if (hasUnsafeParentChain(targetPath, rootBoundary)) {
    throw new Error(
      `Parent path of ${targetPath} contains a symlink or non-directory; refusing to link.`,
    )
  }
  const existing = lstatSafe(targetPath)
  if (!existing.ok || existing.stat) {
    throw new Error(`Target path already exists at ${targetPath}.`)
  }
  mkdirSync(dirname(targetPath), { recursive: true })
  try {
    symlinkSync(
      sharedPath,
      targetPath,
      platform === 'win32' ? 'junction' : 'dir',
    )
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
      writeManagedSkillDirAtomic(
        targetPath,
        rootBoundary,
        bundled.content,
        bundled.hash,
        appVersion,
        false,
      )
      return
    }
    throw error
  }
}

export type IntelligentUiEngineId = 'vela' | 'codex' | 'claude' | 'agy' | 'pi'

export type EnginePathSpec = {
  readonly id: IntelligentUiEngineId
  readonly title: string
  readonly nativeShared: boolean
  readonly rootBoundary: string
  readonly primaryPath: string
  readonly alternatePaths: readonly string[]
}

const ENGINE_TITLES: Record<IntelligentUiEngineId, string> = {
  vela: 'Vela',
  codex: 'Codex',
  claude: 'Claude Code',
  agy: 'Antigravity',
  pi: 'Pi',
}

export function resolveEngineSpecs(
  homeDir: string,
  env: Record<string, string | undefined>,
): EnginePathSpec[] {
  const velaSkillsDir = resolveVelaSkillsDir(homeDir, env)
  const velaRootBoundary = isStrictlyInside(homeDir, velaSkillsDir)
    ? homeDir
    : dirname(velaSkillsDir)
  return [
    {
      id: 'vela',
      title: ENGINE_TITLES.vela,
      nativeShared: true,
      rootBoundary: velaRootBoundary,
      primaryPath: join(velaSkillsDir, INTELLIGENT_UI_SKILL_NAME),
      alternatePaths: [],
    },
    {
      id: 'codex',
      title: ENGINE_TITLES.codex,
      nativeShared: true,
      rootBoundary: homeDir,
      primaryPath: join(homeDir, '.codex', 'skills', INTELLIGENT_UI_SKILL_NAME),
      alternatePaths: [],
    },
    {
      id: 'claude',
      title: ENGINE_TITLES.claude,
      nativeShared: false,
      rootBoundary: homeDir,
      primaryPath: join(
        homeDir,
        '.claude',
        'skills',
        INTELLIGENT_UI_SKILL_NAME,
      ),
      alternatePaths: [],
    },
    {
      id: 'agy',
      title: ENGINE_TITLES.agy,
      nativeShared: false,
      rootBoundary: homeDir,
      primaryPath: join(
        homeDir,
        '.gemini',
        'config',
        'skills',
        INTELLIGENT_UI_SKILL_NAME,
      ),
      alternatePaths: [
        join(homeDir, '.gemini', 'skills', INTELLIGENT_UI_SKILL_NAME),
      ],
    },
    {
      id: 'pi',
      title: ENGINE_TITLES.pi,
      nativeShared: false,
      rootBoundary: homeDir,
      primaryPath: join(
        homeDir,
        '.pi',
        'agent',
        'skills',
        INTELLIGENT_UI_SKILL_NAME,
      ),
      alternatePaths: [],
    },
  ]
}

export function pickObservedEnginePath(spec: EnginePathSpec): string {
  if (hasUnsafeParentChain(spec.primaryPath, spec.rootBoundary)) {
    return spec.primaryPath
  }
  const primary = lstatSafe(spec.primaryPath)
  if (!primary.ok || primary.stat) return spec.primaryPath
  for (const alt of spec.alternatePaths) {
    if (hasUnsafeParentChain(alt, spec.rootBoundary)) continue
    const altRes = lstatSafe(alt)
    if (altRes.ok && altRes.stat) return alt
  }
  return spec.primaryPath
}

export function removeManagedLinksTo(
  specs: readonly EnginePathSpec[],
  sharedPath: string,
): void {
  const realShared = realpathOrNull(sharedPath)
  if (!realShared) return
  for (const spec of specs) {
    for (const candidate of [spec.primaryPath, ...spec.alternatePaths]) {
      if (hasUnsafeParentChain(candidate, spec.rootBoundary)) continue
      const res = lstatSafe(candidate)
      if (!res.ok || !res.stat?.isSymbolicLink()) continue
      const target = realpathOrNull(candidate)
      if (target && target === realShared) {
        unlinkSync(candidate)
      }
    }
  }
}
