import { expect, test } from 'bun:test'
import type { StreamDeltaEvent } from '@glows777/vela'
import { createSessionStreamDispatcher } from '../src/main/runtime-stream-dispatcher.ts'
import {
  applyStreamEvent,
  visibleStream,
} from '../src/renderer/session/stream-state.ts'
import type { Event } from '../src/shared/bridge.ts'

test('a commit crossing hydration does not clear the fresh buffered step in either window', async () => {
  const sessionId = 's'
  const runId = 'running'
  const frame = (seq: number, delta: string): StreamDeltaEvent => ({
    sessionId,
    runId,
    type: 'text_delta',
    contentIndex: 0,
    seq,
    delta,
  })
  function window() {
    let state: ReturnType<typeof applyStreamEvent> = {
      streams: {},
      messages: {},
      finishedRuns: {},
    }
    const seen: string[] = []
    const deltas: string[] = []
    return {
      seen,
      deltas,
      receive(event: Event) {
        if (event.type !== 'stream') return
        state = applyStreamEvent({
          ...state,
          channel: 'local',
          event: event.value,
        })
        seen.push(event.value.type)
        if (event.value.type === 'text_delta') deltas.push(event.value.delta)
      },
      visible: () =>
        visibleStream(state.streams, sessionId, state.messages[sessionId] ?? [])
          ?.text,
    }
  }
  const oldWindow = window()
  const newWindow = window()
  const publish = (event: Event) => {
    oldWindow.receive(event)
    newWindow.receive(event)
  }
  const d = createSessionStreamDispatcher({
    publish,
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
  })
  publish({
    type: 'stream',
    channel: 'local',
    value: { type: 'run_started', sessionId, runId },
  })
  d.enqueueDelta(frame(4, 'Step A'))
  await d.settle(sessionId)
  const A = [frame(4, 'Step A')]
  const B = [frame(6, 'Step B')]
  let reads = 0
  let started!: () => void
  let finishFirst!: (value: StreamDeltaEvent[]) => void
  const firstBegan = new Promise<void>((resolve) => {
    started = resolve
  })
  const firstResult = new Promise<StreamDeltaEvent[]>((resolve) => {
    finishFirst = resolve
  })
  const hydration = d.hydrateSession(
    sessionId,
    runId,
    async () => {
      if (++reads === 1) {
        started()
        return firstResult
      }
      return B
    },
    { target: newWindow.receive, others: oldWindow.receive },
  )
  await firstBegan
  d.noteCommitIngress(sessionId, runId, 10)
  d.reserveDurable(sessionId, 10)
  const commit = d.enqueueDurable(sessionId, 10, async () => {
    publish({
      type: 'stream',
      channel: 'local',
      value: {
        type: 'message_committed',
        sessionId,
        runId,
        role: 'assistant',
        messageId: 'A',
      },
    })
    d.noteCommitDelivered(sessionId, runId, 10)
  })
  d.enqueueDelta(B[0]!)
  finishFirst(A)
  await Promise.all([hydration, commit])
  await d.settle(sessionId)
  try {
    // B is queued behind A's commit, so the commit lands first and B stays on screen afterwards.
    expect(newWindow.seen.lastIndexOf('text_delta')).toBeGreaterThan(
      newWindow.seen.indexOf('message_committed'),
    )
    expect([oldWindow.visible(), newWindow.visible()]).toEqual([
      'Step B',
      'Step B',
    ])
    // Exactly one copy of B per window: the queue delivers it, hydration does not replay it.
    expect(oldWindow.deltas).toEqual(['Step A', 'Step B'])
    expect(newWindow.deltas).toEqual(['Step A', 'Step B'])
  } finally {
    d.dispose()
  }
})
