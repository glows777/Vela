import { expect, test } from 'bun:test'
import type { StreamDeltaEvent } from '@glows777/vela'
import { mapStreamRuntimeEvent } from '../src/main/runtime-stream.ts'
import {
  createSessionStreamDispatcher,
  type SessionStreamDispatcher,
} from '../src/main/runtime-stream-dispatcher.ts'
import {
  applyStreamEvent,
  visibleStream,
} from '../src/renderer/session/stream-state.ts'
import { readLarkGroupHistory } from '../src/renderer/store-history.ts'
import {
  initialSnapshot,
  reconcileLarkMessagesSnapshot,
  type Snapshot,
} from '../src/renderer/store-state.ts'
import type { Event, Message, StreamEvent } from '../src/shared/bridge.ts'

// The #625 event orders, driven through the real session stream dispatcher and the real renderer
// reducer. Local identity is the delta cursor; Lark identity is the persisted message ID.

const answer = 'Status: all checks passed.'

function row(sessionId: string, id: string, text: string): Message {
  return {
    sessionId,
    id,
    role: 'assistant',
    text,
    createdAt: '2026-12-07T00:00:00Z',
  }
}

function localHarness(sessionId: string, messages: Message[] = []) {
  let state: Snapshot = {
    ...initialSnapshot,
    messages: messages.length > 0 ? { [sessionId]: messages } : {},
  }
  const published: Event[] = []
  const publish = (event: Event) => {
    if (event.type !== 'stream') return
    published.push(event)
    state = {
      ...state,
      ...applyStreamEvent({
        streams: state.streams,
        messages: state.messages,
        finishedRuns: state.finishedRuns,
        channel: 'local',
        event: event.value,
      }),
    }
  }
  const dispatcher: SessionStreamDispatcher = createSessionStreamDispatcher({
    publish,
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
  })
  return {
    dispatcher,
    stream: (
      value: Event extends { type: 'stream'; value: infer V } ? V : never,
    ) => publish({ type: 'stream', channel: 'local', value }),
    visible: () =>
      visibleStream(state.streams, sessionId, state.messages[sessionId] ?? [])
        ?.text,
    resetPublished: () => {
      published.length = 0
    },
    textDeltas: () =>
      published.flatMap((event) =>
        event.type === 'stream' && event.value.type === 'text_delta'
          ? [event.value.delta]
          : [],
      ),
  }
}

function frame(
  sessionId: string,
  runId: string,
  seq: number,
  delta: string,
): StreamDeltaEvent {
  return {
    seq,
    type: 'text_delta',
    sessionId,
    runId,
    contentIndex: 0,
    delta,
  }
}

/** Delivers a commit the way the host does: capture its boundary, then mark it delivered. */
async function deliverCommit(
  harness: ReturnType<typeof localHarness>,
  sessionId: string,
  runId: string,
  eventSeq: number,
): Promise<void> {
  await harness.dispatcher.enqueueDurable(sessionId, eventSeq, async () => {
    harness.dispatcher.noteCommitIngress(sessionId, runId, eventSeq)
    const mapped = mapStreamRuntimeEvent({
      seq: eventSeq,
      sessionId,
      runId,
      projectId: null,
      timestamp: '2026-12-07T00:00:00.000Z',
      type: 'message_committed',
      messageId: `m-${eventSeq}`,
      message: { role: 'assistant', content: answer },
    })
    if (mapped) harness.stream(mapped)
    harness.dispatcher.noteCommitDelivered(sessionId, runId, eventSeq)
  })
}

test('(e) Local: a snapshot above the commit boundary is replayed even when it repeats an answer', async () => {
  const sessionId = 'local-e'
  const runId = 'run-e'
  const committed = [row(sessionId, 'local-a1', answer)]
  const harness = localHarness(sessionId, committed)
  try {
    // The run already committed a step whose last delta was seq 4.
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 4, answer))
    harness.dispatcher.noteCommitIngress(sessionId, runId, 9)
    await deliverCommit(harness, sessionId, runId, 9)
    harness.resetPublished()

    // The active step starts at seq 6 and happens to repeat the committed answer.
    await harness.dispatcher.hydrateSession(sessionId, runId, async () => [
      frame(sessionId, runId, 6, answer),
    ])
    expect(harness.textDeltas()).toEqual([answer])
    expect(harness.visible()).toBe(answer)
  } finally {
    harness.dispatcher.dispose()
  }
})

