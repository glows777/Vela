/**
 * Electron-free unified orchestrator for Vela Desktop's Local Integrations hub.
 *
 * Aggregates:
 * 1. `intelligent-ui` cross-engine skill manager (Decision 2A).
 * 2. Engine hooks (`agy` `vela-desktop-host` v1.2.0 + external Claude/Codex Herdr hooks).
 * 3. Open Artifacts 5-engine integrations (delegating to `OpenArtifactsAgentBridge`).
 * 4. Packaged Vela CLI launcher (`~/.local/bin/vela`).
 * 5. Read-only list of Vela-internal auto-materialized scripts (`vela-pi-telemetry.mjs`,
 *    `vela-rest.sh`).
 *
 * Startup badge checks (`getBadge`) are strictly pure-filesystem read-only (< 10 ms,
 * zero writes, zero subprocesses). `updateAll` strictly updates ONLY Vela-managed
 * outdated (and Open Artifacts outdated/broken) entries — never auto-installing absent
 * items or modifying unmanaged / externally maintained files.
 */

import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type {
  DesktopEngineHookAction,
  DesktopEngineHookId,
  DesktopEngineHooksSnapshot,
  IntegrationsActionResult,
  IntegrationsBadgeItem,
  IntegrationsBadgeSummary,
  IntegrationsBridge,
  IntegrationsRequest,
  IntegrationsSnapshot,
  IntegrationsUpdateAllResult,
  IntegrationsUpdateItemResult,
  IntelligentUiSkillAction,
  IntelligentUiSkillSnapshot,
  IntelligentUiSkillTarget,
  ManagedInternalScriptItem,
} from '../../shared/integrations.ts'
import {
  OPEN_ARTIFACTS_EXTERNAL_HARNESSES,
  OPEN_ARTIFACTS_HARNESS_NAME,
  OPEN_ARTIFACTS_INSTALLABLE_AGENTS,
  type OpenArtifactsAgentAction,
  type OpenArtifactsAgentBridge,
  type OpenArtifactsAgentIntegrationsSnapshot,
  type OpenArtifactsInstallableAgentId,
} from '../../shared/open-artifacts.ts'
import type { TerminalAction, TerminalStatus } from '../../shared/terminal.ts'
import {
  KeyedSerialQueue,
  resolveClientHome,
} from '../artifacts/open-artifacts-runtime.ts'
import { isOpenArtifactsDisabled } from '../artifacts/open-artifacts-security.ts'
import { readLocalBoundedNoFollow } from '../herdr/safe-fs.ts'
import {
  type DesktopEngineHooksOptions,
  inspectDesktopEngineHooks,
  manageDesktopEngineHook,
} from './external-hooks.ts'
import {
  type IntelligentUiSkillOptions,
  inspectIntelligentUiSkill,
  manageIntelligentUiSkill,
} from './intelligent-ui-skill.ts'
import {
  lstatSafe,
  realpathOrNull,
  resolveUserHome,
  resolveVelaAgentDir,
} from './intelligent-ui-skill-fs.ts'

const MAX_INSTALLS_JSON_BYTES = 128 * 1024
const SEMVER_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

const EMPTY_OPEN_ARTIFACTS_SNAPSHOT: OpenArtifactsAgentIntegrationsSnapshot = {
  runtimeVersion: null,
  available: false,
  agents: [],
}

const SERIAL_QUEUE_KEY = 'integrations'

export type IntegrationsServiceOptions = {
  home?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  isPackaged?: boolean
  resourcesPath?: string
  devSearchFrom?: string
  bundledSkillPath?: string
  appVersion?: string
  claudeSettingsPath?: string
  codexHooksPath?: string
  velaAgentDir?: string
  userDataDir?: string
  openArtifactsHome?: string
  openArtifactsRuntimeVersion?: string | null
  openArtifactsAgents?: OpenArtifactsAgentBridge | null
  runTerminalAction?:
    | ((action: TerminalAction) => TerminalStatus | undefined)
    | null
}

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

