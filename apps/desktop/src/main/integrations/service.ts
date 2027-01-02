/**
 * Electron-free unified orchestrator for Vela Desktop's Local Integrations hub.
 *
 * Aggregates:
 * 1. `intelligent-ui` cross-engine skill manager (Decision 2A).
 * 2. Engine hooks (`agy` `vela-desktop-host` v1.4.0 + external Claude/Codex Herdr hooks).
 * 3. Open Artifacts 5-engine integrations (delegating to `OpenArtifactsAgentBridge`).
 * 4. Packaged Vela CLI launcher (`~/.local/bin/vela`).
 * 5. Read-only list of Vela-internal auto-materialized scripts (`vela-pi-telemetry.mjs`,
 *    `vela-rest.sh`).
 *
 * Startup badge checks (`getBadge`) are strictly pure-filesystem read-only (< 10 ms,
 * zero writes, zero subprocesses). `updateAll` updates Vela-managed outdated (and
 * Open Artifacts outdated/broken) entries, and installs the Antigravity
 * `vela-desktop-host` plugin when `injectHostContext` is enabled and Antigravity is
 * detected locally — never modifying unmanaged or externally maintained files.
 */

import type {
  DesktopEngineHookAction,
  DesktopEngineHookId,
  HarnessDiagnosticsSnapshot,
  IntegrationsActionResult,
  IntegrationsBadgeSummary,
  IntegrationsBatchResult,
  IntegrationsBridge,
  IntegrationsSnapshot,
  IntegrationsUpdateAllResult,
  IntegrationsUpdateItemResult,
  IntelligentUiSkillAction,
  IntelligentUiSkillTarget,
  ManagedSkillId,
  SafetyGuardAction,
  SafetyGuardTarget,
} from '../../shared/integrations.ts'
import type {
  OpenArtifactsAgentAction,
  OpenArtifactsAgentBridge,
  OpenArtifactsAgentIntegrationsSnapshot,
  OpenArtifactsInstallableAgentId,
} from '../../shared/open-artifacts.ts'
import type { TerminalAction, TerminalStatus } from '../../shared/terminal.ts'
import { KeyedSerialQueue } from '../artifacts/open-artifacts-runtime.ts'
import { VELA_DESKTOP_HOST_CONTEXT } from '../herdr/host-context.ts'
import {
  buildProjectMcpMetadata,
  collectHookBadgeItems,
  collectManagedSkillBadgeItems,
  collectOpenArtifactsBadgeFromSnapshot,
  inspectManagedScripts,
  inspectOpenArtifactsBadgeFast,
  isAgyDetectedLocally,
  summarizeBadge,
} from './badge.ts'
import {
  type DesktopEngineHooksOptions,
  inspectDesktopEngineHooks,
  manageDesktopEngineHook,
} from './external-hooks.ts'
import { inspectHarnessDiagnostics } from './harness-doctor.ts'
import {
  type IntelligentUiSkillOptions,
  inspectManagedSkill,
  manageManagedSkill,
} from './intelligent-ui-skill.ts'
import {
  realpathOrNull,
  resolveUserHome,
  resolveVelaAgentDir,
} from './intelligent-ui-skill-fs.ts'
import {
  inspectSafetyGuards,
  manageSafetyGuard,
  type SafetyGuardOptions,
  trustSafetyGuardRepo,
  untrustSafetyGuardRepo,
} from './safety-guard.ts'
import {
  evaluateSafetyGuardCommand,
  type SafetyGuardDecision,
} from './safety-guard-rules.ts'

const EMPTY_OPEN_ARTIFACTS_SNAPSHOT: OpenArtifactsAgentIntegrationsSnapshot = {
  runtimeVersion: null,
  available: false,
  agents: [],
}

const SERIAL_QUEUE_KEY = 'integrations'
const MANAGED_SKILL_IDS: readonly ManagedSkillId[] = ['intelligent-ui']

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
  agyHooksPath?: string
  piExtensionPath?: string
  safetyGuardCwd?: string
  velaAgentDir?: string
  userDataDir?: string
  openArtifactsHome?: string
  openArtifactsRuntimeVersion?: string | null
  openArtifactsAgents?: OpenArtifactsAgentBridge | null
  getInjectHostContext?: (() => boolean) | null
  runTerminalAction?:
    | ((action: TerminalAction) => TerminalStatus | undefined)
    | null
}

