import { expect, test } from 'bun:test'
import type {
  LiveTurnPatchEvent,
  LiveTurnPatchListener,
  RuntimeEvent,
  VelaRuntime,
} from '@glows777/vela'
import { createReconnectableEventCatchUp } from '../src/main/event-catchup.ts'
import { createSessionStreamDispatcher } from '../src/main/runtime-stream-dispatcher.ts'
import {
  applyStreamEvent,
  visibleStream,
} from '../src/renderer/session/stream-state.ts'
import type { Event, Message } from '../src/shared/bridge.ts'

test('historical commit on reconnect does not cover a later live patch', async () => {
  const sessionId = 's'
  const runId = 'r'
  const first: Message = {
    id: 'a',
    sessionId,
    role: 'assistant',
    text: 'Step A',
    createdAt: '2026-12-07T00:00:00Z',
  }
  let state: ReturnType<typeof applyStreamEvent> = {
    streams: {},
    messages: { [sessionId]: [first] },
    finishedRuns: {},
  }
  const trace: string[] = []
  const publish = (event: Event) => {
    if (event.type !== 'stream') return
    trace.push(
      event.value.type === 'live_turn_patch'
        ? `patch:${event.value.patch.kind}`
        : event.value.type,
    )
    state = applyStreamEvent({ ...state, channel: 'local', event: event.value })
  }
  const pump = createReconnectableEventCatchUp()
  let replayEntered!: () => void
  let release!: (events: RuntimeEvent[]) => void
  const entered = new Promise<void>((resolve) => {
    replayEntered = resolve
  })
  const page = new Promise<RuntimeEvent[]>((resolve) => {
    release = resolve
  })
  let livePatch!: LiveTurnPatchListener
  let reads = 0
  function rt(list: () => Promise<RuntimeEvent[]>) {
    return {
      events: {
        list,
        subscribe: () => () => {},
      },
      sessions: {
        getLiveState: async () => ({
          durableThroughSeq: 10,
          revision: 3,
          liveTurn: {
            sessionId,
            runId,
            revision: 3,
            durableThroughSeq: 10,
            status: 'streaming' as const,
            text: 'Step B',
            thinking: '',
            thinkingActive: false,
            blocks: [{ type: 'text' as const, text: 'Step B', index: 0 }],
            tools: [],
            lastCommittedMessageId: 'a',
          },
        }),
        subscribeLiveState: (cb: LiveTurnPatchListener) => {
          livePatch = cb
          return () => {}
        },
      },
    } as unknown as VelaRuntime
  }
  const basePump = pump.bind(
    rt(async () => []),
    () => {},
    () => true,
  )
  await pump.drain()
  basePump()
  const remote = rt(async () => {
    if (++reads === 1) {
      replayEntered()
      return page
    }
    return []
  })
  const dispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    publish,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
  })
  const end = pump.bind(
    remote,
    (event) => dispatcher.enqueueDurable(sessionId, event.seq, async () => {}),
    () => true,
  )
  const stop = remote.sessions.subscribeLiveState((patch) =>
    dispatcher.applyLiveStatePatch(patch, () =>
      remote.sessions.getLiveState(sessionId),
    ),
  )
  const stepBPatch: LiveTurnPatchEvent = {
    type: 'live_turn_patch',
    sessionId,
    baseRevision: 2,
    revision: 3,
    durableThroughSeq: 10,
    patch: {
      kind: 'deltas',
      runId,
      ops: [{ kind: 'text_delta', contentIndex: 0, delta: 'Step B' }],
    },
  }
  try {
    await entered
    livePatch(stepBPatch)
    release([
      {
        seq: 10,
        sessionId,
        runId,
        projectId: null,
        timestamp: '2026-12-07T00:00:00Z',
        type: 'message_committed',
        messageId: 'a',
        message: { role: 'assistant', content: 'Step A' },
      },
    ])
    await pump.drain()
    await dispatcher.hydrateFromLiveState(
      sessionId,
      await remote.sessions.getLiveState(sessionId),
    )
    await dispatcher.settle(sessionId)

    expect(state.messages[sessionId]!.map((m) => m.text)).toEqual(['Step A'])
    expect(
      visibleStream(state.streams, sessionId, state.messages[sessionId]!)?.text,
    ).toBe('Step B')
    expect(trace).toEqual(['live_turn_snapshot'])
  } finally {
    stop()
    end()
    dispatcher.dispose()
  }
})
