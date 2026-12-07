import { expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  extractToolCalls,
  mapStreamDeltaEvent,
  mapStreamRuntimeEvent,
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
  visibleStream,
} from '../src/renderer/session/stream-state.ts'
import {
  applyChannelEventState,
  applyLocalEventState,
  initialSnapshot,
  type LiveFailure,
  mergeSessionMessages,
  reconcileLarkMessagesSnapshot,
  reconcileLocalMessages,
  type Snapshot,
} from '../src/renderer/store-state.ts'
import type { Event, Message } from '../src/shared/bridge.ts'

test('a Local answer is drawn once while it commits, and the next step still streams the same words', () => {
  // One runtime commit reaches the page as two frames — the committed message, then the
  // `message_committed` stream event that clears the live turn (#645). Between the two the page used
  // to hold the answer twice: once as the committed turn, once under the live turn with its caret.
  // The store now hands the step over in the same publish as the message, so no render can show
  // both, and it keys on the commit and its run rather than on the words.
  const sessionId = 'local-645'
  const runId = 'run-645'
  const answer = 'Second answer'
  const committed: Message = {
    id: 'a-645',
    sessionId,
    role: 'assistant',
    text: answer,
    createdAt: '2026-12-02T00:00:02.000Z',
  }

  // The publish plumbing store.ts runs, kept to the fields this sequence touches.
  let snapshot: Snapshot = initialSnapshot
  const attempts = new Map<string, LiveFailure>()
  const publish = (change: Partial<Snapshot>) => {
    snapshot = { ...snapshot, ...change }
  }
  const mergeMessages = (
    id: string,
    incoming: Message[],
    handedOver?: Record<string, LiveStreamState>,
  ) => {
    publish({
      ...(handedOver ? { streams: handedOver } : {}),
      messages: {
        ...snapshot.messages,
        [id]: mergeSessionMessages(snapshot.messages[id] ?? [], incoming),
      },
    })
  }
  const apply = (event: Event) => {
    if (event.type === 'stream') {
      publish(
        applyStreamEvent({
          streams: snapshot.streams,
          messages: snapshot.messages,
          finishedRuns: snapshot.finishedRuns,
          channel: event.channel,
          event: event.value,
        }),
      )
      return
    }
    if (event.type === 'local') {
      applyLocalEventState({
        value: event.value,
        snapshot,
        attempts,
        publish,
        mergeSessions: () => {},
        mergeMessages,
      })
    }
  }

  // How many times the page would show those words: the committed turn, plus the live turn.
  const drawn = () => {
    const committedCount = (snapshot.messages[sessionId] ?? []).filter(
      (message) => message.text.trim() === answer,
    ).length
    const live = visibleStream(
      snapshot.streams,
      sessionId,
      snapshot.messages[sessionId] ?? [],
    )
    return committedCount + (live?.text.includes(answer) ? 1 : 0)
  }

  apply({
    type: 'stream',
    channel: 'local',
    value: { type: 'run_started', sessionId, runId },
  })
  apply({
    type: 'stream',
    channel: 'local',
    value: { type: 'text_delta', sessionId, runId, delta: 'Second ' },
  })
  apply({
    type: 'stream',
    channel: 'local',
    value: { type: 'text_delta', sessionId, runId, delta: 'answer' },
  })
  // While it streams it is on screen once, under the live turn.
  expect(drawn()).toBe(1)

  apply({
    type: 'local',
    channel: 'local',
    value: {
      version: 1,
      id: 'evt-4',
      time: '2026-12-02T00:00:02.000Z',
      sessionId,
      runId,
      type: 'message',
      data: committed,
    },
  })
  // The frame that used to draw it twice: the committed turn replaced the live copy as it landed.
  expect(drawn()).toBe(1)

  apply({
    type: 'stream',
    channel: 'local',
    value: {
      type: 'message_committed',
      sessionId,
      runId,
      messageId: committed.id,
      role: 'assistant',
    },
  })
  expect(drawn()).toBe(1)

  // A tool runs and the model writes the next step with the same words. Nothing compares text, so
  // the new step is drawn even though the session already holds an assistant message saying it.
  apply({
    type: 'stream',
    channel: 'local',
    value: {
      type: 'tool_started',
      sessionId,
      runId,
      toolCallId: 't-645',
      toolName: 'read',
    },
  })
  apply({
    type: 'stream',
    channel: 'local',
    value: {
      type: 'tool_finished',
      sessionId,
      runId,
      toolCallId: 't-645',
      toolName: 'read',
      isError: false,
    },
  })
  apply({
    type: 'stream',
    channel: 'local',
    value: { type: 'text_delta', sessionId, runId, delta: 'Second ' },
  })
  apply({
    type: 'stream',
    channel: 'local',
    value: { type: 'text_delta', sessionId, runId, delta: 'answer' },
  })
  expect(
    visibleStream(
      snapshot.streams,
      sessionId,
      snapshot.messages[sessionId] ?? [],
    )?.text,
  ).toBe(answer)
  expect(
    (snapshot.messages[sessionId] ?? []).filter(
      (message) => message.text.trim() === answer,
    ),
  ).toHaveLength(1)
})

