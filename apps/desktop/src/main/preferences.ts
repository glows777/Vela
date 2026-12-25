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
  type WorkspacePreference,
} from '../shared/bridge.ts'
import { type EngineId, isEngine } from '../shared/engine.ts'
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
  stopDaemonOnQuit: false,
  theme: 'system',
  chatTextSize: 'default',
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

export function normalizeWorkspacePathKey(raw: string): string {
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

export function normalizeWorkspacePreferences(
  value: unknown,
): Record<string, WorkspacePreference> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, WorkspacePreference> = {}
  for (const [rawKey, rawPref] of Object.entries(value)) {
    const key = normalizeWorkspacePathKey(rawKey)
    if (
      !key ||
      !rawPref ||
      typeof rawPref !== 'object' ||
      Array.isArray(rawPref)
    ) {
      continue
    }
    const candidate = rawPref as {
      name?: unknown
      defaultModel?: unknown
      defaultDriver?: unknown
      defaultThinkingLevel?: unknown
    }
    const clean: WorkspacePreference = {}
    if (typeof candidate.name === 'string' && candidate.name.trim()) {
      clean.name = candidate.name.trim()
    }
    if (
      typeof candidate.defaultModel === 'string' &&
      candidate.defaultModel.trim()
    ) {
      clean.defaultModel = candidate.defaultModel.trim()
    }
    for (const key of ['defaultDriver', 'defaultThinkingLevel'] as const) {
      const value = candidate[key]
      if (typeof value === 'string' && value.trim()) clean[key] = value.trim()
    }
    if (Object.keys(clean).length > 0) {
      out[key] = clean
    }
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
    defaultDriver?: unknown
    defaultTerminal?: unknown
    terminalAppearance?: unknown
    terminalFontSize?: unknown
    terminalWidthMode?: unknown
    stopDaemonOnQuit?: unknown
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
    workspacePreferences?: unknown
  }
  const windowBounds = normalizeBounds(parsed.windowBounds)
  const pinnedWorkspaces = normalizePinnedWorkspaces(parsed.pinnedWorkspaces)
  const workspacePreferences = normalizeWorkspacePreferences(
    parsed.workspacePreferences,
  )
  const defaultDriver: EngineId | undefined =
    isEngine(parsed.defaultDriver) && parsed.defaultDriver !== 'vela'
      ? parsed.defaultDriver
      : undefined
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
    prefs: {
      ...(locale ? { locale } : {}),
      ...(parsed.automaticUpdates === false ? { automaticUpdates: false } : {}),
      ...(parsed.notificationsMuted === true
        ? { notificationsMuted: true }
        : {}),
      ...(notificationStyle ? { notificationStyle } : {}),
      ...(parsed.mobileBridgeEnabled === true
        ? { mobileBridgeEnabled: true }
        : {}),
      ...(defaultDriver ? { defaultDriver } : {}),
      ...(defaultTerminal ? { defaultTerminal } : {}),
      ...(terminalAppearance ? { terminalAppearance } : {}),
      ...(terminalFontSize !== undefined ? { terminalFontSize } : {}),
      ...(terminalWidthMode ? { terminalWidthMode } : {}),
      stopDaemonOnQuit: parsed.stopDaemonOnQuit === true,
      theme: isThemePreference(parsed.theme)
        ? parsed.theme
        : DEFAULT_PREFERENCES.theme,
      ...(themePreset ? { themePreset } : {}),
      ...(themeAccent ? { themeAccent } : {}),
      ...(parsed.themeSurfaceTint === false ? { themeSurfaceTint: false } : {}),
      chatTextSize: isChatTextSize(parsed.chatTextSize)
        ? parsed.chatTextSize
        : DEFAULT_PREFERENCES.chatTextSize,
      ...(parsed.reducedMotion === true ? { reducedMotion: true } : {}),
      ...(zoomLevel !== undefined ? { zoomLevel } : {}),
      ...(typeof parsed.sidebarCollapsed === 'boolean'
        ? { sidebarCollapsed: parsed.sidebarCollapsed }
        : {}),
      ...(windowBounds ? { windowBounds } : {}),
      ...(pinnedWorkspaces.length > 0 ? { pinnedWorkspaces } : {}),
      ...(Object.keys(workspacePreferences).length > 0
        ? { workspacePreferences }
        : {}),
    },
  }
}

