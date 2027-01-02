/**
 * Electron-free cross-engine personal skill installer for `~/.agents/skills/`.
 *
 * Writes validated `SKILL.md` files atomically to `~/.agents/skills/<slug>/`
 * (blocking reserved built-in managed skills such as `intelligent-ui` and any
 * Vela built-in sidecar directories, refusing path traversal, symlink escapes,
 * or overwriting unmanaged/conflicting paths unless `allowUpdate === true` on a
 * safe shared directory; rolling back only post-mutation failures) and mirrors
 * symlinks to enabled/installed engines (`claude`, `agy`, `pi`; `vela` and
 * `codex` discover `~/.agents/skills/` natively).
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  isValidSkillSlug,
  parseAndValidateSkillMarkdown,
  SKILL_MAX_CONTENT_BYTES,
  sanitizeSkillMarkdownFrontmatter,
} from '../../shared/herdr-skill-extraction.ts'
import type { IntelligentUiEngineId } from '../../shared/integrations.ts'
import { isStrictlyInside, readLocalBoundedNoFollow } from '../herdr/safe-fs.ts'
import {
  type EnginePathSpec,
  hasUnsafeParentChain,
  INTELLIGENT_UI_SKILL_META_FILE,
  type IntelligentUiSkillFsOptions,
  isLinkToShared,
  linkOrCopyToEngine,
  lstatSafe,
  pickObservedEnginePath,
  realpathOrNull,
  resolveEngineSpecs,
  resolveUserHome,
  writeManagedSkillDirAtomic,
} from './intelligent-ui-skill-fs.ts'

export type PersonalSkillInstallerOptions = Pick<
  IntelligentUiSkillFsOptions,
  'home' | 'env' | 'velaAgentDir' | 'platform' | 'appVersion'
> & {
  /** Optional post-write verification hook (used in rollback tests). */
  verifyAfterWrite?: (skillFilePath: string, name: string) => boolean
  /** Optional pre-write hook (used in concurrency/race tests). */
  beforeWrite?: (targetDir: string, name: string) => void
}

export type PersonalSkillSummary = {
  name: string
  description: string
  path: string
}

export type InstallPersonalSkillInput = {
  name: string
  content: string
  allowUpdate?: boolean
  syncEngines?: readonly IntelligentUiEngineId[]
}

export type InstallPersonalSkillResult = {
  ok: boolean
  name: string
  path: string
  syncedEngines: IntelligentUiEngineId[]
  action: 'created' | 'updated'
  error?: string
}

const RESERVED_BUILTIN_SKILL_IDS: ReadonlySet<string> = new Set([
  'intelligent-ui',
])

const PERSONAL_ONLY_ENTRIES = new Set(['SKILL.md', '.DS_Store'])

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function resolveSharedSkillsRoot(options?: PersonalSkillInstallerOptions): {
  homeDir: string
  sharedRoot: string
} {
  const homeDir = resolveUserHome(options)
  return {
    homeDir,
    sharedRoot: join(homeDir, '.agents', 'skills'),
  }
}

/**
 * Returns true if `slug` is a reserved Vela built-in skill ID or `dirPath`
 * carries a Vela built-in integration sidecar (`.vela-skill-meta.json`),
 * failing closed when the sidecar path cannot be safely inspected.
 */
function isReservedBuiltinSkill(slug: string, dirPath?: string): boolean {
  if (RESERVED_BUILTIN_SKILL_IDS.has(slug)) return true
  if (!dirPath) return false
  const metaPath = join(dirPath, INTELLIGENT_UI_SKILL_META_FILE)
  const metaStat = lstatSafe(metaPath)
  if (!metaStat.ok) return true
  if (!metaStat.stat) return false
  if (metaStat.stat.isSymbolicLink() || !metaStat.stat.isFile()) return true
  const raw = readLocalBoundedNoFollow(metaPath, 16 * 1024, {
    rejectOversize: true,
  })
  if (raw === null) return true
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return Boolean(
      parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        parsed.managedBy === 'vela-desktop',
    )
  } catch {
    return true
  }
}

function isEngineRootInstalled(spec: EnginePathSpec, homeDir: string): boolean {
  if (spec.id === 'vela') return true
  const probeDir =
    spec.id === 'codex'
      ? join(homeDir, '.codex')
      : spec.id === 'claude'
        ? join(homeDir, '.claude')
        : spec.id === 'agy'
          ? join(homeDir, '.gemini')
          : join(homeDir, '.pi')
  if (hasUnsafeParentChain(probeDir, homeDir)) return false
  const res = lstatSafe(probeDir)
  return Boolean(
    res.ok && res.stat && !res.stat.isSymbolicLink() && res.stat.isDirectory(),
  )
}

