/** Serializable settings, preferences, and model setup bridge types. */

import type { EngineId } from './engine.ts'
import type { LocalePreference, SupportedLocale } from './i18n/locales.ts'
import type { NotificationStyle } from './notification-hud.ts'
import type { AppInfo } from './owner-bridge.ts'
import type { InferContractParamsUnion } from './protocol/contract.ts'
import { THINKING_LEVELS } from './protocol/methods.ts'
import type { modelsRpcContract } from './protocol/models-contract.ts'
import type {
  TerminalAppearanceMode,
  TerminalAppId,
  TerminalWidthMode,
} from './terminal-profile.ts'
import type { ThemeAppearance } from './theme-engine.ts'

/** One model a provider offers, without anything that would name a key. */
type SettingsModel = {
  id: string
  contextWindow?: number
  reasoning?: boolean
}

type SettingsProvider = {
  name: string
  /** Where its credential comes from ('auth.json', 'OPENAI_API_KEY', …); absent when none is saved. */
  credential?: string
  /** Defined in config.json rather than built in. */
  custom: boolean
  models: SettingsModel[]
}

const CHAT_TEXT_SIZES = ['small', 'default', 'large', 'xl'] as const
export type ChatTextSize = (typeof CHAT_TEXT_SIZES)[number]

export function isChatTextSize(value: unknown): value is ChatTextSize {
  return CHAT_TEXT_SIZES.some((size) => size === value)
}

export type WindowBounds = {
  x: number
  y: number
  width: number
  height: number
}

export type DesktopPreferences = ThemeAppearance & {
  locale?: LocalePreference
  automaticUpdates?: boolean
  notificationsMuted?: boolean
  notificationStyle?: NotificationStyle
  mobileBridgeEnabled?: boolean
  /** Auto-relock this Mac when the last remote screen viewer disconnects after remote unlock (default `true`). */
  remoteScreenAutoRelock?: boolean
  /** Prevent idle system sleep while local Herdr/Project agents work (default `true`). */
  keepAwakeWhileAgentsWork?: boolean
  /** Prevent idle system sleep while Mobile Bridge is running (default `false`). */
  keepAwakeForMobile?: boolean
  defaultDriver?: EngineId
  /** Optional background utility model (`provider/model`, `'off'`, or `null`/unset for default `'deepseek-flash'`). */
  utilityModel?: string | null
  /** Enable background after-turn skill auto-extraction (default `true`). */
  skillExtractionEnabled?: boolean
  /** Minimum settled tool calls before evaluating a session for skill extraction (`3..15`, default `5`). */
  skillExtractionMinToolCalls?: number
  /** Automatically write extracted skills without review confirmation (default `false`). */
  skillExtractionAutoSave?: boolean
  defaultTerminal?: TerminalAppId
  terminalAppearance?: TerminalAppearanceMode
  /** Explicit terminal font size in px (`10..28`); `null` resets to Auto (inherited / Vela scale). */
  terminalFontSize?: number | null
  /** How embedded terminals handle PTY widths wider than the pane (default `'shrink'`). */
  terminalWidthMode?: TerminalWidthMode
  chatTextSize: ChatTextSize
  reducedMotion?: boolean
  zoomLevel?: number
  sidebarCollapsed?: boolean
  windowBounds?: WindowBounds
  pinnedWorkspaces?: string[]
}

/** What the pages show of Vela's configuration. Keys never cross this boundary. */
export type SettingsState = ThemeAppearance & {
  /** The user directory (VELA_DIR). */
  folder: string
  /** The files a model choice writes. */
  files: { config: string; auth: string }
  /** Whether the built-in Vela engine needs model setup. */
  setup: {
    required: boolean
    reason?: 'no-model' | 'missing-credential' | 'unknown-model'
    /** The provider that has no credential, for `missing-credential`. */
    provider?: string
  }
  /** The saved default model, `provider/id`. */
  model?: string
  locale?: LocalePreference
  resolvedLocale?: SupportedLocale
  defaultDriver?: EngineId
  /** Optional background utility model (`provider/model` or `'off'`; absent = default `'deepseek-flash'`). */
  utilityModel?: string
  /** Whether background after-turn skill auto-extraction is enabled (default `true`). */
  skillExtractionEnabled?: boolean
  /** Minimum settled tool calls before evaluating a session for skill extraction (`3..15`, default `5`). */
  skillExtractionMinToolCalls?: number
  /** Whether extracted skills are saved automatically without review (default `false`). */
  skillExtractionAutoSave?: boolean
  defaultTerminal?: TerminalAppId
  terminalAppearance?: TerminalAppearanceMode
  terminalFontSize?: number
  terminalWidthMode?: TerminalWidthMode
  notificationsMuted?: boolean
  notificationStyle?: NotificationStyle
  keepAwakeWhileAgentsWork?: boolean
  keepAwakeForMobile?: boolean
  remoteScreenAutoRelock?: boolean
  thinkingLevel?: ThinkingLevel | 'max'
  chatTextSize: ChatTextSize
  reducedMotion?: boolean
  sidebarCollapsed?: boolean
  pinnedWorkspaces: string[]
  /** Verified home directory for formatting local paths in the renderer. */
  homeDir?: string
  /** Desktop application version, links, and runtime metadata. */
  appInfo?: AppInfo
  providers: SettingsProvider[]
}

export { THINKING_LEVELS }

export type ThinkingLevel = (typeof THINKING_LEVELS)[number]

/** A provider and model to check and then save. */
export type ModelSetup = Extract<
  InferContractParamsUnion<typeof modelsRpcContract.methods>,
  { method: 'saveModel' }
>['input']

export type ProviderApi = NonNullable<ModelSetup['custom']>['api']
