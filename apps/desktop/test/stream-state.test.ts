import { expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  createSessionStreamDispatcher,
  extractToolCalls,
  mapStreamDeltaEvent,
} from '../src/main/runtime-stream.ts'
import { LiveStreamTurn } from '../src/renderer/components/live-turn.tsx'
import {
  EditDiffView,
  ToolCard,
} from '../src/renderer/components/tool-card.tsx'
import {
  applyStreamEvent,
  type FinishedRunsPatch,
  type LiveStreamState,
  stripCommittedStreamTurn,
} from '../src/renderer/session/stream-state.ts'
import {
  applyChannelEventState,
  initialSnapshot,
} from '../src/renderer/store-state.ts'
import type { Event, Message } from '../src/shared/bridge.ts'

test('applyStreamEvent handles live thinking, text deltas, committed local step handoff, and stale runId isolation', () => {
  let streams = {}
  let messages: Record<string, Message[]> = {
    s1: [
      {
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        text: 'check tests',
        createdAt: '2026-11-29T10:00:00.000Z',
      },
    ],
  }

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    event: { type: 'run_started', sessionId: 's1', runId: 'run-1' },
  }))
  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    event: {
      type: 'thinking_delta',
      sessionId: 's1',
      runId: 'run-1',
      delta: 'Checking files...',
    },
  }))
  expect(streams.s1?.thinkingActive).toBe(true)
  expect(streams.s1?.thinking).toBe('Checking files...')

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    event: {
      type: 'text_delta',
      sessionId: 's1',
      runId: 'run-1',
      delta: 'I will run ',
    },
  }))
  expect(streams.s1?.thinkingActive).toBe(false)
  expect(streams.s1?.text).toBe('I will run ')

  // Stale delta from an older run must be ignored.
  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    event: {
      type: 'text_delta',
      sessionId: 's1',
      runId: 'run-old',
      delta: 'stale text',
    },
  }))
  expect(streams.s1?.text).toBe('I will run ')

  // Simulated committed assistant message carrying tool call before tool_started fires.
  messages = {
    s1: [
      ...messages.s1!,
      {
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        text: 'I will run tests.',
        thinking: 'Checking files...',
        tools: [
          {
            id: 'tc-1',
            name: 'bash',
            input: { command: 'bun test' },
            status: 'done',
          },
        ],
        createdAt: '2026-11-29T10:00:02.000Z',
      },
    ],
  }

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    event: {
      type: 'message_committed',
      sessionId: 's1',
      runId: 'run-1',
      messageId: 'a1',
      role: 'assistant',
    },
  }))
  expect(streams.s1?.text).toBe('')
  expect(streams.s1?.thinking).toBe('')

  // Running bash updates the committed ToolCard in place and tracks bash_output_delta tail.
  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    nowMs: 1000,
    event: {
      type: 'tool_started',
      sessionId: 's1',
      runId: 'run-1',
      toolCallId: 'tc-1',
      toolName: 'bash',
      input: { command: 'bun test' },
    },
  }))
  expect(messages.s1?.[1]?.tools?.[0]?.status).toBe('running')

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    event: {
      type: 'tool_output_delta',
      sessionId: 's1',
      runId: 'run-1',
      toolCallId: 'tc-1',
      toolName: 'bash',
      delta: 'line 1\n',
    },
  }))
  expect(messages.s1?.[1]?.tools?.[0]?.output).toBe('line 1\n')

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    nowMs: 1450,
    event: {
      type: 'tool_finished',
      sessionId: 's1',
      runId: 'run-1',
      toolCallId: 'tc-1',
      toolName: 'bash',
      isError: false,
      output: '1 pass',
    },
  }))
  expect(messages.s1?.[1]?.tools?.[0]).toMatchObject({
    status: 'done',
    isError: false,
    durationMs: 450,
    output: '1 pass',
  })

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    event: { type: 'run_finished', sessionId: 's1', runId: 'run-1' },
  }))
  expect(streams.s1).toBeUndefined()
})