test('(e) Local: a commit delivered while the first read is in flight keeps the next step', async () => {
  const sessionId = 'local-e2'
  const runId = 'run-e2'
  const harness = localHarness(sessionId, [row(sessionId, 'local-a1', answer)])
  try {
    harness.stream({ type: 'run_started', sessionId, runId })
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 4, answer))
    await harness.dispatcher.enqueueDurable(sessionId, 5, async () => {})
    expect(harness.visible()).toBe(answer)

    // A's boundary is captured at ingress (cursor 4). A commits while hydration waits on its first
    // read, and the runtime is already buffering the next step B at cursor 6.
    harness.dispatcher.noteCommitIngress(sessionId, runId, 10)
    let reads = 0
    await harness.dispatcher.hydrateSession(sessionId, runId, async () => {
      reads += 1
      if (reads === 1) return [frame(sessionId, runId, 4, answer)]
      harness.stream({
        type: 'message_committed',
        sessionId,
        runId,
        messageId: 'm-10',
        role: 'assistant',
      })
      harness.dispatcher.noteCommitDelivered(sessionId, runId, 10)
      return [frame(sessionId, runId, 6, answer)]
    })
    expect(reads).toBe(2)
    expect(harness.visible()).toBe(answer)
  } finally {
    harness.dispatcher.dispose()
  }
})

test('(f) Local: a snapshot covered by a delivered commit is not replayed twice', async () => {
  const sessionId = 'local-f'
  const runId = 'run-f'
  const committed = [row(sessionId, 'local-a1', answer)]
  const harness = localHarness(sessionId, committed)
  try {
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 4, answer))
    harness.dispatcher.noteCommitIngress(sessionId, runId, 9)
    await deliverCommit(harness, sessionId, runId, 9)
    harness.resetPublished()

    // The snapshot was taken before the page saw the commit, but every frame it holds is covered by
    // that commit: the committed row already represents it.
    await harness.dispatcher.hydrateSession(sessionId, runId, async () => [
      frame(sessionId, runId, 4, answer),
    ])
    expect(harness.textDeltas()).toEqual([])
    expect(harness.visible()).toBe('')
  } finally {
    harness.dispatcher.dispose()
  }
})

test('(f) Local: a snapshot cleared while the fetch was in flight is not replayed', async () => {
  const sessionId = 'local-f2'
  const runId = 'run-f2'
  const harness = localHarness(sessionId, [row(sessionId, 'local-a1', answer)])
  try {
    let reads = 0
    await harness.dispatcher.hydrateSession(sessionId, runId, async () => {
      reads += 1
      // The first read returns the step about to commit; the commit clears the buffer before the
      // verification read, so the snapshot is stale even without a dispatcher boundary.
      return reads === 1 ? [frame(sessionId, runId, 4, answer)] : []
    })
    expect(reads).toBe(2)
    expect(harness.textDeltas()).toEqual([])
    expect(harness.visible()).toBe('')
  } finally {
    harness.dispatcher.dispose()
  }
})

test('(g) Local reconnect: an empty buffer replays no old fragments and a fresh step is visible', async () => {
  const sessionId = 'local-g'
  const runId = 'run-g'
  const harness = localHarness(sessionId, [row(sessionId, 'local-a1', answer)])
  try {
    // A reconnect binds a fresh dispatcher with no cursor from the previous instance.
    await harness.dispatcher.hydrateSession(sessionId, runId, async () => [])
    expect(harness.textDeltas()).toEqual([])
    expect(harness.visible()).toBe('')

    // The restarted process starts its cursor low; the fresh step repeats the committed answer.
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 6, answer))
    await harness.dispatcher.enqueueDurable(sessionId, 7, async () => {})
    expect(harness.visible()).toBe(answer)
    expect(harness.textDeltas()).toEqual([answer])
  } finally {
    harness.dispatcher.dispose()
  }
})

test('Local: a fresh step repeating a committed answer is visible immediately', async () => {
  const sessionId = 'local-repeat'
  const runId = 'run-repeat'
  const harness = localHarness(sessionId, [row(sessionId, 'local-a1', answer)])
  try {
    harness.stream({ type: 'run_started', sessionId, runId })
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 4, answer))
    await harness.dispatcher.enqueueDurable(sessionId, 5, async () => {})
    expect(harness.visible()).toBe(answer)
    await deliverCommit(harness, sessionId, runId, 9)
    expect(harness.visible()).toBe('')
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 6, answer))
    await harness.dispatcher.enqueueDurable(sessionId, 10, async () => {})
    expect(harness.visible()).toBe(answer)
  } finally {
    harness.dispatcher.dispose()
  }
})

function larkHarness(sessionId: string, initialMessages: Message[] = []) {
  let state: Snapshot = {
    ...initialSnapshot,
    messages:
      initialMessages.length > 0 ? { [sessionId]: initialMessages } : {},
  }
  const publish = (event: Event) => {
    if (event.type !== 'stream') return
    state = {
      ...state,
      ...applyStreamEvent({
        streams: state.streams,
        messages: state.messages,
        finishedRuns: state.finishedRuns,
        channel: 'lark',
        event: event.value,
      }),
    }
  }
  const dispatcher = createSessionStreamDispatcher({
    publish,
    isActive: () => true,
    resolveChannel: async () => 'lark',
    isLarkAuthorized: async () => true,
  })
  return {
    dispatcher,
    stream: (value: StreamEvent) =>
      publish({ type: 'stream', channel: 'lark', value }),
    history: (messages: Message[]) => {
      state = {
        ...state,
        ...reconcileLarkMessagesSnapshot(state, sessionId, messages),
      }
    },
    visible: () =>
      visibleStream(state.streams, sessionId, state.messages[sessionId] ?? [])
        ?.text,
    page: () => state.messages[sessionId] ?? [],
  }
}

