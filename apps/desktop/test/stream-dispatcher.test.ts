import { expect, test } from 'bun:test'
import type {
  LiveTurnPatchEvent,
  RuntimeEvent,
  VelaRuntime,
} from '@glows777/vela'
import { LiveTurnProjector } from '../../../packages/vela/src/runtime/live-turn-projector.ts'
import { createReconnectableEventCatchUp } from '../src/main/event-catchup.ts'
import { publishDesktopRuntimeEvent } from '../src/main/runtime-events.ts'
import {
  DesktopClientIdTracker,
  toDesktopMessage,
} from '../src/main/runtime-history.ts'
import {
  formatToolOutputPreview,
  mapStreamRuntimeEvent,
  parseToolOutputDelta,
} from '../src/main/runtime-stream.ts'
import { createSessionStreamDispatcher } from '../src/main/runtime-stream-dispatcher.ts'
import {
  applyStreamEvent,
  commitLiveStep,
} from '../src/renderer/session/stream-state.ts'
import type { Event } from '../src/shared/bridge.ts'

test('a batch preserves indexed blocks and one call through execution, commit and index reuse', async () => {
  const ids = { sessionId: 's', runId: 'r' }
  const call = { toolCallId: 'c', toolName: 'read', input: {} }
  let state: ReturnType<typeof applyStreamEvent> = {
    streams: {},
    messages: {},
    finishedRuns: {},
  }
  const projector = new LiveTurnProjector(undefined, { coalesceMs: 0 })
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
  const unsub = projector.subscribe((patch) =>
    dispatcher.applyLiveStatePatch(patch, async () =>
      projector.getLiveState(patch.sessionId),
    ),
  )
  let seq = 1
  const durable = (
    payload: Omit<
      RuntimeEvent,
      'seq' | 'sessionId' | 'projectId' | 'timestamp'
    >,
  ) =>
    projector.onDurableEvent({
      ...payload,
      seq: seq++,
      sessionId: 's',
      projectId: null,
      timestamp: '',
    } as RuntimeEvent)

  try {
    for (const [i, delta] of ['A', 'B', 'C'].entries()) {
      projector.onDelta({
        ...ids,
        type: 'text_delta',
        delta,
        contentIndex: i === 1 ? 2 : 0,
      })
    }
    projector.onDelta({
      ...ids,
      type: 'toolcall_end',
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

    durable({ type: 'tool_started', runId: 'r', ...call })
    await dispatcher.settle('s')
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
    durable({
      type: 'message_committed',
      runId: 'r',
      messageId: 'm',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'AC' },
          { type: 'tool_call', ...call },
          { type: 'text', text: 'B' },
        ],
      },
    })
    projector.onDelta({
      ...ids,
      type: 'text_delta',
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
    durable({
      type: 'tool_started',
      runId: 'r',
      toolCallId: 'pi',
      toolName: 'read',
      input: {},
    })
    projector.onDelta({
      ...ids,
      type: 'text_delta',
      contentIndex: 0,
      delta: 'next',
    })
    await dispatcher.settle('s')
    expect(state.streams.s?.blocks).toMatchObject([
      { type: 'text', text: 'A' },
      { type: 'tool', id: 'pi' },
      { type: 'text', text: 'next' },
    ])
  } finally {
    unsub()
    projector.dispose()
    dispatcher.dispose()
  }
})

test('createSessionStreamDispatcher preserves durable/patch FIFO and enforces live Lark binding auth', async () => {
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

  // Patches queued behind an in-flight durable task must not overtake run_started.
  dispatcher.applyLiveStatePatch(
    {
      type: 'live_turn_patch',
      sessionId: 'lark-s1',
      baseRevision: 0,
      revision: 1,
      durableThroughSeq: 1,
      patch: {
        kind: 'deltas',
        runId: 'r-1',
        ops: [{ kind: 'text_delta', contentIndex: 0, delta: 'hello' }],
      },
    },
    async () => undefined,
  )
  expect(published).toHaveLength(0)

  resumeDurable()
  await durablePromise
  await dispatcher.settle('lark-s1')
  expect(published.map((e) => e.type === 'stream' && e.value.type)).toEqual([
    'run_started',
    'live_turn_patch',
  ])

  // Revoking Lark authorization stops subsequent patches immediately.
  larkAuthorized = false
  dispatcher.applyLiveStatePatch(
    {
      type: 'live_turn_patch',
      sessionId: 'lark-s1',
      baseRevision: 1,
      revision: 2,
      durableThroughSeq: 1,
      patch: {
        kind: 'deltas',
        runId: 'r-1',
        ops: [
          {
            kind: 'text_delta',
            contentIndex: 0,
            delta: 'blocked after revoke',
          },
        ],
      },
    },
    async () => undefined,
  )
  await dispatcher.settle('lark-s1')
  expect(published).toHaveLength(2)

  active = false
  dispatcher.dispose()
})

test('Round 2 fixes: fresh revalidation, 600-patch burst, tail bash clipping, image preview, and auto_retry_start reset', async () => {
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

  const published: Event[] = []
  let reboundToDisabledLark = false
  const dispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => (reboundToDisabledLark ? 'lark' : 'local'),
    isLarkAuthorized: async () => !reboundToDisabledLark,
    publish: (ev) => published.push(ev),
  })

  const patch = (
    sessionId: string,
    rev: number,
    p: LiveTurnPatchEvent['patch'],
  ): LiveTurnPatchEvent => ({
    type: 'live_turn_patch',
    sessionId,
    baseRevision: rev - 1,
    revision: rev,
    durableThroughSeq: rev,
    patch: p,
  })

  dispatcher.applyLiveStatePatch(
    patch('s1', 1, { kind: 'run_started', runId: 'r1' }),
    async () => undefined,
  )
  dispatcher.applyLiveStatePatch(
    patch('s1', 2, {
      kind: 'deltas',
      runId: 'r1',
      ops: [{ kind: 'text_delta', contentIndex: 0, delta: 'step1' }],
    }),
    async () => undefined,
  )
  dispatcher.applyLiveStatePatch(
    patch('s1', 3, {
      kind: 'step_committed',
      runId: 'r1',
      messageId: 'm1',
      role: 'assistant',
      committedToolIds: [],
      stepText: 'step1',
      stepThinking: '',
      stepBlocks: [],
    }),
    async () => undefined,
  )
  dispatcher.applyLiveStatePatch(
    patch('s1', 4, {
      kind: 'deltas',
      runId: 'r1',
      ops: [{ kind: 'text_delta', contentIndex: 0, delta: 'step2' }],
    }),
    async () => undefined,
  )
  await dispatcher.settle('s1')
  expect(
    published.map((e) =>
      e.type === 'stream' && e.value.type === 'live_turn_patch'
        ? e.value.patch.kind
        : '',
    ),
  ).toEqual(['run_started', 'deltas', 'step_committed', 'deltas'])

  // Rebinding a previously local session to a disabled Lark chat blocks further patches.
  reboundToDisabledLark = true
  dispatcher.applyLiveStatePatch(
    patch('s1', 5, {
      kind: 'deltas',
      runId: 'r1',
      ops: [{ kind: 'text_delta', contentIndex: 0, delta: 'should-block' }],
    }),
    async () => undefined,
  )
  await dispatcher.settle('s1')
  expect(published).toHaveLength(4)

  // Burst of 600 non-coalescable frames delivers all 600 without dropping.
  reboundToDisabledLark = false
  published.length = 0
  for (let i = 1; i <= 600; i++) {
    dispatcher.applyLiveStatePatch(
      patch('s2', i, {
        kind: 'deltas',
        runId: 'r2',
        ops: [
          i % 2 === 0
            ? { kind: 'text_delta', contentIndex: 0, delta: 'x' }
            : { kind: 'thinking_delta', contentIndex: 0, delta: 'x' },
        ],
      }),
      async () => undefined,
    )
  }
  await dispatcher.settle('s2')
  expect(published).toHaveLength(600)
  dispatcher.dispose()
})