test('a replayed Local run deduplicates its own answer, then streams the next step whole', () => {
  // The production sequence: the host attaches mid-run (run_started with reset, buffered deltas
  // replayed), the step it replayed commits, a tool runs, and the model streams the next step, which
  // opens with the words of the committed one. The replay must not be drawn twice, and the new step
  // must not lose its opening (PR #623 review, rounds 1 and 2).
  let streams: Record<string, LiveStreamState> = {}
  let messages: Record<string, Message[]> = {
    'local-2': [
      {
        id: 'u-1',
        sessionId: 'local-2',
        role: 'user',
        text: 'Check the build',
        createdAt: '2026-11-29T10:00:00.000Z',
      },
      {
        id: 'a-1',
        sessionId: 'local-2',
        role: 'assistant',
        text: 'Status:',
        createdAt: '2026-11-29T10:00:01.000Z',
      },
    ],
  }
  let finishedRuns: FinishedRunsPatch = {}

  const apply = (event: Parameters<typeof applyStreamEvent>[0]['event']) => {
    ;({ streams, messages, finishedRuns } = applyStreamEvent({
      streams,
      messages,
      finishedRuns,
      channel: 'local',
      event,
    }))
  }

  apply({
    type: 'run_started',
    sessionId: 'local-2',
    runId: 'run-2',
    reset: true,
  })
  apply({
    type: 'text_delta',
    sessionId: 'local-2',
    runId: 'run-2',
    delta: 'Status:',
  })
  // The host marks where the replay ends; the replayed text is remembered verbatim.
  apply({ type: 'replay_end', sessionId: 'local-2', runId: 'run-2' })
  expect(streams['local-2']?.replayed).toBe('Status:')
  // The session already carries this answer as a message, so the replayed copy is not drawn…
  expect(visibleStream(streams, 'local-2', messages['local-2']!)?.text).toBe('')
  // …and while that message has not loaded yet it is still drawn, because the reader has not seen
  // it anywhere else. The decision belongs at render time for exactly this reason: history loads on
  // its own schedule, which is how the packaged pass drew it twice after the first attempt.
  expect(
    visibleStream(
      streams,
      'local-2',
      messages['local-2']!.filter((message) => message.id !== 'a-1'),
    )?.text,
  ).toBe('Status:')

  // The step commits, a tool runs, and the model writes the next step.
  apply({
    type: 'message_committed',
    sessionId: 'local-2',
    runId: 'run-2',
    messageId: 'a-2',
    role: 'assistant',
  })
  apply({
    type: 'tool_started',
    sessionId: 'local-2',
    runId: 'run-2',
    toolCallId: 't-1',
    toolName: 'read',
  })
  apply({
    type: 'tool_finished',
    sessionId: 'local-2',
    runId: 'run-2',
    toolCallId: 't-1',
    toolName: 'read',
    isError: false,
  })
  apply({
    type: 'text_delta',
    sessionId: 'local-2',
    runId: 'run-2',
    delta: 'Status:',
  })
  // The new step opens with the words of the committed one. Everything after the replay boundary
  // is live, so the chunk is on screen immediately (#623 review round 3).
  expect(visibleStream(streams, 'local-2', messages['local-2']!)?.text).toBe(
    'Status:',
  )
  apply({
    type: 'text_delta',
    sessionId: 'local-2',
    runId: 'run-2',
    delta: '\nAll checks passed.',
  })
  expect(visibleStream(streams, 'local-2', messages['local-2']!)?.text).toBe(
    'Status:\nAll checks passed.',
  )
  // Once it is committed too, it stops being drawn live.
  apply({
    type: 'message_committed',
    sessionId: 'local-2',
    runId: 'run-2',
    messageId: 'a-3',
    role: 'assistant',
  })
  expect(visibleStream(streams, 'local-2', messages['local-2']!)?.text).toBe('')
})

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

  // Suffix word coincidence must NOT erase a fresh step's text.
  const suffixPreserved = stripCommittedStreamTurn(
    {
      'lark-g': {
        channel: 'lark',
        runId: 'r-g',
        text: 'passed',
        thinking: '',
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
        text: 'Check?',
        createdAt: '2026-11-29T10:00:00.000Z',
      },
      {
        id: 'm-a',
        sessionId: 'lark-g',
        role: 'assistant',
        text: 'Check passed',
        createdAt: '2026-11-29T10:00:01.000Z',
      },
    ],
  )
  expect(suffixPreserved['lark-g']?.text).toBe('passed')

  // A history read that finds the committed reply behind an earlier step strips only that tail,
  // so the answer does not render twice while the earlier text keeps its own commit.
  const trailingStrip = stripCommittedStreamTurn(
    {
      'lark-t': {
        channel: 'lark',
        runId: 'r-t',
        text: 'Which colour should I use?\n\nBlue it is.',
        thinking: '',
        thinkingActive: false,
        tools: [],
      },
    },
    'lark-t',
    [
      {
        id: 'm-u2',
        sessionId: 'lark-t',
        role: 'user',
        text: 'Blue',
        createdAt: '2026-11-29T10:00:02.000Z',
      },
      {
        id: 'm-a2',
        sessionId: 'lark-t',
        role: 'assistant',
        text: 'Blue it is.',
        createdAt: '2026-11-29T10:00:03.000Z',
      },
    ],
  )
  expect(trailingStrip['lark-t']?.text).toBe('Which colour should I use?')

  // reconcileLocalMessages preserves live running tool state across history reloads.
  const reconciled = reconcileLocalMessages(
    [
      {
        id: 'm-tool',
        sessionId: 's1',
        role: 'assistant',
        text: '',
        createdAt: '2026-11-29T10:00:01.000Z',
        tools: [
          {
            id: 'tc-run',
            name: 'bash',
            input: { command: 'sleep 2' },
            output: 'running line\n',
            status: 'running',
          },
        ],
      },
    ],
    [
      {
        id: 'm-tool',
        sessionId: 's1',
        role: 'assistant',
        text: '',
        createdAt: '2026-11-29T10:00:01.000Z',
        tools: [
          {
            id: 'tc-run',
            name: 'bash',
            input: { command: 'sleep 2' },
            status: 'pending',
          },
        ],
      },
    ],
  )
  expect(reconciled[0]?.tools?.[0]).toMatchObject({
    status: 'running',
    output: 'running line\n',
  })
})