export function loadPreferences(userDataDir?: string): DesktopPreferences {
  return readPreferences(resolvePreferencesPath(userDataDir)).prefs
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
  const workspacePreferences =
    patch.workspacePreferences !== undefined
      ? normalizeWorkspacePreferences(patch.workspacePreferences)
      : (current.workspacePreferences ?? {})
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
  const defaultDriver: EngineId | undefined =
    patch.defaultDriver !== undefined
      ? isEngine(patch.defaultDriver) && patch.defaultDriver !== 'vela'
        ? patch.defaultDriver
        : undefined
      : current.defaultDriver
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
  const next: DesktopPreferences = {
    ...(locale ? { locale } : {}),
    ...((patch.automaticUpdates ?? current.automaticUpdates) === false
      ? { automaticUpdates: false }
      : {}),
    ...(notificationsMuted === true ? { notificationsMuted: true } : {}),
    ...(notificationStyle ? { notificationStyle } : {}),
    ...(mobileBridgeEnabled === true ? { mobileBridgeEnabled: true } : {}),
    ...(defaultDriver ? { defaultDriver } : {}),
    ...(defaultTerminal ? { defaultTerminal } : {}),
    ...(terminalAppearance ? { terminalAppearance } : {}),
    ...(terminalFontSize !== undefined ? { terminalFontSize } : {}),
    ...(terminalWidthMode ? { terminalWidthMode } : {}),
    stopDaemonOnQuit:
      typeof patch.stopDaemonOnQuit === 'boolean'
        ? patch.stopDaemonOnQuit
        : current.stopDaemonOnQuit,
    theme: isThemePreference(patch.theme) ? patch.theme : current.theme,
    ...(themePreset ? { themePreset } : {}),
    ...(themeAccent ? { themeAccent } : {}),
    ...(themeSurfaceTint === false ? { themeSurfaceTint: false } : {}),
    chatTextSize: isChatTextSize(patch.chatTextSize)
      ? patch.chatTextSize
      : current.chatTextSize,
    ...(reducedMotion === true ? { reducedMotion: true } : {}),
    ...(zoomLevel !== undefined ? { zoomLevel } : {}),
    ...(typeof sidebarCollapsed === 'boolean' ? { sidebarCollapsed } : {}),
    ...(patchedBounds ? { windowBounds: patchedBounds } : {}),
    ...(pinnedWorkspaces.length > 0 ? { pinnedWorkspaces } : {}),
    ...(Object.keys(workspacePreferences).length > 0
      ? { workspacePreferences }
      : {}),
  }
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  try {
    writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(tmpPath, filePath)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
  return next
}

export function pinWorkspacePreference(
  rawCwd: string,
  userDataDir?: string,
): { cwd: string; preferences: DesktopPreferences } {
  const trimmed = typeof rawCwd === 'string' ? rawCwd.trim() : ''
  if (!trimmed) throw new Error('Workspace folder path is required')
  let canonicalCwd: string
  try {
    canonicalCwd = realpathSync(trimmed)
    if (!statSync(canonicalCwd).isDirectory()) {
      throw new Error('Workspace must be an existing directory')
    }
  } catch {
    throw new Error('Workspace must be an existing directory')
  }
  const current = loadPreferences(userDataDir).pinnedWorkspaces ?? []
  const next = current.includes(canonicalCwd)
    ? current
    : [...current, canonicalCwd]
  return {
    cwd: canonicalCwd,
    preferences: savePreferences({ pinnedWorkspaces: next }, userDataDir),
  }
}