/** Delivers a Lark commit the way the host does: ingress captures, delivery marks delivered. */
async function deliverLarkCommit(
  harness: ReturnType<typeof larkHarness>,
  sessionId: string,
  runId: string,
  messageId: string,
  eventSeq: number,
): Promise<void> {
  harness.dispatcher.noteCommitIngress(sessionId, runId, eventSeq)
  await harness.dispatcher.enqueueDurable(sessionId, eventSeq, async () => {
    const frame = mapStreamRuntimeEvent(
      {
        seq: eventSeq,
        sessionId,
        runId,
        projectId: null,
        timestamp: '2026-12-07T00:00:00.000Z',
        type: 'message_committed',
        messageId,
        message: { role: 'assistant', content: answer },
      },
      { deltaSeq: harness.dispatcher.commitBoundary(sessionId, eventSeq) },
    )
    if (frame) harness.stream(frame)
    harness.dispatcher.noteCommitDelivered(sessionId, runId, eventSeq)
  })
}

test('(a) Lark: delta, commit, full row retires the preview; the next identical delta is visible', async () => {
  const sessionId = 'lark-a'
  const runId = 'run-a'
  const harness = larkHarness(sessionId)
  try {
    harness.stream({ type: 'run_started', sessionId, runId })
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 17, 'Status:'))
    await deliverLarkCommit(harness, sessionId, runId, 'internal-a1', 23)
    harness.history([
      {
        id: 'external-user',
        sessionId,
        role: 'user',
        text: 'run checks',
        createdAt: '2026-12-07T00:00:00Z',
      },
      {
        id: 'external-a1',
        sessionId,
        role: 'assistant',
        text: answer,
        createdAt: '2026-12-07T00:00:01Z',
        sourceMessageId: 'internal-a1',
      },
    ])
    expect(harness.visible()).toBe('')

    // The fresh step repeats the committed words; identity retired the old span, not this one.
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 18, answer))
    await harness.dispatcher.enqueueDurable(sessionId, 24, async () => {})
    expect(harness.visible()).toBe(answer)
  } finally {
    harness.dispatcher.dispose()
  }
})

test('(b) Lark: a commit before the step delta keeps the fresh delta through a later row', async () => {
  const sessionId = 'lark-b'
  const runId = 'run-b'
  const harness = larkHarness(sessionId)
  try {
    harness.stream({ type: 'run_started', sessionId, runId })
    // The commit closes an empty step; the delta that follows is a new step even though its words
    // match the row that lands afterwards.
    await deliverLarkCommit(harness, sessionId, runId, 'internal-b1', 23)
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 17, 'Status:'))
    await harness.dispatcher.enqueueDurable(sessionId, 24, async () => {})
    expect(harness.visible()).toBe('Status:')
    harness.history([
      {
        id: 'external-b1',
        sessionId,
        role: 'assistant',
        text: answer,
        createdAt: '2026-12-07T00:00:01Z',
        sourceMessageId: 'internal-b1',
      },
    ])
    expect(harness.visible()).toBe('Status:')
  } finally {
    harness.dispatcher.dispose()
  }
})

test('(c) Lark: history first, then commit, then a late fragment at or below deltaSeq', async () => {
  const sessionId = 'lark-c'
  const runId = 'run-c'
  const harness = larkHarness(sessionId, [
    {
      id: 'external-user',
      sessionId,
      role: 'user',
      text: 'run checks',
      createdAt: '2026-12-07T00:00:00Z',
    },
    {
      id: 'external-c1',
      sessionId,
      role: 'assistant',
      text: answer,
      createdAt: '2026-12-07T00:00:01Z',
      sourceMessageId: 'internal-c1',
    },
  ])
  try {
    harness.stream({ type: 'run_started', sessionId, runId })
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 17, 'Status:'))
    await harness.dispatcher.enqueueDurable(sessionId, 18, async () => {})
    // The row is already admitted; the commit matches it by identity and retires the preview.
    await deliverLarkCommit(harness, sessionId, runId, 'internal-c1', 23)
    expect(harness.visible()).toBe('')

    // A replayed fragment the commit covers never repaints, even if it skips the dispatcher's own
    // cursor (another window or a late hydrate frame).
    harness.stream({
      type: 'text_delta',
      sessionId,
      runId,
      seq: 17,
      delta: 'Status:',
    })
    expect(harness.visible()).toBe('')
  } finally {
    harness.dispatcher.dispose()
  }
})

