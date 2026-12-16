import { expect, test } from 'bun:test'
import type {
  RuntimeEvent,
  StreamDeltaEvent,
  VelaRuntime,
} from '@glows777/vela'
import { createReconnectableEventCatchUp } from '../src/main/event-catchup.ts'
import { publishDesktopRuntimeEvent } from '../src/main/runtime-events.ts'
import {
  DesktopClientIdTracker,
  toDesktopMessage,
} from '../src/main/runtime-history.ts'
import {
  formatToolOutputPreview,
  isStreamStepCommit,
  mapStreamRuntimeEvent,
  parseToolOutputDelta,
} from '../src/main/runtime-stream.ts'
import { createSessionStreamDispatcher } from '../src/main/runtime-stream-dispatcher.ts'
import {
  applyStreamEvent,
  commitLiveStep,
} from '../src/renderer/session/stream-state.ts'
import type { Event, Message } from '../src/shared/bridge.ts'

test('a batch preserves indexed blocks and one call through execution, commit and index reuse', async () => {
  const ids = { sessionId: 's', runId: 'r' }
  const call = { toolCallId: 'c', toolName: 'read', input: {} }
  let state: ReturnType<typeof applyStreamEvent> = {
    streams: {},
    messages: {},
    finishedRuns: {},
  }
  const dispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish(event) {
      if (event.type === 'stream')
        state = applyStreamEvent({
          ...state,
          channel: 'local',
          driver: 'pi',
          event: event.value,
        })
    },
  })
  for (const [i, delta] of ['A', 'B', 'C'].entries()) {
    dispatcher.enqueueDelta({
      ...ids,
      type: 'text_delta',
      seq: i + 1,
      delta,
      contentIndex: i === 1 ? 2 : 0,
    })
  }
  dispatcher.enqueueDelta({
    ...ids,
    type: 'toolcall_end',
    seq: 4,
    contentIndex: 1,
    toolCall: call,
  })
  await dispatcher.settle('s')
  const expected = [
    { type: 'text', text: 'AC', index: 0 },
    { type: 'tool', id: 'c', index: 1 },
    { type: 'text', text: 'B', index: 2 },
  ]
  expect(state.streams.s?.blocks).toMatchObject(expected)
  expect(state.streams.s?.tools[0]?.status).toBe('pending')
  state = applyStreamEvent({
    ...state,
    channel: 'local',
    event: { ...ids, ...call, type: 'tool_started' },
  })
  expect(state.streams.s?.tools.map((t) => t.status)).toEqual(['running'])
  expect(state.streams.s?.blocks).toMatchObject(expected)
  const message = toDesktopMessage({
    ...ids,
    id: 'm',
    role: 'assistant',
    kind: 'message',
    text: 'ACB',
    createdAt: '',
    content: [
      { type: 'text', text: 'AC' },
      { type: 'tool_call', ...call },
      { type: 'text', text: 'B' },
    ],
  })!
  expect(message.blocks).toMatchObject(expected)
  state.streams = commitLiveStep(state.streams, message, 'r')!
  state.messages = { s: [message] }
  state = applyStreamEvent({
    ...state,
    channel: 'local',
    event: {
      ...ids,
      type: 'message_committed',
      messageId: 'm',
      role: 'assistant',
      deltaSeq: 4,
    },
  })
  dispatcher.enqueueDelta({
    ...ids,
    type: 'text_delta',
    seq: 5,
    contentIndex: 0,
    delta: 'A',
  })
  await dispatcher.settle('s')
  expect(state.streams.s?.blocks).toMatchObject([
    { type: 'text', text: 'A', index: 0 },
  ])
  expect(state.streams.s?.tools).toHaveLength(0)
  // Codex can resume an earlier item even after another item starts.
  const command = applyStreamEvent({
    ...state,
    channel: 'local',
    driver: 'codex',
    event: {
      ...ids,
      type: 'tool_started',
      toolCallId: 'cmd',
      toolName: 'commandExecution',
    },
  })
  const later = applyStreamEvent({
    ...command,
    channel: 'local',
    driver: 'codex',
    event: { ...ids, type: 'text_delta', contentIndex: 2, delta: 'B' },
  })
  const resumed = applyStreamEvent({
    ...later,
    channel: 'local',
    driver: 'codex',
    event: { ...ids, type: 'text_delta', contentIndex: 0, delta: 'C' },
  })
  expect(resumed.streams.s?.blocks).toMatchObject([
    { type: 'text', text: 'AC' },
    { type: 'tool', id: 'cmd' },
    { type: 'text', text: 'B' },
  ])
  // pi has no intermediate commit between an execution and the next message.
  state = applyStreamEvent({
    ...state,
    channel: 'local',
    event: { ...ids, type: 'tool_started', toolCallId: 'pi', toolName: 'read' },
  })
  dispatcher.enqueueDelta({
    ...ids,
    type: 'text_delta',
    seq: 6,
    contentIndex: 0,
    delta: 'next',
  })
  await dispatcher.settle('s')
  expect(state.streams.s?.blocks).toMatchObject([
    { type: 'text', text: 'A' },
    { type: 'tool', id: 'pi' },
    { type: 'text', text: 'next' },
  ])
  dispatcher.dispose()
})

// Signal when the dispatcher has started reading so live ingress overlaps the snapshot.
function pendingSnapshot() {
  const started = Promise.withResolvers<void>()
  const result = Promise.withResolvers<StreamDeltaEvent[]>()
  return {
    started: started.promise,
    resolve: result.resolve,
    read: () => {
      started.resolve()
      return result.promise
    },
  }
}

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
  const durablePromise = dispatcher.enqueueDurable('lark-s1', 1, async () => {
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
  await dispatcher.settle('lark-s1')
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
  await dispatcher.settle('lark-s1')
  expect(published).toHaveLength(2)

  active = false
  dispatcher.dispose()
})

