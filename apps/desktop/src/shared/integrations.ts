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
import type { TerminalAction, TerminalStatus } from './terminal.ts'

export const INTEGRATIONS_REQUEST = 'vela:integrations:request'

export type IntelligentUiEngineId = 'vela' | 'codex' | 'claude' | 'agy' | 'pi'
export type IntelligentUiSkillTarget = 'shared' | IntelligentUiEngineId
export type IntelligentUiSkillAction =
  | 'install'
  | 'update'
  | 'replace'
  | 'remove'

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

export type IntegrationsSnapshot = {
  intelligentUi: IntelligentUiSkillSnapshot
  hooks: DesktopEngineHooksSnapshot
  openArtifacts: OpenArtifactsAgentIntegrationsSnapshot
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

export type IntegrationsRequest =
  | { method: 'getBadge' }
  | { method: 'getSnapshot' }
  | {
      method: 'manageSkill'
      target: IntelligentUiSkillTarget
      action: IntelligentUiSkillAction
    }
  | {
      method: 'manageHook'
      id: DesktopEngineHookId
      action: DesktopEngineHookAction
    }
  | {
      method: 'manageOpenArtifacts'
      id: OpenArtifactsInstallableAgentId
      action: OpenArtifactsAgentAction
    }
  | { method: 'manageCliLauncher'; action: TerminalAction }
  | { method: 'updateAll' }

export interface IntegrationsBridge {
  getBadge(): Promise<IntegrationsBadgeSummary>
  getSnapshot(): Promise<IntegrationsSnapshot>
  manageSkill(
    target: IntelligentUiSkillTarget,
    action: IntelligentUiSkillAction,
  ): Promise<IntegrationsActionResult>
  manageHook(
    id: DesktopEngineHookId,
    action: DesktopEngineHookAction,
  ): Promise<IntegrationsActionResult>
  manageOpenArtifacts(
    id: OpenArtifactsInstallableAgentId,
    action: OpenArtifactsAgentAction,
  ): Promise<IntegrationsActionResult>
  manageCliLauncher(action: TerminalAction): Promise<IntegrationsActionResult>
  updateAll(): Promise<IntegrationsUpdateAllResult>
}
