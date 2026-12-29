/**
 * Cycle-free launch argv and deterministic `--session-id` / `vela.session` preparation for Claude Code.
 */

import {
  type EngineLaunchPrepInput,
  type EngineLaunchPrepResult,
  hasFlagBeforeDoubleDash,
} from '../shared.ts'
import {
  CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON,
  CLAUDE_TELEMETRY_SETTINGS,
} from './telemetry-hook.ts'

const CLAUDE_SESSION_FLAGS = new Set([
  '--session-id',
  '--resume',
  '-r',
  '--continue',
  '-c',
])
const CLAUDE_PERMISSION_FLAGS = new Set([
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--permission-mode',
])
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
      const existing = baseHooks[eventName] ?? []
      baseHooks[eventName] = dedupeHookEntries([...existing, ...rawEntries])
    }
  }
  const merged: ClaudeSettingsObject = {
    ...extraSettings,
    hooks: baseHooks,
  }
  return JSON.stringify(merged)
}

function mergeInlineClaudeSettingsFlag(argv: string[]): boolean {
  const limit = argv.indexOf('--', 1)
  const end = limit >= 0 ? limit : argv.length
  for (let i = 1; i < end; i++) {
    const tok = argv[i]!
    let raw: string | null = null
    let inline = false
    if (tok === '--settings' && i + 1 < end) {
      raw = argv[i + 1]!
    } else if (tok.startsWith('--settings=')) {
      raw = tok.slice('--settings='.length)
      inline = true
    }
    if (raw === null) continue
    const trimmed = raw.trim()
    // File paths (e.g. pre-merged `<sessionDir>/claude-settings.json`) stay untouched.
    if (!trimmed.startsWith('{')) return true
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (!isPlainRecord(parsed)) return true
      const mergedJson = mergeClaudeSettingsWithTelemetry(
        parsed as ClaudeSettingsObject,
      )
      if (inline) argv[i] = `--settings=${mergedJson}`
      else argv[i + 1] = mergedJson
    } catch {
      // Leave unparseable caller value intact rather than adding a duplicate --settings.
    }
    return true
  }
  return false
}

export function buildClaudeLaunchArgv(firstMessage: string): string[] {
  const trimmed = firstMessage.trim()
  return trimmed ? ['claude', '--', trimmed] : ['claude']
}

export function buildClaudeResumeArgv(ref: { sessionId: string }): string[] {
  return ['claude', '--resume', ref.sessionId]
}

export function prepareClaudeLaunch(
  input: EngineLaunchPrepInput,
): EngineLaunchPrepResult {
  const argv = [...input.argv]
  const labels: Record<string, string> = { ...input.labels }
  if (input.telemetry !== false) {
    if (hasFlagBeforeDoubleDash(argv, CLAUDE_SETTINGS_FLAGS)) {
      mergeInlineClaudeSettingsFlag(argv)
    } else {
      argv.splice(1, 0, '--settings', CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON)
    }
  }
  if (
    input.bypassPermissions &&
    !hasFlagBeforeDoubleDash(argv, CLAUDE_PERMISSION_FLAGS)
  ) {
    argv.splice(1, 0, '--dangerously-skip-permissions')
  }
  if (!hasFlagBeforeDoubleDash(argv, CLAUDE_SESSION_FLAGS)) {
    const id = input.idGenerator()
    argv.splice(1, 0, '--session-id', id)
    if (!labels['vela.session']) {
      labels['vela.session'] = `claude:id:${id}`
    }
  }
  if (input.permissionMode && !labels['vela.permission_mode']) {
    labels['vela.permission_mode'] = input.permissionMode
  }
  return { argv, labels }
}