test('a Lark commit trims its step so a fresh identical chunk is visible and the #619 duplicate stays suppressed', () => {
  // A Lark commit names the step it covers and the reducer trims exactly that block (#625). The
  // committed answer is no longer left in the live buffer, so the #619 duplicate stays suppressed
  // without a render-time equality check, and a fresh step repeating the same words is visible on
  // its first chunk.
  const larkCommitted = [
    {
      id: 'lk-a1',
      sessionId: 'lark-1',
      role: 'assistant' as const,
      text: 'Status:',
      createdAt: '2026-11-29T10:00:06.000Z',
    },
  ]
  const afterCommit = applyStreamEvent({
    streams: {
      'lark-1': {
        channel: 'lark',
        runId: 'r-lark',
        text: 'Status:',
        thinking: '',
        thinkingActive: false,
        tools: [],
      },
    },
    messages: {},
    channel: 'lark',
    event: {
      type: 'message_committed',
      sessionId: 'lark-1',
      runId: 'r-lark',
      messageId: 'lk-a1',
      role: 'assistant',
      text: 'Status:',
    },
  })
  expect(afterCommit.streams['lark-1']?.text).toBe('')
  expect(
    visibleStream(afterCommit.streams, 'lark-1', larkCommitted)?.text,
  ).toBe('')

  const freshStep = applyStreamEvent({
    streams: afterCommit.streams,
    messages: {},
    channel: 'lark',
    event: {
      type: 'text_delta',
      sessionId: 'lark-1',
      runId: 'r-lark',
      delta: 'Status:',
    },
  })
  expect(freshStep.streams['lark-1']?.text).toBe('Status:')
  expect(visibleStream(freshStep.streams, 'lark-1', larkCommitted)?.text).toBe(
    'Status:',
  )

  // A commit trims only its own block; text streamed after it stays whole.
  const tailCommit = applyStreamEvent({
    streams: {
      'lark-2': {
        channel: 'lark',
        runId: 'r-tail',
        text: 'Status:\n\nFresh answer',
        thinking: '',
        thinkingActive: false,
        tools: [],
      },
    },
    messages: {},
    channel: 'lark',
    event: {
      type: 'message_committed',
      sessionId: 'lark-2',
      runId: 'r-tail',
      messageId: 'lk-tail',
      role: 'assistant',
      text: 'Status:',
    },
  })
  expect(tailCommit.streams['lark-2']?.text).toBe('Fresh answer')

  // A buffer that still holds an earlier step in front of the committed one trims the committed
  // tail, so the answer is not drawn both live and as its message.
  const suffixCommit = applyStreamEvent({
    streams: {
      'lark-suffix': {
        channel: 'lark',
        runId: 'r-suffix',
        text: 'Which colour should I use?\n\nBlue it is.',
        thinking: '',
        thinkingActive: false,
        tools: [],
      },
    },
    messages: {},
    channel: 'lark',
    event: {
      type: 'message_committed',
      sessionId: 'lark-suffix',
      runId: 'r-suffix',
      messageId: 'lk-suffix',
      role: 'assistant',
      text: 'Blue it is.',
    },
  })
  expect(suffixCommit.streams['lark-suffix']?.text).toBe(
    'Which colour should I use?',
  )

  // A Local run never consults committed messages: its buffer only ever holds uncommitted text.
  expect(
    visibleStream(
      {
        'local-1': {
          channel: 'local',
          runId: 'r-local',
          text: 'Status:',
          thinking: '',
          thinkingActive: false,
          tools: [],
        },
      },
      'local-1',
      larkCommitted.map((m) => ({ ...m, sessionId: 'local-1' })),
    )?.text,
  ).toBe('Status:')
})

