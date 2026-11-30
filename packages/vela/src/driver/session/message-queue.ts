import type { ModelMessage } from '../messages.ts'

/** Text of a user message (its text parts joined). */
export function messageText(message: ModelMessage): string {
  const { content } = message
  if (typeof content === 'string') return content
  return content.map((part) => (part.type === 'text' ? part.text : '')).join('')
}
