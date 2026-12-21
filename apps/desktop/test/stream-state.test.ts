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

test('a replayed Local run draws the active buffered step, then streams the next step whole', () => {
  // The production sequence: the host attaches mid-run (run_started with reset, buffered deltas
  // replayed), the step it replayed commits, a tool runs, and the model streams the next step, which
  // opens with the words of the committed one. The snapshot is the runtime's active uncommitted
  // step, so it stays drawn even when it repeats an earlier answer; a snapshot that crossed a
  // commit is withheld by the dispatcher before it reaches here (see the dispatcher suite, #625).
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
  // The host marks where the replay ends. The boundary decides nothing: this snapshot is the active
  // step, so it is drawn even though the session already holds the same words.
  apply({ type: 'replay_end', sessionId: 'local-2', runId: 'run-2' })
  expect(visibleStream(streams, 'local-2', messages['local-2']!)?.text).toBe(
    'Status:',
  )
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

test('a Lark live_turn_patch drops stale/duplicate revisions and applies subsequent revisions cleanly', () => {
  let streams: Record<string, LiveStreamState> = {}
  let messages: Record<string, Message[]> = {}
  const apply = (event: Parameters<typeof applyStreamEvent>[0]['event']) => {
    ;({ streams, messages } = applyStreamEvent({
      streams,
      messages,
      channel: 'lark',
      event,
    }))
  }

  apply({
    type: 'live_turn_patch',
    sessionId: 'lark-d',
    baseRevision: 0,
    revision: 1,
    durableThroughSeq: 1,
    patch: { kind: 'run_started', runId: 'run-d' },
  })
  apply({
    type: 'live_turn_patch',
    sessionId: 'lark-d',
    baseRevision: 1,
    revision: 2,
    durableThroughSeq: 1,
    patch: {
      kind: 'deltas',
      runId: 'run-d',
      ops: [{ kind: 'text_delta', contentIndex: 0, delta: 'Status:' }],
    },
  })
  apply({
    type: 'live_turn_patch',
    sessionId: 'lark-d',
    baseRevision: 2,
    revision: 3,
    durableThroughSeq: 2,
    patch: {
      kind: 'step_committed',
      runId: 'run-d',
      messageId: 'm-17',
      role: 'assistant',
      committedToolIds: [],
      stepText: 'Status:',
      stepThinking: '',
      stepBlocks: [{ type: 'text', text: 'Status:', index: 0 }],
    },
  })

  // Stale/duplicate patch at revision <= 3 is ignored without duplicating the closed step.
  apply({
    type: 'live_turn_patch',
    sessionId: 'lark-d',
    baseRevision: 1,
    revision: 2,
    durableThroughSeq: 1,
    patch: {
      kind: 'deltas',
      runId: 'run-d',
      ops: [{ kind: 'text_delta', contentIndex: 0, delta: 'Status:' }],
    },
  })
  expect(visibleStream(streams, 'lark-d', [])?.text).toBe('Status:')

  // Revision 4 belongs to the next step and is drawn.
  apply({
    type: 'live_turn_patch',
    sessionId: 'lark-d',
    baseRevision: 3,
    revision: 4,
    durableThroughSeq: 2,
    patch: {
      kind: 'deltas',
      runId: 'run-d',
      ops: [
        {
          kind: 'text_delta',
          contentIndex: 0,
          delta: 'Status: all checks passed.',
        },
      ],
    },
  })
  expect(visibleStream(streams, 'lark-d', [])?.text).toBe(
    'Status:\n\nStatus: all checks passed.',
  )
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

  // A legacy row can retire a prefix while the open step is still streaming.
  const legacy = stripCommittedStreamTurn(
    {
      g: {
        channel: 'lark',
        runId: 'r',
        text: 'old\n\nnext',
        thinking: '',
        thinkingActive: false,
        tools: [],
        blocks: [{ type: 'text', text: 'next', index: 0 }],
        pendingCommits: [
          {
            messageId: 'old',
            text: 'old',
            thinking: '',
            blocks: [{ type: 'text', text: 'old', index: 0 }],
          },
        ],
      },
    },
    'g',
    [
      {
        id: 'early',
        role: 'assistant',
        sessionId: 'g',
        text: 'old',
        createdAt: '',
      },
    ],
  )
  const continued = applyStreamEvent({
    streams: legacy,
    channel: 'lark',
    messages: {},
    event: {
      type: 'text_delta',
      sessionId: 'g',
      runId: 'r',
      delta: ' word',
      contentIndex: 0,
    },
  })
  const html = renderToStaticMarkup(
    createElement(LiveStreamTurn, {
      sessionId: 'g',
      stream: continued.streams.g,
    }),
  )
  // Strip markup so utility class names (e.g. font-bold) do not match rendered reply text.
  const text = html.replace(/<[^>]+>/g, '')
  expect(text).toContain('next word')
  expect(text).not.toContain('old')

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

  // A Lark commit keeps the step's text as a preview until its history row lands (#619). The row
  // carries the persisted assistant message ID, so the preview retires by identity: only the step
  // that committed disappears, and a fresh step repeating those words stays visible.
  const larkSessionId = 'lark-1'
  const larkRunId = 'r-lark'
  const larkCommit = (messageId: string) =>
    applyStreamEvent({
      streams: larkSnapshot.streams,
      messages: larkSnapshot.messages,
      channel: 'lark',
      event: {
        type: 'message_committed' as const,
        sessionId: larkSessionId,
        runId: larkRunId,
        messageId,
        role: 'assistant' as const,
      },
    })
  let larkSnapshot: Snapshot = {
    ...initialSnapshot,
    streams: {
      [larkSessionId]: {
        channel: 'lark',
        runId: larkRunId,
        text: 'Status:',
        thinking: '',
        thinkingActive: false,
        tools: [],
      },
    },
  }
  larkSnapshot = {
    ...larkSnapshot,
    ...larkCommit('persisted-a1'),
  }
  // The preview stays until the row lands, so the answer never flickers away.
  expect(visibleStream(larkSnapshot.streams, larkSessionId, [])?.text).toBe(
    'Status:',
  )
  larkSnapshot = {
    ...larkSnapshot,
    ...reconcileLarkMessagesSnapshot(larkSnapshot, larkSessionId, [
      {
        id: 'lk-u1',
        sessionId: larkSessionId,
        role: 'user',
        text: 'Check?',
        createdAt: '2026-11-29T10:00:05.000Z',
      },
      {
        id: 'lk-a1',
        sessionId: larkSessionId,
        role: 'assistant',
        text: 'Status:',
        createdAt: '2026-11-29T10:00:06.000Z',
        sourceMessageId: 'persisted-a1',
      },
    ]),
  }
  // The exact committed span is retired in the same publish that admits the row (#619), and the
  // next step repeating the same words is drawn immediately.
  expect(
    visibleStream(
      larkSnapshot.streams,
      larkSessionId,
      larkSnapshot.messages[larkSessionId]!,
    )?.text,
  ).toBe('')
  larkSnapshot = {
    ...larkSnapshot,
    ...applyStreamEvent({
      streams: larkSnapshot.streams,
      messages: larkSnapshot.messages,
      channel: 'lark',
      event: {
        type: 'text_delta',
        sessionId: larkSessionId,
        runId: larkRunId,
        seq: 18,
        delta: 'Status:',
      },
    }),
  }
  expect(
    visibleStream(
      larkSnapshot.streams,
      larkSessionId,
      larkSnapshot.messages[larkSessionId]!,
    )?.text,
  ).toBe('Status:')

  // A history refresh containing a modern row never text-trims a fresh step with the same words.
  const modernRow = {
    id: 'lk-a2',
    sessionId: 'lark-2',
    role: 'assistant' as const,
    text: 'Status:',
    createdAt: '2026-11-29T10:00:07.000Z',
    sourceMessageId: 'persisted-a2',
  }
  // Commit A retires by identity while its row is on screen…
  let modern: Snapshot = {
    ...initialSnapshot,
    messages: { 'lark-2': [modernRow] },
    streams: {
      'lark-2': {
        channel: 'lark',
        runId: 'r-lark-2',
        text: 'Status:',
        thinking: '',
        thinkingActive: false,
        tools: [],
      },
    },
  }
  modern = {
    ...modern,
    ...applyStreamEvent({
      streams: modern.streams,
      messages: modern.messages,
      channel: 'lark',
      event: {
        type: 'message_committed',
        sessionId: 'lark-2',
        runId: 'r-lark-2',
        messageId: 'persisted-a2',
        role: 'assistant',
      },
    }),
  }
  expect(modern.streams['lark-2']?.text).toBe('')
  // …then the next step repeats the words and a refresh re-admits the old row.
  modern = {
    ...modern,
    ...applyStreamEvent({
      streams: modern.streams,
      messages: modern.messages,
      channel: 'lark',
      event: {
        type: 'text_delta',
        sessionId: 'lark-2',
        runId: 'r-lark-2',
        seq: 18,
        delta: 'Status:',
      },
    }),
  }
  const modernRefresh = reconcileLarkMessagesSnapshot(modern, 'lark-2', [
    modernRow,
  ])
  expect(modernRefresh.streams['lark-2']?.text).toBe('Status:')

  // A Local run never consults messages: its buffer only ever holds text that has not committed.
  expect(
    visibleStream(
      {
        'local-1': {
          channel: 'local',
          runId: 'r-lark',
          text: 'Status:',
          thinking: '',
          thinkingActive: false,
          tools: [],
        },
      },
      'local-1',
      [],
    )?.text,
  ).toBe('Status:')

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

test('resuming an approved tool on the same runId updates its committed card from pending to done', () => {
  const sessionId = 's-approval'
  const runId = 'run-approval-1'
  const toolCallId = 'tc-ext-1'
  const pendingMsg: Message = {
    id: 'msg-tool-call',
    sessionId,
    role: 'assistant',
    text: '',
    createdAt: '2026-12-08T00:00:01.000Z',
    tools: [
      {
        id: toolCallId,
        name: 'bash',
        input: { command: 'printf VELA_APPROVAL_684' },
        status: 'pending',
      },
    ],
  }

  const suspendedStream = mapStreamRuntimeEvent({
    seq: 10,
    sessionId,
    projectId: null,
    timestamp: '2026-12-08T00:00:02.000Z',
    type: 'run_finished',
    runId,
    status: 'waiting_human',
  })
  expect(suspendedStream).toEqual({
    type: 'run_finished',
    sessionId,
    runId,
    suspended: true,
  })

  const terminalStream = mapStreamRuntimeEvent({
    seq: 11,
    sessionId,
    projectId: null,
    timestamp: '2026-12-08T00:00:03.000Z',
    type: 'run_finished',
    runId,
    status: 'completed',
  })
  expect(terminalStream).toEqual({
    type: 'run_finished',
    sessionId,
    runId,
  })

  let state = {
    streams: {} as Record<string, LiveStreamState>,
    messages: { [sessionId]: [pendingMsg] },
    finishedRuns: {} as FinishedRunsPatch,
  }

  state = applyStreamEvent({
    ...state,
    channel: 'local',
    event: suspendedStream!,
  })
  expect(state.finishedRuns[sessionId]).toBeUndefined()

  state = applyStreamEvent({
    ...state,
    channel: 'local',
    event: { type: 'run_started', sessionId, runId },
    nowMs: 1_000,
  })
  state = applyStreamEvent({
    ...state,
    channel: 'local',
    event: {
      type: 'tool_started',
      sessionId,
      runId,
      toolCallId,
      toolName: 'bash',
    },
    nowMs: 1_050,
  })
  expect(state.messages[sessionId]?.[0]?.tools?.[0]?.status).toBe('running')

  state = applyStreamEvent({
    ...state,
    channel: 'local',
    event: {
      type: 'tool_output_delta',
      sessionId,
      runId,
      toolCallId,
      toolName: 'bash',
      delta: 'VELA_APPROVAL_684',
    },
    nowMs: 1_075,
  })
  state = applyStreamEvent({
    ...state,
    channel: 'local',
    event: {
      type: 'tool_finished',
      sessionId,
      runId,
      toolCallId,
      toolName: 'bash',
      isError: false,
      durationMs: 42,
      output: 'VELA_APPROVAL_684',
    },
    nowMs: 1_100,
  })
  expect(state.messages[sessionId]?.[0]?.tools?.[0]).toMatchObject({
    id: toolCallId,
    status: 'done',
    isError: false,
    output: 'VELA_APPROVAL_684',
    durationMs: 42,
  })

  // Terminal run_finished does record the run tombstone and ignores late trailing deltas.
  state = applyStreamEvent({
    ...state,
    channel: 'local',
    event: terminalStream!,
  })
  expect(state.finishedRuns[sessionId]).toEqual([runId])
  state = applyStreamEvent({
    ...state,
    channel: 'local',
    event: { type: 'text_delta', sessionId, runId, delta: 'stale tail' },
  })
  expect(state.streams[sessionId]).toBeUndefined()
})

test('terminal run_finished settles stale running committed tools without affecting suspended or other active runs', () => {
  const sessionId = 's-stale-bash'
  const base = {
    sessionId,
    role: 'assistant' as const,
    text: '',
    createdAt: '2026-12-16T00:00:01.000Z',
  }
  const initialMessages: Record<string, Message[]> = {
    [sessionId]: [
      {
        ...base,
        id: 'm-r1',
        runId: 'run-1',
        tools: [
          { id: 't-done', name: 'bash', status: 'done', output: 'ok' },
          { id: 't-stuck', name: 'bash', status: 'running', output: 'tail' },
        ],
      },
      {
        ...base,
        id: 'm-untagged',
        tools: [{ id: 't-untagged', name: 'bash', status: 'running' }],
      },
      {
        ...base,
        id: 'm-r2',
        runId: 'run-2',
        tools: [{ id: 't-r2', name: 'bash', status: 'running' }],
      },
    ],
  }

  // Suspended run_finished keeps running tools intact.
  const suspended = applyStreamEvent({
    streams: {
      [sessionId]: {
        channel: 'local',
        runId: 'run-1',
        text: '',
        thinking: '',
        thinkingActive: false,
        tools: [],
      },
    },
    messages: initialMessages,
    channel: 'local',
    event: {
      type: 'run_finished',
      sessionId,
      runId: 'run-1',
      suspended: true,
    },
  })
  expect(suspended.messages).toBe(initialMessages)

  // Stale run_finished for run-1 while run-2 is active settles only run-1 (not untagged or run-2).
  const staleWhileOtherActive = applyStreamEvent({
    streams: {
      [sessionId]: {
        channel: 'local',
        runId: 'run-2',
        text: '',
        thinking: '',
        thinkingActive: false,
        tools: [],
      },
    },
    messages: initialMessages,
    channel: 'local',
    event: { type: 'run_finished', sessionId, runId: 'run-1' },
  })
  expect(staleWhileOtherActive.streams[sessionId]?.runId).toBe('run-2')
  expect(staleWhileOtherActive.messages[sessionId]?.[0]?.tools?.[0]).toEqual({
    id: 't-done',
    name: 'bash',
    status: 'done',
    output: 'ok',
  })
  expect(
    staleWhileOtherActive.messages[sessionId]?.[0]?.tools?.[1],
  ).toMatchObject({
    id: 't-stuck',
    status: 'error',
    isError: true,
    output: 'tail',
  })
  expect(
    staleWhileOtherActive.messages[sessionId]?.[1]?.tools?.[0]?.status,
  ).toBe('running')
  expect(
    staleWhileOtherActive.messages[sessionId]?.[2]?.tools?.[0]?.status,
  ).toBe('running')

  // Terminal run_finished with no active stream still settles matching runId and untagged tools.
  const noStream = applyStreamEvent({
    streams: {},
    messages: initialMessages,
    channel: 'local',
    event: { type: 'run_finished', sessionId, runId: 'run-1' },
  })
  expect(noStream.messages[sessionId]?.[0]?.tools?.[1]?.status).toBe('error')
  expect(noStream.messages[sessionId]?.[1]?.tools?.[0]?.status).toBe('error')
  expect(noStream.messages[sessionId]?.[2]?.tools?.[0]?.status).toBe('running')
})

test('replayed tool events preserve durationMs and never fabricate 0ms/1ms when durationMs is absent (#913)', () => {
  const sessionId = 's-replay-dur'
  const runId = 'r-replay-dur'
  let state: ReturnType<typeof applyStreamEvent> = {
    streams: {},
    messages: {
      [sessionId]: [
        {
          id: 'm-committed',
          sessionId,
          runId,
          role: 'assistant',
          text: '',
          createdAt: '2026-12-16T00:00:00.000Z',
          tools: [
            { id: 'c-committed', name: 'bash', status: 'pending' },
            { id: 'c-live', name: 'bash', status: 'pending' },
          ],
        },
      ],
    },
    finishedRuns: {},
  }
  const apply = (
    event: Parameters<typeof applyStreamEvent>[0]['event'],
    nowMs: number,
  ) => {
    state = applyStreamEvent({ ...state, channel: 'local', event, nowMs })
  }
  const durableBase = {
    sessionId,
    runId,
    projectId: null,
    timestamp: '2026-12-16T00:00:08.500Z',
  }

  apply({ type: 'run_started', sessionId, runId, reset: true }, 10_000)

  // Replayed start + replayed finish without durationMs omits durationMs and ToolCard renders no ms/s.
  apply(
    {
      type: 'tool_started',
      sessionId,
      runId,
      toolCallId: 't-missing',
      toolName: 'commandExecution',
      input: 'sleep 8',
      replayed: true,
    },
    10_000,
  )
  apply(
    mapStreamRuntimeEvent(
      {
        ...durableBase,
        seq: 1,
        type: 'tool_finished',
        toolCallId: 't-missing',
        toolName: 'commandExecution',
        isError: false,
      },
      { replayed: true },
    )!,
    10_001,
  )
  const missingTool = state.streams[sessionId]!.tools.find(
    (t) => t.id === 't-missing',
  )!
  expect(missingTool.status).toBe('done')
  expect('durationMs' in missingTool).toBe(false)
  const missingHtml = renderToStaticMarkup(
    createElement(ToolCard, { tool: missingTool, sessionId }),
  )
  expect(missingHtml.replace(/<[^>]+>/g, '')).not.toMatch(/\d+(ms|s)/)

  // Replayed start + replayed finish with explicit durationMs preserves it (including 8.5s).
  apply(
    {
      type: 'tool_started',
      sessionId,
      runId,
      toolCallId: 't-known',
      toolName: 'commandExecution',
      input: 'sleep 8',
      replayed: true,
    },
    10_000,
  )
  apply(
    mapStreamRuntimeEvent(
      {
        ...durableBase,
        seq: 2,
        type: 'tool_finished',
        toolCallId: 't-known',
        toolName: 'commandExecution',
        isError: false,
        durationMs: 8_500,
      },
      { replayed: true },
    )!,
    10_001,
  )
  const knownTool = state.streams[sessionId]!.tools.find(
    (t) => t.id === 't-known',
  )!
  expect(knownTool.durationMs).toBe(8_500)
  expect(
    renderToStaticMarkup(
      createElement(ToolCard, { tool: knownTool, sessionId }),
    ),
  ).toContain('8.5s')

  // Live start followed by replayed finish lacking durationMs does not synthesize elapsed gap.
  apply(
    {
      type: 'tool_started',
      sessionId,
      runId,
      toolCallId: 't-gap',
      toolName: 'commandExecution',
    },
    10_000,
  )
  apply(
    {
      type: 'tool_finished',
      sessionId,
      runId,
      toolCallId: 't-gap',
      toolName: 'commandExecution',
      isError: false,
      replayed: true,
    },
    30_000,
  )
  expect(
    'durationMs' in
      state.streams[sessionId]!.tools.find((t) => t.id === 't-gap')!,
  ).toBe(false)

  // Still-running tool at reattach finishing after replay_end keeps real durationMs, or omits if absent.
  apply(
    {
      type: 'tool_started',
      sessionId,
      runId,
      toolCallId: 't-run-known',
      toolName: 'commandExecution',
      replayed: true,
    },
    10_000,
  )
  apply(
    {
      type: 'tool_started',
      sessionId,
      runId,
      toolCallId: 't-run-missing',
      toolName: 'commandExecution',
      replayed: true,
    },
    10_000,
  )
  apply({ type: 'replay_end', sessionId, runId }, 10_001)
  apply(
    {
      type: 'tool_finished',
      sessionId,
      runId,
      toolCallId: 't-run-known',
      toolName: 'commandExecution',
      isError: false,
      durationMs: 8_300,
    },
    15_000,
  )
  apply(
    {
      type: 'tool_finished',
      sessionId,
      runId,
      toolCallId: 't-run-missing',
      toolName: 'commandExecution',
      isError: false,
    },
    10_002,
  )
  expect(
    state.streams[sessionId]?.tools.find((t) => t.id === 't-run-known')
      ?.durationMs,
  ).toBe(8_300)
  expect(
    'durationMs' in
      state.streams[sessionId]!.tools.find((t) => t.id === 't-run-missing')!,
  ).toBe(false)

  // Committed Local tool: replayed tool_started does not seed startedAt; live tool_started still does.
  apply(
    {
      type: 'tool_started',
      sessionId,
      runId,
      toolCallId: 'c-committed',
      toolName: 'bash',
      replayed: true,
    },
    10_000,
  )
  apply(
    {
      type: 'tool_finished',
      sessionId,
      runId,
      toolCallId: 'c-committed',
      toolName: 'bash',
      isError: false,
    },
    10_001,
  )
  expect('durationMs' in state.messages[sessionId]![0]!.tools![0]!).toBe(false)
  apply(
    {
      type: 'tool_started',
      sessionId,
      runId,
      toolCallId: 'c-live',
      toolName: 'bash',
    },
    10_000,
  )
  apply(
    {
      type: 'tool_finished',
      sessionId,
      runId,
      toolCallId: 'c-live',
      toolName: 'bash',
      isError: false,
    },
    10_450,
  )
  expect(state.messages[sessionId]?.[0]?.tools?.[1]?.durationMs).toBe(450)
})

test('commitLiveStep does not wipe step-2 deltas or live_turn_snapshot when step_committed arrives before local message', () => {
  const sessionId = 'local-race-step2'
  const runId = 'run-race-1'
  const step1Msg: Message = {
    id: 'a-step-1',
    sessionId,
    role: 'assistant',
    text: 'Step 1 finished',
    tools: [{ id: 'tool-1', name: 'bash', status: 'done' }],
    createdAt: '2026-12-21T10:00:01.000Z',
  }

  // Case A: live_turn_patch step_committed + step-2 deltas arrive before { type: 'local', type: 'message' }.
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
      messages: {
        ...snapshot.messages,
        [id]: mergeSessionMessages(snapshot.messages[id] ?? [], incoming),
      },
      ...(handedOver ? { streams: handedOver } : {}),
    })
  }
  const applyStream = (
    event: Parameters<typeof applyStreamEvent>[0]['event'],
  ) => {
    publish(
      applyStreamEvent({
        streams: snapshot.streams,
        messages: snapshot.messages,
        finishedRuns: snapshot.finishedRuns,
        channel: 'local',
        event,
      }),
    )
  }

  applyStream({
    type: 'live_turn_patch',
    sessionId,
    baseRevision: 0,
    revision: 1,
    durableThroughSeq: 1,
    patch: { kind: 'run_started', runId },
  })
  applyStream({
    type: 'live_turn_patch',
    sessionId,
    baseRevision: 1,
    revision: 2,
    durableThroughSeq: 1,
    patch: {
      kind: 'deltas',
      runId,
      ops: [{ kind: 'text_delta', contentIndex: 0, delta: 'Step 1 finished' }],
    },
  })
  applyStream({
    type: 'live_turn_patch',
    sessionId,
    baseRevision: 2,
    revision: 3,
    durableThroughSeq: 2,
    patch: {
      kind: 'step_committed',
      runId,
      messageId: step1Msg.id,
      role: 'assistant',
      committedToolIds: ['tool-1'],
      stepText: 'Step 1 finished',
      stepThinking: '',
      stepBlocks: [{ type: 'text', text: 'Step 1 finished', index: 0 }],
    },
  })
  applyStream({
    type: 'live_turn_patch',
    sessionId,
    baseRevision: 3,
    revision: 4,
    durableThroughSeq: 2,
    patch: {
      kind: 'deltas',
      runId,
      ops: [
        { kind: 'thinking_delta', contentIndex: 0, delta: 'Step 2 thought' },
        { kind: 'text_delta', contentIndex: 1, delta: 'Step 2 reply' },
        {
          kind: 'toolcall_end',
          contentIndex: 2,
          toolCallId: 'tool-2',
          toolName: 'read_file',
        },
      ],
    },
  })

  // Delayed local message commit for step 1 arrives after step 2 is already live.
  applyLocalEventState({
    value: { type: 'message', sessionId, runId, data: step1Msg },
    snapshot,
    attempts,
    publish,
    mergeSessions: () => {},
    mergeMessages,
  })

  const liveAfterStep1Message = visibleStream(
    snapshot.streams,
    sessionId,
    snapshot.messages[sessionId] ?? [],
  )
  expect(liveAfterStep1Message?.revision).toBe(4)
  expect(liveAfterStep1Message?.thinking).toBe('Step 2 thought')
  expect(liveAfterStep1Message?.text).toBe('Step 2 reply')
  expect(liveAfterStep1Message?.tools.map((t) => t.id)).toEqual(['tool-2'])
})

test('commitLiveStep does not wipe live_turn_snapshot when snapshot hydrates before local message', () => {
  const sessionId = 'local-race-snapshot'
  const runId = 'run-race-2'
  const step1Msg: Message = {
    id: 'a-step-1b',
    sessionId,
    role: 'assistant',
    text: 'Step 1 finished',
    tools: [{ id: 'tool-1b', name: 'bash', status: 'done' }],
    createdAt: '2026-12-21T10:00:01.000Z',
  }

  // live_turn_snapshot for step 2 hydrates before delayed { type: 'local', type: 'message' } for step 1.
  let snapB: Snapshot = initialSnapshot
  const publishB = (change: Partial<Snapshot>) => {
    snapB = { ...snapB, ...change }
  }
  const mergeMessagesB = (
    id: string,
    incoming: Message[],
    handedOver?: Record<string, LiveStreamState>,
  ) => {
    publishB({
      messages: {
        ...snapB.messages,
        [id]: mergeSessionMessages(snapB.messages[id] ?? [], incoming),
      },
      ...(handedOver ? { streams: handedOver } : {}),
    })
  }
  publishB(
    applyStreamEvent({
      streams: snapB.streams,
      messages: snapB.messages,
      finishedRuns: snapB.finishedRuns,
      channel: 'local',
      event: {
        type: 'live_turn_snapshot',
        sessionId,
        revision: 4,
        durableThroughSeq: 2,
        liveTurn: {
          sessionId,
          runId,
          revision: 4,
          durableThroughSeq: 2,
          status: 'streaming',
          text: 'Hydrated step 2',
          thinking: 'Hydrated reasoning',
          thinkingActive: false,
          blocks: [
            { type: 'thinking', text: 'Hydrated reasoning', index: 0 },
            { type: 'text', text: 'Hydrated step 2', index: 1 },
          ],
          tools: [{ id: 'tool-2b', name: 'bash', status: 'running' }],
          lastCommittedMessageId: step1Msg.id,
        },
      },
    }),
  )
  applyLocalEventState({
    value: { type: 'message', sessionId, runId, data: step1Msg },
    snapshot: snapB,
    attempts: new Map<string, LiveFailure>(),
    publish: publishB,
    mergeSessions: () => {},
    mergeMessages: mergeMessagesB,
  })
  const liveB = visibleStream(
    snapB.streams,
    sessionId,
    snapB.messages[sessionId] ?? [],
  )
  expect(liveB?.text).toBe('Hydrated step 2')
  expect(liveB?.thinking).toBe('Hydrated reasoning')
  expect(liveB?.tools.map((t) => t.id)).toEqual(['tool-2b'])
})
