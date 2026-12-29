/**
 * Pure-filesystem, zero-subprocess badge & read-only managed-script helpers
 * for `IntegrationsService`.
 */

import { join, resolve } from 'node:path'
import type {
  DesktopEngineHooksSnapshot,
  IntegrationsBadgeItem,
  IntegrationsBadgeSummary,
  IntelligentUiSkillSnapshot,
  ManagedInternalScriptItem,
  ManagedSkillId,
  ProjectMcpIntegrationMetadata,
} from '../../shared/integrations.ts'
import {
  OPEN_ARTIFACTS_EXTERNAL_HARNESSES,
  OPEN_ARTIFACTS_HARNESS_NAME,
  type OpenArtifactsAgentIntegrationsSnapshot,
} from '../../shared/open-artifacts.ts'
import { isOpenArtifactsDisabled } from '../artifacts/open-artifacts-security.ts'
import { readLocalBoundedNoFollow } from '../herdr/safe-fs.ts'
import {
  ENGINE_TITLES,
  hasUnsafeParentChain,
  lstatSafe,
  realpathOrNull,
} from './intelligent-ui-skill-fs.ts'

const MAX_INSTALLS_JSON_BYTES = 128 * 1024
const SEMVER_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

function parseSemver(raw: string): {
  major: number
  minor: number
  patch: number
  pre: string[]
} | null {
  const match = SEMVER_RE.exec(raw.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split('.') : [],
  }
}

/**
 * Returns true iff `installed` and `bundled` are valid semver strings and
 * `installed < bundled`. Fails open (`false`) on unparseable or newer versions.
 */
export function isSemverOlder(installed: string, bundled: string): boolean {
  const a = parseSemver(installed)
  const b = parseSemver(bundled)
  if (!a || !b) return false
  if (a.major !== b.major) return a.major < b.major
  if (a.minor !== b.minor) return a.minor < b.minor
  if (a.patch !== b.patch) return a.patch < b.patch
  if (a.pre.length === 0 && b.pre.length === 0) return false
  if (a.pre.length > 0 && b.pre.length === 0) return true
  if (a.pre.length === 0 && b.pre.length > 0) return false
  const len = Math.min(a.pre.length, b.pre.length)
  for (let i = 0; i < len; i++) {
    const partA = a.pre[i]!
    const partB = b.pre[i]!
    if (partA === partB) continue
    const numA = /^\d+$/.test(partA)
    const numB = /^\d+$/.test(partB)
    if (numA && numB) return Number(partA) < Number(partB)
    if (numA !== numB) return numA
    return partA < partB
  }
  return a.pre.length < b.pre.length
}

function canonicalPath(raw: string): string {
  const resolved = resolve(raw)
  return realpathOrNull(resolved) ?? resolved
}

function isNonSymlinkDir(targetPath: string): boolean {
  const res = lstatSafe(targetPath)
  return Boolean(
    res.ok && res.stat && !res.stat.isSymbolicLink() && res.stat.isDirectory(),
  )
}

function isNonSymlinkFile(targetPath: string): boolean {
  const res = lstatSafe(targetPath)
  return Boolean(
    res.ok && res.stat && !res.stat.isSymbolicLink() && res.stat.isFile(),
  )
}

export function summarizeBadge(
  items: IntegrationsBadgeItem[],
): IntegrationsBadgeSummary {
  let outdatedCount = 0
  let brokenCount = 0
  for (const item of items) {
    if (item.state === 'broken') brokenCount++
    else outdatedCount++
  }
  return { outdatedCount, brokenCount, items }
}

export function collectManagedSkillBadgeItems(
  skillId: ManagedSkillId,
  skill: IntelligentUiSkillSnapshot,
): IntegrationsBadgeItem[] {
  if (!skill.available) return []
  const items: IntegrationsBadgeItem[] = []
  const sharedOutdated =
    skill.shared.managed && skill.shared.state === 'outdated'
  if (sharedOutdated) {
    items.push({
      id: `${skillId}:shared`,
      category: skillId,
      state: 'outdated',
    })
  }
  const realShared = realpathOrNull(skill.shared.path)
  for (const engine of skill.engines) {
    if (!engine.managed || engine.state !== 'outdated') continue
    if (engine.path === skill.shared.path) continue
    if (
      sharedOutdated &&
      (engine.reasonCode === 'linked_outdated' ||
        (realShared !== null && realpathOrNull(engine.path) === realShared))
    ) {
      continue
    }
    items.push({
      id: `${skillId}:${engine.id}`,
      category: skillId,
      state: 'outdated',
    })
  }
  return items
}

