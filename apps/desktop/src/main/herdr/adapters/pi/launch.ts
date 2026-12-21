/**
 * Cycle-free launch argv and deterministic `--session-id` / `vela.session` preparation for `pi`.
 */

import {
  type EngineLaunchPrepInput,
  type EngineLaunchPrepResult,
  hasFlagBeforeDoubleDash,
} from '../shared.ts'

const PI_SESSION_FLAGS = new Set([
  '--session',
  '--session-id',
  '--resume',
  '-r',
  '--continue',
  '-c',
  '--fork',
  '--no-session',
])

export function buildPiLaunchArgv(firstMessage: string): string[] {
  const trimmed = firstMessage.trim()
  return trimmed ? ['pi', '--', trimmed] : ['pi']
}

export function preparePiLaunch(
  input: EngineLaunchPrepInput,
): EngineLaunchPrepResult {
  const argv = [...input.argv]
  const labels: Record<string, string> = { ...input.labels }
  if (!hasFlagBeforeDoubleDash(argv, PI_SESSION_FLAGS)) {
    const id = input.idGenerator()
    argv.splice(1, 0, '--session-id', id)
    if (!labels['vela.session']) {
      labels['vela.session'] = `pi:id:${id}`
    }
  }
  return { argv, labels }
}
