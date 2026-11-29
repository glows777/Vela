import { expect, test } from 'bun:test'
import {
  createSessionStreamDispatcher,
  formatToolOutputPreview,
  mapStreamRuntimeEvent,
  parseToolOutputDelta,
} from '../src/main/runtime-stream.ts'
import type { Event } from '../src/shared/bridge.ts'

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
  await new Promise((resolve) => setTimeout(resolve, 10))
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
  await new Promise((resolve) => setTimeout(resolve, 10))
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

  let releaseSeq1!: () => void
  dispatcher.reserveDurable('s1', 1)
  const seq1Done = dispatcher.enqueueDurable('s1', 1, async () => {
    await new Promise<void>((r) => {
      releaseSeq1 = r
    })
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

  await new Promise((r) => setTimeout(r, 5))
  releaseSeq1()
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
  await new Promise((r) => setTimeout(r, 15))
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
  await new Promise((r) => setTimeout(r, 15))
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
  await new Promise((r) => setTimeout(r, 25))
  expect(published).toHaveLength(600)
  dispatcher.dispose()
})
