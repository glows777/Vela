/**
 * Cycle-free launch argv preparation for Antigravity (`agy`).
 */

import {
  type EngineLaunchPrepInput,
  type EngineLaunchPrepResult,
  hasFlagBeforeDoubleDash,
} from '../shared.ts'

const AGY_PERMISSION_FLAGS = new Set([
  '--dangerously-skip-permissions',
  '--sandbox',
])

export function buildAgyLaunchArgv(firstMessage: string): string[] {
  const trimmed = firstMessage.trim()
  return trimmed ? ['agy', `--prompt-interactive=${trimmed}`] : ['agy']
}

export function buildAgyResumeArgv(ref: { sessionId: string }): string[] {
  return ['agy', '--resume', ref.sessionId]
}

export function prepareAgyLaunch(
  input: EngineLaunchPrepInput,
): EngineLaunchPrepResult {
  const argv = [...input.argv]
  const labels: Record<string, string> = { ...input.labels }
  if (
    input.bypassPermissions &&
    !hasFlagBeforeDoubleDash(argv, AGY_PERMISSION_FLAGS)
  ) {
    argv.splice(1, 0, '--dangerously-skip-permissions')
  }
  if (input.permissionMode && !labels['vela.permission_mode']) {
    labels['vela.permission_mode'] = input.permissionMode
  }
  return { argv, labels }
}