function writeFileAtomicInsideDir(filePath: string, content: string): void {
  const dir = dirname(filePath)
  const tmpPath = join(dir, `.SKILL.md.tmp.${process.pid}.${randomUUID()}`)
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o644 })
    renameSync(tmpPath, filePath)
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // Ignore temp cleanup error.
    }
    throw error
  }
}

function ensureSafeSharedRoot(
  sharedRoot: string,
  homeDir: string,
  createIfMissing: boolean,
): { ok: true; realRoot: string } | { ok: false; error: string } {
  if (hasUnsafeParentChain(sharedRoot, homeDir)) {
    return {
      ok: false,
      error: `Refusing to access ${sharedRoot}: unsafe parent chain detected.`,
    }
  }
  const statRes = lstatSafe(sharedRoot)
  if (!statRes.ok) {
    return {
      ok: false,
      error: `Cannot inspect shared skills directory ${sharedRoot} safely.`,
    }
  }
  if (!statRes.stat) {
    if (!createIfMissing) {
      return { ok: false, error: 'Shared skills directory does not exist.' }
    }
    mkdirSync(sharedRoot, { recursive: true })
  } else if (statRes.stat.isSymbolicLink() || !statRes.stat.isDirectory()) {
    return {
      ok: false,
      error: `Shared skills path ${sharedRoot} is a symlink or non-directory; refusing to proceed.`,
    }
  }
  const realHome = realpathOrNull(homeDir) ?? resolve(homeDir)
  const realRoot = realpathOrNull(sharedRoot)
  if (!realRoot || !isStrictlyInside(realHome, realRoot)) {
    return {
      ok: false,
      error: `Shared skills directory ${sharedRoot} resolves outside user home.`,
    }
  }
  return { ok: true, realRoot }
}

/**
 * Safely scans `~/.agents/skills/<slug>/SKILL.md` for installed personal skills
 * (used by Phase-1 Judge for deduplication and update detection), excluding
 * reserved Vela built-in managed skills (`intelligent-ui` and sidecar dirs).
 */
export function listPersonalSkills(
  options?: PersonalSkillInstallerOptions,
): PersonalSkillSummary[] {
  const { homeDir, sharedRoot } = resolveSharedSkillsRoot(options)
  const rootCheck = ensureSafeSharedRoot(sharedRoot, homeDir, false)
  if (!rootCheck.ok) return []

  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(sharedRoot, { withFileTypes: true })
  } catch {
    return []
  }

  const results: PersonalSkillSummary[] = []
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue
    if (!isValidSkillSlug(entry.name)) continue
    const skillDir = join(sharedRoot, entry.name)
    const realDir = realpathOrNull(skillDir)
    if (!realDir || !isStrictlyInside(rootCheck.realRoot, realDir)) continue
    if (isReservedBuiltinSkill(entry.name, skillDir)) continue
    const raw = readLocalBoundedNoFollow(
      join(skillDir, 'SKILL.md'),
      SKILL_MAX_CONTENT_BYTES,
      { rejectOversize: true },
    )
    if (!raw) continue
    const parsed = parseAndValidateSkillMarkdown(raw, entry.name)
    if (!parsed.ok) continue
    results.push({
      name: parsed.name,
      description: parsed.description,
      path: skillDir,
    })
  }
  results.sort((a, b) => a.name.localeCompare(b.name))
  return results
}

/**
 * Reads an existing personal skill's `SKILL.md` safely without following
 * symlinks (used by Phase-2 Author when updating an existing skill).
 */
export function readPersonalSkillContent(
  name: string,
  options?: PersonalSkillInstallerOptions,
): { content: string; path: string } | null {
  if (!isValidSkillSlug(name)) return null
  if (RESERVED_BUILTIN_SKILL_IDS.has(name)) return null
  const { homeDir, sharedRoot } = resolveSharedSkillsRoot(options)
  const rootCheck = ensureSafeSharedRoot(sharedRoot, homeDir, false)
  if (!rootCheck.ok) return null
  const skillDir = join(sharedRoot, name)
  const statRes = lstatSafe(skillDir)
  if (
    !statRes.ok ||
    !statRes.stat ||
    statRes.stat.isSymbolicLink() ||
    !statRes.stat.isDirectory()
  ) {
    return null
  }
  const realDir = realpathOrNull(skillDir)
  if (!realDir || !isStrictlyInside(rootCheck.realRoot, realDir)) return null
  if (isReservedBuiltinSkill(name, skillDir)) return null
  const content = readLocalBoundedNoFollow(
    join(skillDir, 'SKILL.md'),
    SKILL_MAX_CONTENT_BYTES,
    { rejectOversize: true },
  )
  return content !== null ? { content, path: skillDir } : null
}