test('Round 2 fixes: ingress durable barriers, fresh revalidation, 600-delta burst, tail bash clipping, image preview, and auto_retry_start reset', async () => {
  const longTail = `${'a'.repeat(13_000)}\nTAIL_LINE`
  const deltaTail = parseToolOutputDelta(
    JSON.stringify({ content: [{ type: 'text', text: longTail }] }),
  )
  expect(deltaTail?.replace).toBe(true)
  expect(deltaTail?.text).toContain('TAIL_LINE')
  expect(
    formatToolOutputPreview([
      { type: 'image', mimeType: 'image/png', data: 'BASE64_SECRET' },
    ]),
  ).toBe('[image]')
  expect(
    mapStreamRuntimeEvent({
      seq: 9,
      sessionId: 's1',
      runId: 'r1',
      projectId: null,
      timestamp: '2026-11-29T10:00:00.000Z',
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 500,
      errorMessage: '429',
    }),
  ).toEqual({
    type: 'run_started',
    sessionId: 's1',
    runId: 'r1',
    reset: true,
  })

  // Dispatcher: revalidates ownership, respects ingress durable barrier, never drops >512 deltas.
  const published: Event[] = []
  let reboundToDisabledLark = false
  const dispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => (reboundToDisabledLark ? 'lark' : 'local'),
    isLarkAuthorized: async () => !reboundToDisabledLark,
    publish: (ev) => published.push(ev),
  })

  const seq1Started = Promise.withResolvers<void>()
  const releaseSeq1 = Promise.withResolvers<void>()
  dispatcher.reserveDurable('s1', 1)
  const seq1Done = dispatcher.enqueueDurable('s1', 1, async () => {
    seq1Started.resolve()
    await releaseSeq1.promise
    published.push({
      type: 'stream',
      channel: 'local',
      value: { type: 'run_started', sessionId: 's1', runId: 'r1' },
    })
  })
  // Step 1 delta arrives, then seq=2 ingress reserves a barrier while seq=1 is in flight, then step 2 delta arrives.
  dispatcher.enqueueDelta({
    type: 'text_delta',
    sessionId: 's1',
    runId: 'r1',
    contentIndex: 0,
    delta: 'step1',
  })
  dispatcher.reserveDurable('s1', 2)
  dispatcher.enqueueDelta({
    type: 'text_delta',
    sessionId: 's1',
    runId: 'r1',
    contentIndex: 0,
    delta: 'step2',
  })

  await seq1Started.promise
  releaseSeq1.resolve()
  await seq1Done
  await dispatcher.enqueueDurable('s1', 2, async () => {
    published.push({
      type: 'stream',
      channel: 'local',
      value: {
        type: 'message_committed',
        sessionId: 's1',
        runId: 'r1',
        messageId: 'm1',
        role: 'assistant',
      },
    })
  })
  await dispatcher.settle('s1')
  expect(
    published.map((e) =>
      e.type === 'stream'
        ? 'delta' in e.value
          ? `${e.value.type}:${e.value.delta}`
          : e.value.type
        : '',
    ),
  ).toEqual([
    'run_started',
    'text_delta:step1',
    'message_committed',
    'text_delta:step2',
  ])

  // Rebinding a previously local session to a disabled Lark chat blocks further frames.
  reboundToDisabledLark = true
  dispatcher.enqueueDelta({
    type: 'text_delta',
    sessionId: 's1',
    runId: 'r1',
    contentIndex: 0,
    delta: 'should-block',
  })
  await dispatcher.settle('s1')
  expect(published).toHaveLength(4)

  // Burst of 600 non-coalescable frames delivers all 600 without dropping.
  reboundToDisabledLark = false
  published.length = 0
  for (let i = 0; i < 600; i++) {
    dispatcher.enqueueDelta({
      type: i % 2 === 0 ? 'text_delta' : 'thinking_delta',
      sessionId: 's2',
      runId: 'r2',
      contentIndex: 0,
      delta: 'x',
    })
  }
  await dispatcher.settle('s2')
  expect(published).toHaveLength(600)
  dispatcher.dispose()
})

