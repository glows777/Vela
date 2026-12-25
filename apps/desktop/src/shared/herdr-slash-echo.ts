/**
 * Shared constants and synthetic message codec for the 2.5s screen-echo
 * fallback on non-JSONL Herdr slash commands (`/cost`, `/status`, `/help`,
 * `/usage`, `/context`).
 */

import type { Message } from './bridge.ts'

export const SLASH_ECHO_WAIT_MS = 2_500
export const HERDR_SLASH_ECHO_PREFIX = 'herdr-slash-echo:'

/** Built-in CLI slash commands that print to the TUI without appending a JSONL turn. */
const NON_JSONL_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  'cost',
  'status',
  'help',
  'usage',
  'context',
])

const LEADING_SLASH_RE = /^\/([A-Za-z][A-Za-z0-9._:-]*)(?:\s+([\s\S]*))?$/

/** Parses a leading `/command` when it belongs to the non-JSONL TUI-echo set. */
export function parseNonJsonlSlashCommand(
  text: string,
): { name: string; command: string } | null {
  const trimmed = text.trim()
  if (!trimmed || /[\r\n]/.test(trimmed)) return null
  const match = LEADING_SLASH_RE.exec(trimmed)
  if (!match?.[1]) return null
  const name = match[1].toLowerCase()
  if (!NON_JSONL_SLASH_COMMANDS.has(name)) return null
  return { name, command: trimmed }
}

/** True when `text` is a single-line non-JSONL slash command eligible for 2.5s screen echo. */
export function isNonJsonlSlashCommand(text: string): boolean {
  return parseNonJsonlSlashCommand(text) !== null
}

export type ParsedSlashEchoMessage = {
  id: string
  command: string
  output: string
  createdAt: string
}

/** Encodes a synthetic terminal screen-echo notice as a readable `role: 'system'` `Message`. */
export function buildSlashEchoMessage(input: {
  id: string
  sessionId: string
  command: string
  output: string
  createdAt: string
}): Message {
  const cleanCommand = input.command.trim().replace(/\s+/g, ' ')
  const cleanOutput = input.output.trimEnd()
  const text = cleanOutput ? `${cleanCommand}\n\n${cleanOutput}` : cleanCommand
  return {
    id: input.id.startsWith(HERDR_SLASH_ECHO_PREFIX)
      ? input.id
      : `${HERDR_SLASH_ECHO_PREFIX}${input.id}`,
    sessionId: input.sessionId,
    role: 'system',
    text,
    createdAt: input.createdAt,
  }
}

/** Parses a synthetic slash-echo `Message`, or returns `null` for normal transcript rows. */
export function parseSlashEchoMessage(
  message: Pick<Message, 'id' | 'role' | 'text' | 'createdAt'>,
): ParsedSlashEchoMessage | null {
  if (
    message.role !== 'system' ||
    !message.id.startsWith(HERDR_SLASH_ECHO_PREFIX)
  ) {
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
  }
}
