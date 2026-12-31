/**
 * Cycle-free `pi` telemetry extension mount detection and launch injection.
 */

import type { EngineLaunchPrepInput } from '../shared.ts'
import { ensurePiTelemetryExtensionFile } from './telemetry-extension.ts'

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
    const val =
      arg === '-e' || arg === '--extension'
        ? argv[i + 1]
        : arg.startsWith('--extension=')
          ? arg.slice('--extension='.length)
          : arg.startsWith('-e=')
            ? arg.slice('-e='.length)
            : undefined
    if (isTelemetryExtArg(val, extPath)) return true
  }
  return false
}

/** Returns true when `argv` already mounts `vela-pi-telemetry.mjs` via `-e` / `--extension`. */
export function hasPiTelemetryExtensionArg(argv: readonly string[]): boolean {
  return hasPiExtensionPath(argv, '')
}

export function applyPiTelemetryLaunch(
  argv: string[],
  input: EngineLaunchPrepInput,
): void {
  const isRemote = Boolean(input.on?.trim())
  // On remote `--on` machines, only attach `-e` if a verified remote extension path is provided;
  // otherwise fail safe to `--session-id` + JSONL/fallback without assuming local paths exist remotely.
  const extPath = isRemote
    ? input.piTelemetryExtensionPath?.trim() || null
    : input.piTelemetryExtensionPath?.trim() ||
      ensurePiTelemetryExtensionFile({ home: input.home, env: input.env })
  if (extPath && !hasPiExtensionPath(argv, extPath)) {
    argv.splice(1, 0, '-e', extPath)
  }
}