test('GitHub Codex PR #613 regressions: sync catch-up precedes live ingress barrier and hydrate deduplicates overlapping deltas', async () => {
  // 1. P1: live seq=2 ingress during reconnect sync must NOT deadlock replay seq=1.
  const catchUp = createReconnectableEventCatchUp({ retryDelayMs: 5 })
  const deliveredSeqs: number[] = []
  let activeDispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: () => {},
  })

  let liveListener!: (ev: RuntimeEvent) => void
  const replayStarted = Promise.withResolvers<void>()
  const replayList = Promise.withResolvers<RuntimeEvent[]>()
  let firstConnect = true
  const makeRuntime = () =>
    ({
      events: {
        list: async ({ afterSeq }: { afterSeq?: number }) => {
          if (firstConnect) return []
          if ((afterSeq ?? 0) === 0) {
            replayStarted.resolve()
            return replayList.promise
          }
          return []
        },
        subscribe: (fn: (ev: RuntimeEvent) => void) => {
          liveListener = fn
          return () => {}
        },
      },
    }) as unknown as VelaRuntime

  const unsub1 = catchUp.bind(
    makeRuntime(),
    (ev) =>
      activeDispatcher.enqueueDurable(ev.sessionId, ev.seq, async () => {
        deliveredSeqs.push(ev.seq)
      }),
    () => true,
    {
      onIngress: (ev) => activeDispatcher.reserveDurable(ev.sessionId, ev.seq),
      onSkipped: (ev) => activeDispatcher.releaseDurable(ev.sessionId, ev.seq),
      onResetBarriers: () => activeDispatcher.clearBarriers(),
    },
  )
  await catchUp.drain()
  // Emit seq=0 baseline advance by simulating acked seq=0 via one event on first connection:
  liveListener({
    seq: 0,
    sessionId: 's-sync',
    runId: 'r0',
    projectId: null,
    timestamp: '2026-11-29T10:00:00.000Z',
    type: 'run_started',
  })
  await catchUp.drain()
  unsub1()
  activeDispatcher.dispose()

  // Reconnect (`mode = 'sync'`): live seq=2 arrives while sync `list` is still pending, then replay returns seq=1 & seq=2.
  firstConnect = false
  deliveredSeqs.length = 0
  activeDispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: () => {},
  })
  const unsub2 = catchUp.bind(
    makeRuntime(),
    (ev) =>
      activeDispatcher.enqueueDurable(ev.sessionId, ev.seq, async () => {
        deliveredSeqs.push(ev.seq)
      }),
    () => true,
    {
      onIngress: (ev) => activeDispatcher.reserveDurable(ev.sessionId, ev.seq),
      onSkipped: (ev) => activeDispatcher.releaseDurable(ev.sessionId, ev.seq),
      onResetBarriers: () => activeDispatcher.clearBarriers(),
    },
  )
  await replayStarted.promise
  liveListener({
    seq: 2,
    sessionId: 's-sync',
    runId: 'r1',
    projectId: null,
    timestamp: '2026-11-29T10:00:02.000Z',
    type: 'run_finished',
    status: 'completed',
  })
  replayList.resolve([
    {
      seq: 1,
      sessionId: 's-sync',
      runId: 'r1',
      projectId: null,
      timestamp: '2026-11-29T10:00:01.000Z',
      type: 'run_started',
    },
    {
      seq: 2,
      sessionId: 's-sync',
      runId: 'r1',
      projectId: null,
      timestamp: '2026-11-29T10:00:02.000Z',
      type: 'run_finished',
      status: 'completed',
    },
  ])
  await catchUp.drain()
  expect(deliveredSeqs).toEqual([1, 2])
  unsub2()
  activeDispatcher.dispose()

  // 2. P2: hydrateSession deduplicates live deltas overlapping bufferedDeltas snapshot,
  //    and targeted hydration resets only the newly subscribed window while preserving others.
  const mainEvents: Event[] = []
  const newWindowEvents: Event[] = []
  const otherWindowEvents: Event[] = []
  const hydDispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: (ev) => mainEvents.push(ev),
  })

  const buffered = pendingSnapshot()
  const hydPromise = hydDispatcher.hydrateSession(
    's-hyd',
    'r-hyd',
    buffered.read,
    {
      target: (ev) => newWindowEvents.push(ev),
      others: (ev) => otherWindowEvents.push(ev),
    },
  )
  await buffered.started
  // Simulate live socket delivering overlapping 'hello' and trailing ' world' while bufferedDeltas is pending.
  hydDispatcher.enqueueDelta({
    type: 'text_delta',
    sessionId: 's-hyd',
    runId: 'r-hyd',
    contentIndex: 0,
    delta: 'hello',
  })
  hydDispatcher.enqueueDelta({
    type: 'text_delta',
    sessionId: 's-hyd',
    runId: 'r-hyd',
    contentIndex: 0,
    delta: ' world',
  })
  buffered.resolve([
    {
      type: 'text_delta',
      sessionId: 's-hyd',
      runId: 'r-hyd',
      contentIndex: 0,
      delta: 'hello',
    },
  ])
  await hydPromise

  let streams = {}
  let messages: Record<string, Message[]> = {}
  for (const ev of newWindowEvents) {
    if (ev.type === 'stream') {
      ;({ streams, messages } = applyStreamEvent({
        streams,
        messages,
        channel: ev.channel,
        event: ev.value,
      }))
    }
  }
  expect(streams['s-hyd']?.text).toBe('hello world')
  expect(mainEvents).toHaveLength(0)
  expect(
    otherWindowEvents.every(
      (ev) => ev.type === 'stream' && ev.value.type === 'text_delta',
    ),
  ).toBe(true)

  // 3. P2 (4730369578): reserveDurable stops hydration live capture so post-commit deltas
  //    never jump ahead of the queued message_committed lifecycle boundary.
  const orderedEvents: Event[] = []
  const orderDispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: (ev) => orderedEvents.push(ev),
  })
  const stepSnapshot = pendingSnapshot()
  const snapPromise = orderDispatcher.hydrateSession(
    's-step',
    'r-step',
    stepSnapshot.read,
  )
  await stepSnapshot.started
  orderDispatcher.reserveDurable('s-step', 10)
  orderDispatcher.enqueueDelta({
    type: 'text_delta',
    sessionId: 's-step',
    runId: 'r-step',
    contentIndex: 0,
    delta: 'next step',
  })
  stepSnapshot.resolve([])
  await snapPromise
  await orderDispatcher.enqueueDurable('s-step', 10, async () => {
    orderedEvents.push({
      type: 'stream',
      channel: 'local',
      value: {
        type: 'message_committed',
        sessionId: 's-step',
        runId: 'r-step',
        messageId: 'm-prev',
        role: 'assistant',
      },
    })
  })
  await orderDispatcher.settle('s-step')
  let stepStreams: Record<
    string,
    ReturnType<typeof applyStreamEvent>['streams'][string]
  > = {}
  let stepMsgs: Record<string, Message[]> = {}
  for (const ev of orderedEvents) {
    if (ev.type === 'stream') {
      ;({ streams: stepStreams, messages: stepMsgs } = applyStreamEvent({
        streams: stepStreams,
        messages: stepMsgs,
        channel: ev.channel,
        event: ev.value,
      }))
    }
  }
  expect(orderedEvents.map((e) => e.type === 'stream' && e.value.type)).toEqual(
    // The replay boundary comes after everything the hydration replayed, which includes the delta
    // captured while the buffer was being fetched; only the durable barrier may interleave.
    ['run_started', 'replay_end', 'message_committed', 'text_delta'],
  )
  expect(stepStreams['s-step']?.text).toBe('next step')

  hydDispatcher.dispose()
  orderDispatcher.dispose()
})

