/**
 * Pure helper predicates and bare-shell abandonment logic for
 * `BlockedWakeRecoveryManager`.
 *
 * Detects when a coding agent that previously triggered a startup confirmation
 * dialog (e.g., Codex `"Trust this folder?"`) has exited or been `SIGKILL`'d
 * inside a `live` terminal pane—leaving the pane at an interactive host shell
 * (such as `hc --keep` shell fallback or an adopted login shell)—without false-
 * positiving while the agent is still starting, running a child shell command,
 * showing its dialog, or transitioning across transient blank/redraw frames.
 */

import type { HerdrTerminal } from '../../shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
} from '../../shared/projects.ts'
import {
  isBareShellScreen,
  isShellForegroundTerminal,
} from '../herdr/pane-disconnected.ts'
import {
  type BlockingDialogKind,
  type DeliveryGateDecision,
  HerdrAgentStartupBlockedError,
  normalizeBlockingDialogKind,
  normalizeScreenEngine,
  resolveTerminalScreenEngine,
  type ScreenEngine,
} from '../herdr/screen-state/index.ts'
import { isRestingTerminal } from '../herdr/shell-rest.ts'
import type {
  ProjectWakeTarget,
  QueuedWakeItem,
} from './wake-scheduler-helpers.ts'

export type RecordedStartupBlockedWake = {
  engine: ScreenEngine
  dialogKind: BlockingDialogKind
  reason: string
}

export type BareShellCheckState = {
  consecutiveShellChecks: number
  lastShellCheckAt: number | null
}

const NON_INTERACTIVE_SHELL_SHORT_FLAG_RE = /^-[^-]*[ce]/
const NON_INTERACTIVE_SHELL_LONG_FLAGS = new Set([
  '--command',
  '-c',
  '-command',
  '-encodedcommand',
  '-file',
  '/c',
  '/k',
])
const INTERACTIVE_VALUE_FLAGS = new Set([
  '--rcfile',
  '--init-file',
  '--config',
  '--env-config',
])

const ACTIVE_AGENT_SCREEN_KINDS = new Set([
  'modal_blocking',
  'dismissible_overlay',
  'ready_for_input',
  'working',
  'rate_limited',
])

/** Minimum consecutive shell-only checks for custom prompts without a standard `$`/`%` cue. */
const CUSTOM_PROMPT_CONFIRM_CHECKS = 2
/** Minimum consecutive shell-only checks when the shell screen is completely blank (`PS1=""`). */
const BLANK_SHELL_CONFIRM_CHECKS = 3

export function isStartupBlockedWakeError(cause: unknown): boolean {
  if (cause instanceof HerdrAgentStartupBlockedError) return true
  const rawCode = (cause as { code?: unknown })?.code
  return (
    typeof rawCode === 'string' &&
    rawCode.trim().toLowerCase() === 'agent_blocked'
  )
}

export function mcpTarget(input: {
  role: 'main' | 'thread'
  threadId: string
}): ProjectWakeTarget {
  return input.role === 'main'
    ? { role: 'coordinator' }
    : { role: 'thread', threadId: input.threadId }
}

export function extractStartupBlockedDetails(
  cause: unknown,
  snapTerm: HerdrTerminal | undefined,
): RecordedStartupBlockedWake {
  const fallbackEngine = snapTerm
    ? resolveTerminalScreenEngine(snapTerm)
    : 'unknown'
  if (cause instanceof HerdrAgentStartupBlockedError) {
    return {
      engine: cause.engine !== 'unknown' ? cause.engine : fallbackEngine,
      dialogKind: cause.dialogKind,
      reason: cause.reason,
    }
  }
  const raw = cause as Record<string, unknown> | null
  const rawEngine =
    typeof raw?.engine === 'string'
      ? normalizeScreenEngine(raw.engine)
      : 'unknown'
  const engine = rawEngine !== 'unknown' ? rawEngine : fallbackEngine
  const dialogKind = normalizeBlockingDialogKind(raw?.dialogKind)
  const reason =
    typeof raw?.reason === 'string' && raw.reason.trim()
      ? raw.reason.trim()
      : dialogKind
  return { engine, dialogKind, reason }
}

export function cloneRecoverableItem(
  item: QueuedWakeItem,
  uploadedPaths: readonly string[] | undefined,
): QueuedWakeItem {
  const {
    onDispatchStart: _ds,
    onBeforeSend: _bs,
    onSendFailed: _sf,
    onDispatched: _d,
    onDeliveryError: _de,
    beforeDeliver: _bd,
    attachments,
    content,
    ...rest
  } = item
  let nextContent = content
  if (uploadedPaths && uploadedPaths.length > 0) {
    const block = `attached_files:\n${uploadedPaths.join('\n')}`
    nextContent = nextContent?.trim() ? `${nextContent}\n\n${block}` : block
  }
  return {
    ...rest,
    ...(nextContent !== undefined ? { content: nextContent } : {}),
    ...(attachments && !uploadedPaths?.length ? { attachments } : {}),
    skipBlockedRecovery: true,
  }
}