test('a Lark history refresh strips a committed tail only when the read brought that message', () => {
  const sessionId = 'lark-refresh'
  const previous: Message[] = [
    {
      id: 'lr-u1',
      sessionId,
      role: 'user',
      text: 'Blue',
      createdAt: '2026-12-07T05:00:00.000Z',
    },
    {
      id: 'lr-a1',
      sessionId,
      role: 'assistant',
      text: 'Blue it is.',
      createdAt: '2026-12-07T05:00:01.000Z',
    },
  ]
  const freshStep: LiveStreamState = {
    channel: 'lark',
    runId: 'r-refresh',
    text: 'I checked the setting.\nBlue it is.',
    thinking: '',
    thinkingActive: false,
    tools: [],
  }
  const withStream = {
    ...initialSnapshot,
    messages: { [sessionId]: previous },
    streams: { [sessionId]: freshStep },
  } satisfies Snapshot

  // An unchanged read says nothing about the live step: a fresh step may repeat the last answer's
  // words, so its text must survive the refresh (#625).
  const unchanged = reconcileLarkMessagesSnapshot(
    withStream,
    sessionId,
    previous,
  )
  expect(unchanged.streams?.[sessionId]?.text).toBe(
    'I checked the setting.\nBlue it is.',
  )

  // The same holds when the fresh step is exactly the older reply.
  const exactRepeat = reconcileLarkMessagesSnapshot(
    {
      ...withStream,
      streams: { [sessionId]: { ...freshStep, text: 'Blue it is.' } },
    },
    sessionId,
    previous,
  )
  expect(exactRepeat.streams?.[sessionId]?.text).toBe('Blue it is.')

  // A "show earlier" backfill prepends old rows; it is not evidence about the live step either.
  const older: Message = {
    id: 'lr-a0',
    sessionId,
    role: 'assistant',
    text: 'Blue it is.',
    createdAt: '2026-12-07T04:59:00.000Z',
  }
  const backfilled = reconcileLarkMessagesSnapshot(withStream, sessionId, [
    older,
    ...previous,
  ])
  expect(backfilled.streams?.[sessionId]?.text).toBe(
    'I checked the setting.\nBlue it is.',
  )

  // A read that lands the new committed reply trims exactly that tail, keeping the fresh prefix.
  const nextReply: Message = {
    id: 'lr-a2',
    sessionId,
    role: 'assistant',
    text: 'Blue it is.',
    createdAt: '2026-12-07T05:00:03.000Z',
  }
  const arrived = reconcileLarkMessagesSnapshot(withStream, sessionId, [
    ...previous,
    nextReply,
  ])
  expect(arrived.streams?.[sessionId]?.text).toBe('I checked the setting.')
})