test('hydrateSession drops captured live frames at or below the buffered delta cursor', async () => {
  const events: Event[] = []
  const dispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: (event) => events.push(event),
  })

  const buffered = pendingSnapshot()
  const hydrating = dispatcher.hydrateSession(
    's-cursor',
    'r-cursor',
    buffered.read,
  )
  await buffered.started

  // Live frames overlap the buffer (seq 3) and continue past it (seq 4, 5).
  dispatcher.enqueueDelta({
    seq: 3,
    type: 'text_delta',
    sessionId: 's-cursor',
    runId: 'r-cursor',
    contentIndex: 0,
    delta: 'lo',
  })
  dispatcher.enqueueDelta({
    seq: 4,
    type: 'text_delta',
    sessionId: 's-cursor',
    runId: 'r-cursor',
    contentIndex: 0,
    delta: ' world',
  })
  dispatcher.enqueueDelta({
    seq: 5,
    type: 'text_delta',
    sessionId: 's-cursor',
    runId: 'r-cursor',
    contentIndex: 0,
    delta: '!',
  })
  buffered.resolve([
    {
      seq: 1,
      type: 'text_delta',
      sessionId: 's-cursor',
      runId: 'r-cursor',
      contentIndex: 0,
      delta: 'Hel',
    },
    {
      seq: 2,
      type: 'text_delta',
      sessionId: 's-cursor',
      runId: 'r-cursor',
      contentIndex: 0,
      delta: 'lo',
    },
    {
      seq: 3,
      type: 'text_delta',
      sessionId: 's-cursor',
      runId: 'r-cursor',
      contentIndex: 0,
      delta: ' buffer',
    },
  ])
  await hydrating

  const deltas = events.filter(
    (event): event is Extract<Event, { type: 'stream' }> =>
      event.type === 'stream' && event.value.type === 'text_delta',
  )
  expect(deltas.map((event) => event.value.delta)).toEqual([
    'Hel',
    'lo',
    ' buffer',
    ' world',
    '!',
  ])
  const text = deltas
    .map((event) => (event.value as { delta: string }).delta)
    .join('')
  expect(text).toBe('Hello buffer world!')
  expect(
    events
      .filter((event) => event.type === 'stream')
      .map((event) => {
        return event.type === 'stream' ? event.value.type : undefined
      }),
  ).toEqual([
    'run_started',
    'text_delta',
    'text_delta',
    'text_delta',
    'text_delta',
    'text_delta',
    'replay_end',
  ])
  dispatcher.dispose()
})

test('a reconnect binds a fresh dispatcher, so a restarted daemon’s low cursor is not filtered by the old one', async () => {
  const oldEvents: Event[] = []
  const oldDispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: (event) => oldEvents.push(event),
  })
  await oldDispatcher.hydrateSession('s-restart', 'r-old', async () => [
    {
      seq: 40,
      type: 'text_delta',
      sessionId: 's-restart',
      runId: 'r-old',
      contentIndex: 0,
      delta: 'old instance',
    },
    {
      seq: 41,
      type: 'text_delta',
      sessionId: 's-restart',
      runId: 'r-old',
      contentIndex: 0,
      delta: ' still old',
    },
  ])
  expect(
    oldEvents.filter(
      (event) => event.type === 'stream' && event.value.type === 'text_delta',
    ),
  ).toHaveLength(2)
  oldDispatcher.dispose()

  // Reconnecting to a new daemon instance creates a new runtime and a new dispatcher. The new
  // process restarts its in-memory delta cursor at 1; no stale watermark may drop those frames.
  const newEvents: Event[] = []
  const newDispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: (event) => newEvents.push(event),
  })
  const buffered = pendingSnapshot()
  const hydrating = newDispatcher.hydrateSession(
    's-restart',
    'r-new',
    buffered.read,
  )
  await buffered.started
  for (const [seq, delta] of [
    [1, 'new '],
    [2, 'instance '],
    [3, 'text'],
  ] as const) {
    newDispatcher.enqueueDelta({
      seq,
      type: 'text_delta',
      sessionId: 's-restart',
      runId: 'r-new',
      contentIndex: 0,
      delta,
    })
  }
  buffered.resolve([
    {
      seq: 1,
      type: 'text_delta',
      sessionId: 's-restart',
      runId: 'r-new',
      contentIndex: 0,
      delta: 'new ',
    },
    {
      seq: 2,
      type: 'text_delta',
      sessionId: 's-restart',
      runId: 'r-new',
      contentIndex: 0,
      delta: 'instance ',
    },
  ])
  await hydrating

  const deltas = newEvents
    .filter(
      (event): event is Extract<Event, { type: 'stream' }> =>
        event.type === 'stream' && event.value.type === 'text_delta',
    )
    .map((event) => (event.value as { delta: string }).delta)
  expect(deltas).toEqual(['new ', 'instance ', 'text'])
  newDispatcher.dispose()
})

test('a delta queued behind the commit is delivered once to the target and once to other windows', async () => {
  const sessionId = 's-queued'
  const runId = 'r-queued'
  const targetEvents: Event[] = []
  const otherEvents: Event[] = []
  const existingEvents: Event[] = []
  const dispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: (event) => existingEvents.push(event),
  })

  // Step A commits at cursor 4; step B (cursor 6) is already buffered when hydration starts.
  dispatcher.enqueueDelta({
    seq: 4,
    type: 'text_delta',
    sessionId,
    runId,
    contentIndex: 0,
    delta: 'Step A',
  })
  dispatcher.noteCommitIngress(sessionId, runId, 10)
  await dispatcher.enqueueDurable(sessionId, 10, async () => {
    dispatcher.noteCommitDelivered(sessionId, runId, 10)
  })
  existingEvents.length = 0

  let reads = 0
  const hydration = dispatcher.hydrateSession(
    sessionId,
    runId,
    async () => {
      reads += 1
      return reads === 1
        ? [
            {
              seq: 4,
              type: 'text_delta' as const,
              sessionId,
              runId,
              contentIndex: 0,
              delta: 'Step A',
            },
          ]
        : [
            {
              seq: 6,
              type: 'text_delta' as const,
              sessionId,
              runId,
              contentIndex: 0,
              delta: 'Step B',
            },
          ]
    },
    {
      target: (event) => targetEvents.push(event),
      others: (event) => otherEvents.push(event),
    },
  )
  // Queued before the hydration task runs, so the dispatcher must claim it rather than let its
  // own task publish it again after the replay.
  dispatcher.enqueueDelta({
    seq: 6,
    type: 'text_delta',
    sessionId,
    runId,
    contentIndex: 0,
    delta: 'Step B',
  })
  await hydration
  await dispatcher.settle(sessionId)

  const deltas = (events: Event[]) =>
    events.flatMap((event) =>
      event.type === 'stream' && event.value.type === 'text_delta'
        ? [event.value.delta]
        : [],
    )
  expect(deltas(targetEvents)).toEqual(['Step B'])
  expect(deltas(otherEvents)).toEqual(['Step B'])
  expect(deltas(existingEvents)).toEqual([])
  // The existing window sees the queued frame exactly once, and no reset.
  expect(
    otherEvents.map((event) =>
      event.type === 'stream' ? event.value.type : '',
    ),
  ).toEqual(['text_delta'])
  expect(
    targetEvents.map((event) =>
      event.type === 'stream' ? event.value.type : '',
    ),
  ).toEqual(['run_started', 'text_delta', 'replay_end'])
  dispatcher.dispose()
})