function summarizeBadge(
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

function collectIntelligentUiBadgeItems(
  skill: IntelligentUiSkillSnapshot,
): IntegrationsBadgeItem[] {
  if (!skill.available) return []
  const items: IntegrationsBadgeItem[] = []
  const sharedOutdated =
    skill.shared.managed && skill.shared.state === 'outdated'
  if (sharedOutdated) {
    items.push({
      id: 'intelligent-ui:shared',
      category: 'intelligent-ui',
      state: 'outdated',
    })
  }
  const realShared = realpathOrNull(skill.shared.path)
  for (const engine of skill.engines) {
    if (!engine.managed || engine.state !== 'outdated') continue
    if (engine.path === skill.shared.path) continue
    if (
      sharedOutdated &&
      realShared &&
      realpathOrNull(engine.path) === realShared
    ) {
      continue
    }
    items.push({
      id: `intelligent-ui:${engine.id}`,
      category: 'intelligent-ui',
      state: 'outdated',
    })
  }
  return items
}

function collectHookBadgeItems(
  hooks: DesktopEngineHooksSnapshot,
): IntegrationsBadgeItem[] {
  const items: IntegrationsBadgeItem[] = []
  if (hooks.agy.state === 'outdated') {
    items.push({ id: 'hooks:agy', category: 'hooks', state: 'outdated' })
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

function collectOpenArtifactsBadgeFromSnapshot(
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

function inspectOpenArtifactsBadgeFast(options: {
  env: Record<string, string | undefined>
  velaAgentDir: string
  openArtifactsHome?: string
  runtimeVersion: string | null
}): IntegrationsBadgeItem[] {
  const { env, velaAgentDir, openArtifactsHome, runtimeVersion } = options
  if (!runtimeVersion || isOpenArtifactsDisabled(env)) return []
  const oaHome = resolveClientHome({ home: openArtifactsHome, env })
  if (!oaHome) return []
  const installsPath = join(oaHome, 'agent-plugins', 'installs.json')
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

  // 1. Check Vela's managed Open Artifacts skill under `<VELA_DIR>/skills/open-artifacts`.
  if (Array.isArray(doc.skills)) {
    const expectedSkillCanonical = canonicalPath(
      join(velaAgentDir, 'skills', 'open-artifacts'),
    )
    for (const item of doc.skills) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as { path?: unknown; version?: unknown }
      if (typeof rec.path !== 'string' || !rec.path.trim()) continue
      if (canonicalPath(rec.path) !== expectedSkillCanonical) continue
      if (
        typeof rec.version === 'string' &&
        isSemverOlder(rec.version, runtimeVersion) &&
        existsSync(join(rec.path, 'SKILL.md'))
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
      if (
        typeof rec.path === 'string' &&
        rec.path.trim().length > 0 &&
        !existsSync(rec.path)
      ) {
        continue
      }
      items.push({
        id: `open-artifacts:${id}`,
        category: 'open-artifacts',
        state: 'outdated',
      })
    }
  }

  return items
}

function inspectManagedScripts(options: {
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
    const isRegular = Boolean(infoRes.ok && infoRes.stat?.isFile())
    return {
      id,
      path,
      exists: isRegular,
      sizeBytes:
        isRegular && infoRes.ok && infoRes.stat ? infoRes.stat.size : null,
    }
  })
}

export class IntegrationsService implements IntegrationsBridge {
  private readonly env: Record<string, string | undefined>
  private readonly homeDir: string
  private readonly velaAgentDir: string
  private readonly queue = new KeyedSerialQueue()

  constructor(private readonly options: IntegrationsServiceOptions = {}) {
    this.env = options.env ?? process.env
    this.homeDir = resolveUserHome({
      home: options.home,
      env: this.env,
    })
    this.velaAgentDir = resolveVelaAgentDir(
      this.homeDir,
      this.env,
      options.velaAgentDir,
    )
  }

  private skillOptions(): IntelligentUiSkillOptions {
    return {
      home: this.homeDir,
      env: this.env,
      platform: this.options.platform,
      isPackaged: this.options.isPackaged,
      resourcesPath: this.options.resourcesPath,
      devSearchFrom: this.options.devSearchFrom,
      bundledSkillPath: this.options.bundledSkillPath,
      appVersion: this.options.appVersion,
    }
  }

  private hookOptions(): DesktopEngineHooksOptions {
    return {
      home: this.homeDir,
      env: this.env,
      platform: this.options.platform,
      claudeSettingsPath: this.options.claudeSettingsPath,
      codexHooksPath: this.options.codexHooksPath,
    }
  }

  private readCliLauncherStatus(): TerminalStatus | null {
    if (!this.options.runTerminalAction) return null
    try {
      return this.options.runTerminalAction('status') ?? null
    } catch {
      return null
    }
  }

  private async buildSnapshot(
    preloadedOpenArtifacts?: OpenArtifactsAgentIntegrationsSnapshot,
  ): Promise<IntegrationsSnapshot> {
    const intelligentUi = inspectIntelligentUiSkill(this.skillOptions())
    const hooks = inspectDesktopEngineHooks(this.hookOptions())
    const openArtifacts =
      preloadedOpenArtifacts ??
      (this.options.openArtifactsAgents
        ? await this.options.openArtifactsAgents.listAgentIntegrations()
        : { ...EMPTY_OPEN_ARTIFACTS_SNAPSHOT, agents: [] })
    const cliLauncher = this.readCliLauncherStatus()
    const managedScripts = inspectManagedScripts({
      velaAgentDir: this.velaAgentDir,
      userDataDir: this.options.userDataDir,
    })
    const badge = summarizeBadge([
      ...collectIntelligentUiBadgeItems(intelligentUi),
      ...collectHookBadgeItems(hooks),
      ...collectOpenArtifactsBadgeFromSnapshot(openArtifacts),
    ])
    return {
      intelligentUi,
      hooks,
      openArtifacts,
      cliLauncher,
      managedScripts,
      badge,
    }
  }

  /**
   * Pure-filesystem `< 10 ms` read-only drift summary (zero writes, zero
   * subprocesses). Safe to call on app startup and throttled window focus.
   */
  async getBadge(): Promise<IntegrationsBadgeSummary> {
    const intelligentUi = inspectIntelligentUiSkill(this.skillOptions())
    const hooks = inspectDesktopEngineHooks(this.hookOptions())
    const openArtifactsItems = inspectOpenArtifactsBadgeFast({
      env: this.env,
      velaAgentDir: this.velaAgentDir,
      openArtifactsHome: this.options.openArtifactsHome,
      runtimeVersion: this.options.openArtifactsRuntimeVersion ?? null,
    })
    return summarizeBadge([
      ...collectIntelligentUiBadgeItems(intelligentUi),
      ...collectHookBadgeItems(hooks),
      ...openArtifactsItems,
    ])
  }

  async getSnapshot(): Promise<IntegrationsSnapshot> {
    return this.buildSnapshot()
  }

  manageSkill(
    target: IntelligentUiSkillTarget,
    action: IntelligentUiSkillAction,
  ): Promise<IntegrationsActionResult> {
    return this.queue.run(SERIAL_QUEUE_KEY, async () => {
      const res = manageIntelligentUiSkill(target, action, this.skillOptions())
      const snapshot = await this.buildSnapshot()
      return {
        ok: res.ok,
        snapshot,
        ...(res.error ? { error: res.error } : {}),
      }
    })
  }

  manageHook(
    id: DesktopEngineHookId,
    action: DesktopEngineHookAction,
  ): Promise<IntegrationsActionResult> {
    return this.queue.run(SERIAL_QUEUE_KEY, async () => {
      const res = manageDesktopEngineHook(id, action, this.hookOptions())
      const snapshot = await this.buildSnapshot()
      return {
        ok: res.ok,
        snapshot,
        ...(res.error ? { error: res.error } : {}),
      }
    })
  }

  manageOpenArtifacts(
    id: OpenArtifactsInstallableAgentId,
    action: OpenArtifactsAgentAction,
  ): Promise<IntegrationsActionResult> {
    return this.queue.run(SERIAL_QUEUE_KEY, async () => {
      if (!this.options.openArtifactsAgents) {
        return {
          ok: false,
          snapshot: await this.buildSnapshot(),
          error: 'Shared artifact service integration manager is unavailable.',
        }
      }
      const res = await this.options.openArtifactsAgents.manageAgentIntegration(
        id,
        action,
      )
      const snapshot = await this.buildSnapshot(res.snapshot)
      return {
        ok: res.ok,
        snapshot,
        ...(res.error ? { error: res.error } : {}),
      }
    })
  }

  manageCliLauncher(action: TerminalAction): Promise<IntegrationsActionResult> {
    return this.queue.run(SERIAL_QUEUE_KEY, async () => {
      if (!this.options.runTerminalAction) {
        return {
          ok: false,
          snapshot: await this.buildSnapshot(),
          error:
            'The bundled CLI launcher is only available in packaged Vela Desktop builds.',
        }
      }
      try {
        const status = this.options.runTerminalAction(action)
        if (!status) {
          return {
            ok: false,
            snapshot: await this.buildSnapshot(),
            error:
              'The bundled CLI launcher is only available in packaged Vela Desktop builds.',
          }
        }
        return {
          ok: true,
          snapshot: await this.buildSnapshot(),
        }
      } catch (error) {
        return {
          ok: false,
          snapshot: await this.buildSnapshot(),
          error: error instanceof Error ? error.message : String(error),
        }
      }
    })
  }

  /**
   * Serially updates ONLY Vela-managed outdated skills/hooks and updatable
   * outdated/broken Open Artifacts plugins. Never auto-installs absent items
   * and never modifies unmanaged or externally maintained files.
   */
  updateAll(): Promise<IntegrationsUpdateAllResult> {
    return this.queue.run(SERIAL_QUEUE_KEY, async () => {
      const results: IntegrationsUpdateItemResult[] = []
      const skillOpts = this.skillOptions()
      const hookOpts = this.hookOptions()

      // 1. Update Vela-managed outdated intelligent-ui skill (shared first, then any standalone copy).
      const skillBefore = inspectIntelligentUiSkill(skillOpts)
      if (skillBefore.available) {
        if (
          skillBefore.shared.managed &&
          skillBefore.shared.state === 'outdated'
        ) {
          const res = manageIntelligentUiSkill('shared', 'update', skillOpts)
          results.push({
            id: 'intelligent-ui:shared',
            category: 'intelligent-ui',
            ok: res.ok,
            ...(res.error ? { error: res.error } : {}),
          })
        }
        const skillAfterShared = inspectIntelligentUiSkill(skillOpts)
        for (const engine of skillAfterShared.engines) {
          if (!engine.managed || engine.state !== 'outdated') continue
          if (engine.path === skillAfterShared.shared.path) continue
          const res = manageIntelligentUiSkill(engine.id, 'update', skillOpts)
          results.push({
            id: `intelligent-ui:${engine.id}`,
            category: 'intelligent-ui',
            ok: res.ok,
            ...(res.error ? { error: res.error } : {}),
          })
        }
      }

      // 2. Update Vela-managed outdated hooks (agy + external claude/codex).
      const hooksBefore = inspectDesktopEngineHooks(hookOpts)
      if (hooksBefore.agy.state === 'outdated') {
        const res = manageDesktopEngineHook('agy', 'update', hookOpts)
        results.push({
          id: 'hooks:agy',
          category: 'hooks',
          ok: res.ok,
          ...(res.error ? { error: res.error } : {}),
        })
      }
      for (const ext of hooksBefore.external) {
        if (ext.state !== 'outdated') continue
        const res = manageDesktopEngineHook(ext.id, 'update', hookOpts)
        results.push({
          id: `hooks:${ext.id}`,
          category: 'hooks',
          ok: res.ok,
          ...(res.error ? { error: res.error } : {}),
        })
      }

      // 3. Update Open Artifacts integrations strictly when outdated/broken and updatable.
      let latestOpenArtifacts:
        | OpenArtifactsAgentIntegrationsSnapshot
        | undefined
      if (this.options.openArtifactsAgents) {
        const oaBefore =
          await this.options.openArtifactsAgents.listAgentIntegrations()
        latestOpenArtifacts = oaBefore
        if (oaBefore.available) {
          for (const agent of oaBefore.agents) {
            if (
              (agent.state !== 'outdated' && agent.state !== 'broken') ||
              !agent.actions.includes('update')
            ) {
              continue
            }
            const res =
              await this.options.openArtifactsAgents.manageAgentIntegration(
                agent.id,
                'update',
              )
            latestOpenArtifacts = res.snapshot
            results.push({
              id: `open-artifacts:${agent.id}`,
              category: 'open-artifacts',
              ok: res.ok,
              ...(res.error ? { error: res.error } : {}),
            })
          }
        }
      }

      const snapshot = await this.buildSnapshot(latestOpenArtifacts)
      return {
        ok: results.every((item) => item.ok),
        updatedCount: results.filter((item) => item.ok).length,
        results,
        snapshot,
      }
    })
  }
}

const VALID_SKILL_TARGETS = new Set<string>([
  'shared',
  'vela',
  'codex',
  'claude',
  'agy',
  'pi',
])
const VALID_SKILL_ACTIONS = new Set<string>([
  'install',
  'update',
  'replace',
  'remove',
])
const VALID_HOOK_IDS = new Set<string>(['agy', 'claude', 'codex'])
const VALID_HOOK_ACTIONS = new Set<string>(['install', 'update', 'remove'])
const VALID_OPEN_ARTIFACTS_IDS = new Set<string>(
  OPEN_ARTIFACTS_INSTALLABLE_AGENTS,
)
const VALID_OPEN_ARTIFACTS_ACTIONS = new Set<string>([
  'install',
  'update',
  'uninstall',
])
const VALID_TERMINAL_ACTIONS = new Set<string>(['status', 'install', 'remove'])

function assertAllowed<T extends string>(
  value: unknown,
  allowed: ReadonlySet<string>,
  label: string,
): T {
  if (typeof value !== 'string' || !allowed.has(value)) {
    throw new TypeError(`Invalid integrations ${label}`)
  }
  return value as T
}

function validateIntegrationsRequest(request: unknown): IntegrationsRequest {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new TypeError('Invalid integrations IPC request')
  }
  const rec = request as Record<string, unknown>
  switch (rec.method) {
    case 'getBadge':
      return { method: 'getBadge' }
    case 'getSnapshot':
      return { method: 'getSnapshot' }
    case 'manageSkill':
      return {
        method: 'manageSkill',
        target: assertAllowed<IntelligentUiSkillTarget>(
          rec.target,
          VALID_SKILL_TARGETS,
          'skill target',
        ),
        action: assertAllowed<IntelligentUiSkillAction>(
          rec.action,
          VALID_SKILL_ACTIONS,
          'skill action',
        ),
      }
    case 'manageHook':
      return {
        method: 'manageHook',
        id: assertAllowed<DesktopEngineHookId>(
          rec.id,
          VALID_HOOK_IDS,
          'hook id',
        ),
        action: assertAllowed<DesktopEngineHookAction>(
          rec.action,
          VALID_HOOK_ACTIONS,
          'hook action',
        ),
      }
    case 'manageOpenArtifacts':
      return {
        method: 'manageOpenArtifacts',
        id: assertAllowed<OpenArtifactsInstallableAgentId>(
          rec.id,
          VALID_OPEN_ARTIFACTS_IDS,
          'open-artifacts agent id',
        ),
        action: assertAllowed<OpenArtifactsAgentAction>(
          rec.action,
          VALID_OPEN_ARTIFACTS_ACTIONS,
          'open-artifacts action',
        ),
      }
    case 'manageCliLauncher':
      return {
        method: 'manageCliLauncher',
        action: assertAllowed<TerminalAction>(
          rec.action,
          VALID_TERMINAL_ACTIONS,
          'CLI launcher action',
        ),
      }
    case 'updateAll':
      return { method: 'updateAll' }
    default:
      throw new TypeError(
        `Unsupported integrations IPC method: ${String(rec.method)}`,
      )
  }
}

/** Validates and dispatches an IPC request against an `IntegrationsBridge`. */
export function dispatchIntegrationsRequest(
  bridge: IntegrationsBridge,
  request: unknown,
): Promise<unknown> {
  const valid = validateIntegrationsRequest(request)
  switch (valid.method) {
    case 'getBadge':
      return bridge.getBadge()
    case 'getSnapshot':
      return bridge.getSnapshot()
    case 'manageSkill':
      return bridge.manageSkill(valid.target, valid.action)
    case 'manageHook':
      return bridge.manageHook(valid.id, valid.action)
    case 'manageOpenArtifacts':
      return bridge.manageOpenArtifacts(valid.id, valid.action)
    case 'manageCliLauncher':
      return bridge.manageCliLauncher(valid.action)
    case 'updateAll':
      return bridge.updateAll()
  }
}