export function terminalMatchesTarget(
  term: HerdrTerminal,
  projectSlug: string,
  target: ProjectWakeTarget,
): boolean {
  if (term.labels[PROJECT_LABEL_KEY]?.trim() !== projectSlug) return false
  const role = term.labels[PROJECT_ROLE_LABEL_KEY]?.trim()
  if (target.role === 'coordinator') return role === 'main'
  return (
    role === 'thread' &&
    term.labels[PROJECT_THREAD_LABEL_KEY]?.trim() === target.threadId
  )
}

function hasNonInteractiveShellFlag(argv: readonly string[]): boolean {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg) continue
    if (arg === '--') return i + 1 < argv.length
    const lower = arg.toLowerCase()
    if (INTERACTIVE_VALUE_FLAGS.has(lower)) {
      i += 1
      continue
    }
    if (
      !arg.startsWith('-') ||
      NON_INTERACTIVE_SHELL_LONG_FLAGS.has(lower) ||
      NON_INTERACTIVE_SHELL_SHORT_FLAG_RE.test(arg)
    ) {
      return true
    }
  }
  return false
}

/**
 * True when `term` is live and its PTY foreground process is the host
 * interactive shell itself (`fg.pid === term.pid`, excluding child subshells
 * spawned by an agent, `-c`/`-lic` command wrappers, and resting shells).
 */
function isInteractiveHostShellForeground(term: HerdrTerminal): boolean {
  if (term.state !== 'live') return false
  const fg = term.foreground
  if (
    !fg ||
    typeof fg !== 'object' ||
    typeof fg.name !== 'string' ||
    !Array.isArray(fg.argv)
  ) {
    return false
  }
  if (isRestingTerminal(term)) return false
  const normalized: Pick<
    HerdrTerminal,
    'state' | 'pid' | 'foreground' | 'argv'
  > = {
    state: term.state,
    pid: typeof term.pid === 'number' ? term.pid : null,
    foreground: fg,
    argv: Array.isArray(term.argv) ? term.argv : [],
  }
  if (!isShellForegroundTerminal(normalized)) return false
  if (hasNonInteractiveShellFlag(fg.argv)) {
    return false
  }
  return true
}

/**
 * Fallback for live terminals whose `argv`/`engine` have already switched to an
 * interactive shell (e.g., `hc --keep` shell recovery before `foreground` polls).
 */
function isPureShellTerminalWithoutForeground(term: HerdrTerminal): boolean {
  if (term.state !== 'live' || term.foreground !== null) return false
  if (isRestingTerminal(term)) return false
  if (!Array.isArray(term.argv) || term.argv.length === 0) return false
  if (hasNonInteractiveShellFlag(term.argv)) return false
  return resolveTerminalScreenEngine(term) === 'shell'
}

export function isTerminalAtShellCandidate(term: HerdrTerminal): boolean {
  return (
    isInteractiveHostShellForeground(term) ||
    isPureShellTerminalWithoutForeground(term)
  )
}

export function resetBareShellCheckState(state: BareShellCheckState): void {
  state.consecutiveShellChecks = 0
  state.lastShellCheckAt = null
}

/**
 * Evaluates whether a blocked-wake recovery check confirms the agent has exited
 * to a bare interactive shell inside a live terminal pane, updating `state` for
 * sustained custom/blank prompt confirmation without false positives.
 */
export function evaluateBareShellAbandonment(params: {
  term: HerdrTerminal
  screenText: string
  decision: DeliveryGateDecision
  state: BareShellCheckState
  nowMs: number
  pollIntervalMs: number
}): boolean {
  const { term, screenText, decision, state, nowMs, pollIntervalMs } = params
  if (ACTIVE_AGENT_SCREEN_KINDS.has(decision.state.kind)) {
    resetBareShellCheckState(state)
    return false
  }
  const atHostShellFg = isInteractiveHostShellForeground(term)
  const atPureShellNoFg =
    !atHostShellFg && isPureShellTerminalWithoutForeground(term)
  if (!atHostShellFg && !atPureShellNoFg) {
    resetBareShellCheckState(state)
    return false
  }

  // Confirmed standard bare shell prompt (`$`, `%`, `#`, `❯`, `➜`, `PS ...>`, etc.)
  // with zero active agent UI/composer/dialog/footer -> abandon immediately.
  if (isBareShellScreen(screenText)) {
    return true
  }

  // Without a verified OS host-shell foreground, require an explicit bare shell prompt.
  if (!atHostShellFg) {
    resetBareShellCheckState(state)
    return false
  }

  // Confirmed host-shell foreground with custom prompt (no `$`/`%`) or empty `PS1=""`:
  // require sustained shell-only checks separated across poll intervals so a single
  // transient blank/redraw frame or stale foreground poll never falsely abandons.
  if (state.lastShellCheckAt === null) {
    state.lastShellCheckAt = nowMs
    state.consecutiveShellChecks = 1
    return false
  }
  const minSpacingMs = Math.max(1, Math.floor(pollIntervalMs * 0.8))
  if (nowMs - state.lastShellCheckAt >= minSpacingMs) {
    state.lastShellCheckAt = nowMs
    state.consecutiveShellChecks += 1
  }
  const requiredChecks =
    screenText.trim().length > 0
      ? CUSTOM_PROMPT_CONFIRM_CHECKS
      : BLANK_SHELL_CONFIRM_CHECKS
  return state.consecutiveShellChecks >= requiredChecks
}