test.each([
  ['warm', 'running'],
  ['warm', 'completed'],
  ['warm', 'finishing'],
  ['warm', 'reserved before attachment'],
  ['fresh', 'running'],
  ['fresh', 'completed'],
  ['fresh', 'finishing'],
] as const)(
  '%s Codex hydration replays one ordered call when the command is %s',
  async (connection, phase) => {
    const sessionId = 'native'
    const runId = 'run'
    const scope = { sessionId, runId }
    const durable = {
      ...scope,
      projectId: null,
      timestamp: '2026-12-16T00:00:00Z',
    }
    const tool = { toolCallId: 'call', toolName: 'commandExecution' }
    const progress = 'begin\n{"phase":1}\nprogress\n'
    const finishAlreadyReserved = phase === 'reserved before attachment'
    const finished = {
      ...durable,
      ...tool,
      type: 'tool_finished' as const,
      seq: phase === 'completed' || finishAlreadyReserved ? 9 : 11,
      isError: false,
      result: `${progress}end\n`,
    }
    const frames: StreamDeltaEvent[] = [
      {
        ...scope,
        runId: 'stale',
        type: 'text_delta',
        seq: 1,
        contentIndex: 0,
        delta: 'Old run',
      },
      {
        ...scope,
        type: 'text_delta',
        seq: 2,
        contentIndex: 0,
        delta: 'First answer',
      },
      {
        ...scope,
        type: 'toolcall_end',
        seq: 3,
        contentIndex: 1,
        toolCall: { ...tool, input: 'ls' },
      },
      {
        ...scope,
        type: 'tool_output_delta',
        seq: 4,
        ...tool,
        delta: JSON.stringify({ content: [{ type: 'text', text: progress }] }),
      },
      {
        ...scope,
        type: 'text_delta',
        seq: 5,
        contentIndex: 2,
        delta: 'Later answer',
      },
    ]
    let state: ReturnType<typeof applyStreamEvent> = {
      streams: {},
      messages: {},
      finishedRuns: {},
    }
    const lifecycle: string[] = []
    const publish = (event: Event) => {
      if (event.type !== 'stream') return
      lifecycle.push(event.value.type)
      state = applyStreamEvent({
        ...state,
        channel: event.channel,
        event: event.value,
      })
    }
    const dispatcher = createSessionStreamDispatcher({
      isActive: () => true,
      resolveChannel: async () => 'local',
      isLarkAuthorized: async () => false,
      publish,
    })
    const steer = {
      ...durable,
      seq: 10,
      type: 'message_committed' as const,
      messageId: 'steer',
      message: { role: 'user' as const, content: 'Follow-up' },
    }
    const deliverFinish = () =>
      dispatcher.enqueueDurable(sessionId, finished.seq, async () => {
        publish({
          type: 'stream',
          channel: 'local',
          value: mapStreamRuntimeEvent(finished)!,
        })
      })
    try {
      if (connection === 'warm') {
        for (const frame of frames) dispatcher.enqueueDelta(frame)
        await dispatcher.settle(sessionId)
        lifecycle.length = 0
      }
      if (finishAlreadyReserved)
        dispatcher.reserveDurable(sessionId, finished.seq)
      const queueLaterAnswer = connection === 'fresh' && phase === 'finishing'
      let firstRead = true
      const hydration = dispatcher.hydrateSession(
        sessionId,
        runId,
        async () => {
          const first = firstRead
          if (first) {
            firstRead = false
            if (isStreamStepCommit(steer))
              dispatcher.noteCommitIngress(sessionId, runId, steer.seq)
            dispatcher.reserveDurable(sessionId, steer.seq)
            void dispatcher.enqueueDurable(sessionId, steer.seq, async () => {
              if (isStreamStepCommit(steer))
                dispatcher.noteCommitDelivered(sessionId, runId, steer.seq)
            })
            if (phase === 'finishing') {
              dispatcher.reserveDurable(sessionId, finished.seq)
              void deliverFinish()
              if (queueLaterAnswer) dispatcher.enqueueDelta(frames.at(-1)!)
            }
          }
          const snapshot =
            queueLaterAnswer && first ? frames.slice(0, -1) : frames
          return phase === 'completed' ||
            finishAlreadyReserved ||
            (queueLaterAnswer && !first)
            ? snapshot.filter((frame) => frame.type !== 'tool_output_delta')
            : snapshot
        },
        { target: publish },
        async () =>
          phase === 'running'
            ? new Map()
            : new Map([[tool.toolCallId, finished]]),
      )
      if (finishAlreadyReserved) void deliverFinish()
      await hydration
      await dispatcher.settle(sessionId)
      expect(state.streams[sessionId]?.blocks).toMatchObject([
        { type: 'text', text: 'First answer' },
        { type: 'tool', id: 'call' },
        { type: 'text', text: 'Later answer' },
      ])
      expect(state.streams[sessionId]?.tools).toMatchObject([
        {
          id: 'call',
          status: phase === 'running' ? 'running' : 'done',
          output: phase === 'running' ? progress : finished.result,
        },
      ])
      expect(lifecycle.filter((type) => type === 'tool_finished')).toHaveLength(
        finishAlreadyReserved ? 2 : phase === 'running' ? 0 : 1,
      )
      if (finishAlreadyReserved)
        expect(lifecycle.slice(0, 2)).toEqual(['tool_finished', 'run_started'])
      if (queueLaterAnswer) {
        expect(lifecycle.slice(-3)).toEqual([
          'replay_end',
          'tool_finished',
          'text_delta',
        ])
      }
    } finally {
      dispatcher.dispose()
    }
  },
)

