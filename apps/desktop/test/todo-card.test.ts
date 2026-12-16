import { expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { LiveStreamTurn } from '../src/renderer/components/live-turn.tsx'
import { MessageView } from '../src/renderer/components/message.tsx'
import { TodoCard } from '../src/renderer/components/todo-card.tsx'
import {
  extractLatestSessionTodos,
  parseTodoItems,
} from '../src/renderer/components/todo-model.ts'
import { ToolCard } from '../src/renderer/components/tool-card.tsx'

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

test('TodoCard only marks in-progress items active when explicitly active or inside a live/running tool', () => {
  const items = [{ text: 'Implement fix', status: 'in_progress' as const }]
  const idleCard = renderToStaticMarkup(createElement(TodoCard, { items }))
  expect(idleCard).not.toContain('data-active="true"')

  const activeCard = renderToStaticMarkup(
    createElement(TodoCard, { items, active: true }),
  )
  expect(activeCard).toContain('data-active="true"')

  const doneTool = {
    id: 'todo-1',
    name: 'todo',
    status: 'done' as const,
    input: { items },
  }
  expect(
    renderToStaticMarkup(createElement(ToolCard, { tool: doneTool })),
  ).not.toContain('data-active="true"')
  expect(
    renderToStaticMarkup(
      createElement(ToolCard, { tool: doneTool, active: true }),
    ),
  ).toContain('data-active="true"')
  expect(
    renderToStaticMarkup(
      createElement(ToolCard, { tool: { ...doneTool, status: 'running' } }),
    ),
  ).toContain('data-active="true"')

  const committedHtml = renderToStaticMarkup(
    createElement(MessageView, {
      message: {
        id: 'm1',
        sessionId: 's1',
        role: 'assistant',
        text: '',
        createdAt: '2026-12-16T00:00:00Z',
        tools: [doneTool],
      },
    }),
  )
  expect(committedHtml).not.toContain('data-active="true"')

  const liveHtml = renderToStaticMarkup(
    createElement(LiveStreamTurn, {
      sessionId: 's1',
      stream: {
        channel: 'local',
        runId: 'r1',
        text: '',
        thinking: '',
        thinkingActive: false,
        tools: [doneTool],
      },
    }),
  )
  expect(liveHtml).toContain('data-active="true"')
})
