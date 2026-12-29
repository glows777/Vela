/**
 * Shared constants and synthetic/persisted command-echo message codec for:
 * - Non-JSONL Herdr slash commands (`/cost`, `/status`, `/help`, `/usage`, `/context`,
 *   plus Antigravity `agy` bottom dynamic panel commands `/skills`, `/mcp`, `/memory`, etc.)
 * - Persisted Claude Code local slash commands & `!bash` XML transcript rows (`:local-cmd`)
 */

import type { Message } from './bridge.ts'
import { normalizeHerdrEngine } from './herdr-helpers.ts'

export const SLASH_ECHO_WAIT_MS = 2_500
export const AGY_PANEL_INITIAL_WAIT_MS = 450
export const AGY_PANEL_POLL_INTERVAL_MS = 1_200
export const AGY_PANEL_MAX_TRACK_MS = 45_000
export const HERDR_SLASH_ECHO_PREFIX = 'herdr-slash-echo:'
const HERDR_LOCAL_CMD_SUFFIX = ':local-cmd'

/** Universal built-in CLI slash commands that print to the TUI without appending a JSONL turn. */
const NON_JSONL_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  'cost',
  'status',
  'help',
  'usage',
  'context',
])

/**
 * Antigravity (`agy`) commands that go to the model as a prompt, end the session,
 * or are intercepted directly by Vela (`/btw`, `/side`, `/rewind`, `/ui`).
 */
const AGY_PROMPTED_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  'goal',
  'compact',
  'schedule',
  'browser',
  'plan',
  'grill-me',
  'teamwork',
  'learn',
  'boost',
  'clear',
  'exit',
  'logout',
  'quit',
  'btw',
  'side',
  'rewind',
  'ui',
])

/**
 * Antigravity (`agy`) built-in local commands that render in `AgyPanel` below its input box
 * without writing a JSONL conversation turn.
 */
const AGY_LOCAL_PANEL_COMMANDS: ReadonlySet<string> = new Set([
  'add-dir',
  'agents',
  'artifact',
  'changelog',
  'codesearch',
  'config',
  'context',
  'copy',
  'cost',
  'credits',
  'diff',
  'effort',
  'feedback',
  'fork',
  'help',
  'hooks',
  'keybindings',
  'mcp',
  'memory',
  'model',
  'open',
  'permissions',
  'plugin',
  'plugins',
  'projects',
  'record',
  'remote-control',
  'rename',
  'resume',
  'settings',
  'skills',
  'status',
  'statusline',
  'tasks',
  'theme',
  'thinking',
  'title',
  'tools',
  'usage',
  'vim',
  'voice',
])

const LEADING_SLASH_RE = /^\/([A-Za-z][A-Za-z0-9._:-]*)(?:\s+([\s\S]*))?$/

/**
 * Parses a leading `/command` when it belongs to the non-JSONL TUI-echo set
 * (including all non-prompted `agy` local panel commands when `engine === 'agy'`).
 */
export function parseNonJsonlSlashCommand(
  text: string,
  engine?: string | null,
): { name: string; command: string } | null {
  const trimmed = text.trim()
  if (!trimmed || /[\r\n]/.test(trimmed)) return null
  const match = LEADING_SLASH_RE.exec(trimmed)
  if (!match?.[1]) return null
  const name = match[1].toLowerCase()
  const normEngine = normalizeHerdrEngine(engine)
  if (normEngine === 'agy') {
    if (AGY_PROMPTED_SLASH_COMMANDS.has(name)) return null
    if (
      !AGY_LOCAL_PANEL_COMMANDS.has(name) &&
      !NON_JSONL_SLASH_COMMANDS.has(name)
    ) {
      return null
    }
    return { name, command: trimmed }
  }
  if (!NON_JSONL_SLASH_COMMANDS.has(name)) return null
  return { name, command: trimmed }
}

/** True when `text` is a single-line non-JSONL slash command eligible for screen/panel echo. */
export function isNonJsonlSlashCommand(
  text: string,
  engine?: string | null,
): boolean {
  return parseNonJsonlSlashCommand(text, engine) !== null
}

export type ParsedSlashEchoMessage = {
  id: string
  command: string
  output: string
  createdAt: string
  /** True for ephemeral screen-echo items (`herdr-slash-echo:`), false for persisted JSONL `:local-cmd` rows. */
  ephemeral?: boolean
}

function formatCommandEchoMessage(
  id: string,
  sessionId: string,
  command: string,
  output: string,
  createdAt: string,
): Message {
  const cleanCommand = command.trim().replace(/\s+/g, ' ')
  const cleanOutput = output.trimEnd()
  return {
    id,
    sessionId,
    role: 'system',
    text: cleanOutput ? `${cleanCommand}\n\n${cleanOutput}` : cleanCommand,
    createdAt,
  }
}

/** Encodes a synthetic terminal screen-echo notice as a readable `role: 'system'` `Message`. */
export function buildSlashEchoMessage(input: {
  id: string
  sessionId: string
  command: string
  output: string
  createdAt: string
}): Message {
  const id = input.id.startsWith(HERDR_SLASH_ECHO_PREFIX)
    ? input.id
    : `${HERDR_SLASH_ECHO_PREFIX}${input.id}`
  return formatCommandEchoMessage(
    id,
    input.sessionId,
    input.command,
    input.output,
    input.createdAt,
  )
}

/** Encodes a persisted JSONL local slash command or `!bash` execution row (`:local-cmd`). */
export function buildPersistedLocalCommandMessage(input: {
  baseId: string
  sessionId: string
  command: string
  output: string
  createdAt: string
}): Message {
  const id = input.baseId.endsWith(HERDR_LOCAL_CMD_SUFFIX)
    ? input.baseId
    : `${input.baseId}${HERDR_LOCAL_CMD_SUFFIX}`
  return formatCommandEchoMessage(
    id,
    input.sessionId,
    input.command,
    input.output,
    input.createdAt,
  )
}

/** Parses a synthetic slash-echo or persisted `:local-cmd` `Message`, or returns `null` for normal rows. */
export function parseSlashEchoMessage(
  message: Pick<Message, 'id' | 'role' | 'text' | 'createdAt'>,
): ParsedSlashEchoMessage | null {
  const isEphemeral = message.id.startsWith(HERDR_SLASH_ECHO_PREFIX)
  const isPersistedLocal = message.id.endsWith(HERDR_LOCAL_CMD_SUFFIX)
  if (message.role !== 'system' || (!isEphemeral && !isPersistedLocal)) {
    return null
  }
  const sep = message.text.indexOf('\n\n')
  const command = (sep >= 0 ? message.text.slice(0, sep) : message.text).trim()
  const output = sep >= 0 ? message.text.slice(sep + 2).trimEnd() : ''
  if (!command) return null
  return {
    id: message.id,
    command,
    output,
    createdAt: message.createdAt,
    ...(isPersistedLocal ? { ephemeral: false } : {}),
  }
}