test('(d) Lark: consecutive commits in one run retire their own spans', async () => {
  const sessionId = 'lark-d'
  const runId = 'run-d'
  const harness = larkHarness(sessionId)
  try {
    harness.stream({ type: 'run_started', sessionId, runId })
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 10, 'Status:'))
    await deliverLarkCommit(harness, sessionId, runId, 'internal-d1', 20)
    harness.history([
      {
        id: 'external-d1',
        sessionId,
        role: 'assistant',
        text: answer,
        createdAt: '2026-12-07T00:00:01Z',
        sourceMessageId: 'internal-d1',
      },
    ])
    expect(harness.visible()).toBe('')

    // A fresh step repeats the committed words; A's row must not trim it.
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 11, 'Status:'))
    await harness.dispatcher.enqueueDurable(sessionId, 21, async () => {})
    expect(harness.visible()).toBe('Status:')

    await deliverLarkCommit(harness, sessionId, runId, 'internal-d2', 22)
    harness.history([
      {
        id: 'external-d1',
        sessionId,
        role: 'assistant',
        text: answer,
        createdAt: '2026-12-07T00:00:01Z',
        sourceMessageId: 'internal-d1',
      },
      {
        id: 'external-d2',
        sessionId,
        role: 'assistant',
        text: 'Status:',
        createdAt: '2026-12-07T00:00:02Z',
        sourceMessageId: 'internal-d2',
      },
    ])
    expect(harness.visible()).toBe('')

    // A third fresh step repeating the words after B is visible immediately.
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 12, 'Status:'))
    await harness.dispatcher.enqueueDurable(sessionId, 23, async () => {})
    expect(harness.visible()).toBe('Status:')
  } finally {
    harness.dispatcher.dispose()
  }
})

test('(d) Lark: a late row for an earlier step keeps the next step addressable', async () => {
  const sessionId = 'lark-d2'
  const runId = 'run-d2'
  const harness = larkHarness(sessionId)
  try {
    harness.stream({ type: 'run_started', sessionId, runId })
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 10, 'Status:'))
    await deliverLarkCommit(harness, sessionId, runId, 'internal-d2a', 20)

    // The next step starts before A's row arrives, so its span sits after A's preview.
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 11, 'Status:'))
    await harness.dispatcher.enqueueDurable(sessionId, 21, async () => {})
    harness.history([
      {
        id: 'external-d2a',
        sessionId,
        role: 'assistant',
        text: answer,
        createdAt: '2026-12-07T00:00:01Z',
        sourceMessageId: 'internal-d2a',
      },
    ])
    expect(harness.visible()).toBe('Status:')

    // B commits after the late row; its span must still be the remaining text.
    await deliverLarkCommit(harness, sessionId, runId, 'internal-d2b', 22)
    harness.history([
      {
        id: 'external-d2a',
        sessionId,
        role: 'assistant',
        text: answer,
        createdAt: '2026-12-07T00:00:01Z',
        sourceMessageId: 'internal-d2a',
      },
      {
        id: 'external-d2b',
        sessionId,
        role: 'assistant',
        text: 'Status:',
        createdAt: '2026-12-07T00:00:02Z',
        sourceMessageId: 'internal-d2b',
      },
    ])
    expect(harness.visible()).toBe('')
  } finally {
    harness.dispatcher.dispose()
  }
})

test('(d) Lark: a step whose delta opens with a blank line still retires after the prior row', async () => {
  const sessionId = 'lark-d3'
  const runId = 'run-d3'
  const harness = larkHarness(sessionId)
  try {
    harness.stream({ type: 'run_started', sessionId, runId })
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 10, 'Step A'))
    await deliverLarkCommit(harness, sessionId, runId, 'internal-d3a', 20)
    // The separator a committed step inserts can arrive as part of the next delta.
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 11, '\n\nStep B'))
    await harness.dispatcher.enqueueDurable(sessionId, 21, async () => {})
    harness.history([
      {
        id: 'external-d3a',
        sessionId,
        role: 'assistant',
        text: 'Step A',
        createdAt: '2026-12-07T00:00:01Z',
        sourceMessageId: 'internal-d3a',
      },
    ])
    expect(harness.visible()).toBe('Step B')

    await deliverLarkCommit(harness, sessionId, runId, 'internal-d3b', 22)
    harness.history([
      {
        id: 'external-d3a',
        sessionId,
        role: 'assistant',
        text: 'Step A',
        createdAt: '2026-12-07T00:00:01Z',
        sourceMessageId: 'internal-d3a',
      },
      {
        id: 'external-d3b',
        sessionId,
        role: 'assistant',
        text: 'Step B',
        createdAt: '2026-12-07T00:00:02Z',
        sourceMessageId: 'internal-d3b',
      },
    ])
    // No live duplicate of B beside its row.
    expect(harness.visible()).toBe('')
  } finally {
    harness.dispatcher.dispose()
  }
})

