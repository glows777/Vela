/**
 * Strictly read-only, pure-filesystem cross-engine Harness Doctor (`< 10ms`,
 * zero writes, zero subprocesses, NEVER modifies `~/.agents/` or any engine
 * config).
 *
 * Inspects:
 * 1. Skill symlink & cross-engine drift health across `~/.agents/skills/` and
 *    the 5 engine skill directories (`~/.vela/skills/`, `~/.claude/skills/`,
 *    `~/.codex/skills/`, `~/.gemini/antigravity-cli/skills/`,
 *    `~/.pi/agent/skills/`).
 * 2. 5-engine safety guard coverage via `inspectSafetyGuards(...)`.
 * 3. Vela managed integrations drift (`intelligent-ui`, desktop engine hooks,
 *    and Open Artifacts).
 */

import {
  accessSync,
  constants as fsConstants,
  readdirSync,
  readlinkSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import type {
  DesktopEngineHooksSnapshot,
  HarnessDiagnosticsEngineSkillCount,
  HarnessDiagnosticsFinding,
  HarnessDiagnosticsSkillDirId,
  HarnessDiagnosticsSnapshot,
  IntelligentUiSkillSnapshot,
  SafetyGuardEngineId,
  SafetyGuardSnapshot,
} from '../../shared/integrations.ts'
import type { OpenArtifactsAgentIntegrationsSnapshot } from '../../shared/open-artifacts.ts'
import {
  collectOpenArtifactsBadgeFromSnapshot,
  inspectOpenArtifactsBadgeFast,
  isAgyDetectedLocally,
} from './badge.ts'
import {
  type DesktopEngineHooksOptions,
  inspectDesktopEngineHooks,
} from './external-hooks.ts'
import {
  type IntelligentUiSkillOptions,
  inspectManagedSkill,
} from './intelligent-ui-skill.ts'
import {
  ENGINE_TITLES,
  lstatSafe,
  realpathOrNull,
  resolveUserHome,
  resolveVelaAgentDir,
} from './intelligent-ui-skill-fs.ts'
import { inspectSafetyGuards, type SafetyGuardOptions } from './safety-guard.ts'

const MAX_SKILL_DIR_ENTRIES = 512
const NON_NATIVE_SKILL_ENGINES = new Set<SafetyGuardEngineId>([
  'claude',
  'agy',
  'pi',
])

export type HarnessDiagnosticsOptions = {
  home?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  velaAgentDir?: string
  isPackaged?: boolean
  resourcesPath?: string
  devSearchFrom?: string
  bundledSkillPath?: string
  appVersion?: string
  claudeSettingsPath?: string
  codexHooksPath?: string
  agyHooksPath?: string
  piExtensionPath?: string
  safetyGuardCwd?: string
  openArtifactsHome?: string
  openArtifactsRuntimeVersion?: string | null
  /** Optional already-inspected Open Artifacts snapshot (pure in-memory reuse, zero subprocesses). */
  openArtifactsSnapshot?: OpenArtifactsAgentIntegrationsSnapshot | null
  now?: () => number
}

type SkillDirSpec = {
  id: HarnessDiagnosticsSkillDirId
  title: string
  /** Canonical display path (primary) plus any additional paths scanned in union. */
  path: string
  paths: readonly string[]
  engine?: SafetyGuardEngineId
}

type ScannedSkillDir = {
  spec: SkillDirSpec
  count: HarnessDiagnosticsEngineSkillCount
  skillNames: Set<string>
  readable: boolean
}

function lstatSafeReadOnly(targetPath: string) {
  try {
    return lstatSafe(targetPath)
  } catch {
    return { ok: false as const }
  }
}

function existsEntry(targetPath: string): boolean {
  const res = lstatSafeReadOnly(targetPath)
  return Boolean(res.ok && res.stat)
}

function hasReadableSkillFile(dirPath: string): boolean {
  const skillMdPath = join(dirPath, 'SKILL.md')
  const info = lstatSafeReadOnly(skillMdPath)
  if (!info.ok || !info.stat) return false
  let targetFile = skillMdPath
  if (info.stat.isSymbolicLink()) {
    const resolved = realpathOrNull(skillMdPath)
    if (!resolved) return false
    const resolvedStat = lstatSafeReadOnly(resolved)
    if (!resolvedStat.ok || !resolvedStat.stat?.isFile()) return false
    targetFile = resolved
  } else if (!info.stat.isFile()) {
    return false
  }
  try {
    accessSync(targetFile, fsConstants.R_OK)
    return true
  } catch {
    return false
  }
}

function detectLocalEngines(
  homeDir: string,
  velaAgentDir: string,
  options: HarnessDiagnosticsOptions,
): Record<SafetyGuardEngineId, boolean> {
  const resolvedHome = resolve(homeDir)
  const agyDetected =
    isAgyDetectedLocally(resolvedHome) ||
    existsEntry(join(resolvedHome, '.gemini', 'skills')) ||
    existsEntry(join(resolvedHome, '.gemini', 'antigravity-cli', 'skills')) ||
    existsEntry(join(resolvedHome, '.gemini', 'config', 'hooks.json')) ||
    Boolean(options.agyHooksPath && existsEntry(resolve(options.agyHooksPath)))

  return {
    claude:
      existsEntry(join(resolvedHome, '.claude')) ||
      Boolean(
        options.claudeSettingsPath &&
          existsEntry(resolve(options.claudeSettingsPath)),
      ),
    codex:
      existsEntry(join(resolvedHome, '.codex')) ||
      Boolean(
        options.codexHooksPath && existsEntry(resolve(options.codexHooksPath)),
      ),
    agy: agyDetected,
    vela: existsEntry(resolve(velaAgentDir)),
    pi:
      existsEntry(join(resolvedHome, '.pi', 'agent')) ||
      existsEntry(join(resolvedHome, '.pi')) ||
      Boolean(
        options.piExtensionPath &&
          existsEntry(resolve(options.piExtensionPath)),
      ),
  }
}

function buildSkillDirSpecs(
  homeDir: string,
  velaAgentDir: string,
): SkillDirSpec[] {
  const agyPaths = [
    join(homeDir, '.gemini', 'config', 'skills'),
    join(homeDir, '.gemini', 'skills'),
    join(homeDir, '.gemini', 'antigravity-cli', 'skills'),
  ] as const
  const agyDisplayPath =
    agyPaths.find((candidate) => existsEntry(candidate)) ?? agyPaths[0]

  const sharedPath = join(homeDir, '.agents', 'skills')
  const claudePath = join(homeDir, '.claude', 'skills')
  const codexPath = join(homeDir, '.codex', 'skills')
  const piPath = join(homeDir, '.pi', 'agent', 'skills')
  const velaPath = join(velaAgentDir, 'skills')

  return [
    {
      id: 'shared',
      title: '~/.agents/skills',
      path: sharedPath,
      paths: [sharedPath],
    },
    {
      id: 'claude',
      title: ENGINE_TITLES.claude,
      path: claudePath,
      paths: [claudePath],
      engine: 'claude',
    },
    {
      id: 'codex',
      title: ENGINE_TITLES.codex,
      path: codexPath,
      paths: [codexPath],
      engine: 'codex',
    },
    {
      id: 'agy',
      title: ENGINE_TITLES.agy,
      path: agyDisplayPath,
      paths: agyPaths,
      engine: 'agy',
    },
    {
      id: 'pi',
      title: ENGINE_TITLES.pi,
      path: piPath,
      paths: [piPath],
      engine: 'pi',
    },
    {
      id: 'vela',
      title: ENGINE_TITLES.vela,
      path: velaPath,
      paths: [velaPath],
      engine: 'vela',
    },
  ]
}

function readlinkTargetSafe(targetPath: string): string {
  try {
    return readlinkSync(targetPath)
  } catch {
    return ''
  }
}

type SinglePathScanResult = {
  exists: boolean
  readable: boolean
  brokenSymlinkCount: number
}

function pushUnreadableDirFinding(
  spec: SkillDirSpec,
  dirPath: string,
  findings: HarnessDiagnosticsFinding[],
  suffix = '',
): SinglePathScanResult {
  findings.push({
    id: `skills:unreadable:${spec.id}${suffix}`,
    severity: 'warning',
    category: 'skills',
    ...(spec.engine ? { engine: spec.engine } : {}),
    path: dirPath,
    code: 'skill_dir_unreadable',
    params: { target: spec.title },
  })
  return { exists: true, readable: false, brokenSymlinkCount: 0 }
}

function scanSingleSkillPath(
  spec: SkillDirSpec,
  dirPath: string,
  pathIndex: number,
  skillNames: Set<string>,
  findings: HarnessDiagnosticsFinding[],
): SinglePathScanResult {
  const idSuffix = pathIndex > 0 ? `:${pathIndex}` : ''
  const rootInfo = lstatSafeReadOnly(dirPath)
  if (!rootInfo.ok) {
    return pushUnreadableDirFinding(spec, dirPath, findings, idSuffix)
  }
  if (!rootInfo.stat) {
    return { exists: false, readable: true, brokenSymlinkCount: 0 }
  }

  let dirToRead = dirPath
  if (rootInfo.stat.isSymbolicLink()) {
    const resolved = realpathOrNull(dirPath)
    if (!resolved) {
      findings.push({
        id: `skills:broken-root:${spec.id}${idSuffix}`,
        severity: 'error',
        category: 'skills',
        ...(spec.engine ? { engine: spec.engine } : {}),
        path: dirPath,
        code: 'skill_broken_symlink',
        params: {
          skill: spec.id,
          target: readlinkTargetSafe(dirPath),
        },
      })
      return { exists: true, readable: false, brokenSymlinkCount: 1 }
    }
    const targetInfo = lstatSafeReadOnly(resolved)
    if (!targetInfo.ok || !targetInfo.stat?.isDirectory()) {
      return pushUnreadableDirFinding(spec, dirPath, findings, idSuffix)
    }
    dirToRead = resolved
  } else if (!rootInfo.stat.isDirectory()) {
    return pushUnreadableDirFinding(spec, dirPath, findings, idSuffix)
  }

  let entries: string[]
  try {
    entries = readdirSync(dirToRead).sort((a, b) => a.localeCompare(b))
  } catch {
    return pushUnreadableDirFinding(spec, dirPath, findings, idSuffix)
  }

  let brokenSymlinkCount = 0
  let inspected = 0

  for (const name of entries) {
    if (name.startsWith('.')) continue
    if (inspected >= MAX_SKILL_DIR_ENTRIES) break
    inspected++

    const entryPath = join(dirPath, name)
    const info = lstatSafeReadOnly(entryPath)
    if (!info.ok || !info.stat) {
      findings.push({
        id: `skills:unreadable:${spec.id}${idSuffix}:${name}`,
        severity: 'warning',
        category: 'skills',
        ...(spec.engine ? { engine: spec.engine } : {}),
        path: entryPath,
        code: 'skill_dir_unreadable',
        params: { target: name },
      })
      continue
    }

    if (info.stat.isSymbolicLink()) {
      const resolvedTarget = realpathOrNull(entryPath)
      if (!resolvedTarget) {
        brokenSymlinkCount++
        findings.push({
          id: `skills:broken:${spec.id}${idSuffix}:${name}`,
          severity: 'error',
          category: 'skills',
          ...(spec.engine ? { engine: spec.engine } : {}),
          path: entryPath,
          code: 'skill_broken_symlink',
          params: {
            skill: name,
            target: readlinkTargetSafe(entryPath),
          },
        })
        continue
      }
      const targetStat = lstatSafeReadOnly(resolvedTarget)
      if (
        targetStat.ok &&
        targetStat.stat?.isDirectory() &&
        hasReadableSkillFile(resolvedTarget)
      ) {
        skillNames.add(name)
      }
      continue
    }

    if (info.stat.isDirectory() && hasReadableSkillFile(entryPath)) {
      skillNames.add(name)
    }
  }

  return { exists: true, readable: true, brokenSymlinkCount }
}

function scanSkillDir(
  spec: SkillDirSpec,
  findings: HarnessDiagnosticsFinding[],
): ScannedSkillDir {
  const skillNames = new Set<string>()
  let exists = false
  let readable = true
  let brokenSymlinkCount = 0

  for (let i = 0; i < spec.paths.length; i++) {
    const res = scanSingleSkillPath(
      spec,
      spec.paths[i]!,
      i,
      skillNames,
      findings,
    )
    if (res.exists) exists = true
    if (!res.readable) readable = false
    brokenSymlinkCount += res.brokenSymlinkCount
  }

  return {
    spec,
    count: {
      id: spec.id,
      title: spec.title,
      path: spec.path,
      exists,
      skillCount: skillNames.size,
      brokenSymlinkCount,
    },
    skillNames,
    readable,
  }
}

function inspectSafetyGuardFindings(
  safetyGuards: SafetyGuardSnapshot,
  detectedEngines: Record<SafetyGuardEngineId, boolean>,
  findings: HarnessDiagnosticsFinding[],
): number {
  let healthy = 0
  for (const engine of safetyGuards.engines) {
    if (engine.state === 'installed') {
      healthy++
      continue
    }
    if (engine.state === 'invalid_json') {
      findings.push({
        id: `safety-guards:invalid-json:${engine.id}`,
        severity: 'error',
        category: 'safety_guards',
        engine: engine.id,
        path: engine.path,
        code: 'safety_guard_invalid_json',
        params: { engine: engine.title },
      })
      continue
    }
    if (engine.state === 'outdated') {
      findings.push({
        id: `safety-guards:outdated:${engine.id}`,
        severity: 'warning',
        category: 'safety_guards',
        engine: engine.id,
        path: engine.path,
        code: 'safety_guard_outdated',
        params: { engine: engine.title, version: safetyGuards.version },
      })
      continue
    }
    if (engine.state === 'unmanaged') {
      findings.push({
        id: `safety-guards:unmanaged:${engine.id}`,
        severity: 'warning',
        category: 'safety_guards',
        engine: engine.id,
        path: engine.path,
        code: 'safety_guard_unmanaged',
        params: { engine: engine.title },
      })
      continue
    }
    if (detectedEngines[engine.id]) {
      findings.push({
        id: `safety-guards:absent:${engine.id}`,
        severity: 'warning',
        category: 'safety_guards',
        engine: engine.id,
        path: engine.path,
        code: 'safety_guard_absent',
        params: { engine: engine.title },
      })
    } else {
      healthy++
    }
  }

  if (safetyGuards.skippedUntrustedGuardPaths.length > 0) {
    findings.push({
      id: 'safety-guards:untrusted-repo-skipped',
      severity: 'warning',
      category: 'safety_guards',
      path: safetyGuards.skippedUntrustedGuardPaths[0],
      code: 'safety_guard_untrusted_repo_skipped',
      params: { count: safetyGuards.skippedUntrustedGuardPaths.length },
    })
  }
  return healthy
}

function inspectManagedIntegrationsFindings(
  intelligentUi: IntelligentUiSkillSnapshot,
  hooks: DesktopEngineHooksSnapshot,
  oaContext: {
    homeDir: string
    env: Record<string, string | undefined>
    velaAgentDir: string
    openArtifactsHome?: string
    runtimeVersion: string | null
    snapshot?: OpenArtifactsAgentIntegrationsSnapshot | null
  },
  findings: HarnessDiagnosticsFinding[],
): number {
  let healthy = 0

  // 1. intelligent-ui managed skill drift
  let skillDrifted = false
  if (intelligentUi.available) {
    const sharedOutdated =
      intelligentUi.shared.managed && intelligentUi.shared.state === 'outdated'
    if (sharedOutdated) {
      skillDrifted = true
      findings.push({
        id: 'integrations:skill-outdated:shared',
        severity: 'warning',
        category: 'integrations',
        path: intelligentUi.shared.path,
        code: 'integration_skill_outdated',
        params: { target: 'shared' },
      })
    }
    const realShared = realpathOrNull(intelligentUi.shared.path)
    for (const engine of intelligentUi.engines) {
      if (!engine.managed || engine.state !== 'outdated') continue
      if (engine.path === intelligentUi.shared.path) continue
      if (
        sharedOutdated &&
        (engine.reasonCode === 'linked_outdated' ||
          (realShared !== null && realpathOrNull(engine.path) === realShared))
      ) {
        continue
      }
      skillDrifted = true
      findings.push({
        id: `integrations:skill-outdated:${engine.id}`,
        severity: 'warning',
        category: 'integrations',
        engine: engine.id,
        path: engine.path,
        code: 'integration_skill_outdated',
        params: { target: engine.title },
      })
    }
  }
  if (!skillDrifted) healthy++

  // 2. Desktop engine hooks drift / invalid JSON
  let hooksIssue = false
  if (hooks.agy.state === 'outdated') {
    hooksIssue = true
    findings.push({
      id: 'integrations:hook-outdated:agy',
      severity: 'warning',
      category: 'integrations',
      engine: 'agy',
      path: hooks.agy.path,
      code: 'integration_hook_outdated',
      params: { engine: ENGINE_TITLES.agy },
    })
  }
  for (const ext of hooks.external) {
    if (ext.state === 'invalid_json') {
      hooksIssue = true
      findings.push({
        id: `integrations:hook-invalid-json:${ext.id}`,
        severity: 'error',
        category: 'integrations',
        engine: ext.id,
        path: ext.path,
        code: 'integration_hook_invalid_json',
        params: { engine: ext.title },
      })
    } else if (ext.state === 'outdated') {
      hooksIssue = true
      findings.push({
        id: `integrations:hook-outdated:${ext.id}`,
        severity: 'warning',
        category: 'integrations',
        engine: ext.id,
        path: ext.path,
        code: 'integration_hook_outdated',
        params: { engine: ext.title },
      })
    }
  }
  if (!hooksIssue) healthy++

  // 3. Open Artifacts drift / broken (pure in-memory snapshot or pure-FS fast check)
  let oaIssue = false
  const oaItems = oaContext.snapshot
    ? collectOpenArtifactsBadgeFromSnapshot(oaContext.snapshot)
    : inspectOpenArtifactsBadgeFast({
        homeDir: oaContext.homeDir,
        env: oaContext.env,
        velaAgentDir: oaContext.velaAgentDir,
        openArtifactsHome: oaContext.openArtifactsHome,
        runtimeVersion: oaContext.runtimeVersion,
      })

  const titleByOaId = new Map<string, string>(
    oaContext.snapshot?.agents.map((a) => [a.id, a.title]) ?? [
      ['vela', ENGINE_TITLES.vela],
      ['claude-code', ENGINE_TITLES.claude],
      ['codex', ENGINE_TITLES.codex],
      ['antigravity', ENGINE_TITLES.agy],
      ['pi', ENGINE_TITLES.pi],
    ],
  )
  const engineByOaId: Record<string, SafetyGuardEngineId | undefined> = {
    vela: 'vela',
    'claude-code': 'claude',
    codex: 'codex',
    antigravity: 'agy',
    pi: 'pi',
  }

  for (const item of oaItems) {
    oaIssue = true
    const rawId = item.id.startsWith('open-artifacts:')
      ? item.id.slice('open-artifacts:'.length)
      : item.id
    const engine = engineByOaId[rawId]
    const title = titleByOaId.get(rawId) ?? rawId
    findings.push({
      id: `integrations:oa-${item.state}:${rawId}`,
      severity: item.state === 'broken' ? 'error' : 'warning',
      category: 'integrations',
      ...(engine ? { engine } : {}),
      code:
        item.state === 'broken'
          ? 'integration_open_artifacts_broken'
          : 'integration_open_artifacts_outdated',
      params: { engine: title },
    })
  }
  if (!oaIssue) healthy++

  return healthy
}

/**
 * Pure-FS, zero-write, zero-subprocess cross-engine harness health inspection.
 * Never mutates `~/.agents/` or any engine configuration file.
 */
export function inspectHarnessDiagnostics(
  options: HarnessDiagnosticsOptions = {},
): HarnessDiagnosticsSnapshot {
  const env = options.env ?? process.env
  const homeDir = resolveUserHome({ home: options.home, env })
  const velaAgentDir = resolveVelaAgentDir(homeDir, env, options.velaAgentDir)
  const detectedEngines = detectLocalEngines(homeDir, velaAgentDir, options)

  const findings: HarnessDiagnosticsFinding[] = []
  let healthy = 0

  // 1. Bounded, non-recursive skill symlink & cross-engine drift inspection
  const skillSpecs = buildSkillDirSpecs(homeDir, velaAgentDir)
  const scannedDirs = skillSpecs.map((spec) => scanSkillDir(spec, findings))
  const sharedScan = scannedDirs[0]!

  for (const scan of scannedDirs) {
    let drifted = false
    if (
      scan.readable &&
      scan.spec.engine &&
      NON_NATIVE_SKILL_ENGINES.has(scan.spec.engine) &&
      sharedScan.skillNames.size > 0 &&
      (scan.count.exists || detectedEngines[scan.spec.engine])
    ) {
      const missing = [...sharedScan.skillNames].filter(
        (name) => !scan.skillNames.has(name),
      )
      if (missing.length > 0) {
        drifted = true
        findings.push({
          id: `skills:drift:${scan.spec.engine}`,
          severity: 'warning',
          category: 'skills',
          engine: scan.spec.engine,
          path: scan.spec.path,
          code: 'skill_cross_engine_drift',
          params: {
            engine: scan.spec.title,
            missingCount: missing.length,
            sharedCount: sharedScan.skillNames.size,
            sample: missing.slice(0, 3).join(', '),
          },
        })
      }
    }

    if (
      scan.count.exists &&
      scan.readable &&
      scan.count.brokenSymlinkCount === 0 &&
      !drifted
    ) {
      healthy++
    }
  }

  // 2. Safety guard coverage across all 5 engines
  const safetyGuardOpts: SafetyGuardOptions = {
    home: homeDir,
    env,
    platform: options.platform,
    velaAgentDir,
    claudeSettingsPath: options.claudeSettingsPath,
    codexHooksPath: options.codexHooksPath,
    agyHooksPath: options.agyHooksPath,
    piExtensionPath: options.piExtensionPath,
    cwd: options.safetyGuardCwd,
  }
  const safetyGuards = inspectSafetyGuards(safetyGuardOpts)
  healthy += inspectSafetyGuardFindings(safetyGuards, detectedEngines, findings)

  // 3. Vela managed integrations drift (intelligent-ui, hooks, Open Artifacts)
  const skillOpts: IntelligentUiSkillOptions = {
    home: homeDir,
    env,
    velaAgentDir,
    platform: options.platform,
    isPackaged: options.isPackaged,
    resourcesPath: options.resourcesPath,
    devSearchFrom: options.devSearchFrom,
    bundledSkillPath: options.bundledSkillPath,
    appVersion: options.appVersion,
  }
  const intelligentUi = inspectManagedSkill('intelligent-ui', skillOpts)
  const hookOpts: DesktopEngineHooksOptions = {
    home: homeDir,
    env,
    platform: options.platform,
    claudeSettingsPath: options.claudeSettingsPath,
    codexHooksPath: options.codexHooksPath,
  }
  const hooks = inspectDesktopEngineHooks(hookOpts)
  healthy += inspectManagedIntegrationsFindings(
    intelligentUi,
    hooks,
    {
      homeDir,
      env,
      velaAgentDir,
      openArtifactsHome: options.openArtifactsHome,
      runtimeVersion: options.openArtifactsRuntimeVersion ?? null,
      snapshot: options.openArtifactsSnapshot,
    },
    findings,
  )

  let warning = 0
  let error = 0
  for (const finding of findings) {
    if (finding.severity === 'error') error++
    else warning++
  }

  return {
    checkedAt: (options.now ?? Date.now)(),
    counts: { healthy, warning, error },
    engineSkillCounts: scannedDirs.map((scan) => scan.count),
    findings,
  }
}