test('applyStreamEvent supports mid-run attach and keeps Lark live tool cards until run_finished', () => {
  let streams = {}
  let messages: Record<string, Message[]> = {}

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'lark',
    nowMs: 2000,
    event: {
      type: 'tool_started',
      sessionId: 'lark-1',
      runId: 'run-l1',
      toolCallId: 'tc-read',
      toolName: 'read',
      input: { path: 'README.md' },
    },
  }))
  expect(streams['lark-1']?.tools).toHaveLength(1)

  const longOut = 'x'.repeat(20_000)
  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'lark',
    event: {
      type: 'tool_output_delta',
      sessionId: 'lark-1',
      runId: 'run-l1',
      toolCallId: 'tc-read',
      delta: longOut,
    },
  }))
  expect(streams['lark-1']?.tools?.[0]?.output?.length).toBe(16_000)

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'lark',
    nowMs: 2250,
    event: {
      type: 'tool_finished',
      sessionId: 'lark-1',
      runId: 'run-l1',
      toolCallId: 'tc-read',
      toolName: 'read',
      isError: true,
      output: 'ENOENT',
    },
  }))
  expect(streams['lark-1']?.tools?.[0]?.status).toBe('error')
  expect(streams['lark-1']?.tools?.[0]?.durationMs).toBe(250)

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'lark',
    event: { type: 'run_finished', sessionId: 'lark-1', runId: 'run-l1' },
  }))
  expect(streams['lark-1']).toBeUndefined()
})

test('applyStreamEvent guards delayed run_started, late run_finished deltas, snapshot replace, and Lark multi-step breaks', () => {
  let streams: Record<string, LiveStreamState> = {}
  let messages: Record<string, Message[]> = {}
  let finishedRuns: FinishedRunsPatch = {}

  // Early text_delta arriving before run_started must not be wiped when run_started catches up.
  ;({ streams, messages, finishedRuns } = applyStreamEvent({
    streams,
    messages,
    finishedRuns,
    channel: 'lark',
    event: {
      type: 'text_delta',
      sessionId: 'lark-2',
      runId: 'run-order',
      delta: 'Before tool.',
    },
  }))
  ;({ streams, messages, finishedRuns } = applyStreamEvent({
    streams,
    messages,
    finishedRuns,
    channel: 'lark',
    event: { type: 'run_started', sessionId: 'lark-2', runId: 'run-order' },
  }))
  expect(streams['lark-2']?.text).toBe('Before tool.')

  // Multi-step assistant commit in Lark inserts paragraph break before next step text.
  ;({ streams, messages, finishedRuns } = applyStreamEvent({
    streams,
    messages,
    finishedRuns,
    channel: 'lark',
    event: {
      type: 'message_committed',
      sessionId: 'lark-2',
      runId: 'run-order',
      messageId: 'm-1',
      role: 'assistant',
    },
  }))
  ;({ streams, messages, finishedRuns } = applyStreamEvent({
    streams,
    messages,
    finishedRuns,
    channel: 'lark',
    event: {
      type: 'text_delta',
      sessionId: 'lark-2',
      runId: 'run-order',
      delta: 'After tool.',
    },
  }))
  expect(streams['lark-2']?.text).toBe('Before tool.\n\nAfter tool.')

  // JSON bash cumulative snapshots replace the output tail cleanly without duplication.
  const firstFrame = mapStreamDeltaEvent(
    {
      type: 'tool_output_delta',
      sessionId: 'lark-2',
      runId: 'run-order',
      toolCallId: 'tc-bash',
      toolName: 'bash',
      delta: JSON.stringify({ content: [{ type: 'text', text: 'tick-1\n' }] }),
    },
    'lark',
  )
  const secondFrame = mapStreamDeltaEvent(
    {
      type: 'tool_output_delta',
      sessionId: 'lark-2',
      runId: 'run-order',
      toolCallId: 'tc-bash',
      toolName: 'bash',
      delta: JSON.stringify({
        content: [{ type: 'text', text: 'tick-1\ntick-2\n' }],
      }),
    },
    'lark',
  )
  expect(firstFrame?.type === 'stream' && firstFrame.value).toMatchObject({
    delta: 'tick-1\n',
    replace: true,
  })
  expect(
    mapStreamDeltaEvent(
      {
        type: 'bash_output_delta',
        sessionId: 'lark-2',
        runId: 'run-order',
        bashId: 'manual-1',
        delta: 'cli shell',
      },
      'lark',
    ),
  ).toBeUndefined()

  ;({ streams, messages, finishedRuns } = applyStreamEvent({
    streams,
    messages,
    finishedRuns,
    channel: 'lark',
    event: {
      type: 'tool_started',
      sessionId: 'lark-2',
      runId: 'run-order',
      toolCallId: 'tc-bash',
      toolName: 'bash',
    },
  }))
  if (firstFrame?.type === 'stream') {
    ;({ streams, messages, finishedRuns } = applyStreamEvent({
      streams,
      messages,
      finishedRuns,
      channel: 'lark',
      event: firstFrame.value,
    }))
  }
  if (secondFrame?.type === 'stream') {
    ;({ streams, messages, finishedRuns } = applyStreamEvent({
      streams,
      messages,
      finishedRuns,
      channel: 'lark',
      event: secondFrame.value,
    }))
  }
  expect(streams['lark-2']?.tools[0]?.output).toBe('tick-1\ntick-2\n')

  // Late delta arriving after run_finished must not resurrect the finished stream.
  ;({ streams, messages, finishedRuns } = applyStreamEvent({
    streams,
    messages,
    finishedRuns,
    channel: 'lark',
    event: { type: 'run_finished', sessionId: 'lark-2', runId: 'run-order' },
  }))
  ;({ streams, messages, finishedRuns } = applyStreamEvent({
    streams,
    messages,
    finishedRuns,
    channel: 'lark',
    event: {
      type: 'text_delta',
      sessionId: 'lark-2',
      runId: 'run-order',
      delta: 'late ghost text',
    },
  }))
  expect(streams['lark-2']).toBeUndefined()
})