test('a window that attaches mid-run still streams a fresh repeat of an earlier row (#625)', () => {
  const sessionId = 'lark-attach'
  // An earlier step of the same run is already in history, committed before this window attached.
  const earlier: Message = {
    id: 'lk-attach-1',
    sessionId,
    role: 'assistant',
    text: 'Status:',
    createdAt: '2026-12-07T06:00:00.000Z',
  }
  // `run_started(reset)` from hydration starts an empty stream; the replay carries no text, so the
  // next delta is genuinely new output even though it repeats the earlier row word for word.
  let snapshot: Partial<Snapshot> = applyStreamEvent({
    streams: {},
    messages: {},
    channel: 'lark',
    event: {
      type: 'run_started',
      sessionId,
      runId: 'r-attach',
      reset: true,
    },
  })
  snapshot = applyStreamEvent({
    streams: snapshot.streams ?? {},
    messages: {},
    channel: 'lark',
    event: { type: 'replay_end', sessionId, runId: 'r-attach' },
  })
  const fresh = applyStreamEvent({
    streams: snapshot.streams ?? {},
    messages: {},
    channel: 'lark',
    event: {
      type: 'text_delta',
      sessionId,
      runId: 'r-attach',
      delta: 'Status:',
    },
  })
  expect(visibleStream(fresh.streams, sessionId, [earlier])?.text).toBe(
    'Status:',
  )
})

test('a commit retires exactly the delta frames it covers, by cursor rather than text (#625)', () => {
  const sessionId = 'lark-watermark'
  const apply = (
    streams: Record<string, LiveStreamState>,
    event: Extract<Event, { type: 'stream' }>['value'],
  ) =>
    applyStreamEvent({ streams, messages: {}, channel: 'lark', event }).streams[
      sessionId
    ]

  const delta = (seq: number, text: string) => ({
    type: 'text_delta' as const,
    sessionId,
    runId: 'r-watermark',
    delta: text,
    seq,
  })

  // Observed group ordering after the host fix: the commit boundary arrives first, then the row,
  // then a late delta of the step the commit already retired. It must not repaint.
  let streams: Record<string, LiveStreamState> = {}
  const start = apply(streams, {
    type: 'run_started',
    sessionId,
    runId: 'r-watermark',
    reset: true,
  })
  streams = { [sessionId]: start! }
  streams = {
    [sessionId]: apply(streams, delta(4, 'Group answer '))!,
  }
  streams = { [sessionId]: apply(streams, delta(5, 'after cancel.'))! }
  streams = {
    [sessionId]: apply(streams, {
      type: 'message_committed',
      sessionId,
      runId: 'r-watermark',
      messageId: 'lk-wm-1',
      role: 'assistant',
      text: 'Group answer after cancel.',
      deltaSeq: 5,
    })!,
  }
  expect(streams[sessionId]?.text).toBe('')
  streams = { [sessionId]: apply(streams, delta(5, 'after cancel.'))! }
  expect(streams[sessionId]?.text).toBe('')
  const row: Message = {
    id: 'lk-wm-1',
    sessionId,
    role: 'assistant',
    text: 'Group answer after cancel.',
    createdAt: '2026-12-07T08:00:00.000Z',
  }
  expect(visibleStream(streams, sessionId, [row])?.text).toBe('')

  // A genuinely new step after that commit has a higher cursor and is drawn, even when it repeats
  // the committed words verbatim.
  streams = { [sessionId]: apply(streams, delta(6, 'after cancel.'))! }
  expect(visibleStream(streams, sessionId, [row])?.text).toBe('after cancel.')

  // A replayed commit carries no cursor (another process's frames are not comparable). The buffer
  // it names is trimmed by text, and deltas after it are fresh.
  const replay = apply(
    {
      [sessionId]: {
        channel: 'lark',
        runId: 'r-restart',
        text: 'Status:',
        thinking: '',
        thinkingActive: false,
        tools: [],
      },
    },
    {
      type: 'message_committed',
      sessionId,
      runId: 'r-restart',
      messageId: 'lk-wm-2',
      role: 'assistant',
      text: 'Status:',
    },
  )
  expect(replay?.text).toBe('')
  const restarted = apply(
    { [sessionId]: replay! },
    {
      type: 'text_delta',
      sessionId,
      runId: 'r-restart',
      delta: 'Status:',
      seq: 1,
    },
  )
  expect(restarted?.text).toBe('Status:')
})