test.each([
  ['before delivery', 'running'],
  ['before delivery', 'completed'],
  ['during authorization', 'running'],
  ['during authorization', 'completed'],
  ['during a failed ownership read', 'running'],
] as const)(
  'Codex tool events queued %s reach both windows once when the command is %s',
  async (timing, phase) => {
    const scope = { sessionId: 'native', runId: 'run' }
    const { sessionId, runId } = scope
    const call = {
      toolCallId: 'call',
      toolName: 'commandExecution',
      input: 'ls',
    }
    const progress = 'begin\n{"phase":1}\nprogress\n'
    const text = {
      ...scope,
      type: 'text_delta' as const,
      seq: 1,
      contentIndex: 0,
      delta: 'First answer',
    }
    const anchor = {
      ...scope,
      type: 'toolcall_end' as const,
      seq: 2,
      contentIndex: 1,
      toolCall: call,
    }
    const output = {
      ...scope,
      type: 'tool_output_delta' as const,
      seq: 3,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      delta: JSON.stringify({ content: [{ type: 'text', text: progress }] }),
    }
    const durable = { ...scope, ...call, projectId: null, timestamp: '' }
    const started = { ...durable, type: 'tool_started' as const, seq: 10 }
    const finished = {
      ...durable,
      type: 'tool_finished' as const,
      seq: 11,
      isError: false,
      result: `${progress}end\n`,
    }
    const lookupStarted = Promise.withResolvers<void>()
    const authorized = Promise.withResolvers<'local' | undefined>()
    let firstLookup = true
    const target: Event[] = []
    const others: Event[] = []
    const publish = (event: Event) => {
      target.push(event)
      others.push(event)
    }
    const dispatcher = createSessionStreamDispatcher({
      isActive: () => true,
      resolveChannel: async () => {
        if (!firstLookup) return 'local'
        firstLookup = false
        lookupStarted.resolve()
        return authorized.promise
      },
      isLarkAuthorized: async () => false,
      publish,
    })
    const deliver = (event: typeof started | typeof finished) => {
      dispatcher.reserveDurable(sessionId, event.seq)
      return dispatcher.enqueueDurable(sessionId, event.seq, async () => {
        publish({
          type: 'stream',
          channel: 'local',
          value: mapStreamRuntimeEvent(event)!,
        })
      })
    }
    const completed = phase === 'completed'
    const failedOwnershipRead = timing === 'during a failed ownership read'
    try {
      const hydrated = dispatcher.hydrateSession(
        sessionId,
        runId,
        async () => (completed ? [text, anchor] : [text, anchor, output]),
        {
          target: (event) => target.push(event),
          others: (event) => others.push(event),
        },
        async () =>
          completed ? new Map([[call.toolCallId, finished]]) : new Map(),
      )
      if (timing !== 'before delivery') await lookupStarted.promise
      dispatcher.enqueueDelta(text)
      dispatcher.enqueueDelta(anchor)
      void deliver(started)
      dispatcher.enqueueDelta(output)
      if (completed) void deliver(finished)
      authorized.resolve(failedOwnershipRead ? undefined : 'local')
      await hydrated
      await dispatcher.settle(sessionId)

      const lifecycle = ['tool_started', 'tool_output_delta']
      if (completed) lifecycle.push('tool_finished')
      const types = (events: Event[]) =>
        events.map((event) => event.type === 'stream' && event.value.type)
      const liveTypes = ['text_delta', 'toolcall_end', ...lifecycle]
      expect(types(target)).toEqual(
        failedOwnershipRead
          ? liveTypes
          : [
              'run_started',
              'text_delta',
              'toolcall_end',
              'replay_end',
              ...lifecycle,
            ],
      )
      expect(types(others)).toEqual(liveTypes)
      for (const events of [target, others]) {
        let state: ReturnType<typeof applyStreamEvent> = {
          streams: {},
          messages: {},
          finishedRuns: {},
        }
        for (const event of events) {
          if (event.type === 'stream') {
            state = applyStreamEvent({
              ...state,
              channel: event.channel,
              event: event.value,
            })
          }
        }
        expect(state.streams[sessionId]?.tools).toMatchObject([
          {
            id: call.toolCallId,
            status: completed ? 'done' : 'running',
            output: completed ? finished.result : progress,
          },
        ])
      }
    } finally {
      authorized.resolve('local')
      dispatcher.dispose()
    }
  },
)