test('(g) Lark reconnect: an empty buffer replays nothing and a fresh step is visible', async () => {
  const sessionId = 'lark-g'
  const runId = 'run-g'
  const harness = larkHarness(sessionId, [
    {
      id: 'external-g1',
      sessionId,
      role: 'assistant',
      text: answer,
      createdAt: '2026-12-07T00:00:01Z',
      sourceMessageId: 'internal-g1',
    },
  ])
  try {
    // A reconnect binds a fresh dispatcher with no cursor from the previous instance.
    await harness.dispatcher.hydrateSession(sessionId, runId, async () => [])
    expect(harness.visible()).toBe('')

    harness.stream({ type: 'run_started', sessionId, runId, reset: true })
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 6, answer))
    await harness.dispatcher.enqueueDurable(sessionId, 7, async () => {})
    expect(harness.visible()).toBe(answer)
  } finally {
    harness.dispatcher.dispose()
  }
})

test('(d) Lark: two commits queued at ingress keep their own boundaries', async () => {
  const sessionId = 'lark-d4'
  const runId = 'run-d4'
  const harness = larkHarness(sessionId)
  try {
    harness.stream({ type: 'run_started', sessionId, runId })
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 1, 'Step A'))
    await harness.dispatcher.settle(sessionId)

    // Both commits reach ingress before either is dispatched: A covers cursor 1, B covers 2.
    harness.dispatcher.noteCommitIngress(sessionId, runId, 20)
    harness.dispatcher.reserveDurable(sessionId, 20)
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 2, 'Step B'))
    harness.dispatcher.noteCommitIngress(sessionId, runId, 21)
    harness.dispatcher.reserveDurable(sessionId, 21)

    const publishCommit = async (eventSeq: number, messageId: string) => {
      await harness.dispatcher.enqueueDurable(sessionId, eventSeq, async () => {
        const commit = mapStreamRuntimeEvent(
          {
            seq: eventSeq,
            sessionId,
            runId,
            projectId: null,
            timestamp: '2026-12-07T00:00:00.000Z',
            type: 'message_committed',
            messageId,
            message: { role: 'assistant', content: '' },
          },
          {
            deltaSeq: harness.dispatcher.commitBoundary(sessionId, eventSeq),
          },
        )
        if (commit) harness.stream(commit)
        harness.dispatcher.noteCommitDelivered(sessionId, runId, eventSeq)
      })
    }
    await publishCommit(20, 'internal-d4a')
    expect(harness.dispatcher.commitBoundary(sessionId, 20)).toBeUndefined()
    expect(harness.dispatcher.commitBoundary(sessionId, 21)).toBe(2)
    await publishCommit(21, 'internal-d4b')
    expect(harness.dispatcher.commitBoundary(sessionId, 21)).toBeUndefined()
    await harness.dispatcher.settle(sessionId)

    // A's frame must cover only cursor 1, so B's queued delta is drawn: both steps are on screen
    // until their rows retire them one by one.
    expect(harness.visible()).toBe('Step A\n\nStep B')

    harness.history([
      {
        id: 'external-d4a',
        sessionId,
        role: 'assistant',
        text: 'Step A',
        createdAt: '2026-12-07T00:00:01Z',
        sourceMessageId: 'internal-d4a',
      },
    ])
    expect(harness.visible()).toBe('Step B')

    harness.history([
      {
        id: 'external-d4a',
        sessionId,
        role: 'assistant',
        text: 'Step A',
        createdAt: '2026-12-07T00:00:01Z',
        sourceMessageId: 'internal-d4a',
      },
      {
        id: 'external-d4b',
        sessionId,
        role: 'assistant',
        text: 'Step B',
        createdAt: '2026-12-07T00:00:02Z',
        sourceMessageId: 'internal-d4b',
      },
    ])
    expect(harness.visible()).toBe('')
  } finally {
    harness.dispatcher.dispose()
  }
})

