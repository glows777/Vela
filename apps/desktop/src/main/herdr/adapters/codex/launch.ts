/**
 * Cycle-free launch argv preparation for OpenAI Codex CLI (`codex`).
 */

import {
  type EngineLaunchPrepInput,
  type EngineLaunchPrepResult,
  hasFlagBeforeDoubleDash,
} from '../shared.ts'

const CODEX_NO_DAEMON_FLAGS = new Set(['--no-daemon'])
const CODEX_PERMISSION_FLAGS = new Set([
  '--dangerously-bypass-approvals-and-sandbox',
  '--yolo',
  '-a',
  '--ask-for-approval',
  '-s',
  '--sandbox',
  '--full-auto',
  '--approve-for-me',
])

export function buildCodexLaunchArgv(firstMessage: string): string[] {
  const trimmed = firstMessage.trim()
  return trimmed ? ['codex', '--', trimmed] : ['codex']
}

export function buildCodexResumeArgv(ref: { sessionId: string }): string[] {
  return ['codex', 'resume', ref.sessionId]
}

export function prepareCodexLaunch(
  input: EngineLaunchPrepInput,
): EngineLaunchPrepResult {
  const argv = [...input.argv]
  const labels: Record<string, string> = { ...input.labels }
  if (
    input.bypassPermissions &&
    !hasFlagBeforeDoubleDash(argv, CODEX_PERMISSION_FLAGS)
  ) {
    argv.splice(1, 0, '--dangerously-bypass-approvals-and-sandbox')
  }
  if (!hasFlagBeforeDoubleDash(argv, CODEX_NO_DAEMON_FLAGS)) {
    argv.splice(1, 0, '--no-daemon')
  }
  if (input.permissionMode && !labels['vela.permission_mode']) {
    labels['vela.permission_mode'] = input.permissionMode
  }
  return { argv, labels }
}
