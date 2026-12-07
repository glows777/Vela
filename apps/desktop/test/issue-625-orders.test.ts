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
import { initialSnapshot, type Snapshot } from '../src/renderer/store-state.ts'
import type { Event, Message } from '../src/shared/bridge.ts'

// The Local event orders from the #625 scoped approach, driven through the real session stream
// dispatcher and the real renderer reducer. Message identity is the delta cursor, never the text.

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
