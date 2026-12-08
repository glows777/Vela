import { afterEach, expect, test } from 'bun:test'
import {
  cleanupTestVelas,
  createTestVela,
  fauxHang,
  fauxToolCall,
} from '@glows777/vela/testing'
import { createSessionStreamDispatcher } from '../src/main/runtime-stream-dispatcher.ts'
import {
  applyStreamEvent,
  visibleStream,
} from '../src/renderer/session/stream-state.ts'
import {
  initialSnapshot,
  reconcileLarkMessagesSnapshot,
} from '../src/renderer/store-state.ts'
import type { Event, Message, StreamEvent } from '../src/shared/bridge.ts'

afterEach(cleanupTestVelas)

const answer = 'Status: all checks passed.'
const row = (
  sessionId: string,
  id: string,
  role: 'user' | 'assistant',
  text: string,
): Message => ({
  sessionId,
  id,
  role,
  text,
  createdAt: '2026-12-07T00:00:00Z',
})

function windowHarness(channel: 'local' | 'lark', sessionId: string) {
  let state = { ...initialSnapshot }
  const publish = (event: Event) => {
    if (event.type !== 'stream') return
    state = {
      ...state,
      ...applyStreamEvent({ ...state, channel, event: event.value }),
    }
  }
  const dispatcher = createSessionStreamDispatcher({
    publish,
    isActive: () => true,
    resolveChannel: async () => channel,
    isLarkAuthorized: async () => channel === 'lark',
  })
  return {
    dispatcher,
    stream: (value: StreamEvent) => publish({ type: 'stream', channel, value }),
    history: (messages: Message[]) => {
      state =
        channel === 'lark'
          ? {
              ...state,
              ...reconcileLarkMessagesSnapshot(state, sessionId, messages),
            }
          : { ...state, messages: { [sessionId]: messages } }
    },
    visible: () =>
      visibleStream(state.streams, sessionId, state.messages[sessionId] ?? [])
        ?.text,
  }
}

test('Local reattach renders a fresh buffered step even if it repeats committed text', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('bash', { command: 'printf ready' }, { text: answer }),
      fauxHang(answer),
    ],
  })
  const window = windowHarness('local', t.sessionId)
  const textFrames = async () =>
    (await t.runtime.events.bufferedDeltas(t.sessionId)).filter(
      (frame) => frame.type === 'text_delta',
    )
  await t.ready()
  try {
    await t.runtime.prompt(t.sessionId, { text: 'run checks' })
    const deadline = Date.now() + 3000
    let frames = await textFrames()
    while (
      t.model.calls.length < 2 ||
      frames.map((frame) => frame.delta).join('') !== answer
    ) {
      if (Date.now() >= deadline)
        throw new Error('Fixture did not reach the unfinished second step')
      await Bun.sleep(5)
      frames = await textFrames()
    }
    const page = await t.runtime.sessions.messages({ sessionId: t.sessionId })
    const first = page.messages.filter(
      (message) => message.role === 'assistant',
    )
    expect(first.map((message) => message.text)).toEqual([answer])
    expect(
      t.deltas.some(
        (frame) => frame.type === 'text_delta' && frame.seq < frames[0]!.seq,
      ),
    ).toBe(true)
    window.history(
      page.messages.flatMap((message) =>
        message.role === 'assistant' || message.role === 'user'
          ? [row(t.sessionId, message.id, message.role, message.text)]
          : [],
      ),
    )
    await window.dispatcher.hydrateSession(
      t.sessionId,
      frames[0]!.runId,
      async () => t.runtime.events.bufferedDeltas(t.sessionId),
    )
    expect(window.visible()).toBe(answer)
  } finally {
    window.dispatcher.dispose()
    await t.runtime.stop(t.sessionId)
  }
})

test('Lark history retires the prior partial step and preserves the next identical reply', async () => {
  const sessionId = 'lark-session'
  const runId = 'run'
  const window = windowHarness('lark', sessionId)
  try {
    window.stream({ type: 'run_started', sessionId, runId })
    window.dispatcher.enqueueDelta({
      type: 'text_delta',
      sessionId,
      runId,
      seq: 17,
      contentIndex: 0,
      delta: 'Status:',
    })
    await window.dispatcher.enqueueDurable(sessionId, 23, async () => {
      window.stream({
        type: 'message_committed',
        sessionId,
        runId,
        messageId: 'internal-1',
        role: 'assistant',
      })
    })
    window.history([
      row(sessionId, 'external-user', 'user', 'run checks'),
      {
        ...row(sessionId, 'external-answer', 'assistant', answer),
        sourceMessageId: 'internal-1',
      },
    ])
    const afterHistory = window.visible()
    window.dispatcher.enqueueDelta({
      type: 'text_delta',
      sessionId,
      runId,
      seq: 18,
      contentIndex: 0,
      delta: answer,
    })
    await window.dispatcher.enqueueDurable(sessionId, 24, async () => {})
    expect([afterHistory, window.visible()]).toEqual(['', answer])
  } finally {
    window.dispatcher.dispose()
  }
})
