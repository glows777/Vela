/**
 * Shared serializable IPC contract for Vela Desktop's unified Local Integrations
 * hub (`window.vela.integrations`).
 *
 * Strictly Electron-main-frame-only (never exposed over the remote Mobile Bridge).
 * Kept free of Node and Electron imports so main, preload, and renderer share one
 * clean type boundary.
 */

import type {
  HerdrAgyHostContextHookAction,
  HerdrAgyHostContextHookStatus,
} from './herdr-machines.ts'
import type {
  OpenArtifactsAgentAction,
  OpenArtifactsAgentIntegrationsSnapshot,
  OpenArtifactsInstallableAgentId,
} from './open-artifacts.ts'
import type { IntegrationsContractRequest } from './protocol/integrations-contract.ts'
import type { TerminalAction, TerminalStatus } from './terminal.ts'

export { INTEGRATIONS_REQUEST } from './protocol/methods.ts'

export type ManagedSkillId = NonNullable<
  Extract<IntegrationsContractRequest, { method: 'manageSkill' }>['skillId']
>
export type IntelligentUiSkillTarget = Extract<
  IntegrationsContractRequest,
  { method: 'manageSkill' }
>['target']
export type IntelligentUiEngineId = Exclude<IntelligentUiSkillTarget, 'shared'>
export type IntelligentUiSkillAction = Extract<
  IntegrationsContractRequest,
  { method: 'manageSkill' }
>['action']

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

export type IntelligentUiSharedState = InspectedSkillDirState
export type IntelligentUiEngineState =
  | InspectedSkillDirState
  | 'native'
  | 'linked'

export type IntelligentUiSharedStatus = {
  path: string
  state: IntelligentUiSharedState
  managed: boolean
  installedHash: string | null
  installedAppVersion: string | null
  actions: IntelligentUiSkillAction[]
  reasonCode?: IntelligentUiSkillReasonCode
}

export type IntelligentUiEngineStatus = {
  id: IntelligentUiEngineId
  title: string
  path: string
  nativeShared: boolean
  state: IntelligentUiEngineState
  managed: boolean
  actions: IntelligentUiSkillAction[]
  reasonCode?: IntelligentUiSkillReasonCode
}

export type IntelligentUiSkillSnapshot = {
  available: boolean
  bundledPath: string | null
  bundledHash: string | null
  bundledShortHash: string | null
  shared: IntelligentUiSharedStatus
  engines: IntelligentUiEngineStatus[]
  hasOutdatedManaged: boolean
  error?: string
}

type DesktopExternalHookTargetId = 'claude' | 'codex'
export type DesktopEngineHookId = 'agy' | DesktopExternalHookTargetId
export type DesktopEngineHookAction = HerdrAgyHostContextHookAction
type DesktopExternalHookState =
  | 'absent'
  | 'installed'
  | 'outdated'
  | 'invalid_json'

export type DesktopExternalHookItem = {
  id: DesktopExternalHookTargetId
  title: string
  path: string
  state: DesktopExternalHookState
  diff: string
  actions: DesktopEngineHookAction[]
  error?: string
}

export type DesktopEngineHooksSnapshot = {
  agy: HerdrAgyHostContextHookStatus
  external: DesktopExternalHookItem[]
  hasOutdatedManaged: boolean
}

export type SafetyGuardEngineId = 'claude' | 'codex' | 'agy' | 'vela' | 'pi'
export type SafetyGuardTarget = SafetyGuardEngineId | 'all'
export type SafetyGuardAction = 'install' | 'update' | 'remove'
export type SafetyGuardEngineState =
  | 'absent'
  | 'installed'
  | 'outdated'
  | 'invalid_json'
  | 'unmanaged'

export type SafetyGuardEngineStatus = {
  id: SafetyGuardEngineId
  title: string
  path: string
  state: SafetyGuardEngineState
  actions: SafetyGuardAction[]
  error?: string
}

export type SafetyGuardSnapshot = {
  version: string
  scriptPath: string
  wrapperPath: string
  customGuardsDir: string
  customGuardCount: number
  customGuardPaths: string[]
  trustedGuardRepos: string[]
  skippedUntrustedGuardPaths: string[]
  engines: SafetyGuardEngineStatus[]
  hasOutdatedManaged: boolean
}

type HarnessDiagnosticsSeverity = 'warning' | 'error'

export type HarnessDiagnosticsCategory =
  | 'skills'
  | 'safety_guards'
  | 'integrations'

export type HarnessDiagnosticsSkillDirId = 'shared' | SafetyGuardEngineId

type HarnessDiagnosticsFindingCode =
  | 'skill_broken_symlink'
  | 'skill_dir_unreadable'
  | 'skill_cross_engine_drift'
  | 'safety_guard_invalid_json'
  | 'safety_guard_outdated'
  | 'safety_guard_unmanaged'
  | 'safety_guard_absent'
  | 'safety_guard_untrusted_repo_skipped'
  | 'integration_skill_outdated'
  | 'integration_hook_outdated'
  | 'integration_hook_invalid_json'
  | 'integration_open_artifacts_outdated'
  | 'integration_open_artifacts_broken'

