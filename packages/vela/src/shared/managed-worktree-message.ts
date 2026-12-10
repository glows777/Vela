import type { ModelMessage } from './messages.ts'

export const worktreePrefix = '[Managed worktree] '

/** A runtime turn has one leading text part followed by its normalized attachments. */
export function withTurnText(
  message: ModelMessage,
  text: string,
): ModelMessage {
  if (message.role !== 'user') return message
  if (typeof message.content === 'string') return { ...message, content: text }
  const [first, ...attachments] = message.content
  return {
    ...message,
    content: [
      { type: 'text', text },
      ...(first?.type === 'text' ? attachments : message.content),
    ],
  }
}

export function replayTurnMessage(
  message: ModelMessage,
  details?: Record<string, unknown>,
): ModelMessage {
  return typeof details?.managedWorktreeModelText === 'string'
    ? withTurnText(message, details.managedWorktreeModelText)
    : message
}

export function worktreeTurnText(message: ModelMessage): string | undefined {
  if (message.role !== 'user') return undefined
  const content = message.content
  const text =
    typeof content === 'string'
      ? content
      : content[0]?.type === 'text'
        ? content[0].text
        : undefined
  return text?.startsWith(worktreePrefix) ? text : undefined
}

/** Old turns stored the model's checkout header in the leading text part. Recognize the
 * runtime envelope and prefer recorded human provenance (including literal header text).
 */
export function legacyWorktreeDisplay(
  message: ModelMessage,
  details?: Record<string, unknown>,
): ModelMessage {
  if (
    !Array.isArray(details?.inboxEventIds) ||
    typeof details.managedWorktreeModelText === 'string'
  )
    return message
  const text = worktreeTurnText(message)
  if (!text) return message
  const end = text.indexOf('\n\n')
  const header = end === -1 ? text : text.slice(0, end)
  const body = end === -1 ? '' : text.slice(end + 2)
  const human = details.dreamHumanText
  if (
    typeof human === 'string' &&
    human.startsWith(header) &&
    text.startsWith(human) &&
    !body.startsWith(human)
  )
    return message
  let checkout: Record<string, unknown> | null
  try {
    checkout = JSON.parse(header.slice(worktreePrefix.length))
  } catch {
    return message
  }
  if (
    !checkout ||
    typeof checkout.worktreeId !== 'string' ||
    typeof checkout.cwd !== 'string' ||
    typeof checkout.branch !== 'string' ||
    typeof checkout.status !== 'string'
  )
    return message
  return withTurnText(message, typeof human === 'string' ? human : body)
}

export function publicTurnDetails(
  details: Record<string, unknown>,
): Record<string, unknown> {
  if (typeof details.managedWorktreeModelText !== 'string') return details
  const { managedWorktreeModelText: _, ...visible } = details
  return visible
}