/**
 * Pure-fs `< 0.5 ms` check for whether Antigravity (`agy`) has an existing local
 * installation directory/config file on this machine so `injectHostContext` never
 * false-alerts users who have never installed Antigravity (and never self-triggers
 * on bare `~/.gemini/config/skills/` created by Vela's skill linker).
 */
export function isAgyDetectedLocally(homeDir: string): boolean {
  const geminiRoot = join(resolve(homeDir), '.gemini')
  if (!isNonSymlinkDir(geminiRoot)) return false
  return (
    isNonSymlinkDir(join(geminiRoot, 'antigravity-cli')) ||
    isNonSymlinkDir(join(geminiRoot, 'antigravity')) ||
    isNonSymlinkFile(join(geminiRoot, 'config', 'config.json'))
  )
}

export function collectHookBadgeItems(
  hooks: DesktopEngineHooksSnapshot,
  options?: {
    injectHostContext?: boolean
    agyDetected?: boolean
  },
): IntegrationsBadgeItem[] {
  const items: IntegrationsBadgeItem[] = []
  if (hooks.agy.state === 'outdated') {
    items.push({ id: 'hooks:agy', category: 'hooks', state: 'outdated' })
  } else if (
    hooks.agy.state === 'absent' &&
    options?.injectHostContext === true &&
    options?.agyDetected === true
  ) {
    items.push({ id: 'hooks:agy', category: 'hooks', state: 'broken' })
  }
  for (const ext of hooks.external) {
    if (ext.state === 'outdated') {
      items.push({
        id: `hooks:${ext.id}`,
        category: 'hooks',
        state: 'outdated',
      })
    }
  }
  return items
}

/**
 * Single-source read-only isolation descriptor for `vela-project-mcp` across all
 * 5 supported engines (matches `main/projects/session-bundle.ts` verbatim).
 */
export function buildProjectMcpMetadata(
  velaAgentDir: string,
): ProjectMcpIntegrationMetadata {
  return {
    id: 'vela-project-mcp',
    isolationMode: 'per-session',
    sessionDirMode: '0700',
    secretFileMode: '0600',
    sessionRootPath: join(resolve(velaAgentDir), 'projects-sessions'),
    touchesGlobalConfig: false,
    engines: [
      {
        id: 'claude',
        title: ENGINE_TITLES.claude,
        mechanism: 'claude-mcp-config',
        flagSummary: '--mcp-config <session>/claude-mcp.json',
        touchesGlobalConfig: false,
      },
      {
        id: 'agy',
        title: ENGINE_TITLES.agy,
        mechanism: 'agy-add-dir',
        flagSummary: '--add-dir <session>/.agents/plugins/vela-project',
        touchesGlobalConfig: false,
      },
      {
        id: 'codex',
        title: ENGINE_TITLES.codex,
        mechanism: 'codex-config-override',
        flagSummary:
          '-c mcp_servers.vela_project={url=...,bearer_token_env_var="VELA_PROJECT_TOKEN"}',
        touchesGlobalConfig: false,
      },
      {
        id: 'pi',
        title: ENGINE_TITLES.pi,
        mechanism: 'extension-mcp-ts',
        flagSummary: '-e <session>/mcp.ts (0600 mcp-config.json)',
        touchesGlobalConfig: false,
      },
      {
        id: 'vela',
        title: ENGINE_TITLES.vela,
        mechanism: 'extension-mcp-ts',
        flagSummary: '-e <session>/mcp.ts (0600 mcp-config.json)',
        touchesGlobalConfig: false,
      },
    ],
  }
}

export function collectOpenArtifactsBadgeFromSnapshot(
  snapshot: OpenArtifactsAgentIntegrationsSnapshot,
): IntegrationsBadgeItem[] {
  if (!snapshot.available) return []
  const items: IntegrationsBadgeItem[] = []
  for (const agent of snapshot.agents) {
    if (!agent.actions.includes('update')) continue
    if (agent.state === 'outdated' || agent.state === 'broken') {
      items.push({
        id: `open-artifacts:${agent.id}`,
        category: 'open-artifacts',
        state: agent.state,
      })
    }
  }
  return items
}

function resolveOpenArtifactsHomeDir(options: {
  homeDir: string
  env: Record<string, string | undefined>
  openArtifactsHome?: string
}): string {
  const explicit =
    options.openArtifactsHome?.trim() ||
    options.env.OPEN_ARTIFACTS_HOME?.trim() ||
    options.env.OPEN_ARTIFACT_HOME?.trim()
  return explicit
    ? resolve(explicit)
    : join(options.homeDir, '.agents', 'open-artifacts')
}

