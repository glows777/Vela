/**
 * Cycle-free launch argv and deterministic `--session-id` / `vela.session` preparation for `pi`.
 */

import {
  type EngineLaunchPrepInput,
  type EngineLaunchPrepResult,
  hasFlagBeforeDoubleDash,
} from '../shared.ts'
import { ensurePiTelemetryExtensionFile } from './telemetry-extension.ts'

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

function isTelemetryExtArg(
  value: string | undefined,
  extPath: string,
): boolean {
  if (!value) return false
  return (
    value === extPath ||
    value.endsWith('/vela-pi-telemetry.mjs') ||
    value.endsWith('\\vela-pi-telemetry.mjs')
  )
}

function hasPiExtensionPath(argv: readonly string[], extPath: string): boolean {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    if (
      (arg === '-e' || arg === '--extension') &&
      isTelemetryExtArg(argv[i + 1], extPath)
    ) {
      return true
    }
    if (
      arg.startsWith('--extension=') &&
      isTelemetryExtArg(arg.slice('--extension='.length), extPath)
    ) {
      return true
    }
    if (
      arg.startsWith('-e=') &&
      isTelemetryExtArg(arg.slice('-e='.length), extPath)
    ) {
      return true
    }
  }
  return false
}

/** Returns true when `argv` already mounts `vela-pi-telemetry.mjs` via `-e` / `--extension`. */
export function hasPiTelemetryExtensionArg(argv: readonly string[]): boolean {
  return hasPiExtensionPath(argv, '')
}

export function buildPiLaunchArgv(firstMessage: string): string[] {
  const trimmed = firstMessage.trim()
  return trimmed ? ['pi', '--', trimmed] : ['pi']
}

export function buildPiResumeArgv(ref: {
  sessionId: string
  path?: string
}): string[] {
  const target = ref.path?.trim() || ref.sessionId
  return ['pi', '--session', target]
}

export function preparePiLaunch(
  input: EngineLaunchPrepInput,
): EngineLaunchPrepResult {
  const argv = [...input.argv]
  const labels: Record<string, string> = { ...input.labels }
  if (input.telemetry !== false) {
    const isRemote = Boolean(input.on?.trim())
    // On remote `--on` machines, only attach `-e` if a verified remote extension path is provided;
    // otherwise fail safe to `--session-id` + JSONL/fallback without assuming local paths exist remotely.
    const extPath = isRemote
      ? input.piTelemetryExtensionPath?.trim() || null
      : input.piTelemetryExtensionPath?.trim() ||
        ensurePiTelemetryExtensionFile({
          home: input.home,
          env: input.env,
        })
    if (extPath && !hasPiExtensionPath(argv, extPath)) {
      argv.splice(1, 0, '-e', extPath)
    }
  }
  if (!hasFlagBeforeDoubleDash(argv, PI_SESSION_FLAGS)) {
    const id = input.idGenerator()
    argv.splice(1, 0, '--session-id', id)
    if (!labels['vela.session']) {
      labels['vela.session'] = `pi:id:${id}`
    }
  }
  if (input.permissionMode && !labels['vela.permission_mode']) {
    labels['vela.permission_mode'] = input.permissionMode
  }
  return { argv, labels }
}
