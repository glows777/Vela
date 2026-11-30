import { afterEach, expect, test } from 'bun:test'
import {
  createTodoTool,
  type TodoList,
} from '../../../../../src/driver/extensions/todo/tool.ts'
import type { SessionEntry } from '../../../../../src/driver/session/entries.ts'
import { ToolExecutionResult } from '../../../../../src/extension-api.ts'
import { validateToolInput } from '../../../../../src/shared/tool-schema.ts'
import {
  cleanupTestVelas,
  createTestVela,
  fauxText,
  fauxToolCall,
} from '../../../../../src/testing/index.ts'

afterEach(cleanupTestVelas)

function latestSessionTodoList(
  branch: readonly SessionEntry[],
): TodoList | null {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!
    if (entry.type !== 'message' || entry.message.role !== 'tool') continue
    if (!Array.isArray(entry.message.content)) continue
    for (let j = entry.message.content.length - 1; j >= 0; j--) {
      const part = entry.message.content[j] as {
        type?: string
        toolName?: string
        toolCallId?: string
      }
      if (part.type !== 'tool_result' || part.toolName !== 'todo') continue
      const details = part.toolCallId
        ? entry.details?.[part.toolCallId]
        : undefined
      if (
        details &&
        typeof details === 'object' &&
        Array.isArray((details as { items?: unknown }).items)
      ) {
        return details as TodoList
      }
    }
  }
  return null
}

test('the last successful todo call persists the current list in session details', async () => {
  const latest: TodoList = { items: [{ text: 'second', status: 'done' }] }
  const t = createTestVela({
    responses: [
      fauxToolCall('todo', {
        items: [
          { text: 'first', status: 'done' },
          { text: 'second', status: 'in_progress' },
        ],
      }),
      fauxToolCall('bash', { command: 'true' }),
      fauxToolCall('todo', latest),
      fauxText('all done'),
    ],
  })
  await t.run('work through steps')
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    includeEntries: true,
  })
  expect(latestSessionTodoList(snap.branch)).toEqual(latest)
})

test('todo schema rejects invalid item status and empty text', async () => {
  const tool = createTodoTool()
  await expect(
    validateToolInput(tool.inputSchema, {
      items: [{ text: 'bad status', status: 'blocked' }],
    }),
  ).rejects.toThrow()
  await expect(
    validateToolInput(tool.inputSchema, {
      items: [{ text: '', status: 'pending' }],
    }),
  ).rejects.toThrow()
})

test('an empty list clears the checklist', async () => {
  const tool = createTodoTool()
  const updated = await tool.execute({
    items: [
      { text: 'done', status: 'done' },
      { text: 'active', status: 'in_progress' },
    ],
  })
  expect(updated).toBeInstanceOf(ToolExecutionResult)
  expect((updated as ToolExecutionResult).text).toContain(
    '2 item(s) — 1 done, 1 in progress, 0 pending.',
  )

  const cleared = await tool.execute({ items: [] })
  expect(cleared).toBeInstanceOf(ToolExecutionResult)
  expect((cleared as ToolExecutionResult).value).toEqual({ items: [] })
  expect((cleared as ToolExecutionResult).text).toBe('Cleared the task list.')
})

test('a session without a todo call has no checklist', async () => {
  const t = createTestVela({ responses: [fauxText('hello')] })
  await t.run('say hello')
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    includeEntries: true,
  })
  expect(latestSessionTodoList(snap.branch)).toBeNull()
})
