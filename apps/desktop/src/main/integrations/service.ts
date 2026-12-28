/**
 * Electron-free unified orchestrator for Vela Desktop's Local Integrations hub.
 *
 * Aggregates:
 * 1. `intelligent-ui` and `vela-project` cross-engine skill managers (Decision 2A).
 * 2. Engine hooks (`agy` `vela-desktop-host` v1.3.0 + external Claude/Codex Herdr hooks).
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

import type {
  DesktopEngineHookAction,
  DesktopEngineHookId,
  IntegrationsActionResult,
  IntegrationsBadgeSummary,
  IntegrationsBridge,
  IntegrationsRequest,
  IntegrationsSnapshot,
  IntegrationsUpdateAllResult,
  IntegrationsUpdateItemResult,
  IntelligentUiSkillAction,
  IntelligentUiSkillTarget,
  ManagedSkillId,
} from '../../shared/integrations.ts'
import type {
  OpenArtifactsAgentAction,
  OpenArtifactsAgentBridge,
  OpenArtifactsAgentIntegrationsSnapshot,
  OpenArtifactsInstallableAgentId,
} from '../../shared/open-artifacts.ts'
import { parseContractRequest } from '../../shared/protocol/contract.ts'
import { integrationsRpcContract } from '../../shared/protocol/integrations-contract.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import type { TerminalAction, TerminalStatus } from '../../shared/terminal.ts'
import { KeyedSerialQueue } from '../artifacts/open-artifacts-runtime.ts'
import { dispatchValidatedIntegrationsRequest } from '../protocol-router/integrations-domain.ts'
import {
  collectHookBadgeItems,
  collectManagedSkillBadgeItems,
  collectOpenArtifactsBadgeFromSnapshot,
  inspectManagedScripts,
  inspectOpenArtifactsBadgeFast,
  summarizeBadge,
} from './badge.ts'
import {
  type DesktopEngineHooksOptions,
  inspectDesktopEngineHooks,
  manageDesktopEngineHook,
} from './external-hooks.ts'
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

const EMPTY_OPEN_ARTIFACTS_SNAPSHOT: OpenArtifactsAgentIntegrationsSnapshot = {
  runtimeVersion: null,
  available: false,
  agents: [],
}

const SERIAL_QUEUE_KEY = 'integrations'
const MANAGED_SKILL_IDS: readonly ManagedSkillId[] = [
  'intelligent-ui',
  'vela-project',
]

export type IntegrationsServiceOptions = {
  home?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  isPackaged?: boolean
  resourcesPath?: string
  devSearchFrom?: string
  bundledSkillPath?: string
  bundledSkillPaths?: Partial<Record<ManagedSkillId, string>>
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

  private skillOptions(skillId: ManagedSkillId): IntelligentUiSkillOptions {
    const bundledSkillPath =
      this.options.bundledSkillPaths?.[skillId] ??
      (skillId === 'intelligent-ui' ? this.options.bundledSkillPath : undefined)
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

  private async buildSnapshot(
    preloadedOpenArtifacts?: OpenArtifactsAgentIntegrationsSnapshot,
  ): Promise<IntegrationsSnapshot> {
    const intelligentUi = inspectManagedSkill(
      'intelligent-ui',
      this.skillOptions('intelligent-ui'),
    )
    const velaProject = inspectManagedSkill(
      'vela-project',
      this.skillOptions('vela-project'),
    )
    const hooks = inspectDesktopEngineHooks(this.hookOptions())
    const openArtifacts =
      preloadedOpenArtifacts ??
      (this.options.openArtifactsAgents
        ? await this.options.openArtifactsAgents.listAgentIntegrations()
        : { ...EMPTY_OPEN_ARTIFACTS_SNAPSHOT, agents: [] })
    const { cliLauncher, cliLauncherError } = this.readCliLauncherState()
    const managedScripts = inspectManagedScripts({
      velaAgentDir: this.velaAgentDir,
      userDataDir: this.options.userDataDir,
    })
    const badge = summarizeBadge([
      ...collectManagedSkillBadgeItems('intelligent-ui', intelligentUi),
      ...collectManagedSkillBadgeItems('vela-project', velaProject),
      ...collectHookBadgeItems(hooks),
      ...collectOpenArtifactsBadgeFromSnapshot(openArtifacts),
    ])
    return {
      intelligentUi,
      velaProject,
      hooks,
      openArtifacts,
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
    const velaProject = inspectManagedSkill(
      'vela-project',
      this.skillOptions('vela-project'),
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
      ...collectManagedSkillBadgeItems('vela-project', velaProject),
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
   * Serially updates ONLY Vela-managed outdated skills/hooks and updatable
   * outdated/broken Open Artifacts plugins. Never auto-installs absent items
   * and never modifies unmanaged or externally maintained files.
   */
  updateAll(): Promise<IntegrationsUpdateAllResult> {
    return this.queue.run(SERIAL_QUEUE_KEY, async () => {
      const results: IntegrationsUpdateItemResult[] = []
      const hookOpts = this.hookOptions()

      // 1. Update Vela-managed outdated skills (`intelligent-ui`, `vela-project`)
      //    — shared first, then only standalone copies (never re-attempting symlinks).
      for (const skillId of MANAGED_SKILL_IDS) {
        this.updateOutdatedSkill(skillId, results)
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

/** Validates and dispatches an IPC request against an `IntegrationsBridge`. */
export function dispatchIntegrationsRequest(
  bridge: IntegrationsBridge,
  request: unknown,
): Promise<unknown> {
  let valid: IntegrationsRequest
  try {
    valid = parseContractRequest(integrationsRpcContract, request)
  } catch (error) {
    if (error instanceof BridgeRpcError && error.code === 'invalid_request') {
      throw new TypeError(error.message)
    }
    throw error
  }
  return dispatchValidatedIntegrationsRequest(bridge, valid)
}
