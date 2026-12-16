import { expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { LiveStreamTurn } from '../src/renderer/components/live-turn.tsx'
import { MessageView } from '../src/renderer/components/message.tsx'
import { TodoCard } from '../src/renderer/components/todo-card.tsx'
import {
  extractLatestSessionTodos,
  latestActiveTodoToolId,
  parseTodoItems,
} from '../src/renderer/components/todo-model.ts'
import { ToolCard } from '../src/renderer/components/tool-card.tsx'
import type { Message, MessageToolCall } from '../src/shared/bridge.ts'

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

function todoTool(
  id: string,
  status: MessageToolCall['status'] = 'done',
): MessageToolCall {
  return {
    id,
    name: 'todo',
    status,
    ...(status === 'error' ? { isError: true } : {}),
    input: {
      items: [{ text: `Task ${id}`, status: 'in_progress' as const }],
    },
  }
}

function assistantTodoMessage(id: string, tool: MessageToolCall): Message {
  return {
    id,
    sessionId: 's1',
    role: 'assistant',
    text: '',
    createdAt: '2026-12-16T00:00:00Z',
    tools: [tool],
  }
}

function activeMarkupCount(html: string): number {
  return (
    html.match(/<section\b[^>]*data-tool-name="todo"[^>]*data-active="true"/g)
      ?.length ?? 0
  )
}

test('latestActiveTodoToolId marks only the newest committed todo card active while running', () => {
  const earlier = assistantTodoMessage('m-earlier', todoTool('todo-earlier'))
  const latest = assistantTodoMessage('m-latest', todoTool('todo-latest'))
  const errored = assistantTodoMessage(
    'm-errored',
    todoTool('todo-err', 'error'),
  )
  const activeTodoToolId = latestActiveTodoToolId(
    [earlier, latest, errored],
    undefined,
    'running',
  )
  expect(activeTodoToolId).toBe('todo-latest')

  const earlierHtml = renderToStaticMarkup(
    createElement(MessageView, { message: earlier, activeTodoToolId }),
  )
  const latestHtml = renderToStaticMarkup(
    createElement(MessageView, { message: latest, activeTodoToolId }),
  )
  expect(activeMarkupCount(earlierHtml)).toBe(0)
  expect(activeMarkupCount(latestHtml)).toBe(1)

  const processPart: Message = {
    id: 'p-process',
    sessionId: 's1',
    runId: 'r1',
    role: 'assistant',
    text: '',
    createdAt: '2026-12-16T00:00:00Z',
    nativePart: { runId: 'r1', final: false },
    tools: [todoTool('todo-process')],
    blocks: [{ type: 'tool', id: 'todo-process' }],
  }
  const answerPart: Message = {
    id: 'p-answer',
    sessionId: 's1',
    runId: 'r1',
    role: 'assistant',
    text: 'Done.',
    createdAt: '2026-12-16T00:00:01Z',
    nativePart: { runId: 'r1', final: true },
  }
  const groupedHtml = renderToStaticMarkup(
    createElement(MessageView, {
      message: {
        ...answerPart,
        parts: [processPart, answerPart],
        tools: processPart.tools,
      },
      activeTodoToolId: 'todo-process',
      partAnchor: { id: 'p-process', ref: null },
    }),
  )
  expect(groupedHtml).toContain('data-turn-rollup="true"')
  expect(activeMarkupCount(groupedHtml)).toBe(1)
})

test('a newer live stream todo suppresses the committed card and stays the only active one', () => {
  const committed = assistantTodoMessage('m-latest', todoTool('todo-latest'))
  const liveTool = todoTool('todo-live')
  const activeTodoToolId = latestActiveTodoToolId(
    [committed],
    [liveTool],
    'running',
  )
  expect(activeTodoToolId).toBe('todo-live')

  const committedHtml = renderToStaticMarkup(
    createElement(MessageView, { message: committed, activeTodoToolId }),
  )
  expect(activeMarkupCount(committedHtml)).toBe(0)

  const liveHtml = renderToStaticMarkup(
    createElement(LiveStreamTurn, {
      sessionId: 's1',
      activeTodoToolId,
      stream: {
        channel: 'local',
        runId: 'r1',
        text: '',
        thinking: '',
        thinkingActive: false,
        tools: [liveTool],
      },
    }),
  )
  expect(activeMarkupCount(liveHtml)).toBe(1)
})

test('committed todo cards stay static once the turn ends or after reload', () => {
  const message = assistantTodoMessage('m-latest', todoTool('todo-latest'))
  for (const state of ['done', 'stopped', 'queued'] as const) {
    const activeTodoToolId = latestActiveTodoToolId([message], undefined, state)
    expect(activeTodoToolId).toBeNull()
    const html = renderToStaticMarkup(
      createElement(MessageView, { message, activeTodoToolId }),
    )
    expect(activeMarkupCount(html)).toBe(0)
  }
  const reloadedHtml = renderToStaticMarkup(
    createElement(MessageView, { message }),
  )
  expect(activeMarkupCount(reloadedHtml)).toBe(0)
})

test('waiting keeps committed and live todo cards static', () => {
  const committed = assistantTodoMessage('m-latest', todoTool('todo-latest'))
  const liveTool = todoTool('todo-live', 'running')
  const activeTodoToolId = latestActiveTodoToolId(
    [committed],
    [liveTool],
    'waiting',
  )
  expect(activeTodoToolId).toBeNull()

  const committedHtml = renderToStaticMarkup(
    createElement(MessageView, { message: committed, activeTodoToolId }),
  )
  expect(activeMarkupCount(committedHtml)).toBe(0)

  const liveHtml = renderToStaticMarkup(
    createElement(LiveStreamTurn, {
      sessionId: 's1',
      activeTodoToolId,
      stream: {
        channel: 'local',
        runId: 'r1',
        text: '',
        thinking: '',
        thinkingActive: false,
        tools: [liveTool],
      },
    }),
  )
  expect(activeMarkupCount(liveHtml)).toBe(0)
})
