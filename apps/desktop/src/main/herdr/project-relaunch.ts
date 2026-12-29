/**
 * Electron-free hook contract allowing `ProjectRuntime` to intercept Herdr
 * terminal-replacement launches (`rewind`, bare-shell `disconnected` relaunch,
 * `finished` session resume, and `permission` tier restart-resume) so replaced
 * Project Main and Worker terminals preserve scoped `VELA_PROJECT_TOKEN` +
 * `VELA_PROJECT_*` env, `--add-dir` mounts, managed directory trust, project
 * labels, and `project.json` / `threads.json` bindings (#1325).
 */

import type { HerdrRunInput, HerdrTerminal } from '../../shared/herdr.ts'
import type { ResumableEngineId } from '../../shared/herdr-resume.ts'
import type { ManagedTrustPolicy } from './worktree-trust.ts'

export type HerdrProjectTerminalReplacementInput = {
  readonly sourceTerminal: HerdrTerminal
  readonly engine: ResumableEngineId
  /** Session ID to resume/fork, or `null` when launching a fresh turn-0 replacement. */
  readonly sessionId: string | null
  /** Validated `pi` session JSONL path when `engine === 'pi'`. */
  readonly piPath?: string
  /** Base run specification prepared by the Herdr service. */
  readonly baseRunInput: HerdrRunInput
  /**
   * Optional pre-spawn hook executed inside `ProjectRuntime`'s serialized queue
   * AFTER archive/read-only validation succeeds and immediately BEFORE minting
   * and spawning (e.g. stopping a live process before resuming its session lock).
   */
  readonly beforeSpawn?: () => Promise<void>
  /** Caller-provided spawn delegate preserving PTY headroom reclamation. */
  readonly spawn: (
    input: HerdrRunInput,
    extra?: { managedTrustPolicy?: ManagedTrustPolicy },
  ) => Promise<HerdrTerminal>
}

export type HerdrProjectTerminalReplacer = (
  input: HerdrProjectTerminalReplacementInput,
) => Promise<HerdrTerminal | null>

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