test('(c) Lark: a commit claiming the tail during hydration never paints its step beside its row', async () => {
  const sessionId = 'lark-c2'
  const runId = 'run-c2'
  const rows: Message[] = [
    {
      id: 'external-c2',
      sessionId,
      role: 'assistant',
      text: answer,
      createdAt: '2026-12-07T00:00:01Z',
      sourceMessageId: 'internal-c2',
    },
  ]
  let state: Snapshot = {
    ...initialSnapshot,
    messages: { [sessionId]: rows },
    streams: {
      [sessionId]: {
        channel: 'lark',
        runId,
        text: '',
        thinking: '',
        thinkingActive: false,
        tools: [],
      },
    },
  }
  const published: string[] = []
  const publish = (event: Event) => {
    if (event.type !== 'stream') return
    if (event.value.type === 'text_delta') published.push(event.value.delta)
    state = {
      ...state,
      ...applyStreamEvent({
        streams: state.streams,
        messages: state.messages,
        finishedRuns: state.finishedRuns,
        channel: 'lark',
        event: event.value,
      }),
    }
  }
  const dispatcher = createSessionStreamDispatcher({
    publish,
    isActive: () => true,
    resolveChannel: async () => 'lark',
    isLarkAuthorized: async () => true,
  })
  const captured = frame(sessionId, runId, 9, answer)
  let started!: () => void
  let finishFirst!: (frames: StreamDeltaEvent[]) => void
  const began = new Promise<void>((resolve) => {
    started = resolve
  })
  const first = new Promise<StreamDeltaEvent[]>((resolve) => {
    finishFirst = resolve
  })
  let reads = 0
  const hydration = dispatcher.hydrateSession(sessionId, runId, async () => {
    reads += 1
    if (reads === 1) {
      started()
      return first
    }
    return []
  })
  await began
  // The step's live frame is captured, then its commit claims the tail before the read returns.
  dispatcher.enqueueDelta(captured)
  dispatcher.noteCommitIngress(sessionId, runId, 30)
  const commit = dispatcher.enqueueDurable(sessionId, 30, async () => {
    const frame = mapStreamRuntimeEvent(
      {
        seq: 30,
        sessionId,
        runId,
        projectId: null,
        timestamp: '2026-12-07T00:00:00.000Z',
        type: 'message_committed',
        messageId: 'internal-c2',
        message: { role: 'assistant', content: answer },
      },
      { deltaSeq: dispatcher.commitBoundary(sessionId, 30) },
    )
    if (frame) publish({ type: 'stream', channel: 'lark', value: frame })
    dispatcher.noteCommitDelivered(sessionId, runId, 30)
  })
  finishFirst([])
  await Promise.all([hydration, commit])
  await dispatcher.settle(sessionId)
  try {
    // The captured frame belongs to the step the commit closes: it is never published beside the
    // row that already represents it.
    expect(published).toEqual([])
    expect(visibleStream(state.streams, sessionId, rows)?.text ?? '').toBe('')
  } finally {
    dispatcher.dispose()
  }
})

test.each([
  ['Status:', 'assistant at tail'],
  ['Status: complete', 'assistant at tail'],
  ['Status: complete', 'human in response'],
  ['Status: complete', 'human outside response range'],
])(
  '(b) Lark: pagination admits %s with %s before commit ingress',
  async (rowText, shape) => {
    const sessionId = `lark-b2-${rowText}-${shape}`
    const runId = 'run-b2'
    const older: Message[] = [
      {
        id: 'external-u-b2',
        sessionId,
        role: 'user',
        text: 'first question',
        createdAt: '2026-12-07T00:00:00Z',
      },
      {
        id: 'external-earlier-b2',
        sessionId,
        role: 'assistant',
        text: 'Earlier answer.',
        createdAt: '2026-12-07T00:00:01Z',
        sourceMessageId: 'internal-earlier-b2',
      },
    ]
    const answerRow: Message = {
      id: 'external-b2',
      sessionId,
      role: 'assistant',
      text: rowText,
      createdAt: '2026-12-07T00:00:02Z',
      sourceMessageId: 'internal-b2',
      sourceRunId: runId,
    }
    const human: Message = {
      id: 'external-later-b2',
      sessionId,
      role: 'user',
      text: 'What about the next check?',
      createdAt: '2026-12-07T00:00:03Z',
    }
    const shown =
      shape === 'human outside response range' ? [...older, human] : older
    const incoming = [answerRow, older[1]!]
    if (shape === 'human in response') incoming.unshift(human)
    const merged = [...older, answerRow]
    if (shape !== 'assistant at tail') merged.push(human)
    const harness = larkHarness(sessionId, shown)
    const projection = () => ({
      rows: harness
        .page()
        .filter((message) => message.sourceMessageId === 'internal-b2')
        .map((message) => message.text),
      preview: harness.visible(),
    })
    try {
      harness.stream({ type: 'run_started', sessionId, runId })
      harness.dispatcher.enqueueDelta(frame(sessionId, runId, 17, 'Status:'))
      await harness.dispatcher.enqueueDurable(sessionId, 18, async () => {})
      expect(harness.visible()).toBe('Status:')

      // The newest page overlaps the page on screen. Publish its merge before delivering the
      // durable commit, as when a read returns while catch-up is held before live ingress.
      const admissions: ReturnType<typeof projection>[] = []
      const error = await readLarkGroupHistory({
        project: { channel: 'lark', id: 'group-b2', sessionId },
        shown: harness.page,
        fetchMessages: async () => ({ messages: incoming }),
        onPage: (_id, messages) => {
          harness.history(messages)
          expect(harness.page()).toEqual(merged)
          admissions.push(projection())
        },
      })
      expect(error).toBeUndefined()
      expect(admissions.length).toBeGreaterThan(0)
      for (const admission of admissions) {
        expect(admission).toEqual({ rows: [rowText], preview: '' })
      }

      if (rowText === 'Status: complete') {
        harness.dispatcher.enqueueDelta(
          frame(sessionId, runId, 18, ' complete'),
        )
        await harness.dispatcher.settle(sessionId)
        expect(projection()).toEqual({ rows: [rowText], preview: '' })
      }

      // The commit lands and matches the same row by identity; still exactly one copy.
      await deliverLarkCommit(harness, sessionId, runId, 'internal-b2', 23)
      expect(projection()).toEqual({ rows: [rowText], preview: '' })

      // A fresh step repeating the words after the commit is still drawn immediately.
      harness.dispatcher.enqueueDelta(frame(sessionId, runId, 19, rowText))
      await harness.dispatcher.settle(sessionId)
      expect(projection()).toEqual({ rows: [rowText], preview: rowText })
      harness.history(merged)
      expect(projection()).toEqual({ rows: [rowText], preview: rowText })
    } finally {
      harness.dispatcher.dispose()
    }
  },
)

