import { expect, test } from 'bun:test'
import {
  extractLatestSessionTodos,
  parseTodoItems,
} from '../src/renderer/components/todo-model.ts'

test('parseTodoItems validates structured todo payloads and rejects malformed input', () => {
  expect(
    parseTodoItems({
      items: [
        { text: ' Inspect repository ', status: 'done' },
        { text: 'Implement fix', status: 'in_progress' },
        { text: 'Run checks', status: 'pending' },
      ],
    }),
  ).toEqual([
    { text: 'Inspect repository', status: 'done' },
    { text: 'Implement fix', status: 'in_progress' },
    { text: 'Run checks', status: 'pending' },
  ])

  expect(parseTodoItems({ items: [] })).toEqual([])
  expect(parseTodoItems(null)).toBeNull()
  expect(parseTodoItems({})).toBeNull()
  expect(
    parseTodoItems({ items: [{ text: '', status: 'pending' }] }),
  ).toBeNull()
  expect(
    parseTodoItems({ items: [{ text: 'Step', status: 'unknown' }] }),
  ).toBeNull()
})

test('extractLatestSessionTodos selects the newest non-error todo list across messages and live tools', () => {
  expect(extractLatestSessionTodos([])).toBeNull()

  const messages = [
    {
      tools: [
        {
          id: 't1',
          name: 'todo',
          status: 'done' as const,
          input: { items: [{ text: 'First step', status: 'done' }] },
        },
        {
          id: 't2',
          name: 'bash',
          status: 'done' as const,
          input: { command: 'ls' },
        },
      ],
    },
    {
      tools: [
        {
          id: 't3',
          name: 'todo',
          status: 'error' as const,
          isError: true,
          input: { items: [{ text: 'Failed step', status: 'pending' }] },
        },
      ],
    },
  ]

  expect(extractLatestSessionTodos(messages)).toEqual([
    { text: 'First step', status: 'done' },
  ])

  expect(
    extractLatestSessionTodos(messages, [
      {
        id: 't4',
        name: 'todo',
        status: 'done',
        input: { items: [] },
      },
    ]),
  ).toEqual([])
})
