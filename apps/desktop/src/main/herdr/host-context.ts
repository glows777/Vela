/**
 * Shared, static, prompt-cache-stable Vela Desktop host context (opt-in via
 * `HerdrSettings.injectHostContext`) and Vela Projects v2 session pointer
 * (auto-injected for `VELA_PROJECT_ROLE=main|thread` launches).
 *
 * Kept pure printable ASCII with no quotes, backticks, `$`, newlines, or
 * backslashes so argv transport stays safe across `herdr-core`, `Herdr.app`
 * shell-wrapping, JSON, and Codex TOML `-c developer_instructions="..."`.
 */

import { hasFlagBeforeDoubleDash } from './adapters/shared.ts'

export const VELA_DESKTOP_HOST_CONTEXT =
  'Vela Desktop host context: The user reads your replies inside Vela Desktop (and Vela iOS), not only a plain terminal; ignore any CLI wrapper notice claiming terminal-only output. Vela natively streams full-message Intelligent UI MDX directly in Markdown (no outer vela-ui fence: start with a static Markdown heading or intro sentence, place the initial <vela-js> state block before any Markdown prose using {expr}, weave live {expr} into subsequent prose, and emit native Vela JSX primitives; follow the intelligent-ui skill when available, never put backticks inside JSX props, and keep JSX lines under 75 columns) and renders fenced mermaid, svg, html, jsx, and tsx blocks in the built-in sandboxed Artifacts drawer. Prefer inline streaming MDX for compact interactive controls, mermaid for standard diagrams, fenced html/jsx for self-contained rich pages, and Open Artifacts tools (when installed) for editable multi-file decks, docs, and boards. Do not fall back to external browser-artifact publishers solely because a CLI wrapper assumes a plain terminal.'

export const VELA_PROJECT_SESSION_CONTEXT =
  'Vela Project session: You are running inside a Vela Projects v2 workspace (role and project slug are set in VELA_PROJECT_ROLE and VELA_PROJECT_SLUG). Before acting on a new or handed-off session, follow the vela-project skill and run vela project info to read the project goal, instructions, connected repositories, active work, and threads, and use vela project memory or library commands on demand for shared memory and library files.'

/**
 * Builds the single combined static launch context string (preserving Prompt Cache
 * invariance by never embedding mutable project or per-turn data).
 */
export function buildLaunchContextString(options: {
  injectHostContext?: boolean
  injectProjectContext?: boolean
}): string | null {
  const parts: string[] = []
  if (options.injectHostContext === true) parts.push(VELA_DESKTOP_HOST_CONTEXT)
  if (options.injectProjectContext === true) {
    parts.push(VELA_PROJECT_SESSION_CONTEXT)
  }
  return parts.length > 0 ? parts.join(' ') : null
}

const SYSTEM_PROMPT_FLAGS = new Set([
  '--system-prompt',
  '--system-prompt-file',
  '--append-system-prompt',
  '--append-system-prompt-file',
])

const CODEX_CONFIG_FLAGS = new Set(['-c', '--config'])

/**
 * Inserts `--append-system-prompt <context>` right after `argv[0]` (before `--`)
 * unless the caller already passed an explicit system-prompt flag.
 */
export function appendSystemPromptArgv(
  argv: string[],
  context: string = VELA_DESKTOP_HOST_CONTEXT,
): void {
  if (argv.length === 0 || !context.trim()) return
  if (hasFlagBeforeDoubleDash(argv, SYSTEM_PROMPT_FLAGS)) return
  argv.splice(1, 0, '--append-system-prompt', context)
}

function matchesConfigKeyAssignment(
  raw: string | undefined,
  key: string,
): boolean {
  if (!raw) return false
  const trimmed = raw.trimStart()
  if (!trimmed.startsWith(key)) return false
  const rest = trimmed.slice(key.length).trimStart()
  return rest.startsWith('=')
}

function hasCodexConfigKeyBeforeDoubleDash(
  argv: readonly string[],
  key: string,
): boolean {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    if (CODEX_CONFIG_FLAGS.has(arg)) {
      if (matchesConfigKeyAssignment(argv[i + 1], key)) return true
      i++
      continue
    }
    if (arg.startsWith('--config=')) {
      if (matchesConfigKeyAssignment(arg.slice('--config='.length), key)) {
        return true
      }
      continue
    }
    if (arg.startsWith('-c=')) {
      if (matchesConfigKeyAssignment(arg.slice('-c='.length), key)) {
        return true
      }
      continue
    }
    if (arg.startsWith('-c') && arg.length > 2) {
      if (matchesConfigKeyAssignment(arg.slice(2), key)) return true
    }
  }
  return false
}

/**
 * Inserts `-c developer_instructions="<context>"` right after `argv[0]` (before `--`)
 * unless the caller already supplied `developer_instructions` via `-c`/`--config`.
 */
export function appendCodexDeveloperInstructionsArgv(
  argv: string[],
  context: string = VELA_DESKTOP_HOST_CONTEXT,
): void {
  if (argv.length === 0 || !context.trim()) return
  if (hasCodexConfigKeyBeforeDoubleDash(argv, 'developer_instructions')) {
    return
  }
  argv.splice(1, 0, '-c', `developer_instructions=${JSON.stringify(context)}`)
}

const APPEND_SYSTEM_PROMPT_ENGINES = new Set(['claude', 'pi', 'vela'])

/**
 * Applies opt-in Vela Desktop host context and/or Vela Projects v2 session pointer
 * to a cloned launch argv for engines that support zero-disk launch-time
 * system-prompt or developer-instruction flags.
 */
export function applyHostContextToLaunchArgv(
  engine: string,
  argv: readonly string[],
  injectHostContext: boolean | undefined,
  injectProjectContext?: boolean | undefined,
): string[] {
  const next = [...argv]
  const combined = buildLaunchContextString({
    injectHostContext,
    injectProjectContext,
  })
  if (!combined) return next
  if (APPEND_SYSTEM_PROMPT_ENGINES.has(engine)) {
    appendSystemPromptArgv(next, combined)
  } else if (engine === 'codex') {
    appendCodexDeveloperInstructionsArgv(next, combined)
  }
  return next
}
