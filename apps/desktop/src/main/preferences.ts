import { randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  DEFAULT_TERMINAL_WIDTH_MODE,
  type DesktopPreferences,
  isChatTextSize,
  isNotificationStyle,
  isTerminalAppearanceMode,
  isTerminalAppId,
  isTerminalWidthMode,
  normalizeTerminalFontSize,
  type TerminalAppearanceMode,
  type TerminalAppId,
  type TerminalWidthMode,
  type WindowBounds,
} from '../shared/bridge.ts'
import { type EngineId, isEngine } from '../shared/engine.ts'
import { normalizeSkillExtractionMinToolCallsPreference } from '../shared/herdr-skill-extraction.ts'
import { isLocalePreference } from '../shared/i18n/locales.ts'
import {
  isThemePreference,
  isThemePreset,
  normalizeThemeAccent,
} from '../shared/theme-engine.ts'
import { DEFAULT_THEME_PRESET } from '../shared/theme-palettes.ts'
import { isValidWindowBounds } from './window-bounds.ts'
import { normalizeZoomLevel } from './window-zoom.ts'

export type { DesktopPreferences }

const DEFAULT_PREFERENCES: DesktopPreferences = {
  theme: 'system',
  chatTextSize: 'default',
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject whitespace and C0/C1 controls in utilityModel identifiers
const UTILITY_MODEL_UNSAFE_RE = /[\s\x00-\x1f\x7f-\x9f]/

export function normalizeUtilityModelPreference(
  value: unknown,
): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (
    !trimmed ||
    trimmed.length > 256 ||
    UTILITY_MODEL_UNSAFE_RE.test(trimmed)
  ) {
    return undefined
  }
  const lower = trimmed.toLowerCase()
  if (lower === 'default' || lower === 'deepseek-flash') return undefined
  if (lower === 'off') return 'off'
  const slash = trimmed.indexOf('/')
  if (slash <= 0 || slash >= trimmed.length - 1) return undefined
  return trimmed
}

function resolvePreferencesPath(userDataDir?: string): string {
  const override = process.env.VELA_DESKTOP_PREFERENCES_PATH?.trim()
  if (override) return override
  const dir = userDataDir ?? process.env.VELA_DIR ?? process.cwd()
  return join(dir, 'desktop-preferences.json')
}

function normalizeBounds(value: unknown): WindowBounds | undefined {
  if (!isValidWindowBounds(value)) return undefined
  return {
    x: Math.round(value.x),
    y: Math.round(value.y),
    width: Math.round(value.width),
    height: Math.round(value.height),
  }
}

const WORKSPACE_PATH_CACHE_TTL_MS = 5_000
const WORKSPACE_PATH_CACHE_MAX = 256
const workspacePathCache = new Map<
  string,
  { value: string; expiresAt: number }
>()

function normalizeWorkspacePathKey(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const now = Date.now()
  const cached = workspacePathCache.get(trimmed)
  if (cached) {
    workspacePathCache.delete(trimmed)
    if (cached.expiresAt > now) {
      workspacePathCache.set(trimmed, cached)
      return cached.value
    }
  }
  let normalized = trimmed
  let existingDir = false
  try {
    if (existsSync(trimmed) && statSync(trimmed).isDirectory()) {
      normalized = realpathSync(trimmed)
      existingDir = true
    }
  } catch {
    normalized = trimmed
  }
  const result =
    normalized === '/' ? '/' : normalized.replace(/[/\\]+$/, '') || normalized
  if (existingDir) {
    if (workspacePathCache.size >= WORKSPACE_PATH_CACHE_MAX) {
      const oldest = workspacePathCache.keys().next().value
      if (oldest !== undefined) workspacePathCache.delete(oldest)
    }
    workspacePathCache.set(trimmed, {
      value: result,
      expiresAt: now + WORKSPACE_PATH_CACHE_TTL_MS,
    })
  }
  return result
}

