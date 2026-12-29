/**
 * Shared codec for collapsible `"Context compacted"` transcript divider messages
 * across Codex (`compacted` records & deduplicated local compaction summaries) and Pi.
 * Zero Node/Electron imports so Host, Renderer, and tests share one source.
 */

import type { Message } from './bridge.ts'

export const CONTEXT_COMPACTED_MARKER = 'Context compacted'
const PI_COMPACTED_HEADER = '[Compacted earlier context]'

export type ParsedCompactedMessage = {
  id: string
  summary: string
  createdAt: string
}

/** Encodes a `"Context compacted"` `role: 'system'` message text with an optional foldable summary. */
export function formatCompactedMessageText(summary?: string): string {
  const trimmed = summary?.trim() ?? ''
  return trimmed
    ? `${CONTEXT_COMPACTED_MARKER}\n\n${trimmed}`
    : CONTEXT_COMPACTED_MARKER
}

/** Builds a `role: 'system'` `"Context compacted"` `Message`, preserving the caller's `id`. */
export function buildCompactedMessage(input: {
  id: string
  sessionId: string
  summary?: string
  createdAt: string
}): Message {
  return {
    id: input.id,
    sessionId: input.sessionId,
    role: 'system',
    text: formatCompactedMessageText(input.summary),
    createdAt: input.createdAt,
  }
}

/** Parses a `role: 'system'` `"Context compacted"` (or Pi `[Compacted earlier context]`) message. */
export function parseCompactedMessage(
  message: Pick<Message, 'id' | 'role' | 'text' | 'createdAt'>,
): ParsedCompactedMessage | null {
  if (message.role !== 'system') return null
  const trimmed = message.text.trim()
  if (trimmed === CONTEXT_COMPACTED_MARKER) {
    return {
      id: message.id,
      summary: '',
      createdAt: message.createdAt,
    }
  }
  const codexPrefix = `${CONTEXT_COMPACTED_MARKER}\n\n`
  if (trimmed.startsWith(codexPrefix)) {
    return {
      id: message.id,
      summary: trimmed.slice(codexPrefix.length).trim(),
      createdAt: message.createdAt,
    }
  }
  const piPrefix = `${PI_COMPACTED_HEADER}\n\n`
  if (trimmed === PI_COMPACTED_HEADER || trimmed.startsWith(piPrefix)) {
    return {
      id: message.id,
      summary: trimmed.startsWith(piPrefix)
        ? trimmed.slice(piPrefix.length).trim()
        : '',
      createdAt: message.createdAt,
    }
  }
  return null
}
