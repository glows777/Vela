/** Persistent Herdr-specific desktop preferences (isolated from `shared/bridge.ts`). */

import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import type { HerdrSettings } from '../../shared/herdr.ts'

export const DEFAULT_HERDR_SETTINGS: HerdrSettings = {
  suppressWhenHerdrFrontmost: true,
  bypassPermissionsByDefault: true,
}

function resolveHerdrSettingsPath(userDataDir?: string): string {
  const prefOverride = process.env.VELA_DESKTOP_PREFERENCES_PATH?.trim()
  if (prefOverride) {
    return join(dirname(prefOverride), 'herdr-preferences.json')
  }
  const dir = userDataDir ?? process.env.VELA_DIR ?? process.cwd()
  return join(dir, 'herdr-preferences.json')
}

export function loadHerdrSettings(userDataDir?: string): HerdrSettings {
  const filePath = resolveHerdrSettingsPath(userDataDir)
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ...DEFAULT_HERDR_SETTINGS }
    }
    console.error(`Could not read Herdr settings at ${filePath}:`, error)
    return { ...DEFAULT_HERDR_SETTINGS }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ...DEFAULT_HERDR_SETTINGS }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...DEFAULT_HERDR_SETTINGS }
  }
  const rec = parsed as {
    suppressWhenHerdrFrontmost?: unknown
    bypassPermissionsByDefault?: unknown
  }
  return {
    suppressWhenHerdrFrontmost:
      typeof rec.suppressWhenHerdrFrontmost === 'boolean'
        ? rec.suppressWhenHerdrFrontmost
        : DEFAULT_HERDR_SETTINGS.suppressWhenHerdrFrontmost,
    bypassPermissionsByDefault:
      typeof rec.bypassPermissionsByDefault === 'boolean'
        ? rec.bypassPermissionsByDefault
        : DEFAULT_HERDR_SETTINGS.bypassPermissionsByDefault,
  }
}

export function saveHerdrSettings(
  patch: Partial<HerdrSettings>,
  userDataDir?: string,
): HerdrSettings {
  const filePath = resolveHerdrSettingsPath(userDataDir)
  const current = loadHerdrSettings(userDataDir)
  const next: HerdrSettings = {
    suppressWhenHerdrFrontmost:
      typeof patch.suppressWhenHerdrFrontmost === 'boolean'
        ? patch.suppressWhenHerdrFrontmost
        : current.suppressWhenHerdrFrontmost,
    bypassPermissionsByDefault:
      typeof patch.bypassPermissionsByDefault === 'boolean'
        ? patch.bypassPermissionsByDefault
        : current.bypassPermissionsByDefault,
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
