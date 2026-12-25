/** Persistent Herdr-specific desktop preferences (isolated from `shared/bridge.ts`). */

import { randomUUID } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  DEFAULT_HERDR_SETTINGS,
  type HerdrSettings,
} from '../../shared/herdr.ts'
import {
  DEFAULT_AUTO_SLEEP_MINUTES,
  MAX_AUTO_SLEEP_MINUTES,
} from '../../shared/herdr-ops.ts'

export { DEFAULT_HERDR_SETTINGS }

const MAX_MUTED_ENTRIES = 500
const MAX_MUTED_ENTRY_LEN = 512
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars in mute keys
const CONTROL_CHARS = /[\x00-\x1f\x7f]/

function sanitizeStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (out.length >= MAX_MUTED_ENTRIES) break
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (
      !trimmed ||
      trimmed.length > MAX_MUTED_ENTRY_LEN ||
      CONTROL_CHARS.test(trimmed) ||
      seen.has(trimmed)
    ) {
      continue
    }
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function sanitizeAutoSleepMinutes(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const rounded = Math.trunc(value)
  if (rounded < 0 || rounded > MAX_AUTO_SLEEP_MINUTES) return undefined
  return rounded
}

function sanitizeDefaultAgent(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.length > 128 || CONTROL_CHARS.test(trimmed)) return undefined
  return trimmed
}

function defaultSettings(): HerdrSettings {
  return {
    suppressWhenHerdrFrontmost:
      DEFAULT_HERDR_SETTINGS.suppressWhenHerdrFrontmost,
    bypassPermissionsByDefault:
      DEFAULT_HERDR_SETTINGS.bypassPermissionsByDefault,
    injectHostContext: DEFAULT_HERDR_SETTINGS.injectHostContext,
    notifyOnTurnComplete: DEFAULT_HERDR_SETTINGS.notifyOnTurnComplete,
    autoSleepMinutes:
      DEFAULT_HERDR_SETTINGS.autoSleepMinutes ?? DEFAULT_AUTO_SLEEP_MINUTES,
    autoRetryTransport: DEFAULT_HERDR_SETTINGS.autoRetryTransport ?? true,
    defaultAgent: DEFAULT_HERDR_SETTINGS.defaultAgent ?? null,
    mutedTerminals: [],
    mutedSpaces: [],
  }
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
      return defaultSettings()
    }
    console.error(`Could not read Herdr settings at ${filePath}:`, error)
    return defaultSettings()
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return defaultSettings()
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return defaultSettings()
  }
  const rec = parsed as {
    suppressWhenHerdrFrontmost?: unknown
    bypassPermissionsByDefault?: unknown
    injectHostContext?: unknown
    notifyOnTurnComplete?: unknown
    autoSleepMinutes?: unknown
    autoRetryTransport?: unknown
    defaultAgent?: unknown
    mutedTerminals?: unknown
    mutedSpaces?: unknown
  }
  const defaultAgent = sanitizeDefaultAgent(rec.defaultAgent)
  return {
    suppressWhenHerdrFrontmost:
      typeof rec.suppressWhenHerdrFrontmost === 'boolean'
        ? rec.suppressWhenHerdrFrontmost
        : DEFAULT_HERDR_SETTINGS.suppressWhenHerdrFrontmost,
    bypassPermissionsByDefault:
      typeof rec.bypassPermissionsByDefault === 'boolean'
        ? rec.bypassPermissionsByDefault
        : DEFAULT_HERDR_SETTINGS.bypassPermissionsByDefault,
    injectHostContext:
      typeof rec.injectHostContext === 'boolean'
        ? rec.injectHostContext
        : DEFAULT_HERDR_SETTINGS.injectHostContext,
    notifyOnTurnComplete:
      typeof rec.notifyOnTurnComplete === 'boolean'
        ? rec.notifyOnTurnComplete
        : DEFAULT_HERDR_SETTINGS.notifyOnTurnComplete,
    autoSleepMinutes:
      sanitizeAutoSleepMinutes(rec.autoSleepMinutes) ??
      DEFAULT_HERDR_SETTINGS.autoSleepMinutes ??
      DEFAULT_AUTO_SLEEP_MINUTES,
    autoRetryTransport:
      typeof rec.autoRetryTransport === 'boolean'
        ? rec.autoRetryTransport
        : (DEFAULT_HERDR_SETTINGS.autoRetryTransport ?? true),
    defaultAgent: defaultAgent ?? null,
    mutedTerminals: sanitizeStringList(rec.mutedTerminals) ?? [],
    mutedSpaces: sanitizeStringList(rec.mutedSpaces) ?? [],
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
    injectHostContext:
      typeof patch.injectHostContext === 'boolean'
        ? patch.injectHostContext
        : current.injectHostContext,
    notifyOnTurnComplete:
      typeof patch.notifyOnTurnComplete === 'boolean'
        ? patch.notifyOnTurnComplete
        : current.notifyOnTurnComplete,
    autoSleepMinutes:
      sanitizeAutoSleepMinutes(patch.autoSleepMinutes) ??
      current.autoSleepMinutes ??
      DEFAULT_AUTO_SLEEP_MINUTES,
    autoRetryTransport:
      typeof patch.autoRetryTransport === 'boolean'
        ? patch.autoRetryTransport
        : (current.autoRetryTransport ?? true),
    defaultAgent:
      patch.defaultAgent !== undefined
        ? (sanitizeDefaultAgent(patch.defaultAgent) ?? null)
        : (current.defaultAgent ?? null),
    mutedTerminals:
      sanitizeStringList(patch.mutedTerminals) ?? current.mutedTerminals,
    mutedSpaces: sanitizeStringList(patch.mutedSpaces) ?? current.mutedSpaces,
  }
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`
  try {
    writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(tmpPath, filePath)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
  return next
}