test('reconnect catch-up delivers missing durable events in seq order without blocking live patches', async () => {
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
  )
  await catchUp.drain()
  liveListener({
    seq: 0,
    sessionId: 's-sync',
    runId: 'r0',
    projectId: null,
    timestamp: '2026-11-29T10:00:00.000Z',
    type: 'run_started',
    trigger: 'user',
  })
  await catchUp.drain()
  unsub1()
  activeDispatcher.dispose()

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
      trigger: 'user',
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
})

test('a reconnect binds a fresh dispatcher, so a restarted daemon’s low revision is not filtered by the old one', async () => {
  const oldEvents: Event[] = []
  const oldDispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: (event) => oldEvents.push(event),
  })
  await oldDispatcher.hydrateFromLiveState('s-restart', {
    durableThroughSeq: 10,
    revision: 41,
    liveTurn: {
      sessionId: 's-restart',
      runId: 'r-old',
      revision: 41,
      durableThroughSeq: 10,
      status: 'streaming',
      text: 'old instance',
      thinking: '',
      thinkingActive: false,
      blocks: [{ type: 'text', text: 'old instance', index: 0 }],
      tools: [],
    },
  })
  expect(oldEvents).toHaveLength(1)
  oldDispatcher.dispose()

  // Reconnecting to a new daemon instance creates a new dispatcher starting at revision 0.
  const newEvents: Event[] = []
  const newDispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: (event) => newEvents.push(event),
  })
  await newDispatcher.hydrateFromLiveState('s-restart', {
    durableThroughSeq: 1,
    revision: 2,
    liveTurn: {
      sessionId: 's-restart',
      runId: 'r-new',
      revision: 2,
      durableThroughSeq: 1,
      status: 'streaming',
      text: 'new instance ',
      thinking: '',
      thinkingActive: false,
      blocks: [{ type: 'text', text: 'new instance ', index: 0 }],
      tools: [],
    },
  })
  newDispatcher.applyLiveStatePatch(
    {
      type: 'live_turn_patch',
      sessionId: 's-restart',
      baseRevision: 2,
      revision: 3,
      durableThroughSeq: 1,
      patch: {
        kind: 'deltas',
        runId: 'r-new',
        ops: [{ kind: 'text_delta', contentIndex: 0, delta: 'text' }],
      },
    },
    async () => undefined,
  )
  await newDispatcher.settle('s-restart')
  expect(newEvents).toHaveLength(2)
  newDispatcher.dispose()
})