export class IntegrationsService implements IntegrationsBridge {
  private readonly env: Record<string, string | undefined>
  private readonly homeDir: string
  private readonly velaAgentDir: string
  private readonly queue = new KeyedSerialQueue()
  private lastOpenArtifactsSnapshot: OpenArtifactsAgentIntegrationsSnapshot | null =
    null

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

  private skillOptions(skillId: ManagedSkillId): IntelligentUiSkillOptions {
    const bundledSkillPath =
      skillId === 'intelligent-ui' ? this.options.bundledSkillPath : undefined
    return {
      home: this.homeDir,
      env: this.env,
      velaAgentDir: this.velaAgentDir,
      platform: this.options.platform,
      isPackaged: this.options.isPackaged,
      resourcesPath: this.options.resourcesPath,
      devSearchFrom: this.options.devSearchFrom,
      bundledSkillPath,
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

  private safetyGuardOptions(): SafetyGuardOptions {
    return {
      home: this.homeDir,
      env: this.env,
      platform: this.options.platform,
      velaAgentDir: this.velaAgentDir,
      claudeSettingsPath: this.options.claudeSettingsPath,
      codexHooksPath: this.options.codexHooksPath,
      agyHooksPath: this.options.agyHooksPath,
      piExtensionPath: this.options.piExtensionPath,
      cwd: this.options.safetyGuardCwd,
    }
  }

  private readCliLauncherState(): {
    cliLauncher: TerminalStatus | null
    cliLauncherError?: string
  } {
    if (!this.options.runTerminalAction) return { cliLauncher: null }
    try {
      return { cliLauncher: this.options.runTerminalAction('status') ?? null }
    } catch (error) {
      return {
        cliLauncher: null,
        cliLauncherError:
          error instanceof Error ? error.message : String(error),
      }
    }
  }

  private hookBadgeOptions(): {
    injectHostContext: boolean
    agyDetected: boolean
  } {
    const injectHostContext = this.options.getInjectHostContext?.() === true
    return {
      injectHostContext,
      agyDetected: injectHostContext
        ? isAgyDetectedLocally(this.homeDir)
        : false,
    }
  }

  private async buildSnapshot(
    preloadedOpenArtifacts?: OpenArtifactsAgentIntegrationsSnapshot,
  ): Promise<IntegrationsSnapshot> {
    const intelligentUi = inspectManagedSkill(
      'intelligent-ui',
      this.skillOptions('intelligent-ui'),
    )
    const hooks = inspectDesktopEngineHooks(this.hookOptions())
    const safetyGuards = inspectSafetyGuards(this.safetyGuardOptions())
    const openArtifacts =
      preloadedOpenArtifacts ??
      (this.options.openArtifactsAgents
        ? await this.options.openArtifactsAgents.listAgentIntegrations()
        : { ...EMPTY_OPEN_ARTIFACTS_SNAPSHOT, agents: [] })
    if (this.options.openArtifactsAgents || preloadedOpenArtifacts) {
      this.lastOpenArtifactsSnapshot = openArtifacts
    }
    const { cliLauncher, cliLauncherError } = this.readCliLauncherState()
    const managedScripts = inspectManagedScripts({
      velaAgentDir: this.velaAgentDir,
      userDataDir: this.options.userDataDir,
    })
    const badge = summarizeBadge([
      ...collectManagedSkillBadgeItems('intelligent-ui', intelligentUi),
      ...collectHookBadgeItems(hooks, this.hookBadgeOptions()),
      ...collectOpenArtifactsBadgeFromSnapshot(openArtifacts),
    ])
    return {
      intelligentUi,
      hooks,
      safetyGuards,
      openArtifacts,
      projectMcp: buildProjectMcpMetadata(this.velaAgentDir),
      hostContextPreview: VELA_DESKTOP_HOST_CONTEXT,
      cliLauncher,
      ...(cliLauncherError ? { cliLauncherError } : {}),
      managedScripts,
      badge,
    }
  }

  /**
   * Pure-filesystem `< 10 ms` read-only drift summary (zero writes, zero
   * subprocesses). Safe to call on app startup and throttled window focus.
   */
  async getBadge(): Promise<IntegrationsBadgeSummary> {
    const intelligentUi = inspectManagedSkill(
      'intelligent-ui',
      this.skillOptions('intelligent-ui'),
    )
    const hooks = inspectDesktopEngineHooks(this.hookOptions())
    const openArtifactsItems = inspectOpenArtifactsBadgeFast({
      homeDir: this.homeDir,
      env: this.env,
      velaAgentDir: this.velaAgentDir,
      openArtifactsHome: this.options.openArtifactsHome,
      runtimeVersion: this.options.openArtifactsRuntimeVersion ?? null,
    })
    return summarizeBadge([
      ...collectManagedSkillBadgeItems('intelligent-ui', intelligentUi),
      ...collectHookBadgeItems(hooks, this.hookBadgeOptions()),
      ...openArtifactsItems,
    ])
  }

  async getSnapshot(): Promise<IntegrationsSnapshot> {
    return this.buildSnapshot()
  }

  manageSkill(
    target: IntelligentUiSkillTarget,
    action: IntelligentUiSkillAction,
    skillId: ManagedSkillId = 'intelligent-ui',
  ): Promise<IntegrationsActionResult> {
    return this.queue.run(SERIAL_QUEUE_KEY, async () => {
      const res = manageManagedSkill(
        skillId,
        target,
        action,
        this.skillOptions(skillId),
      )
      const snapshot = await this.buildSnapshot()
      return {
        ok: res.ok,
        snapshot,
        ...(res.error ? { error: res.error } : {}),
      }
    })
  }

  /**
   * Installs the canonical shared source (if absent) and symlinks all missing
   * non-native engines in one serialized action while strictly refusing to
   * overwrite unmanaged or externally maintained files.
   */
  installMissingSkill(
    skillId: ManagedSkillId = 'intelligent-ui',
  ): Promise<IntegrationsBatchResult> {
    return this.queue.run(SERIAL_QUEUE_KEY, async () => {
      const skillOpts = this.skillOptions(skillId)
      const before = inspectManagedSkill(skillId, skillOpts)
      if (!before.available) {
        return {
          ok: false,
          appliedCount: 0,
          results: [],
          snapshot: await this.buildSnapshot(),
          error: before.error || `Bundled ${skillId} skill is unavailable.`,
        }
      }
      if (
        before.shared.state === 'external_outdated' ||
        before.shared.state === 'unmanaged'
      ) {
        return {
          ok: false,
          appliedCount: 0,
          results: [],
          snapshot: await this.buildSnapshot(),
          error: `Shared ~/.agents/skills/${skillId} is unmanaged or differs from bundled; replace or resolve it first.`,
        }
      }

      const results: IntegrationsUpdateItemResult[] = []
      if (before.shared.state === 'absent') {
        const sharedRes = manageManagedSkill(
          skillId,
          'shared',
          'install',
          skillOpts,
        )
        results.push({
          id: `${skillId}:shared`,
          category: skillId,
          ok: sharedRes.ok,
          ...(sharedRes.error ? { error: sharedRes.error } : {}),
        })
        if (!sharedRes.ok) {
          return {
            ok: false,
            appliedCount: 0,
            results,
            snapshot: await this.buildSnapshot(),
            ...(sharedRes.error ? { error: sharedRes.error } : {}),
          }
        }
      }

      const afterShared = inspectManagedSkill(skillId, skillOpts)
      for (const engine of afterShared.engines) {
        if (
          engine.nativeShared ||
          engine.state !== 'absent' ||
          !engine.actions.includes('install')
        ) {
          continue
        }
        const res = manageManagedSkill(skillId, engine.id, 'install', skillOpts)
        results.push({
          id: `${skillId}:${engine.id}`,
          category: skillId,
          ok: res.ok,
          ...(res.error ? { error: res.error } : {}),
        })
      }

      const snapshot = await this.buildSnapshot()
      return {
        ok: results.every((item) => item.ok),
        appliedCount: results.filter((item) => item.ok).length,
        results,
        snapshot,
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

  manageSafetyGuard(
    target: SafetyGuardTarget,
    action: SafetyGuardAction,
  ): Promise<IntegrationsActionResult> {
    return this.queue.run(SERIAL_QUEUE_KEY, async () => {
      const res = manageSafetyGuard(target, action, this.safetyGuardOptions())
      const snapshot = await this.buildSnapshot()
      return {
        ok: res.ok,
        snapshot,
        ...(res.error ? { error: res.error } : {}),
      }
    })
  }

  evaluateSafetyGuardCommand(command: string): SafetyGuardDecision {
    return evaluateSafetyGuardCommand(command)
  }

  setSafetyGuardRepoTrust(
    repoPath: string,
    trusted: boolean,
  ): Promise<IntegrationsActionResult> {
    return this.queue.run(SERIAL_QUEUE_KEY, async () => {
      const opts = this.safetyGuardOptions()
      const res = trusted
        ? trustSafetyGuardRepo(repoPath, opts)
        : untrustSafetyGuardRepo(repoPath, opts)
      const snapshot = await this.buildSnapshot()
      return {
        ok: res.ok,
        snapshot,
        ...(res.error ? { error: res.error } : {}),
      }
    })
  }

  /**
   * Pure-FS read-only cross-engine harness health inspection (`< 10 ms`,
   * zero writes, zero subprocesses, never modifies `~/.agents/`).
   */
  async getHarnessDiagnostics(): Promise<HarnessDiagnosticsSnapshot> {
    return inspectHarnessDiagnostics({
      home: this.homeDir,
      env: this.env,
      platform: this.options.platform,
      velaAgentDir: this.velaAgentDir,
      isPackaged: this.options.isPackaged,
      resourcesPath: this.options.resourcesPath,
      devSearchFrom: this.options.devSearchFrom,
      bundledSkillPath: this.options.bundledSkillPath,
      appVersion: this.options.appVersion,
      claudeSettingsPath: this.options.claudeSettingsPath,
      codexHooksPath: this.options.codexHooksPath,
      agyHooksPath: this.options.agyHooksPath,
      piExtensionPath: this.options.piExtensionPath,
      safetyGuardCwd: this.options.safetyGuardCwd,
      openArtifactsHome: this.options.openArtifactsHome,
      openArtifactsRuntimeVersion:
        this.options.openArtifactsRuntimeVersion ?? null,
      openArtifactsSnapshot: this.lastOpenArtifactsSnapshot,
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

  private async runOpenArtifactsBatchAction(
    id: OpenArtifactsInstallableAgentId,
    action: OpenArtifactsAgentAction,
    results: IntegrationsUpdateItemResult[],
  ): Promise<OpenArtifactsAgentIntegrationsSnapshot> {
    const res = await this.options.openArtifactsAgents!.manageAgentIntegration(
      id,
      action,
    )
    results.push({
      id: `open-artifacts:${id}`,
      category: 'open-artifacts',
      ok: res.ok,
      ...(res.error ? { error: res.error } : {}),
    })
    return res.snapshot
  }

  /**
   * Installs Open Artifacts plugins strictly for detected engines currently in
   * `not_installed` state with an `install` action — never touching engines
   * that are already installed, outdated, broken, or unavailable.
   */
  installMissingOpenArtifacts(): Promise<IntegrationsBatchResult> {
    return this.queue.run(SERIAL_QUEUE_KEY, async () => {
      if (!this.options.openArtifactsAgents) {
        return {
          ok: false,
          appliedCount: 0,
          results: [],
          snapshot: await this.buildSnapshot(),
          error: 'Shared artifact service integration manager is unavailable.',
        }
      }
      const oaBefore =
        await this.options.openArtifactsAgents.listAgentIntegrations()
      if (!oaBefore.available) {
        return {
          ok: false,
          appliedCount: 0,
          results: [],
          snapshot: await this.buildSnapshot(oaBefore),
          error:
            oaBefore.error ||
            'Shared artifact service integration manager is unavailable.',
        }
      }

      const results: IntegrationsUpdateItemResult[] = []
      let latestOpenArtifacts: OpenArtifactsAgentIntegrationsSnapshot = oaBefore
      for (const agent of oaBefore.agents) {
        if (
          !agent.found ||
          agent.state !== 'not_installed' ||
          !agent.actions.includes('install')
        ) {
          continue
        }
        latestOpenArtifacts = await this.runOpenArtifactsBatchAction(
          agent.id,
          'install',
          results,
        )
      }

      const snapshot = await this.buildSnapshot(latestOpenArtifacts)
      return {
        ok: results.every((item) => item.ok),
        appliedCount: results.filter((item) => item.ok).length,
        results,
        snapshot,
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

  private updateOutdatedSkill(
    skillId: ManagedSkillId,
    results: IntegrationsUpdateItemResult[],
  ): void {
    const skillOpts = this.skillOptions(skillId)
    const skillBefore = inspectManagedSkill(skillId, skillOpts)
    if (!skillBefore.available) return
    let sharedAttempted = false
    if (skillBefore.shared.managed && skillBefore.shared.state === 'outdated') {
      sharedAttempted = true
      const res = manageManagedSkill(skillId, 'shared', 'update', skillOpts)
      results.push({
        id: `${skillId}:shared`,
        category: skillId,
        ok: res.ok,
        ...(res.error ? { error: res.error } : {}),
      })
    }
    const skillAfterShared = inspectManagedSkill(skillId, skillOpts)
    const realShared = realpathOrNull(skillAfterShared.shared.path)
    for (const engine of skillAfterShared.engines) {
      if (!engine.managed || engine.state !== 'outdated') continue
      if (engine.path === skillAfterShared.shared.path) continue
      if (
        sharedAttempted &&
        (engine.reasonCode === 'linked_outdated' ||
          (realShared !== null && realpathOrNull(engine.path) === realShared))
      ) {
        continue
      }
      const res = manageManagedSkill(skillId, engine.id, 'update', skillOpts)
      results.push({
        id: `${skillId}:${engine.id}`,
        category: skillId,
        ok: res.ok,
        ...(res.error ? { error: res.error } : {}),
      })
    }
  }

  /**
   * Serially updates Vela-managed outdated skills/hooks and updatable
   * outdated/broken Open Artifacts plugins, and installs an absent Antigravity
   * `vela-desktop-host` plugin when `injectHostContext` is enabled and
   * Antigravity is detected locally. Never modifies unmanaged or externally
   * maintained files.
   */
  updateAll(): Promise<IntegrationsUpdateAllResult> {
    return this.queue.run(SERIAL_QUEUE_KEY, async () => {
      const results: IntegrationsUpdateItemResult[] = []
      const hookOpts = this.hookOptions()

      // 1. Update Vela-managed outdated skills (`intelligent-ui`)
      //    — shared first, then only standalone copies (never re-attempting symlinks).
      for (const skillId of MANAGED_SKILL_IDS) {
        this.updateOutdatedSkill(skillId, results)
      }

      // 2. Update Vela-managed outdated hooks (agy + external claude/codex),
      //    and install missing agy plugin when host-context injection is enabled
      //    and Antigravity is detected locally.
      const hooksBefore = inspectDesktopEngineHooks(hookOpts)
      const hookBadgeOpts = this.hookBadgeOptions()
      if (hooksBefore.agy.state === 'outdated') {
        const res = manageDesktopEngineHook('agy', 'update', hookOpts)
        results.push({
          id: 'hooks:agy',
          category: 'hooks',
          ok: res.ok,
          ...(res.error ? { error: res.error } : {}),
        })
      } else if (
        hooksBefore.agy.state === 'absent' &&
        hookBadgeOpts.injectHostContext &&
        hookBadgeOpts.agyDetected
      ) {
        const res = manageDesktopEngineHook('agy', 'install', hookOpts)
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

      const safetyGuardOpts = this.safetyGuardOptions()
      const safetyGuardsBefore = inspectSafetyGuards(safetyGuardOpts)
      for (const engine of safetyGuardsBefore.engines) {
        if (engine.state !== 'outdated') continue
        const res = manageSafetyGuard(engine.id, 'update', safetyGuardOpts)
        results.push({
          id: `safety-guard:${engine.id}`,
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
            latestOpenArtifacts = await this.runOpenArtifactsBatchAction(
              agent.id,
              'update',
              results,
            )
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
