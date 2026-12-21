import { expect, test } from 'bun:test'
import { createSessionStreamDispatcher } from '../src/main/runtime-stream-dispatcher.ts'
import {
  applyStreamEvent,
  visibleStream,
} from '../src/renderer/session/stream-state.ts'
import type { Event } from '../src/shared/bridge.ts'

test('a commit crossing hydration does not clear the fresh projected step in either window', async () => {
  const sessionId = 's'
  const runId = 'running'
  function window() {
    let state: ReturnType<typeof applyStreamEvent> = {
      streams: {},
      messages: {},
      finishedRuns: {},
    }
    const seen: string[] = []
    return {
      seen,
      receive(event: Event) {
        if (event.type !== 'stream') return
        state = applyStreamEvent({
          ...state,
          channel: 'local',
          event: event.value,
        })
        seen.push(
          event.value.type === 'live_turn_patch'
            ? event.value.patch.kind
            : event.value.type,
        )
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
  d.applyLiveStatePatch(
    {
      type: 'live_turn_patch',
      sessionId,
      baseRevision: 0,
      revision: 1,
      durableThroughSeq: 1,
      patch: { kind: 'run_started', runId },
    },
    async () => undefined,
  )
  d.applyLiveStatePatch(
    {
      type: 'live_turn_patch',
      sessionId,
      baseRevision: 1,
      revision: 2,
      durableThroughSeq: 1,
      patch: {
        kind: 'deltas',
        runId,
        ops: [{ kind: 'text_delta', contentIndex: 0, delta: 'Step A' }],
      },
    },
    async () => undefined,
  )
  await d.settle(sessionId)

  // Commit Step A and stream Step B while hydrating newWindow with the Step A liveTurn snapshot.
  const hydration = d.hydrateFromLiveState(
    sessionId,
    {
      durableThroughSeq: 1,
      revision: 2,
      liveTurn: {
        sessionId,
        runId,
        revision: 2,
        durableThroughSeq: 1,
        status: 'streaming',
        text: 'Step A',
        thinking: '',
        thinkingActive: false,
        blocks: [{ type: 'text', text: 'Step A', index: 0 }],
        tools: [],
      },
    },
    { target: newWindow.receive },
  )
  d.applyLiveStatePatch(
    {
      type: 'live_turn_patch',
      sessionId,
      baseRevision: 2,
      revision: 3,
      durableThroughSeq: 2,
      patch: {
        kind: 'step_committed',
        runId,
        messageId: 'A',
        role: 'assistant',
        committedToolIds: [],
        stepText: 'Step A',
        stepThinking: '',
        stepBlocks: [{ type: 'text', text: 'Step A', index: 0 }],
      },
    },
    async () => undefined,
  )
  d.applyLiveStatePatch(
    {
      type: 'live_turn_patch',
      sessionId,
      baseRevision: 3,
      revision: 4,
      durableThroughSeq: 2,
      patch: {
        kind: 'deltas',
        runId,
        ops: [{ kind: 'text_delta', contentIndex: 0, delta: 'Step B' }],
      },
    },
    async () => undefined,
  )
  await hydration
  await d.settle(sessionId)
  try {
    expect([oldWindow.visible(), newWindow.visible()]).toEqual([
      'Step B',
      'Step B',
    ])
    expect(newWindow.seen).toEqual([
      'run_started',
      'deltas',
      'live_turn_snapshot',
      'step_committed',
      'deltas',
    ])
  } finally {
    d.dispose()
  }
})