test('Codex hydration via LiveTurnProjector preserves durable durationMs, omits absent durationMs, and keeps live duration for still-running commands (#913)', async () => {
  const sessionId = 's-913'
  const runId = 'r-913'
  const scope = { sessionId, runId }
  const durableBase = {
    ...scope,
    projectId: null,
    timestamp: '2026-12-16T03:52:01.911Z',
  }
  const projector = new LiveTurnProjector(undefined, { coalesceMs: 0 })
  let seq = 1
  const emitDurable = (
    payload: Omit<
      RuntimeEvent,
      'seq' | 'sessionId' | 'projectId' | 'timestamp'
    >,
  ) =>
    projector.onDurableEvent({
      ...durableBase,
      ...payload,
      seq: seq++,
    } as RuntimeEvent)

  emitDurable({ type: 'run_started', runId, trigger: 'user' })
  projector.onDelta({
    ...scope,
    type: 'text_delta',
    contentIndex: 0,
    delta: 'Turn begins.',
  })
  for (const [idx, id] of [
    'done-known',
    'done-zero',
    'done-missing',
    'still-running',
  ].entries()) {
    projector.onDelta({
      ...scope,
      type: 'toolcall_end',
      contentIndex: idx + 1,
      toolCall: { toolCallId: id, toolName: 'commandExecution', input: id },
    })
  }
  projector.onDelta({
    ...scope,
    type: 'tool_output_delta',
    toolCallId: 'still-running',
    toolName: 'commandExecution',
    delta: JSON.stringify({ content: [{ type: 'text', text: 'working...' }] }),
  })
  emitDurable({
    type: 'tool_finished',
    runId,
    toolCallId: 'done-known',
    toolName: 'commandExecution',
    isError: false,
    durationMs: 8_500,
    result: 'ok',
  })
  emitDurable({
    type: 'tool_finished',
    runId,
    toolCallId: 'done-zero',
    toolName: 'commandExecution',
    isError: false,
    durationMs: 0,
    result: 'ok',
  })
  emitDurable({
    type: 'tool_finished',
    runId,
    toolCallId: 'done-missing',
    toolName: 'commandExecution',
    isError: false,
    result: 'ok',
  })

  let state: ReturnType<typeof applyStreamEvent> = {
    streams: {},
    messages: {},
    finishedRuns: {},
  }
  const dispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: (event) => {
      if (event.type !== 'stream') return
      state = applyStreamEvent({
        ...state,
        channel: event.channel,
        event: event.value,
        nowMs: 50_000,
      })
    },
  })

  try {
    await dispatcher.hydrateFromLiveState(
      sessionId,
      projector.getLiveState(sessionId),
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
    expect(toolById('still-running')).toMatchObject({
      status: 'running',
      output: 'working...',
    })
    expect(state.streams[sessionId]?.blocks).toMatchObject([
      { type: 'text', text: 'Turn begins.' },
      { type: 'tool', id: 'done-known' },
      { type: 'tool', id: 'done-zero' },
      { type: 'tool', id: 'done-missing' },
      { type: 'tool', id: 'still-running' },
    ])
  } finally {
    projector.dispose()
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
    updatedAt: durableBase.timestamp,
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
    ...durableBase,
    type: 'tool_started',
    seq: 20,
    toolCallId: 'cu-missing',
    toolName: 'commandExecution',
    input: 'ls',
    timestamp: '2026-12-16T03:52:00.810Z',
  })
  emitCatchUp({
    ...durableBase,
    type: 'tool_finished',
    seq: 21,
    toolCallId: 'cu-missing',
    toolName: 'commandExecution',
    isError: false,
    result: 'ok',
  })
  emitCatchUp({
    ...durableBase,
    type: 'tool_started',
    seq: 22,
    toolCallId: 'cu-known',
    toolName: 'commandExecution',
    input: 'sleep 8',
    timestamp: '2026-12-16T03:52:00.810Z',
  })
  emitCatchUp({
    ...durableBase,
    type: 'tool_finished',
    seq: 23,
    toolCallId: 'cu-known',
    toolName: 'commandExecution',
    isError: false,
    durationMs: 8_500,
    result: 'ok',
  })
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
