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
} from '../../shared/integrations.ts'
import {
  OPEN_ARTIFACTS_INSTALLABLE_AGENTS,
  type OpenArtifactsAgentAction,
  type OpenArtifactsAgentBridge,
  type OpenArtifactsAgentIntegrationsSnapshot,
  type OpenArtifactsInstallableAgentId,
} from '../../shared/open-artifacts.ts'
import type { TerminalAction, TerminalStatus } from '../../shared/terminal.ts'
import { KeyedSerialQueue } from '../artifacts/open-artifacts-runtime.ts'
import {
  collectHookBadgeItems,
  collectIntelligentUiBadgeItems,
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
  inspectIntelligentUiSkill,
  manageIntelligentUiSkill,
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
      velaAgentDir: this.velaAgentDir,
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
    const intelligentUi = inspectIntelligentUiSkill(this.skillOptions())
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
      ...collectIntelligentUiBadgeItems(intelligentUi),
      ...collectHookBadgeItems(hooks),
      ...collectOpenArtifactsBadgeFromSnapshot(openArtifacts),
    ])
    return {
      intelligentUi,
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
    const intelligentUi = inspectIntelligentUiSkill(this.skillOptions())
    const hooks = inspectDesktopEngineHooks(this.hookOptions())
    const openArtifactsItems = inspectOpenArtifactsBadgeFast({
      homeDir: this.homeDir,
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

      // 1. Update Vela-managed outdated intelligent-ui skill (shared first,
      //    then only standalone copies — never re-attempting symlinks to shared).
      const skillBefore = inspectIntelligentUiSkill(skillOpts)
      if (skillBefore.available) {
        let sharedAttempted = false
        if (
          skillBefore.shared.managed &&
          skillBefore.shared.state === 'outdated'
        ) {
          sharedAttempted = true
          const res = manageIntelligentUiSkill('shared', 'update', skillOpts)
          results.push({
            id: 'intelligent-ui:shared',
            category: 'intelligent-ui',
            ok: res.ok,
            ...(res.error ? { error: res.error } : {}),
          })
        }
        const skillAfterShared = inspectIntelligentUiSkill(skillOpts)
        const realShared = realpathOrNull(skillAfterShared.shared.path)
        for (const engine of skillAfterShared.engines) {
          if (!engine.managed || engine.state !== 'outdated') continue
          if (engine.path === skillAfterShared.shared.path) continue
          if (
            sharedAttempted &&
            (engine.reasonCode === 'linked_outdated' ||
              (realShared !== null &&
                realpathOrNull(engine.path) === realShared))
          ) {
            continue
          }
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