test('createSessionStreamDispatcher preserves durable/delta FIFO and enforces live Lark binding auth', async () => {
  const published: Event[] = []
  let active = true
  let larkAuthorized = true
  let releaseDurable!: () => void
  const durableStarted = new Promise<void>((resolve) => {
    releaseDurable = resolve
  })

  const dispatcher = createSessionStreamDispatcher({
    isActive: () => active,
    resolveChannel: async (sessionId) =>
      sessionId.startsWith('lark-') ? 'lark' : 'local',
    isLarkAuthorized: async () => larkAuthorized,
    publish: (ev) => published.push(ev),
  })

  let resumeDurable!: () => void
  const durablePromise = dispatcher.enqueueDurable('lark-s1', async () => {
    releaseDurable()
    await new Promise<void>((resolve) => {
      resumeDurable = resolve
    })
    published.push({
      type: 'stream',
      channel: 'lark',
      value: { type: 'run_started', sessionId: 'lark-s1', runId: 'r-1' },
    })
  })
  await durableStarted

  // Deltas queued behind an in-flight durable event must not overtake run_started.
  dispatcher.enqueueDelta({
    type: 'text_delta',
    sessionId: 'lark-s1',
    runId: 'r-1',
    contentIndex: 0,
    delta: 'hello',
  })
  expect(published).toHaveLength(0)

  resumeDurable()
  await durablePromise
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(published.map((e) => e.type === 'stream' && e.value.type)).toEqual([
    'run_started',
    'text_delta',
  ])

  // Revoking Lark authorization stops subsequent deltas immediately.
  larkAuthorized = false
  dispatcher.enqueueDelta({
    type: 'text_delta',
    sessionId: 'lark-s1',
    runId: 'r-1',
    contentIndex: 0,
    delta: 'blocked after revoke',
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(published).toHaveLength(2)

  active = false
  dispatcher.dispose()
})

test('applyChannelEventState preserves live Local stream on Lark reset and renders edits[] diff + accessible status', () => {
  let snapshot = {
    ...initialSnapshot,
    connections: { local: { connected: true } },
    streams: {
      'local-s1': {
        channel: 'local' as const,
        runId: 'r-loc',
        text: 'partial',
        thinking: '',
        thinkingActive: false,
        tools: [],
      },
      'lark-s1': {
        channel: 'lark' as const,
        runId: 'r-lark',
        text: 'stale',
        thinking: '',
        thinkingActive: false,
        tools: [],
      },
    },
  }
  applyChannelEventState({
    channel: 'lark',
    value: { type: 'channel_status', connected: true, reset: true },
    getSnapshot: () => snapshot,
    publish: (patch) => {
      snapshot = { ...snapshot, ...patch }
    },
    invalidateAllLocalHistory: () => {},
    clearLarkCursors: () => {},
    refresh: async () => {},
    loadLocal: async () => true,
    loadGroupPage: async () => undefined,
    loadTopicMessages: async () => undefined,
    fetchLarkSessions: async () => [],
    mergeSessions: () => {},
    pageError: () => () => {},
    isCurrentGroup: () => false,
    isCurrentTopic: () => false,
  })
  expect(snapshot.streams['local-s1']?.text).toBe('partial')
  expect(snapshot.streams['lark-s1']).toBeUndefined()

  // Unexecuted tool_call stays pending rather than done.
  expect(
    extractToolCalls([
      {
        type: 'tool_call',
        toolCallId: 'tc-wait',
        toolName: 'bash',
        input: { command: 'rm -rf' },
      },
    ])[0]?.status,
  ).toBe('pending')

  // ToolCard accessible status differentiates completed vs failed, and LiveStreamTurn filters javascript URLs.
  const doneHtml = renderToStaticMarkup(
    createElement(ToolCard, {
      tool: {
        id: 'a',
        name: 'read',
        input: { path: 'README.md' },
        status: 'done',
      },
    }),
  )
  const errHtml = renderToStaticMarkup(
    createElement(ToolCard, {
      tool: {
        id: 'b',
        name: 'read',
        input: { path: 'README.md' },
        status: 'error',
      },
    }),
  )
  expect(doneHtml).toContain('completed')
  expect(errHtml).toContain('failed')

  const editDiffHtml = renderToStaticMarkup(
    createElement(EditDiffView, {
      input: {
        path: 'a.ts',
        edits: [
          { oldText: 'old1', newText: 'new1' },
          { oldText: 'old2', newText: 'new2' },
        ],
      },
    }),
  )
  expect(editDiffHtml).toContain('old1')
  expect(editDiffHtml).toContain('new1')
  expect(editDiffHtml).toContain('old2')
  expect(editDiffHtml).toContain('new2')
  expect(editDiffHtml).not.toContain('&quot;edits&quot;')

  const liveHtml = renderToStaticMarkup(
    createElement(LiveStreamTurn, {
      stream: {
        channel: 'local',
        runId: 'r1',
        thinking: '',
        thinkingActive: false,
        tools: [],
        text: '[Safe](https://example.com) [Bad](javascript:alert(1))',
      },
    }),
  )
  expect(liveHtml).toContain('href="https://example.com/"')
  expect(liveHtml).not.toContain('javascript:')

  // Reconciling Lark history clears committed step text from active live stream to prevent duplicates.
  const stripped = stripCommittedStreamTurn(
    {
      'lark-g': {
        channel: 'lark',
        runId: 'r-g',
        text: 'Group answer after cancel.',
        thinking: 'hidden thought',
        thinkingActive: false,
        tools: [],
      },
    },
    'lark-g',
    [
      {
        id: 'm-u',
        sessionId: 'lark-g',
        role: 'user',
        text: 'Question?',
        createdAt: '2026-11-29T10:00:00.000Z',
      },
      {
        id: 'm-a',
        sessionId: 'lark-g',
        role: 'assistant',
        text: 'Group answer after cancel.',
        createdAt: '2026-11-29T10:00:01.000Z',
      },
    ],
  )
  expect(stripped['lark-g']?.text).toBe('')
  expect(stripped['lark-g']?.thinking).toBe('')
})
