/** Serializable single-core desktop host contract. No SDK or Electron objects cross this boundary. */

import type { Message } from './bridge-messages.ts'
import type {
  DesktopPreferences,
  ModelSetup,
  SettingsState,
} from './bridge-settings.ts'
import type { EngineAvailability } from './engine.ts'
import type { LocalePreference, SupportedLocale } from './i18n/locales.ts'
import type { ReadOutputImageInput } from './images.ts'
import {
  isNotificationStyle,
  type NotificationStyle,
} from './notification-hud.ts'
import type {
  ComposerAttachment,
  MaintenanceBridge,
  MaintenanceRequest,
} from './owner-bridge.ts'
import type { TerminalAction, TerminalStatus } from './terminal.ts'
import type { ThemeAppearance } from './theme-engine.ts'
import {
  THEME_PREFERENCES,
  type ThemePreference,
  type ThemePresetId,
} from './theme-palettes.ts'
import type { UpdateBridge } from './update.ts'

export * from './bridge-messages.ts'
export * from './bridge-settings.ts'
export * from './owner-bridge.ts'
export * from './terminal-profile.ts'

export {
  isNotificationStyle,
  type NotificationStyle,
  THEME_PREFERENCES,
  type ThemeAppearance,
  type ThemePreference,
  type ThemePresetId,
}

export type Event =
  | { type: 'system_theme_changed' }
  | { type: 'window_focus_changed'; focused: boolean }
  | {
      type: 'locale_changed'
      locale: LocalePreference
      resolvedLocale: SupportedLocale
    }
  | { type: 'settings'; value: SettingsState }
  | { type: 'open_settings'; section?: 'general' | 'about' }
  | { type: 'close_layer_request'; requestId: string }
  | { type: 'error'; channel: string; value: { code: string; message: string } }

export type ContextMenuItem =
  | { type: 'separator' }
  | { id: string; label: string; enabled?: boolean; type?: 'normal' }

export interface DesktopBridge extends MaintenanceBridge, UpdateBridge {
  /** Vela's configuration, without the contents of config.json or auth.json. */
  settings(): Promise<SettingsState>
  terminal(action: TerminalAction): Promise<TerminalStatus | undefined>
  /** Checks the key with one small request, then saves the choice; returns the new state. */
  saveModel(input: ModelSetup): Promise<SettingsState>
  savePreferences(input: Partial<DesktopPreferences>): Promise<SettingsState>
  listDrivers(): Promise<EngineAvailability[]>
  /** Native folder picker in main. Cancel and dismissal both return undefined. */
  chooseFolder(): Promise<string | undefined>
  /** Native file picker in main for composer attachments. */
  chooseFiles(): Promise<ComposerAttachment[]>
  /** Synchronously checks whether the OS clipboard currently holds file references (e.g. Finder copy). */
  hasClipboardFiles?(): boolean
  /** Validates and reads files currently on the OS clipboard (e.g. copied from macOS Finder). */
  readClipboardFiles?(): Promise<ComposerAttachment[]>
  /** Reports whether the renderer consumed a main-initiated layered Cmd/Ctrl+W close request. */
  respondCloseLayer?(requestId: string, handled: boolean): void
  loadExternalImage(url: string): Promise<string>
  readOutputImage?(input: ReadOutputImageInput): Promise<string | undefined>
  /** Resolves the OS path of a dropped File object when available in Electron. */
  getDroppedFilePath?(file: File): string | undefined
  openMessageLink(url: string): Promise<void>
  copyMessageCode(text: string): Promise<void>
  saveMessageTableCsv?(input: {
    csv: string
    suggestedName?: string
  }): Promise<{ saved: boolean; path?: string }>
  showContextMenu(items: ContextMenuItem[]): Promise<string | null>
  revealPath(path: string): Promise<void>
  /** Starts a native OS file drag-out session for a validated existing local regular file. */
  startFileDrag?(path: string): void
  herdr: import('./herdr.ts').HerdrBridge<Message>
  projects: import('./projects-bridge.ts').ProjectsBridge
  modelsConfig: import('./models-config.ts').ModelsConfigBridge
  mobileBridge: import('./mobile-bridge.ts').MobileBridgeApi
  remoteHosts: import('./remote-hosts.ts').RemoteHostsBridge
  workspaceInspector: import('./workspace-inspector.ts').WorkspaceInspectorBridge
  artifacts: import('./artifacts.ts').ArtifactBridge
  intelligentUi: import('./intelligent-ui/types.ts').IntelligentUiBridge
  openArtifacts: import('./open-artifacts.ts').OpenArtifactsBridge
  mcpApps: import('./mcp-apps.ts').McpAppsBridge
  integrations: import('./integrations.ts').IntegrationsBridge
  usage: import('./usage.ts').UsageBridge
  onEvent(listener: (event: Event) => void): () => void
}

/** IPC channels carry only the fixed methods above, never arbitrary SDK access. */
export const REQUEST = 'vela:request'
export const EVENT = 'vela:event'
export const CLIPBOARD_HAS_FILES = 'vela:clipboard-has-files'
export const CLOSE_LAYER_RESPONSE = 'vela:close-layer-response'
export const START_FILE_DRAG = 'vela:start-file-drag'

export type Request =
  | MaintenanceRequest
  | { method: 'settings' }
  | { method: 'terminal'; action: TerminalAction }
  | { method: 'saveModel'; input: ModelSetup }
  | { method: 'savePreferences'; input: Partial<DesktopPreferences> }
  | { method: 'listDrivers' }
  | { method: 'chooseFolder' }
  | { method: 'chooseFiles' }
  | { method: 'readClipboardFiles' }
  | { method: 'loadExternalImage'; url: string }
  | { method: 'readOutputImage'; input: ReadOutputImageInput }
  | { method: 'openMessageLink'; url: string }
  | { method: 'copyMessageCode'; text: string }
  | {
      method: 'saveMessageTableCsv'
      input: { csv: string; suggestedName?: string }
    }
  | { method: 'showContextMenu'; items: ContextMenuItem[] }
  | { method: 'revealPath'; path: string }
