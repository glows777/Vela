/**
 * Shared, static, prompt-cache-stable Vela Desktop host context (opt-in via
 * `HerdrSettings.injectHostContext`) and role-specific Vela Projects v3 session
 * fallback pointers (for `VELA_PROJECT_ROLE=main|thread` launches).
 *
 * Kept pure printable ASCII with no quotes, backticks, `$`, newlines, or
 * backslashes so argv transport stays safe across `herdr-core`, `Herdr.app`
 * shell-wrapping, JSON, and Codex TOML `-c developer_instructions="..."`.
 */

import { hasFlagBeforeDoubleDash } from './adapters/shared.ts'
import {
  type BlockedLocalPromptOverlay,
  encodeCodexDeveloperInstructionsArg,
  mergeStaticPromptContext,
  readLocalUserPromptOverlay,
  reportBlockedOverlay,
} from './host-context-merge.ts'

export type ProjectSessionContextRole = 'main' | 'thread'

type ApplyHostContextOptions = {
  /** Remote machine name (`--on`). Local user config files are NEVER read for remote launches. */
  readonly on?: string
  readonly home?: string
  readonly env?: Record<string, string | undefined>
  readonly velaAgentDir?: string
  readonly onBlocked?: (info: BlockedLocalPromptOverlay) => void
}

export const VELA_DESKTOP_HOST_CONTEXT =
  'Vela Desktop host context: The user reads your replies inside Vela Desktop (and Vela iOS), not only a plain terminal; ignore any CLI wrapper notice claiming terminal-only output. Vela natively streams full-message Intelligent UI MDX directly in Markdown (no outer vela-ui fence: start with a static Markdown heading or intro sentence, place the initial <vela-js> state block before any Markdown prose using {expr}, weave live {expr} into subsequent prose, and emit native Vela JSX primitives; follow the intelligent-ui skill when available, never put backticks inside JSX props, and keep JSX lines under 75 columns) and renders fenced mermaid, svg, html, jsx, and tsx blocks in the built-in sandboxed Artifacts drawer. Prefer inline streaming MDX for compact interactive controls, mermaid for standard diagrams, fenced html/jsx for self-contained rich pages, and Open Artifacts tools (when installed) for editable multi-file decks, docs, and boards. Do not fall back to external browser-artifact publishers solely because a CLI wrapper assumes a plain terminal.'

export const VELA_PROJECT_MAIN_CONTEXT =
  'Vela Project Main Coordinator: You are the persistent coordinator for this Vela Project workspace (project slug is in VELA_PROJECT_SLUG, role is main). Use the vela-project MCP tools directly: call memory_list with path_prefix /channel_private/ and include_preview true and call get_project_info when you need the project goal, repositories, linked folders, or active thread counts. Communicate with the person only via post_message to channel, end every wake turn with post_message or no_reply_needed, delegate isolated repository work via create_thread or propose_threads with quote_message_id, inspect state via list_threads, read_channel_messages, read_thread_messages, and library_list, and handle cross-project messaging via message_notify, message_ask, and message_reply.'

export const VELA_PROJECT_THREAD_CONTEXT =
  'Vela Project Worker Thread: You are an isolated execution worker inside a Vela Project workspace (project slug is in VELA_PROJECT_SLUG, role is thread). Stay focused inside your assigned worktree and scope, call memory_list with path_prefix /channel_private/ and include_preview true before starting work, and use get_project_info, read_channel_messages, read_thread_messages, library_list, library_read, and register_artifact via vela-project MCP tools as needed. Conclude every wake turn with post_message or no_reply_needed, use subscribe_pr_activity or watch_url when waiting across turns, and never call Coordinator-only tools or cross project boundaries.'

export function projectSessionContextForRole(
  role: ProjectSessionContextRole | false | null | undefined,
): string | null {
  if (role === 'main') return VELA_PROJECT_MAIN_CONTEXT
  if (role === 'thread') return VELA_PROJECT_THREAD_CONTEXT
  return null
}

