import { expect, test } from 'bun:test'
import type {
  RuntimeEvent,
  StreamDeltaEvent,
  VelaRuntime,
} from '@glows777/vela'
import { createReconnectableEventCatchUp } from '../src/main/runtime-events.ts'
import { mapStreamRuntimeEvent } from '../src/main/runtime-stream.ts'
import { createSessionStreamDispatcher } from '../src/main/runtime-stream-dispatcher.ts'
import {
  applyStreamEvent,
  visibleStream,
} from '../src/renderer/session/stream-state.ts'
import type { Event, Message } from '../src/shared/bridge.ts'

test('historical commit on reconnect does not cover a later live delta', async () => {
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
      event.value.type === 'text_delta'
        ? `delta:${event.value.delta}`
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
  let liveDelta!: (event: StreamDeltaEvent) => void
  let reads = 0
  function rt(list: () => Promise<RuntimeEvent[]>) {
    return {
      events: {
        list,
        subscribe: () => () => {},
        subscribeDeltas: (cb: (event: StreamDeltaEvent) => void) => {
          liveDelta = cb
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
    (event) =>
      dispatcher.enqueueDurable(sessionId, event.seq, async () => {
        // The host captures a boundary only at live ingress; a commit listed during catch-up has
        // none, so its delivery must not infer one from the current cursor.
        const value = mapStreamRuntimeEvent(event)
        if (value) publish({ type: 'stream', channel: 'local', value })
        if (event.type === 'message_committed') {
          dispatcher.noteCommitDelivered(sessionId, runId, event.seq)
        }
      }),
    () => true,
    {
      onIngress: (event) => {
        dispatcher.reserveDurable(sessionId, event.seq)
      },
      onSkipped: (event) => dispatcher.releaseDurable(sessionId, event.seq),
      onResetBarriers: () => dispatcher.clearBarriers(),
    },
  )
  const stop = remote.events.subscribeDeltas((frame) =>
    dispatcher.enqueueDelta(frame),
  )
  const B: StreamDeltaEvent = {
    sessionId,
    runId,
    type: 'text_delta',
    seq: 6,
    contentIndex: 0,
    delta: 'Step B',
  }
  try {
    await entered
    liveDelta(B)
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
    await dispatcher.hydrateSession(sessionId, runId, async () => [B])
    await dispatcher.settle(sessionId)

    // The listed commit had no live-ingress boundary, so it does not cover B: hydration replays B
    // after the reset instead of dropping it.
    expect(dispatcher.commitDeltaSeq(sessionId, runId)).toBeUndefined()
    expect(state.messages[sessionId]!.map((m) => m.text)).toEqual(['Step A'])
    expect(
      visibleStream(state.streams, sessionId, state.messages[sessionId]!)?.text,
    ).toBe('Step B')
    expect(trace).toEqual([
      'delta:Step B',
      'message_committed',
      'run_started',
      'delta:Step B',
      'replay_end',
    ])
  } finally {
    stop()
    end()
    dispatcher.dispose()
  }
})