test.each(['buffered', 'live'] as const)(
  'a reset already queued before hydration preserves the next run’s first %s text',
  async (delivery) => {
    const sessionId = 'native'
    const runId = 'new-run'
    const previousRunId = 'old-run'
    const resetSeq = 10
    const startSeq = 11
    const frame: StreamDeltaEvent = {
      type: 'text_delta',
      sessionId,
      runId,
      seq: 2,
      contentIndex: 0,
      delta: 'First answer after restart',
    }
    const stale = {
      ...frame,
      runId: previousRunId,
      seq: 1,
      delta: 'Old answer',
    }
    const currentEvents: Event[] = []
    const staleEvents: Event[] = []
    const existingEvents: Event[] = []
    const publish = (event: Event) => {
      currentEvents.push(event)
      staleEvents.push(event)
      existingEvents.push(event)
    }
    const dispatcher = createSessionStreamDispatcher({
      isActive: () => true,
      resolveChannel: async () => 'local',
      isLarkAuthorized: async () => false,
      publish,
    })
    try {
      dispatcher.reserveDurable(sessionId, resetSeq)
      dispatcher.reserveDurable(sessionId, startSeq)
      const fetchBuffered = async () => [frame]
      const previousHydration = dispatcher.hydrateSession(
        sessionId,
        previousRunId,
        fetchBuffered,
        {
          target: (event) => staleEvents.push(event),
          others: (event) => existingEvents.push(event),
        },
      )
      const currentHydration = dispatcher.hydrateSession(
        sessionId,
        runId,
        fetchBuffered,
        {
          target: (event) => currentEvents.push(event),
          others: (event) => {
            staleEvents.push(event)
            existingEvents.push(event)
          },
        },
      )
      if (delivery === 'live') dispatcher.enqueueDelta(frame)
      await dispatcher.enqueueDurable(sessionId, resetSeq, async () => {
        dispatcher.invalidateSession(sessionId)
        publish({
          type: 'stream',
          channel: 'local',
          value: { type: 'run_finished', sessionId, runId: '' },
        })
      })
      const start = dispatcher.enqueueDurable(sessionId, startSeq, async () => {
        publish({
          type: 'stream',
          channel: 'local',
          value: { type: 'run_started', sessionId, runId },
        })
      })
      await Promise.all([start, previousHydration, currentHydration])
      await dispatcher.settle(sessionId)

      const frames = (events: Event[]) =>
        events.flatMap((event) =>
          event.type === 'stream' ? [event.value] : [],
        )
      const text = (events: Event[]) =>
        frames(events).flatMap((event) =>
          event.type === 'text_delta' ? [event.delta] : [],
        )
      expect(text(currentEvents)).toEqual([frame.delta])
      expect(frames(currentEvents).map((event) => event.type)).toEqual([
        'run_finished',
        'run_started',
        'run_started',
        'text_delta',
        'replay_end',
      ])
      expect(
        frames(staleEvents)
          .filter((event) => event.type === 'run_started')
          .map((event) => event.runId),
      ).toEqual([runId])
      expect(text(existingEvents)).toEqual(
        delivery === 'live' ? [frame.delta] : [],
      )
      if (delivery === 'live') {
        dispatcher.enqueueDelta(frame)
        dispatcher.enqueueDelta(stale)
        await dispatcher.settle(sessionId)
        expect(text(currentEvents)).toEqual([frame.delta])
        expect(text(existingEvents)).toEqual([frame.delta])
      }
    } finally {
      dispatcher.dispose()
    }
  },
)

test('an assistant commit can retire a snapshot after a steer already claimed the hydration tail', async () => {
  const sessionId = 'native'
  const runId = 'run'
  const events: Event[] = []
  const dispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: (event) => events.push(event),
  })
  const before: StreamDeltaEvent = {
    type: 'text_delta',
    sessionId,
    runId,
    seq: 1,
    contentIndex: 0,
    delta: 'Committed answer',
  }
  try {
    dispatcher.enqueueDelta(before)
    await dispatcher.settle(sessionId)
    events.length = 0
    let firstRead = true
    await dispatcher.hydrateSession(sessionId, runId, async () => {
      if (firstRead) {
        firstRead = false
        dispatcher.reserveDurable(sessionId, 10)
        void dispatcher.enqueueDurable(sessionId, 10, async () => {})
        dispatcher.noteCommitIngress(sessionId, runId, 11, 'assistant')
        dispatcher.reserveDurable(sessionId, 11)
        void dispatcher.enqueueDurable(sessionId, 11, async () => {
          dispatcher.noteCommitDelivered(sessionId, runId, 11)
        })
        dispatcher.enqueueDelta({ ...before, seq: 2, delta: 'Next step' })
      }
      return [before]
    })
    await dispatcher.settle(sessionId)
    expect(
      events.flatMap((event) =>
        event.type === 'stream' && event.value.type === 'text_delta'
          ? [event.value.delta]
          : [],
      ),
    ).toEqual(['Next step'])
  } finally {
    dispatcher.dispose()
  }
})

test('hydration only discards snapshots covered by a delivered commit', async () => {
  const sessionId = 's-delivered'
  const runId = 'r-delivered'
  const events: Event[] = []
  const dispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: (event) => events.push(event),
  })
  const snapshot = async (): Promise<StreamDeltaEvent[]> => [
    {
      seq: 4,
      type: 'text_delta',
      sessionId,
      runId,
      contentIndex: 0,
      delta: 'Step A',
    },
  ]
  try {
    dispatcher.enqueueDelta({
      seq: 4,
      type: 'text_delta',
      sessionId,
      runId,
      contentIndex: 0,
      delta: 'Step A',
    })
    // Captured at ingress but not delivered: the step is still the active one on screen.
    dispatcher.noteCommitIngress(sessionId, runId, 10)
    await dispatcher.hydrateSession(sessionId, runId, snapshot)
    expect(
      events.some(
        (event) => event.type === 'stream' && event.value.type === 'text_delta',
      ),
    ).toBe(true)

    events.length = 0
    dispatcher.noteCommitDelivered(sessionId, runId, 10)
    await dispatcher.hydrateSession(sessionId, runId, snapshot)
    expect(
      events.some(
        (event) => event.type === 'stream' && event.value.type === 'text_delta',
      ),
    ).toBe(false)
  } finally {
    dispatcher.dispose()
  }
})

