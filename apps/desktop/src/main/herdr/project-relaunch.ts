/**
 * Electron-free compatibility contract re-exporting the terminal-replacement
 * request shape from `terminal-lifecycle` for external callers (including
 * `rewind.ts`) plus CLI permission-flag sanitization helpers.
 */

import type {
  ManagedTerminalLifecycleReplacer,
  ManagedTerminalReplaceRequest,
} from './terminal-lifecycle/types.ts'

export type HerdrProjectTerminalReplacementInput = ManagedTerminalReplaceRequest

export type HerdrProjectTerminalReplacer = ManagedTerminalLifecycleReplacer

const BOOLEAN_PERMISSION_FLAGS = new Set([
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--dangerously-bypass-approvals-and-sandbox',
  '--yolo',
  '--full-auto',
  '--approve-for-me',
  '--approve',
  '-a',
  '--no-approve',
  '-na',
])

const VALUE_PERMISSION_FLAGS = new Set([
  '--permission-mode',
  '--ask-for-approval',
  '--sandbox',
  '-s',
  '--mode',
])

/**
 * Strips CLI permission-tier override flags from allowlisted `argv` tokens so
 * an explicit `Ask <-> Bypass` switch or `vela.permission_mode=ask` override
 * never replays stale `--dangerously-skip-permissions` / `--yolo` flags.
 */
export function stripPermissionOverrideFlags(
  flags: readonly string[],
): string[] {
  const out: string[] = []
  for (let i = 0; i < flags.length; i++) {
    const token = flags[i]!
    const eqIdx = token.indexOf('=')
    const name = eqIdx >= 0 ? token.slice(0, eqIdx) : token
    if (name === '-a' && eqIdx < 0 && i + 1 < flags.length) {
      const next = flags[i + 1]!
      if (!next.startsWith('-')) {
        i++
        continue
      }
    }
    if (BOOLEAN_PERMISSION_FLAGS.has(name)) {
      continue
    }
    if (VALUE_PERMISSION_FLAGS.has(name)) {
      if (eqIdx < 0 && i + 1 < flags.length && !flags[i + 1]!.startsWith('-')) {
        i++
      }
      continue
    }
    out.push(token)
  }
  return out
}