test.each([
  'older run',
  'missing run ID',
  'already visible',
  'no receipt',
  'pending commit',
  'retired commit',
])(
  'a trailing human row preserves the live preview for %s',
  async (control) => {
    const sessionId = `lark-trailing-human-${control}`
    const runId = 'current'
    const candidate: Message = {
      ...row(sessionId, 'candidate', 'Status: complete'),
      createdAt: '2026-12-07T00:00:01Z',
      sourceRunId:
        control === 'older run'
          ? 'prior'
          : control === 'missing run ID'
            ? undefined
            : runId,
      sourceMessageId:
        control === 'no receipt' ? undefined : 'candidate-receipt',
    }
    const harness = larkHarness(
      sessionId,
      control === 'already visible' ? [candidate] : [],
    )
    try {
      harness.stream({ type: 'run_started', sessionId, runId })
      if (control === 'pending commit' || control === 'retired commit') {
        await deliverLarkCommit(
          harness,
          sessionId,
          runId,
          'candidate-receipt',
          9,
        )
        if (control === 'retired commit') {
          harness.history([candidate])
          harness.history([])
        }
      }
      harness.dispatcher.enqueueDelta(frame(sessionId, runId, 10, 'Status:'))
      await harness.dispatcher.settle(sessionId)
      expect(harness.visible()).toBe('Status:')

      // An earlier eligible assistant must never be selected past the last assistant.
      const earlier = {
        ...row(sessionId, 'earlier', 'Earlier reply'),
        sourceRunId: runId,
        sourceMessageId: 'earlier-receipt',
      }
      const human: Message = {
        ...row(sessionId, 'later', 'Next question'),
        role: 'user',
        createdAt: '2026-12-07T00:00:02Z',
      }
      const previews: (string | undefined)[] = []
      expect(
        await readLarkGroupHistory({
          project: { channel: 'lark', id: 'trailing-human', sessionId },
          shown: harness.page,
          fetchMessages: async () => ({
            messages: [human, candidate, earlier],
          }),
          onPage: (_id, messages) => {
            harness.history(messages)
            previews.push(harness.visible())
          },
        }),
      ).toBeUndefined()
      expect(harness.page()).toEqual([earlier, candidate, human])
      expect(previews.length).toBeGreaterThan(0)
      for (const preview of previews) expect(preview).toBe('Status:')
    } finally {
      harness.dispatcher.dispose()
    }
  },
)

test('(a) Lark: an already-visible older row never clears a fresh preview that repeats it', async () => {
  const sessionId = 'lark-old-a'
  const runId = 'run-old-a'
  const older: Message = {
    id: 'external-old-a',
    sessionId,
    role: 'assistant',
    text: 'Status:',
    createdAt: '2026-12-07T00:00:00Z',
    sourceMessageId: 'internal-old-a',
  }
  const harness = larkHarness(sessionId, [older])
  try {
    // Friday's first control: the previous page already shows the older identified row, and the
    // refresh merges the same row back (same id) before the fresh run commits.
    expect(harness.page().map((m) => [m.id, m.sourceMessageId])).toEqual([
      ['external-old-a', 'internal-old-a'],
    ])
    harness.stream({ type: 'run_started', sessionId, runId })
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 10, 'Status:'))
    await harness.dispatcher.enqueueDurable(sessionId, 11, async () => {})
    expect(harness.visible()).toBe('Status:')

    harness.history([older])
    expect(harness.page().map((m) => [m.id, m.sourceMessageId])).toEqual([
      ['external-old-a', 'internal-old-a'],
    ])
    expect(harness.visible()).toBe('Status:')
  } finally {
    harness.dispatcher.dispose()
  }
})

