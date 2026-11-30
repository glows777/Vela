import { afterEach, expect, test } from 'bun:test'
import type { TodoList } from '../../packages/vela/src/driver/extensions/todo/tool.ts'
import type { SessionEntry } from '../../packages/vela/src/driver/index.ts'
import {
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

function latestTodoList(branch: SessionEntry[]): TodoList | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!
    if (entry.type !== 'message' || entry.message.role !== 'tool') continue
    if (!entry.details) continue
    for (let j = entry.message.content.length - 1; j >= 0; j--) {
      const part = entry.message.content[j]!
      if (part.type !== 'tool_result' || part.toolName !== 'todo') continue
      const details = entry.details[part.toolCallId] as TodoList | undefined
      if (details && Array.isArray(details.items)) return details
    }
  }
  return undefined
}

test('the last todo call is the checklist, and a resume keeps it', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('todo', {
        items: [
          { text: 'Read the issue', status: 'done' },
          { text: 'Write the extension', status: 'in_progress' },
          { text: 'Run the tests', status: 'pending' },
        ],
      }),
      fauxText('Plan saved'),
      fauxToolCall('todo', {
        items: [
          { text: 'Read the issue', status: 'done' },
          { text: 'Write the extension', status: 'done' },
          { text: 'Run the tests', status: 'in_progress' },
        ],
      }),
      fauxText('First step done'),
      fauxToolCall('todo', { items: [] }),
      fauxText('All cleared'),
    ],
  })
  await t.run('plan the work')
  await t.run('start the first item')

  // Registered under the extension's own name, not todo_todo
  expect(t.model.calls[0]!.tools).toContain('todo')
  expect(t.model.calls[0]!.tools).not.toContain('todo_todo')
  expect(t.model.calls[1]!.toolResults[0]!.output).toBe(
    'Task list updated: 3 item(s) — 1 done, 1 in progress, 1 pending.',
  )
  const latest: TodoList = {
    items: [
      { text: 'Read the issue', status: 'done' },
      { text: 'Write the extension', status: 'done' },
      { text: 'Run the tests', status: 'in_progress' },
    ],
  }
  const { branch } = await t.runtime.sessions.tree(t.sessionId)
  expect(latestTodoList(branch)).toEqual(latest)
  expect(t.eventsOf('tool_finished').map((event) => event.details)).toEqual([
    {
      items: [
        { text: 'Read the issue', status: 'done' },
        { text: 'Write the extension', status: 'in_progress' },
        { text: 'Run the tests', status: 'pending' },
      ],
    },
    latest,
  ])

  const again = createTestVela({ cwd: t.cwd })
  await again.ready()
  const { branch: resumedBranch } = await again.runtime.sessions.tree(
    again.sessionId,
  )
  expect(latestTodoList(resumedBranch)).toEqual(latest)
  await again.cleanup({ keepDir: true })

  await t.run('clear the list')
  expect(t.model.calls.at(-1)!.toolResults[0]!.output).toBe(
    'Cleared the task list.',
  )
  const { branch: clearedBranch } = await t.runtime.sessions.tree(t.sessionId)
  expect(latestTodoList(clearedBranch)).toEqual({ items: [] })
})