export type HarnessDiagnosticsEngineSkillCount = {
  id: HarnessDiagnosticsSkillDirId
  title: string
  path: string
  exists: boolean
  skillCount: number
  brokenSymlinkCount: number
}

export type HarnessDiagnosticsFinding = {
  id: string
  severity: HarnessDiagnosticsSeverity
  category: HarnessDiagnosticsCategory
  engine?: SafetyGuardEngineId
  path?: string
  code: HarnessDiagnosticsFindingCode
  params?: Record<string, string | number>
}

export type HarnessDiagnosticsSnapshot = {
  checkedAt: number
  counts: {
    healthy: number
    warning: number
    error: number
  }
  engineSkillCounts: HarnessDiagnosticsEngineSkillCount[]
  findings: HarnessDiagnosticsFinding[]
}

type ManagedInternalScriptId = 'pi-telemetry' | 'herdr-shell-rest'

export type ManagedInternalScriptItem = {
  id: ManagedInternalScriptId
  path: string
  exists: boolean
  sizeBytes: number | null
}

type IntegrationBadgeCategory = 'intelligent-ui' | 'hooks' | 'open-artifacts'

export type IntegrationsBadgeItem = {
  id: string
  category: IntegrationBadgeCategory
  state: 'outdated' | 'broken'
}

export type IntegrationsBadgeSummary = {
  outdatedCount: number
  brokenCount: number
  items: IntegrationsBadgeItem[]
}

export type ProjectMcpIntegrationMetadata = {
  id: 'vela-project-mcp'
  isolationMode: 'per-session'
  sessionDirMode: '0700'
  secretFileMode: '0600'
  sessionRootPath: string
  touchesGlobalConfig: false
  engines: Array<{
    id: 'claude' | 'agy' | 'codex' | 'pi' | 'vela'
    title: string
    mechanism:
      | 'claude-mcp-config'
      | 'agy-add-dir'
      | 'codex-config-override'
      | 'extension-mcp-ts'
    flagSummary: string
    touchesGlobalConfig: false
  }>
}

export type IntegrationsSnapshot = {
  intelligentUi: IntelligentUiSkillSnapshot
  hooks: DesktopEngineHooksSnapshot
  safetyGuards?: SafetyGuardSnapshot
  openArtifacts: OpenArtifactsAgentIntegrationsSnapshot
  projectMcp: ProjectMcpIntegrationMetadata
  hostContextPreview: string
  cliLauncher: TerminalStatus | null
  cliLauncherError?: string
  managedScripts: ManagedInternalScriptItem[]
  badge: IntegrationsBadgeSummary
}

export type IntegrationsActionResult = {
  ok: boolean
  snapshot: IntegrationsSnapshot
  error?: string
}

export type IntegrationsUpdateItemResult = {
  id: string
  category: IntegrationBadgeCategory
  ok: boolean
  error?: string
}

export type IntegrationsUpdateAllResult = {
  ok: boolean
  updatedCount: number
  results: IntegrationsUpdateItemResult[]
  snapshot: IntegrationsSnapshot
}

export type IntegrationsBatchResult = {
  ok: boolean
  appliedCount: number
  results: IntegrationsUpdateItemResult[]
  snapshot: IntegrationsSnapshot
  error?: string
}

/** Single source of truth: derived via `z.infer` from `shared/protocol/integrations-contract.ts`. */
export type IntegrationsRequest = IntegrationsContractRequest

export interface IntegrationsBridge {
  getBadge(): Promise<IntegrationsBadgeSummary>
  getSnapshot(): Promise<IntegrationsSnapshot>
  manageSkill(
    target: IntelligentUiSkillTarget,
    action: IntelligentUiSkillAction,
    skillId?: ManagedSkillId,
  ): Promise<IntegrationsActionResult>
  installMissingSkill(
    skillId?: ManagedSkillId,
  ): Promise<IntegrationsBatchResult>
  manageHook(
    id: DesktopEngineHookId,
    action: DesktopEngineHookAction,
  ): Promise<IntegrationsActionResult>
  manageSafetyGuard(
    target: SafetyGuardTarget,
    action: SafetyGuardAction,
  ): Promise<IntegrationsActionResult>
  setSafetyGuardRepoTrust(
    repoPath: string,
    trusted: boolean,
  ): Promise<IntegrationsActionResult>
  getHarnessDiagnostics(): Promise<HarnessDiagnosticsSnapshot>
  manageOpenArtifacts(
    id: OpenArtifactsInstallableAgentId,
    action: OpenArtifactsAgentAction,
  ): Promise<IntegrationsActionResult>
  installMissingOpenArtifacts(): Promise<IntegrationsBatchResult>
  manageCliLauncher(action: TerminalAction): Promise<IntegrationsActionResult>
  updateAll(): Promise<IntegrationsUpdateAllResult>
}
