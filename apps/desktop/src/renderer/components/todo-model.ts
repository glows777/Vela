import type { Message, MessageToolCall } from '../../shared/bridge.ts'

type TodoItemStatus = 'pending' | 'in_progress' | 'done'

export type TodoItem = {
  text: string
  status: TodoItemStatus
}

function isTodoStatus(value: unknown): value is TodoItemStatus {
  return value === 'pending' || value === 'in_progress' || value === 'done'
}

/** Validates and extracts structured `todo` tool items (`null` when malformed). */
export function parseTodoItems(input: unknown): TodoItem[] | null {
  if (typeof input !== 'object' || input === null) return null
  const rawItems = (input as { items?: unknown }).items
  if (!Array.isArray(rawItems)) return null
  const parsed: TodoItem[] = []
  for (const raw of rawItems) {
    if (typeof raw !== 'object' || raw === null) return null
    const rec = raw as { text?: unknown; status?: unknown }
    if (typeof rec.text !== 'string' || !rec.text.trim()) return null
    if (!isTodoStatus(rec.status)) return null
    parsed.push({ text: rec.text.trim(), status: rec.status })
  }
  return parsed
}

/** Finds the most recent valid `todo` tool call across live and persisted session turns. */
export function extractLatestSessionTodos(
  messages: readonly Pick<Message, 'tools'>[],
  liveTools?: readonly MessageToolCall[],
): TodoItem[] | null {
  if (liveTools) {
    for (let i = liveTools.length - 1; i >= 0; i -= 1) {
      const tool = liveTools[i]!
      if (tool.name !== 'todo' || tool.isError || tool.status === 'error') {
        continue
      }
      const items = parseTodoItems(tool.input)
      if (items !== null) return items
    }
  }
  for (let m = messages.length - 1; m >= 0; m -= 1) {
    const tools = messages[m]!.tools
    if (!tools) continue
    for (let t = tools.length - 1; t >= 0; t -= 1) {
      const tool = tools[t]!
      if (tool.name !== 'todo' || tool.isError || tool.status === 'error') {
        continue
      }
      const items = parseTodoItems(tool.input)
      if (items !== null) return items
    }
  }
  return null
}
