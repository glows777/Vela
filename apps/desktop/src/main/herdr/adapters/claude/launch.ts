/**
 * Cycle-free launch argv and deterministic `--session-id` / `vela.session` preparation for Claude Code.
 */

import {
  type EngineLaunchPrepInput,
  type EngineLaunchPrepResult,
  hasFlagBeforeDoubleDash,
} from '../shared.ts'
import { CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON } from './telemetry-hook.ts'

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
  if (
    input.telemetry !== false &&
    !hasFlagBeforeDoubleDash(argv, CLAUDE_SETTINGS_FLAGS)
  ) {
    argv.splice(1, 0, '--settings', CLAUDE_SESSION_TELEMETRY_SETTINGS_JSON)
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