test('the observed row-then-delta-then-commit ordering converges on one drawn reply', () => {
  const sessionId = 'lark-observed'
  let streams: Record<string, LiveStreamState> = {}
  const row: Message = {
    id: 'om-observed',
    sessionId,
    role: 'assistant',
    text: 'Group answer after cancel.',
    createdAt: '2026-12-07T08:10:00.000Z',
  }
  const apply = (value: Extract<Event, { type: 'stream' }>['value']) => {
    streams = applyStreamEvent({
      streams,
      messages: {},
      channel: 'lark',
      event: value,
    }).streams
  }

  apply({ type: 'run_started', sessionId, runId: 'r-obs', reset: true })
  // The history read returns the committed row first; the live turn is empty, so only the row shows.
  expect(visibleStream(streams, sessionId, [row])?.text).toBe('')
  // Then the step's delta arrives late and briefly paints the same words live.
  apply({
    type: 'text_delta',
    sessionId,
    runId: 'r-obs',
    delta: 'Group answer after cancel.',
    seq: 5,
  })
  expect(visibleStream(streams, sessionId, [row])?.text).toBe(
    'Group answer after cancel.',
  )
  // The commit frame names the same cursor, so the live copy is retired...
  apply({
    type: 'message_committed',
    sessionId,
    runId: 'r-obs',
    messageId: 'om-observed',
    role: 'assistant',
    text: 'Group answer after cancel.',
    deltaSeq: 5,
  })
  expect(visibleStream(streams, sessionId, [row])?.text).toBe('')
  // ...and a second copy of that frame can no longer repaint it.
  apply({
    type: 'text_delta',
    sessionId,
    runId: 'r-obs',
    delta: 'Group answer after cancel.',
    seq: 5,
  })
  expect(visibleStream(streams, sessionId, [row])?.text).toBe('')
  expect(streams[sessionId]?.committedThroughSeq).toBe(5)

  // A new step of the same run continues above the watermark and is streamed whole.
  apply({
    type: 'text_delta',
    sessionId,
    runId: 'r-obs',
    delta: 'Group answer after cancel.',
    seq: 6,
  })
  expect(visibleStream(streams, sessionId, [row])?.text).toBe(
    'Group answer after cancel.',
  )
})

test('a message_committed stream frame carries the delta cursor it covers', () => {
  const frame = mapStreamRuntimeEvent({
    type: 'message_committed',
    seq: 42,
    sessionId: 's-frame',
    projectId: null,
    timestamp: '2026-12-07T08:10:00.000Z',
    runId: 'r-frame',
    messageId: 'm-frame',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'Hello' }],
    },
    deltaSeq: 7,
  } as never)
  expect(frame).toMatchObject({
    type: 'message_committed',
    text: 'Hello',
    deltaSeq: 7,
  })

  const delta = mapStreamDeltaEvent(
    {
      type: 'text_delta',
      seq: 7,
      sessionId: 's-frame',
      runId: 'r-frame',
      contentIndex: 0,
      delta: 'Hello',
    },
    'lark',
  )
  expect(delta).toMatchObject({ value: { type: 'text_delta', seq: 7 } })
})

test('a commit frame that lands before its row leaves the row alone on screen', () => {
  const sessionId = 'lark-pair'
  // The pairing Liam asked for: commit frame (with its cursor) → row in `messages` → nothing live.
  const committed = applyStreamEvent({
    streams: {
      [sessionId]: {
        channel: 'lark',
        runId: 'r-pair',
        text: 'Group answer after cancel.',
        thinking: '',
        thinkingActive: false,
        tools: [],
        textChunks: [
          { seq: 4, end: 'Group answer '.length },
          { seq: 5, end: 'Group answer after cancel.'.length },
        ],
      },
    },
    messages: {},
    channel: 'lark',
    event: {
      type: 'message_committed',
      sessionId,
      runId: 'r-pair',
      messageId: 'lk-pair-1',
      role: 'assistant',
      text: 'Group answer after cancel.',
      deltaSeq: 5,
    },
  })
  const row: Message = {
    id: 'lk-pair-1',
    sessionId,
    role: 'assistant',
    text: 'Group answer after cancel.',
    createdAt: '2026-12-07T08:20:00.000Z',
  }
  expect(visibleStream(committed.streams, sessionId, [row])?.text).toBe('')
  expect(
    visibleStream(committed.streams, sessionId, [row])?.tools ?? [],
  ).toEqual([])
})
