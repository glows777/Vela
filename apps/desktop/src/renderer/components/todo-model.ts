import type { Message, MessageToolCall, Session } from '../../shared/bridge.ts'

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

function findLatestTodoTool(
  tools: readonly MessageToolCall[] | undefined,
): { id: string; items: TodoItem[] } | null {
  if (!tools) return null
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    const tool = tools[i]!
    if (tool.name !== 'todo' || tool.isError || tool.status === 'error') {
      continue
    }
    const items = parseTodoItems(tool.input)
    if (items !== null) return { id: tool.id, items }
  }
  return null
}

function findLatestSessionTodoTool(
  messages: readonly Pick<Message, 'tools'>[],
  liveTools?: readonly MessageToolCall[],
): { id: string; items: TodoItem[] } | null {
  const live = findLatestTodoTool(liveTools)
  if (live) return live
  for (let m = messages.length - 1; m >= 0; m -= 1) {
    const found = findLatestTodoTool(messages[m]!.tools)
    if (found) return found
  }
  return null
}

/** Finds the most recent valid `todo` tool call across live and persisted session turns. */
export function extractLatestSessionTodos(
  messages: readonly Pick<Message, 'tools'>[],
  liveTools?: readonly MessageToolCall[],
): TodoItem[] | null {
  return findLatestSessionTodoTool(messages, liveTools)?.items ?? null
}

/** Tool call ID of the newest valid `todo` call while the session is running, else `null`. */
export function latestActiveTodoToolId(
  messages: readonly Pick<Message, 'tools'>[],
  liveTools: readonly MessageToolCall[] | undefined,
  state: Session['state'] | undefined,
): string | null {
  if (state !== 'running') return null
  return findLatestSessionTodoTool(messages, liveTools)?.id ?? null
}