/**
 * Validates slug & YAML frontmatter, writes `~/.agents/skills/<name>/SKILL.md`
 * atomically with verification and post-mutation rollback on failure, and
 * mirrors symlinks to enabled/installed engines (`claude`, `agy`, `pi`;
 * `vela`/`codex` native).
 */
export function installPersonalSkill(
  input: InstallPersonalSkillInput,
  options?: PersonalSkillInstallerOptions,
): InstallPersonalSkillResult {
  const rawName = typeof input.name === 'string' ? input.name.trim() : ''
  const { homeDir, sharedRoot } = resolveSharedSkillsRoot(options)
  const targetDir = isValidSkillSlug(rawName)
    ? join(sharedRoot, rawName)
    : join(sharedRoot, 'invalid')

  const fail = (
    error: string,
    action: 'created' | 'updated' = 'created',
  ): InstallPersonalSkillResult => ({
    ok: false,
    name: rawName,
    path: targetDir,
    syncedEngines: [],
    action,
    error,
  })

  if (!isValidSkillSlug(rawName)) {
    return fail(
      `Invalid skill slug "${rawName}": must match /^[a-z0-9][a-z0-9-]{1,62}$/.`,
    )
  }

  if (RESERVED_BUILTIN_SKILL_IDS.has(rawName)) {
    return fail(
      `Refusing to modify reserved built-in managed skill "${rawName}".`,
    )
  }

  const sanitizedContent = sanitizeSkillMarkdownFrontmatter(input.content)
  const validated = parseAndValidateSkillMarkdown(sanitizedContent, rawName)
  if (!validated.ok) {
    return fail(validated.error)
  }

  const rootCheck = ensureSafeSharedRoot(sharedRoot, homeDir, true)
  if (!rootCheck.ok) {
    return fail(rootCheck.error)
  }

  if (hasUnsafeParentChain(targetDir, homeDir)) {
    return fail(
      `Parent chain of ${targetDir} contains a symlink or non-directory; refusing to write.`,
    )
  }

  const existingRes = lstatSafe(targetDir)
  if (!existingRes.ok) {
    return fail(`Cannot inspect ${targetDir} safely; refusing to write.`)
  }
  const existing = existingRes.stat
  let action: 'created' | 'updated' = 'created'
  let previousSkillContent: string | null = null
  let preserveExistingDir = false

  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      return fail(
        `Refusing to overwrite symlink or non-directory at ${targetDir}.`,
      )
    }
    const realTarget = realpathOrNull(targetDir)
    if (!realTarget || !isStrictlyInside(rootCheck.realRoot, realTarget)) {
      return fail(
        `Existing path ${targetDir} resolves outside ${sharedRoot}; refusing to write.`,
      )
    }
    if (isReservedBuiltinSkill(rawName, targetDir)) {
      return fail(
        `Refusing to overwrite Vela built-in managed skill directory at ${targetDir}.`,
        'updated',
      )
    }
    if (!input.allowUpdate) {
      return fail(
        `Skill "${rawName}" already exists at ${targetDir} (pass allowUpdate: true to update).`,
        'updated',
      )
    }
    const skillFileRes = lstatSafe(join(targetDir, 'SKILL.md'))
    if (
      !skillFileRes.ok ||
      !skillFileRes.stat ||
      skillFileRes.stat.isSymbolicLink() ||
      !skillFileRes.stat.isFile()
    ) {
      return fail(
        `Refusing to overwrite missing or non-regular SKILL.md at ${join(targetDir, 'SKILL.md')}.`,
        'updated',
      )
    }
    previousSkillContent = readLocalBoundedNoFollow(
      join(targetDir, 'SKILL.md'),
      SKILL_MAX_CONTENT_BYTES,
      { rejectOversize: true },
    )
    if (previousSkillContent === null) {
      return fail(
        `Cannot safely read existing SKILL.md at ${join(targetDir, 'SKILL.md')} for backup; refusing to overwrite.`,
        'updated',
      )
    }
    let entries: string[]
    try {
      entries = readdirSync(targetDir)
    } catch {
      return fail(
        `Cannot read existing skill directory ${targetDir}.`,
        'updated',
      )
    }
    preserveExistingDir = !entries.every((e) => PERSONAL_ONLY_ENTRIES.has(e))
    action = 'updated'
  }

  const normalizedContent = sanitizedContent.endsWith('\n')
    ? sanitizedContent
    : `${sanitizedContent}\n`
  const contentHash = sha256Hex(normalizedContent)
  const appVersion = options?.appVersion?.trim() || null
  const skillFilePath = join(targetDir, 'SKILL.md')

  const rollbackShared = (): void => {
    try {
      if (action === 'created') {
        rmSync(targetDir, { recursive: true, force: true })
        return
      }
      if (previousSkillContent !== null) {
        writeFileAtomicInsideDir(skillFilePath, previousSkillContent)
      }
    } catch {
      // Best-effort rollback.
    }
  }

  try {
    options?.beforeWrite?.(targetDir, rawName)
    if (preserveExistingDir) {
      writeFileAtomicInsideDir(skillFilePath, normalizedContent)
    } else {
      writeManagedSkillDirAtomic(
        targetDir,
        homeDir,
        normalizedContent,
        contentHash,
        appVersion,
        action === 'updated',
        rawName,
        false,
      )
    }
  } catch (error) {
    // Both write paths are atomic and clean up their own staging files;
    // never call rollbackShared() here so a concurrent/existing directory
    // that caused writeManagedSkillDirAtomic to refuse is never deleted.
    return fail(error instanceof Error ? error.message : String(error), action)
  }

  // Post-write verification (read back with O_NOFOLLOW and re-validate frontmatter).
  let verified = false
  try {
    const readBack = readLocalBoundedNoFollow(
      skillFilePath,
      SKILL_MAX_CONTENT_BYTES,
      { rejectOversize: true },
    )
    const parsedBack =
      readBack !== null
        ? parseAndValidateSkillMarkdown(readBack, rawName)
        : null
    const hookOk = options?.verifyAfterWrite
      ? options.verifyAfterWrite(skillFilePath, rawName)
      : true
    verified = Boolean(parsedBack?.ok && hookOk)
  } catch {
    verified = false
  }
  if (!verified) {
    rollbackShared()
    return fail(
      `Post-write verification failed for ${skillFilePath}; changes were rolled back.`,
      action,
    )
  }

  // Mirror symlinks to requested or detected installed engines.
  const env = options?.env ?? process.env
  const platform = options?.platform ?? process.platform
  const specs = resolveEngineSpecs(homeDir, env, options?.velaAgentDir, rawName)
  const requestedSet = input.syncEngines ? new Set(input.syncEngines) : null
  const syncedEngines: IntelligentUiEngineId[] = []
  const createdLinks: string[] = []

  try {
    for (const spec of specs) {
      const shouldSync = requestedSet
        ? requestedSet.has(spec.id)
        : isEngineRootInstalled(spec, homeDir)
      if (!shouldSync) continue

      if (spec.nativeShared) {
        syncedEngines.push(spec.id)
        continue
      }

      const observedPath = pickObservedEnginePath(spec)
      if (hasUnsafeParentChain(observedPath, spec.rootBoundary)) {
        continue
      }
      if (isLinkToShared(observedPath, spec.rootBoundary, targetDir)) {
        syncedEngines.push(spec.id)
        continue
      }
      const observedRes = lstatSafe(observedPath)
      if (!observedRes.ok || observedRes.stat) {
        // Never overwrite an unmanaged directory, regular file, or external symlink.
        continue
      }
      linkOrCopyToEngine(
        spec.primaryPath,
        targetDir,
        spec.rootBoundary,
        platform,
        { content: normalizedContent, hash: contentHash },
        appVersion,
        rawName,
        false,
      )
      createdLinks.push(spec.primaryPath)
      syncedEngines.push(spec.id)
    }
  } catch (error) {
    for (const linkPath of createdLinks) {
      try {
        unlinkSync(linkPath)
      } catch {
        // Ignore rollback unlink errors.
      }
    }
    rollbackShared()
    return fail(
      `Failed to mirror skill symlinks: ${error instanceof Error ? error.message : String(error)}`,
      action,
    )
  }

  return {
    ok: true,
    name: rawName,
    path: targetDir,
    syncedEngines,
    action,
  }
}