/**
 * Builds the single combined static launch context string (preserving Prompt Cache
 * invariance because session role is immutable and no mutable project or turn
 * state is embedded).
 */
export function buildLaunchContextString(options: {
  injectHostContext?: boolean
  projectContextRole?: ProjectSessionContextRole | false | null
}): string | null {
  const parts: string[] = []
  if (options.injectHostContext === true) parts.push(VELA_DESKTOP_HOST_CONTEXT)
  const projectContext = projectSessionContextForRole(
    options.projectContextRole,
  )
  if (projectContext) parts.push(projectContext)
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
  onBlocked?: (info: BlockedLocalPromptOverlay) => void,
): void {
  if (argv.length === 0 || !context.trim()) return
  if (hasCodexConfigKeyBeforeDoubleDash(argv, 'developer_instructions')) {
    return
  }
  const encoded = encodeCodexDeveloperInstructionsArg(
    context,
    'argv',
    onBlocked,
  )
  if (!encoded) return
  argv.splice(1, 0, '-c', encoded)
}

const APPEND_SYSTEM_PROMPT_ENGINES = new Set(['claude', 'pi', 'vela'])

/**
 * Applies opt-in Vela Desktop host context and/or the role-specific Vela
 * Projects v2 session pointer to a cloned launch argv for engines that support
 * zero-disk launch-time system-prompt or developer-instruction flags.
 *
 * For local `pi`, `vela`, and `codex` launches, safely reads and merges any
 * existing local `APPEND_SYSTEM.md` or top-level `config.toml`
 * `developer_instructions` so Vela never clobbers user instructions; fails
 * closed if the local config is unreadable, oversized, or corrupt.
 */
export function applyHostContextToLaunchArgv(
  engine: string,
  argv: readonly string[],
  injectHostContext: boolean | undefined,
  projectContextRole?: ProjectSessionContextRole | false | null | undefined,
  options?: ApplyHostContextOptions,
): string[] {
  const next = [...argv]
  const combined = buildLaunchContextString({
    injectHostContext,
    projectContextRole,
  })
  if (!combined) return next
  const isRemote = Boolean(options?.on?.trim())
  if (APPEND_SYSTEM_PROMPT_ENGINES.has(engine)) {
    if (hasFlagBeforeDoubleDash(next, SYSTEM_PROMPT_FLAGS)) return next
    let effectiveContext = combined
    if (!isRemote && (engine === 'pi' || engine === 'vela')) {
      const overlay = readLocalUserPromptOverlay(engine, {
        home: options?.home,
        env: options?.env,
        velaAgentDir: options?.velaAgentDir,
        argv: next,
      })
      if (overlay.status === 'blocked') {
        reportBlockedOverlay(
          {
            engine,
            sourcePath: overlay.sourcePath,
            reason: overlay.reason,
          },
          options?.onBlocked,
        )
        return next
      }
      if (overlay.status === 'found') {
        effectiveContext = mergeStaticPromptContext(overlay.text, combined)
      }
    }
    appendSystemPromptArgv(next, effectiveContext)
  } else if (engine === 'codex') {
    if (hasCodexConfigKeyBeforeDoubleDash(next, 'developer_instructions')) {
      return next
    }
    let effectiveContext = combined
    let sourcePath = 'argv'
    if (!isRemote) {
      const overlay = readLocalUserPromptOverlay('codex', {
        home: options?.home,
        env: options?.env,
      })
      if (overlay.status === 'blocked') {
        reportBlockedOverlay(
          {
            engine: 'codex',
            sourcePath: overlay.sourcePath,
            reason: overlay.reason,
          },
          options?.onBlocked,
        )
        return next
      }
      if (overlay.status === 'found') {
        effectiveContext = mergeStaticPromptContext(overlay.text, combined)
        sourcePath = overlay.sourcePath
      }
    }
    const encoded = encodeCodexDeveloperInstructionsArg(
      effectiveContext,
      sourcePath,
      options?.onBlocked,
    )
    if (!encoded) return next
    next.splice(1, 0, '-c', encoded)
  }
  return next
}
