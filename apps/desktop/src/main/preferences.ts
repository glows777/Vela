import {
  existsSync,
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
  type DesktopPreferences,
  isChatTextSize,
  THEME_PREFERENCES,
  type ThemePreference,
  type WindowBounds,
  type WorkspacePreference,
} from '../shared/bridge.ts'
import { type EngineId, isEngine } from '../shared/engine.ts'
import { isValidWindowBounds } from './window-bounds.ts'

export type { DesktopPreferences }

const DEFAULT_PREFERENCES: DesktopPreferences = {
  stopDaemonOnQuit: false,
  theme: 'system',
  chatTextSize: 'default',
}

function isThemePreference(value: unknown): value is ThemePreference {
  return (
    typeof value === 'string' &&
    (THEME_PREFERENCES as readonly string[]).includes(value)
  )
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

export function normalizeWorkspacePathKey(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  let normalized = trimmed
  try {
    if (existsSync(trimmed) && statSync(trimmed).isDirectory()) {
      normalized = realpathSync(trimmed)
    }
  } catch {
    normalized = trimmed
  }
  if (normalized === '/') return '/'
  return normalized.replace(/[/\\]+$/, '') || normalized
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

export function loadPreferences(userDataDir?: string): DesktopPreferences {
  const filePath = resolvePreferencesPath(userDataDir)
  if (!existsSync(filePath)) return { ...DEFAULT_PREFERENCES }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
      automaticUpdates?: unknown
      notificationsMuted?: unknown
      defaultDriver?: unknown
      stopDaemonOnQuit?: unknown
      theme?: unknown
      chatTextSize?: unknown
      sidebarCollapsed?: unknown
      windowBounds?: unknown
      pinnedWorkspaces?: unknown
      workspacePreferences?: unknown
    }
    const windowBounds = normalizeBounds(parsed?.windowBounds)
    const pinnedWorkspaces = normalizePinnedWorkspaces(parsed?.pinnedWorkspaces)
    const workspacePreferences = normalizeWorkspacePreferences(
      parsed?.workspacePreferences,
    )
    const defaultDriver: EngineId | undefined =
      isEngine(parsed?.defaultDriver) && parsed.defaultDriver !== 'vela'
        ? parsed.defaultDriver
        : undefined
    return {
      ...(parsed?.automaticUpdates === false
        ? { automaticUpdates: false }
        : {}),
      ...(parsed?.notificationsMuted === true
        ? { notificationsMuted: true }
        : {}),
      ...(defaultDriver ? { defaultDriver } : {}),
      stopDaemonOnQuit: parsed?.stopDaemonOnQuit === true,
      theme: isThemePreference(parsed?.theme)
        ? parsed.theme
        : DEFAULT_PREFERENCES.theme,
      chatTextSize: isChatTextSize(parsed?.chatTextSize)
        ? parsed.chatTextSize
        : DEFAULT_PREFERENCES.chatTextSize,
      ...(typeof parsed?.sidebarCollapsed === 'boolean'
        ? { sidebarCollapsed: parsed.sidebarCollapsed }
        : {}),
      ...(windowBounds ? { windowBounds } : {}),
      ...(pinnedWorkspaces.length > 0 ? { pinnedWorkspaces } : {}),
      ...(Object.keys(workspacePreferences).length > 0
        ? { workspacePreferences }
        : {}),
    }
  } catch {
    return { ...DEFAULT_PREFERENCES }
  }
}

export function savePreferences(
  patch: Partial<DesktopPreferences>,
  userDataDir?: string,
): DesktopPreferences {
  const current = loadPreferences(userDataDir)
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
  const defaultDriver: EngineId | undefined =
    patch.defaultDriver !== undefined
      ? isEngine(patch.defaultDriver) && patch.defaultDriver !== 'vela'
        ? patch.defaultDriver
        : undefined
      : current.defaultDriver
  const next: DesktopPreferences = {
    ...((patch.automaticUpdates ?? current.automaticUpdates) === false
      ? { automaticUpdates: false }
      : {}),
    ...(notificationsMuted === true ? { notificationsMuted: true } : {}),
    ...(defaultDriver ? { defaultDriver } : {}),
    stopDaemonOnQuit:
      typeof patch.stopDaemonOnQuit === 'boolean'
        ? patch.stopDaemonOnQuit
        : current.stopDaemonOnQuit,
    theme: isThemePreference(patch.theme) ? patch.theme : current.theme,
    chatTextSize: isChatTextSize(patch.chatTextSize)
      ? patch.chatTextSize
      : current.chatTextSize,
    ...(typeof sidebarCollapsed === 'boolean' ? { sidebarCollapsed } : {}),
    ...(patchedBounds ? { windowBounds: patchedBounds } : {}),
    ...(pinnedWorkspaces.length > 0 ? { pinnedWorkspaces } : {}),
    ...(Object.keys(workspacePreferences).length > 0
      ? { workspacePreferences }
      : {}),
  }
  const filePath = resolvePreferencesPath(userDataDir)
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