test('pagination can publish the delivered row before run_started and its queued preview reach the window', async () => {
  const sessionId = 'lark-gap'
  const runId = 'run-gap'
  const reply = 'Noted, the oldest page is still the end.'
  const earlier = row(sessionId, 'external-earlier', 'Earlier reply')
  const delivered = {
    ...row(sessionId, 'external-gap', reply),
    sourceMessageId: 'internal-gap',
    sourceRunId: runId,
  }
  const harness = larkHarness(sessionId, [earlier])
  const gate = Promise.withResolvers<void>()
  const projection = () => ({
    rows: harness
      .page()
      .filter((m) => m.id === delivered.id)
      .map((m) => m.text),
    preview: harness.visible() ?? '',
  })
  const singleCopy = { rows: [reply], preview: '' }
  try {
    const start = harness.dispatcher.enqueueDurable(sessionId, 10, async () => {
      await gate.promise
      harness.stream({ type: 'run_started', sessionId, runId })
    })
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 5, reply))
    let afterQueuedChunk: ReturnType<typeof projection> | undefined
    const observe = harness.dispatcher.enqueueTask(sessionId, async () => {
      afterQueuedChunk = projection()
    })
    harness.dispatcher.noteCommitIngress(
      sessionId,
      runId,
      11,
      delivered.sourceMessageId,
    )
    harness.dispatcher.reserveDurable(sessionId, 11)
    const commit = harness.dispatcher.enqueueDurable(
      sessionId,
      11,
      async () => {
        harness.stream({
          type: 'message_committed',
          role: 'assistant',
          sessionId,
          runId,
          messageId: delivered.sourceMessageId,
          deltaSeq: harness.dispatcher.commitBoundary(sessionId, 11),
        })
        harness.dispatcher.noteCommitDelivered(sessionId, runId, 11)
      },
    )
    expect(
      await readLarkGroupHistory({
        project: { channel: 'lark', id: 'gap-project', sessionId },
        shown: harness.page,
        fetchMessages: async () => ({ messages: [delivered, earlier] }),
        onPage: (_id, messages) => harness.history(messages),
      }),
    ).toBeUndefined()
    expect(projection()).toEqual(singleCopy)
    gate.resolve()
    await Promise.all([start, observe, commit])
    expect(afterQueuedChunk).toEqual(singleCopy)
    expect(projection()).toEqual(singleCopy)
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 6, reply))
    await harness.dispatcher.settle(sessionId)
    expect(projection()).toEqual({ rows: [reply], preview: reply })
  } finally {
    gate.resolve()
    harness.dispatcher.dispose()
  }
})

test('a newly loaded receipt from a different run leaves the current preview visible', async () => {
  const sessionId = 'lark-earlier-run'
  const harness = larkHarness(sessionId)
  try {
    harness.stream({ type: 'run_started', sessionId, runId: 'fresh' })
    harness.dispatcher.enqueueDelta(frame(sessionId, 'fresh', 10, 'Status:'))
    await harness.dispatcher.settle(sessionId)
    harness.history([
      {
        ...row(sessionId, 'external-prior', 'Status: complete'),
        sourceRunId: 'prior',
        sourceMessageId: 'internal-prior',
      },
    ])
    expect(harness.visible()).toBe('Status:')
  } finally {
    harness.dispatcher.dispose()
  }
})

test('early receipt for the open step preserves a previous pending preview in the same run', async () => {
  const sessionId = 'lark-pending-and-open'
  const runId = 'shared-run'
  const harness = larkHarness(sessionId)
  try {
    harness.dispatcher.enqueueDelta(
      frame(sessionId, runId, 1, 'Waiting for delivery'),
    )
    await deliverLarkCommit(harness, sessionId, runId, 'internal-first', 10)
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 2, 'Status:'))
    await harness.dispatcher.settle(sessionId)
    expect(harness.visible()).toBe('Waiting for delivery\n\nStatus:')
    const second = {
      ...row(sessionId, 'external-second', 'Status: complete'),
      sourceMessageId: 'internal-second',
      sourceRunId: runId,
    }
    harness.history([second])
    expect(harness.visible()).toBe('Waiting for delivery')
    await deliverLarkCommit(harness, sessionId, runId, 'internal-second', 11)
    expect(harness.visible()).toBe('Waiting for delivery')
    harness.history([
      {
        ...row(sessionId, 'external-first', 'Waiting for delivery'),
        sourceMessageId: 'internal-first',
        sourceRunId: runId,
      },
      second,
    ])
    expect(harness.visible()).toBe('')
  } finally {
    harness.dispatcher.dispose()
  }
})

test('(a) Lark: the same refresh without the older row also leaves the fresh preview', async () => {
  const sessionId = 'lark-old-a2'
  const runId = 'run-old-a2'
  const harness = larkHarness(sessionId)
  try {
    // Friday's second control: no older row in the previous page or the merged one.
    expect(harness.page()).toEqual([])
    harness.stream({ type: 'run_started', sessionId, runId })
    harness.dispatcher.enqueueDelta(frame(sessionId, runId, 10, 'Status:'))
    await harness.dispatcher.enqueueDurable(sessionId, 11, async () => {})
    expect(harness.visible()).toBe('Status:')

    harness.history([
      {
        id: 'external-user-a2',
        sessionId,
        role: 'user',
        text: 'run checks',
        createdAt: '2026-12-07T00:00:00Z',
      },
    ])
    expect(harness.visible()).toBe('Status:')
  } finally {
    harness.dispatcher.dispose()
  }
})