function normalizePinnedWorkspaces(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const normalized = normalizeWorkspacePathKey(item)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

function backupCorruptPreferences(filePath: string): string {
  const base = `${filePath}.corrupt.${Date.now()}`
  let candidate = base
  let suffix = 1
  while (true) {
    try {
      lstatSync(candidate)
      candidate = `${base}.${suffix++}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') break
      throw error
    }
  }
  renameSync(filePath, candidate)
  return candidate
}

function readPreferences(filePath: string): {
  prefs: DesktopPreferences
  error?: Error
} {
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { prefs: { ...DEFAULT_PREFERENCES } }
    }
    const detail = error instanceof Error ? error.message : String(error)
    console.error(`Could not read desktop preferences at ${filePath}:`, error)
    return {
      prefs: { ...DEFAULT_PREFERENCES },
      error: new Error(
        `Could not read existing preferences at ${filePath}: ${detail}. Fix or move the file before saving so existing preferences are not overwritten.`,
        { cause: error },
      ),
    }
  }

  let parsedUnknown: unknown
  let corruptReason: string | undefined
  try {
    parsedUnknown = JSON.parse(raw)
  } catch (error) {
    corruptReason = error instanceof Error ? error.message : String(error)
  }
  if (
    corruptReason === undefined &&
    (parsedUnknown === null ||
      typeof parsedUnknown !== 'object' ||
      Array.isArray(parsedUnknown))
  ) {
    corruptReason = 'Expected a JSON object'
  }
  if (corruptReason !== undefined) {
    try {
      const backupPath = backupCorruptPreferences(filePath)
      console.error(
        `Corrupt desktop preferences at ${filePath} (${corruptReason}); backed up to ${backupPath}`,
      )
      return { prefs: { ...DEFAULT_PREFERENCES } }
    } catch (backupError) {
      const detail =
        backupError instanceof Error ? backupError.message : String(backupError)
      console.error(
        `Corrupt desktop preferences at ${filePath} (${corruptReason}); backup failed:`,
        backupError,
      )
      return {
        prefs: { ...DEFAULT_PREFERENCES },
        error: new Error(
          `Preferences file ${filePath} is corrupt (${corruptReason}) and could not be backed up (${detail}). Move or fix it before saving so it is not overwritten.`,
          { cause: backupError },
        ),
      }
    }
  }

  const parsed = parsedUnknown as {
    locale?: unknown
    automaticUpdates?: unknown
    notificationsMuted?: unknown
    notificationStyle?: unknown
    mobileBridgeEnabled?: unknown
    remoteScreenAutoRelock?: unknown
    keepAwakeWhileAgentsWork?: unknown
    keepAwakeForMobile?: unknown
    defaultDriver?: unknown
    utilityModel?: unknown
    skillExtractionEnabled?: unknown
    skillExtractionMinToolCalls?: unknown
    skillExtractionAutoSave?: unknown
    defaultTerminal?: unknown
    terminalAppearance?: unknown
    terminalFontSize?: unknown
    terminalWidthMode?: unknown
    theme?: unknown
    themePreset?: unknown
    themeAccent?: unknown
    themeSurfaceTint?: unknown
    chatTextSize?: unknown
    reducedMotion?: unknown
    zoomLevel?: unknown
    sidebarCollapsed?: unknown
    windowBounds?: unknown
    pinnedWorkspaces?: unknown
  }
  const windowBounds = normalizeBounds(parsed.windowBounds)
  const pinnedWorkspaces = normalizePinnedWorkspaces(parsed.pinnedWorkspaces)
  const defaultDriver: EngineId | undefined =
    isEngine(parsed.defaultDriver) && parsed.defaultDriver !== 'vela'
      ? parsed.defaultDriver
      : undefined
  const utilityModel = normalizeUtilityModelPreference(parsed.utilityModel)
  const skillExtractionMinToolCalls =
    normalizeSkillExtractionMinToolCallsPreference(
      parsed.skillExtractionMinToolCalls,
    )
  const defaultTerminal: TerminalAppId | undefined =
    isTerminalAppId(parsed.defaultTerminal) && parsed.defaultTerminal !== 'auto'
      ? parsed.defaultTerminal
      : undefined
  const terminalAppearance: TerminalAppearanceMode | undefined =
    isTerminalAppearanceMode(parsed.terminalAppearance) &&
    parsed.terminalAppearance !== 'system'
      ? parsed.terminalAppearance
      : undefined
  const terminalFontSize = normalizeTerminalFontSize(parsed.terminalFontSize)
  const terminalWidthMode: TerminalWidthMode | undefined =
    isTerminalWidthMode(parsed.terminalWidthMode) &&
    parsed.terminalWidthMode !== DEFAULT_TERMINAL_WIDTH_MODE
      ? parsed.terminalWidthMode
      : undefined
  const themePreset =
    isThemePreset(parsed.themePreset) &&
    parsed.themePreset !== DEFAULT_THEME_PRESET
      ? parsed.themePreset
      : undefined
  const themeAccent = normalizeThemeAccent(parsed.themeAccent)
  const zoomLevel = normalizeZoomLevel(parsed.zoomLevel)
  const notificationStyle =
    isNotificationStyle(parsed.notificationStyle) &&
    parsed.notificationStyle !== 'hud'
      ? parsed.notificationStyle
      : undefined
  const locale =
    isLocalePreference(parsed.locale) && parsed.locale !== 'system'
      ? parsed.locale
      : undefined
  return {
    prefs: buildSharedPreferenceFields({
      locale,
      automaticUpdatesFalse: parsed.automaticUpdates === false,
      notificationsMuted: parsed.notificationsMuted === true,
      notificationStyle,
      mobileBridgeEnabled: parsed.mobileBridgeEnabled === true,
      remoteScreenAutoRelockFalse: parsed.remoteScreenAutoRelock === false,
      keepAwakeWhileAgentsWorkFalse: parsed.keepAwakeWhileAgentsWork === false,
      keepAwakeForMobile: parsed.keepAwakeForMobile === true,
      defaultDriver,
      utilityModel,
      skillExtractionEnabledFalse: parsed.skillExtractionEnabled === false,
      skillExtractionMinToolCalls,
      skillExtractionAutoSave: parsed.skillExtractionAutoSave === true,
      defaultTerminal,
      terminalAppearance,
      terminalFontSize,
      terminalWidthMode,
      theme: isThemePreference(parsed.theme)
        ? parsed.theme
        : DEFAULT_PREFERENCES.theme,
      themePreset,
      themeAccent,
      themeSurfaceTintFalse: parsed.themeSurfaceTint === false,
      chatTextSize: isChatTextSize(parsed.chatTextSize)
        ? parsed.chatTextSize
        : DEFAULT_PREFERENCES.chatTextSize,
      reducedMotion: parsed.reducedMotion === true,
      zoomLevel,
      sidebarCollapsed:
        typeof parsed.sidebarCollapsed === 'boolean'
          ? parsed.sidebarCollapsed
          : undefined,
      windowBounds,
      pinnedWorkspaces,
    }),
  }
}

function buildSharedPreferenceFields(opts: {
  locale?: DesktopPreferences['locale']
  automaticUpdatesFalse: boolean
  notificationsMuted: boolean
  notificationStyle?: DesktopPreferences['notificationStyle']
  mobileBridgeEnabled: boolean
  remoteScreenAutoRelockFalse: boolean
  keepAwakeWhileAgentsWorkFalse: boolean
  keepAwakeForMobile: boolean
  defaultDriver?: DesktopPreferences['defaultDriver']
  utilityModel?: DesktopPreferences['utilityModel']
  skillExtractionEnabledFalse: boolean
  skillExtractionMinToolCalls?: DesktopPreferences['skillExtractionMinToolCalls']
  skillExtractionAutoSave: boolean
  defaultTerminal?: DesktopPreferences['defaultTerminal']
  terminalAppearance?: DesktopPreferences['terminalAppearance']
  terminalFontSize?: DesktopPreferences['terminalFontSize']
  terminalWidthMode?: DesktopPreferences['terminalWidthMode']
  theme: DesktopPreferences['theme']
  themePreset?: DesktopPreferences['themePreset']
  themeAccent?: DesktopPreferences['themeAccent']
  themeSurfaceTintFalse: boolean
  chatTextSize: DesktopPreferences['chatTextSize']
  reducedMotion: boolean
  zoomLevel?: DesktopPreferences['zoomLevel']
  sidebarCollapsed?: DesktopPreferences['sidebarCollapsed']
  windowBounds?: DesktopPreferences['windowBounds']
  pinnedWorkspaces: string[]
}): DesktopPreferences {
  return {
    ...(opts.locale ? { locale: opts.locale } : {}),
    ...(opts.automaticUpdatesFalse ? { automaticUpdates: false } : {}),
    ...(opts.notificationsMuted ? { notificationsMuted: true } : {}),
    ...(opts.notificationStyle
      ? { notificationStyle: opts.notificationStyle }
      : {}),
    ...(opts.mobileBridgeEnabled ? { mobileBridgeEnabled: true } : {}),
    ...(opts.remoteScreenAutoRelockFalse
      ? { remoteScreenAutoRelock: false }
      : {}),
    ...(opts.keepAwakeWhileAgentsWorkFalse
      ? { keepAwakeWhileAgentsWork: false }
      : {}),
    ...(opts.keepAwakeForMobile ? { keepAwakeForMobile: true } : {}),
    ...(opts.defaultDriver ? { defaultDriver: opts.defaultDriver } : {}),
    ...(opts.utilityModel ? { utilityModel: opts.utilityModel } : {}),
    ...(opts.skillExtractionEnabledFalse
      ? { skillExtractionEnabled: false }
      : {}),
    ...(opts.skillExtractionMinToolCalls !== undefined
      ? { skillExtractionMinToolCalls: opts.skillExtractionMinToolCalls }
      : {}),
    ...(opts.skillExtractionAutoSave ? { skillExtractionAutoSave: true } : {}),
    ...(opts.defaultTerminal ? { defaultTerminal: opts.defaultTerminal } : {}),
    ...(opts.terminalAppearance
      ? { terminalAppearance: opts.terminalAppearance }
      : {}),
    ...(opts.terminalFontSize !== undefined
      ? { terminalFontSize: opts.terminalFontSize }
      : {}),
    ...(opts.terminalWidthMode
      ? { terminalWidthMode: opts.terminalWidthMode }
      : {}),
    theme: opts.theme,
    ...(opts.themePreset ? { themePreset: opts.themePreset } : {}),
    ...(opts.themeAccent ? { themeAccent: opts.themeAccent } : {}),
    ...(opts.themeSurfaceTintFalse ? { themeSurfaceTint: false } : {}),
    chatTextSize: opts.chatTextSize,
    ...(opts.reducedMotion ? { reducedMotion: true } : {}),
    ...(opts.zoomLevel !== undefined ? { zoomLevel: opts.zoomLevel } : {}),
    ...(typeof opts.sidebarCollapsed === 'boolean'
      ? { sidebarCollapsed: opts.sidebarCollapsed }
      : {}),
    ...(opts.windowBounds ? { windowBounds: opts.windowBounds } : {}),
    ...(opts.pinnedWorkspaces.length > 0
      ? { pinnedWorkspaces: opts.pinnedWorkspaces }
      : {}),
  }
}

export function loadPreferences(userDataDir?: string): DesktopPreferences {
  return readPreferences(resolvePreferencesPath(userDataDir)).prefs
}

/** Atomically writes pretty-printed JSON via a sibling temp file + rename. */
export function writeJsonFileAtomic(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`
  try {
    writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    renameSync(tmpPath, filePath)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
}

export function savePreferences(
  patch: Partial<DesktopPreferences>,
  userDataDir?: string,
): DesktopPreferences {
  const filePath = resolvePreferencesPath(userDataDir)
  const { prefs: current, error } = readPreferences(filePath)
  if (error) throw error
  const patchedBounds =
    patch.windowBounds !== undefined
      ? normalizeBounds(patch.windowBounds)
      : current.windowBounds
  const pinnedWorkspaces =
    patch.pinnedWorkspaces !== undefined
      ? normalizePinnedWorkspaces(patch.pinnedWorkspaces)
      : (current.pinnedWorkspaces ?? [])
  const sidebarCollapsed =
    typeof patch.sidebarCollapsed === 'boolean'
      ? patch.sidebarCollapsed
      : current.sidebarCollapsed
  const notificationsMuted =
    typeof patch.notificationsMuted === 'boolean'
      ? patch.notificationsMuted
      : current.notificationsMuted
  const reducedMotion =
    typeof patch.reducedMotion === 'boolean'
      ? patch.reducedMotion
      : current.reducedMotion
  const notificationStyle =
    patch.notificationStyle !== undefined &&
    isNotificationStyle(patch.notificationStyle)
      ? patch.notificationStyle === 'hud'
        ? undefined
        : patch.notificationStyle
      : current.notificationStyle
  const mobileBridgeEnabled =
    typeof patch.mobileBridgeEnabled === 'boolean'
      ? patch.mobileBridgeEnabled
      : current.mobileBridgeEnabled
  const remoteScreenAutoRelock =
    typeof patch.remoteScreenAutoRelock === 'boolean'
      ? patch.remoteScreenAutoRelock
      : current.remoteScreenAutoRelock
  const keepAwakeWhileAgentsWork =
    typeof patch.keepAwakeWhileAgentsWork === 'boolean'
      ? patch.keepAwakeWhileAgentsWork
      : current.keepAwakeWhileAgentsWork
  const keepAwakeForMobile =
    typeof patch.keepAwakeForMobile === 'boolean'
      ? patch.keepAwakeForMobile
      : current.keepAwakeForMobile
  const defaultDriver: EngineId | undefined =
    patch.defaultDriver !== undefined
      ? isEngine(patch.defaultDriver) && patch.defaultDriver !== 'vela'
        ? patch.defaultDriver
        : undefined
      : current.defaultDriver
  const utilityModel: string | undefined =
    patch.utilityModel === null
      ? undefined
      : patch.utilityModel !== undefined
        ? normalizeUtilityModelPreference(patch.utilityModel)
        : normalizeUtilityModelPreference(current.utilityModel)
  const skillExtractionEnabled =
    typeof patch.skillExtractionEnabled === 'boolean'
      ? patch.skillExtractionEnabled
      : current.skillExtractionEnabled
  const skillExtractionMinToolCalls =
    typeof patch.skillExtractionMinToolCalls === 'number' &&
    Number.isFinite(patch.skillExtractionMinToolCalls)
      ? normalizeSkillExtractionMinToolCallsPreference(
          patch.skillExtractionMinToolCalls,
        )
      : normalizeSkillExtractionMinToolCallsPreference(
          current.skillExtractionMinToolCalls,
        )
  const skillExtractionAutoSave =
    typeof patch.skillExtractionAutoSave === 'boolean'
      ? patch.skillExtractionAutoSave
      : current.skillExtractionAutoSave
  const defaultTerminal: TerminalAppId | undefined =
    patch.defaultTerminal !== undefined
      ? isTerminalAppId(patch.defaultTerminal) &&
        patch.defaultTerminal !== 'auto'
        ? patch.defaultTerminal
        : undefined
      : current.defaultTerminal
  const terminalAppearance: TerminalAppearanceMode | undefined =
    patch.terminalAppearance !== undefined
      ? isTerminalAppearanceMode(patch.terminalAppearance) &&
        patch.terminalAppearance !== 'system'
        ? patch.terminalAppearance
        : undefined
      : current.terminalAppearance
  const terminalFontSize: number | undefined =
    patch.terminalFontSize === null
      ? undefined
      : patch.terminalFontSize !== undefined
        ? (normalizeTerminalFontSize(patch.terminalFontSize) ??
          normalizeTerminalFontSize(current.terminalFontSize))
        : normalizeTerminalFontSize(current.terminalFontSize)
  const terminalWidthMode: TerminalWidthMode | undefined =
    patch.terminalWidthMode !== undefined &&
    isTerminalWidthMode(patch.terminalWidthMode)
      ? patch.terminalWidthMode === DEFAULT_TERMINAL_WIDTH_MODE
        ? undefined
        : patch.terminalWidthMode
      : current.terminalWidthMode
  const themePreset =
    patch.themePreset !== undefined
      ? isThemePreset(patch.themePreset) &&
        patch.themePreset !== DEFAULT_THEME_PRESET
        ? patch.themePreset
        : undefined
      : current.themePreset
  const themeAccent =
    patch.themeAccent !== undefined
      ? normalizeThemeAccent(patch.themeAccent)
      : current.themeAccent
  const themeSurfaceTint =
    typeof patch.themeSurfaceTint === 'boolean'
      ? patch.themeSurfaceTint === false
        ? false
        : undefined
      : current.themeSurfaceTint
  const zoomLevel =
    patch.zoomLevel !== undefined
      ? normalizeZoomLevel(patch.zoomLevel)
      : current.zoomLevel
  const locale =
    patch.locale !== undefined && isLocalePreference(patch.locale)
      ? patch.locale === 'system'
        ? undefined
        : patch.locale
      : current.locale
  const next = buildSharedPreferenceFields({
    locale,
    automaticUpdatesFalse:
      (patch.automaticUpdates ?? current.automaticUpdates) === false,
    notificationsMuted: notificationsMuted === true,
    notificationStyle,
    mobileBridgeEnabled: mobileBridgeEnabled === true,
    remoteScreenAutoRelockFalse: remoteScreenAutoRelock === false,
    keepAwakeWhileAgentsWorkFalse: keepAwakeWhileAgentsWork === false,
    keepAwakeForMobile: keepAwakeForMobile === true,
    defaultDriver,
    utilityModel,
    skillExtractionEnabledFalse: skillExtractionEnabled === false,
    skillExtractionMinToolCalls,
    skillExtractionAutoSave: skillExtractionAutoSave === true,
    defaultTerminal,
    terminalAppearance,
    terminalFontSize,
    terminalWidthMode,
    theme: isThemePreference(patch.theme) ? patch.theme : current.theme,
    themePreset,
    themeAccent,
    themeSurfaceTintFalse: themeSurfaceTint === false,
    chatTextSize: isChatTextSize(patch.chatTextSize)
      ? patch.chatTextSize
      : current.chatTextSize,
    reducedMotion: reducedMotion === true,
    zoomLevel,
    sidebarCollapsed:
      typeof sidebarCollapsed === 'boolean' ? sidebarCollapsed : undefined,
    windowBounds: patchedBounds,
    pinnedWorkspaces,
  })
  writeJsonFileAtomic(filePath, next)
  return next
}