test('Codex hydration preserves durable durationMs, omits absent durationMs, and keeps live duration for still-running commands (#913)', async () => {
  const sessionId = 's-913'
  const runId = 'r-913'
  const scope = { sessionId, runId }
  const durable = {
    ...scope,
    projectId: null,
    timestamp: '2026-12-16T03:52:01.911Z',
  }
  const makeCall = (toolCallId: string, seq: number, contentIndex: number) => ({
    ...scope,
    type: 'toolcall_end' as const,
    seq,
    contentIndex,
    toolCall: { toolCallId, toolName: 'commandExecution', input: toolCallId },
  })
  const makeFinish = (
    toolCallId: string,
    seq: number,
    durationMs?: number,
  ) => ({
    ...durable,
    type: 'tool_finished' as const,
    seq,
    toolCallId,
    toolName: 'commandExecution',
    isError: false,
    ...(durationMs !== undefined ? { durationMs } : {}),
    result: 'ok',
  })

  const frames: StreamDeltaEvent[] = [
    {
      ...scope,
      type: 'text_delta',
      seq: 1,
      contentIndex: 0,
      delta: 'Turn begins.',
    },
    makeCall('done-known', 2, 1),
    makeCall('done-zero', 3, 2),
    makeCall('done-missing', 4, 3),
    makeCall('finishing-missing', 5, 4),
    makeCall('still-running', 6, 5),
    {
      ...scope,
      type: 'tool_output_delta',
      seq: 7,
      toolCallId: 'still-running',
      toolName: 'commandExecution',
      delta: JSON.stringify({
        content: [{ type: 'text', text: 'working...' }],
      }),
    },
  ]

  let state: ReturnType<typeof applyStreamEvent> = {
    streams: {},
    messages: {},
    finishedRuns: {},
  }
  let nowMs = 50_000
  const publish = (event: Event) => {
    if (event.type !== 'stream') return
    state = applyStreamEvent({
      ...state,
      channel: event.channel,
      event: event.value,
      nowMs,
    })
  }
  const dispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish,
  })
  const finishes = new Map([
    ['done-known', makeFinish('done-known', 10, 8_500)],
    ['done-zero', makeFinish('done-zero', 11, 0)],
    ['done-missing', makeFinish('done-missing', 12)],
    ['finishing-missing', makeFinish('finishing-missing', 14)],
  ])
  try {
    let firstRead = true
    await dispatcher.hydrateSession(
      sessionId,
      runId,
      async () => {
        if (firstRead) {
          firstRead = false
          dispatcher.reserveDurable(sessionId, 14)
          void dispatcher.enqueueDurable(sessionId, 14, async () => {
            nowMs = 50_001
            publish({
              type: 'stream',
              channel: 'local',
              value: mapStreamRuntimeEvent(finishes.get('finishing-missing')!)!,
            })
          })
        }
        return frames
      },
      { target: publish },
      async () => finishes,
    )
    await dispatcher.settle(sessionId)

    const toolById = (id: string) =>
      state.streams[sessionId]?.tools.find((t) => t.id === id)
    expect(toolById('done-known')).toMatchObject({
      status: 'done',
      durationMs: 8_500,
    })
    expect(toolById('done-zero')).toMatchObject({
      status: 'done',
      durationMs: 0,
    })
    expect(toolById('done-missing')?.status).toBe('done')
    expect('durationMs' in toolById('done-missing')!).toBe(false)
    expect(toolById('finishing-missing')?.status).toBe('done')
    expect('durationMs' in toolById('finishing-missing')!).toBe(false)
    expect(toolById('still-running')).toMatchObject({
      status: 'running',
      output: 'working...',
    })
    expect(state.streams[sessionId]?.blocks).toMatchObject([
      { type: 'text', text: 'Turn begins.' },
      { type: 'tool', id: 'done-known' },
      { type: 'tool', id: 'done-zero' },
      { type: 'tool', id: 'done-missing' },
      { type: 'tool', id: 'finishing-missing' },
      { type: 'tool', id: 'still-running' },
    ])

    // Still-running command finishing later displays its real durationMs.
    nowMs = 56_300
    publish({
      type: 'stream',
      channel: 'local',
      value: mapStreamRuntimeEvent(makeFinish('still-running', 15, 8_300))!,
    })
    expect(toolById('still-running')).toMatchObject({
      status: 'done',
      durationMs: 8_300,
    })
  } finally {
    dispatcher.dispose()
  }

  // Event-catchup replay through publishDesktopRuntimeEvent forwards replayed so omitted durationMs stays omitted.
  const catchUpEvents: Event[] = []
  const session = {
    channel: 'local',
    sessionId,
    chatId: null,
    chatKind: 'quick' as const,
    projectId: null,
    task: 'hi',
    state: 'running' as const,
    requester: { id: 'u', name: 'User' },
    updatedAt: durable.timestamp,
  }
  const emitCatchUp = (event: RuntimeEvent) =>
    publishDesktopRuntimeEvent({
      event,
      info: { session, chatId: null, channel: 'local' },
      clientIdTracker: new DesktopClientIdTracker(),
      retryTimersBySession: new Map(),
      isDisposed: () => false,
      replayed: true,
      publish: (ev) => catchUpEvents.push(ev),
    })
  emitCatchUp({
    ...durable,
    type: 'tool_started',
    seq: 20,
    toolCallId: 'cu-missing',
    toolName: 'commandExecution',
    input: 'ls',
    timestamp: '2026-12-16T03:52:00.810Z',
  })
  emitCatchUp(makeFinish('cu-missing', 21))
  emitCatchUp({
    ...durable,
    type: 'tool_started',
    seq: 22,
    toolCallId: 'cu-known',
    toolName: 'commandExecution',
    input: 'sleep 8',
    timestamp: '2026-12-16T03:52:00.810Z',
  })
  emitCatchUp(makeFinish('cu-known', 23, 8_500))
  let cuState: ReturnType<typeof applyStreamEvent> = {
    streams: {},
    messages: {},
    finishedRuns: {},
  }
  for (const ev of catchUpEvents) {
    if (ev.type === 'stream') {
      cuState = applyStreamEvent({
        ...cuState,
        channel: 'local',
        event: ev.value,
        nowMs: 90_000,
      })
    }
  }
  const cuTool = cuState.streams[sessionId]?.tools.find(
    (t) => t.id === 'cu-missing',
  )
  expect(cuTool?.status).toBe('done')
  expect('durationMs' in cuTool!).toBe(false)
  expect(
    cuState.streams[sessionId]?.tools.find((t) => t.id === 'cu-known'),
  ).toMatchObject({ status: 'done', durationMs: 8_500 })
})
