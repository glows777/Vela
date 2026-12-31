/**
 * Cycle-free Claude Code `--settings` telemetry hook merging helper.
 */

import { hasFlagBeforeDoubleDash } from '../shared.ts'
import {
  CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON,
  CLAUDE_TELEMETRY_SETTINGS,
} from './telemetry-hook.ts'

const CLAUDE_SETTINGS_FLAGS = new Set(['--settings'])

type ClaudeSettingsObject = Record<string, unknown> & {
  hooks?: Record<string, unknown[]>
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function dedupeHookEntries(entries: readonly unknown[]): unknown[] {
  const seen = new Set<string>()
  const out: unknown[] = []
  for (const entry of entries) {
    const key = JSON.stringify(entry)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  return out
}

/**
 * Merges `CLAUDE_TELEMETRY_SETTINGS` hooks with additional Claude settings
 * (such as Vela Projects v3 `PostToolUse` + `Stop` hooks) into ONE single
 * `--settings` JSON payload because Claude overwrites earlier `--settings`
 * flags instead of merging them.
 */
export function mergeClaudeSettingsWithTelemetry(
  extraSettings: ClaudeSettingsObject,
  options?: { replaceStopHook?: boolean },
): string {
  const baseHooks: Record<string, unknown[]> = {}
  for (const [eventName, entries] of Object.entries(
    CLAUDE_TELEMETRY_SETTINGS.hooks,
  )) {
    if (options?.replaceStopHook && eventName === 'Stop') continue
    baseHooks[eventName] = [...entries]
  }
  if (isPlainRecord(extraSettings.hooks)) {
    for (const [eventName, rawEntries] of Object.entries(extraSettings.hooks)) {
      if (!Array.isArray(rawEntries)) continue
      baseHooks[eventName] = dedupeHookEntries([
        ...(baseHooks[eventName] ?? []),
        ...rawEntries,
      ])
    }
  }
  return JSON.stringify({ ...extraSettings, hooks: baseHooks })
}

export function applyClaudeTelemetryLaunch(argv: string[]): void {
  if (!hasFlagBeforeDoubleDash(argv, CLAUDE_SETTINGS_FLAGS)) {
    argv.splice(1, 0, '--settings', CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON)
    return
  }
  const limit = argv.indexOf('--', 1)
  const end = limit >= 0 ? limit : argv.length
  for (let i = 1; i < end; i++) {
    const tok = argv[i]!
    const inline = tok.startsWith('--settings=')
    const raw =
      tok === '--settings' && i + 1 < end
        ? argv[i + 1]!
        : inline
          ? tok.slice('--settings='.length)
          : null
    if (raw === null) continue
    const trimmed = raw.trim()
    // File paths (e.g. pre-merged `<sessionDir>/claude-settings.json`) stay untouched.
    if (!trimmed.startsWith('{')) return
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (!isPlainRecord(parsed)) return
      const mergedJson = mergeClaudeSettingsWithTelemetry(
        parsed as ClaudeSettingsObject,
      )
      if (inline) argv[i] = `--settings=${mergedJson}`
      else argv[i + 1] = mergedJson
    } catch {
      // Leave unparseable caller value intact rather than adding a duplicate --settings.
    }
    return
  }
}
