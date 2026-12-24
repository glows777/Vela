/**
 * Cycle-free launch argv and `--session` / `vela.session` preparation for `vela`.
 */

import {
  type EngineLaunchPrepInput,
  type EngineLaunchPrepResult,
  hasFlagBeforeDoubleDash,
} from '../shared.ts'

const VELA_SESSION_FLAGS = new Set([
  '--session',
  '--resume',
  '-r',
  '--continue',
  '-c',
  '--fork',
  '--no-session',
])

export function buildVelaLaunchArgv(firstMessage: string): string[] {
  const trimmed = firstMessage.trim()
  if (!trimmed) return ['vela']
  return trimmed.startsWith('-') && trimmed.length > 1
    ? ['vela', '--', trimmed]
    : ['vela', trimmed]
}

export function buildVelaResumeArgv(ref: { sessionId: string }): string[] {
  return ['vela', '--session', ref.sessionId]
}

export function prepareVelaLaunch(
  input: EngineLaunchPrepInput,
): EngineLaunchPrepResult {
  const argv = [...input.argv]
  const labels: Record<string, string> = { ...input.labels }
  if (!hasFlagBeforeDoubleDash(argv, VELA_SESSION_FLAGS)) {
    const id = input.idGenerator()
    argv.splice(1, 0, '--session', id)
    if (!labels['vela.session']) {
      labels['vela.session'] = `vela:id:${id}`
    }
  }
  return { argv, labels }
}
