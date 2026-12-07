import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  type DesktopPreferences,
  THEME_PREFERENCES,
  type ThemePreference,
  type WindowBounds,
} from '../shared/bridge.ts'
import { isValidWindowBounds } from './window-bounds.ts'

export type { DesktopPreferences }

const DEFAULT_PREFERENCES: DesktopPreferences = {
  stopDaemonOnQuit: false,
  theme: 'system',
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

export function loadPreferences(userDataDir?: string): DesktopPreferences {
  const filePath = resolvePreferencesPath(userDataDir)
  if (!existsSync(filePath)) return { ...DEFAULT_PREFERENCES }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
      stopDaemonOnQuit?: unknown
      theme?: unknown
      windowBounds?: unknown
    }
    const windowBounds = normalizeBounds(parsed?.windowBounds)
    return {
      stopDaemonOnQuit: parsed?.stopDaemonOnQuit === true,
      theme: isThemePreference(parsed?.theme)
        ? parsed.theme
        : DEFAULT_PREFERENCES.theme,
      ...(windowBounds ? { windowBounds } : {}),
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
  const next: DesktopPreferences = {
    stopDaemonOnQuit:
      typeof patch.stopDaemonOnQuit === 'boolean'
        ? patch.stopDaemonOnQuit
        : current.stopDaemonOnQuit,
    theme: isThemePreference(patch.theme) ? patch.theme : current.theme,
    ...(patchedBounds ? { windowBounds: patchedBounds } : {}),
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