export function inspectOpenArtifactsBadgeFast(options: {
  homeDir: string
  env: Record<string, string | undefined>
  velaAgentDir: string
  openArtifactsHome?: string
  runtimeVersion: string | null
}): IntegrationsBadgeItem[] {
  const { homeDir, env, velaAgentDir, openArtifactsHome, runtimeVersion } =
    options
  if (!runtimeVersion || isOpenArtifactsDisabled(env)) return []
  const oaHome = resolveOpenArtifactsHomeDir({
    homeDir,
    env,
    openArtifactsHome,
  })
  const installsPath = join(oaHome, 'agent-plugins', 'installs.json')
  if (hasUnsafeParentChain(installsPath, oaHome)) return []
  const raw = readLocalBoundedNoFollow(installsPath, MAX_INSTALLS_JSON_BYTES, {
    rejectOversize: true,
  })
  if (!raw) return []

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const doc = parsed as { apps?: unknown; skills?: unknown }
  const items: IntegrationsBadgeItem[] = []

  // 1. Check Vela's managed Open Artifacts skill under `<VELA_DIR>/skills/open-artifacts`
  //    (rejecting symlinked dev checkouts so fast badge agrees with `@openartifactsai/cli`).
  const expectedSkillDir = join(velaAgentDir, 'skills', 'open-artifacts')
  if (
    Array.isArray(doc.skills) &&
    isNonSymlinkDir(expectedSkillDir) &&
    isNonSymlinkFile(join(expectedSkillDir, 'SKILL.md'))
  ) {
    const expectedSkillCanonical = canonicalPath(expectedSkillDir)
    for (const item of doc.skills) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as { path?: unknown; version?: unknown }
      if (typeof rec.path !== 'string' || !rec.path.trim()) continue
      const recPath = rec.path.trim()
      if (!isNonSymlinkDir(recPath)) continue
      if (canonicalPath(recPath) !== expectedSkillCanonical) continue
      if (
        typeof rec.version === 'string' &&
        isSemverOlder(rec.version, runtimeVersion)
      ) {
        items.push({
          id: `open-artifacts:${OPEN_ARTIFACTS_HARNESS_NAME}`,
          category: 'open-artifacts',
          state: 'outdated',
        })
      }
      break
    }
  }

  // 2. Check installed external engine plugins recorded in `installs.json`.
  //    Require a non-empty, non-symlink directory path (matching `@openartifactsai/cli`'s
  //    `readLedger()` and excluding linked `dev` plugins).
  if (doc.apps && typeof doc.apps === 'object' && !Array.isArray(doc.apps)) {
    const apps = doc.apps as Record<string, unknown>
    for (const id of OPEN_ARTIFACTS_EXTERNAL_HARNESSES) {
      const entry = apps[id]
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const rec = entry as { version?: unknown; path?: unknown }
      if (
        typeof rec.version !== 'string' ||
        !isSemverOlder(rec.version, runtimeVersion)
      ) {
        continue
      }
      if (typeof rec.path !== 'string' || !rec.path.trim()) continue
      if (!isNonSymlinkDir(rec.path.trim())) continue
      items.push({
        id: `open-artifacts:${id}`,
        category: 'open-artifacts',
        state: 'outdated',
      })
    }
  }

  return items
}

export function inspectManagedScripts(options: {
  velaAgentDir: string
  userDataDir?: string
}): ManagedInternalScriptItem[] {
  const candidates: Array<{
    id: ManagedInternalScriptItem['id']
    path: string
  }> = [
    {
      id: 'pi-telemetry',
      path: join(options.velaAgentDir, 'herdr', 'vela-pi-telemetry.mjs'),
    },
  ]
  if (options.userDataDir?.trim()) {
    candidates.push({
      id: 'herdr-shell-rest',
      path: join(resolve(options.userDataDir.trim()), 'vela-rest.sh'),
    })
  }
  return candidates.map(({ id, path }) => {
    const infoRes = lstatSafe(path)
    const isRegular = Boolean(
      infoRes.ok &&
        infoRes.stat &&
        !infoRes.stat.isSymbolicLink() &&
        infoRes.stat.isFile(),
    )
    return {
      id,
      path,
      exists: isRegular,
      sizeBytes:
        isRegular && infoRes.ok && infoRes.stat ? infoRes.stat.size : null,
    }
  })
}
