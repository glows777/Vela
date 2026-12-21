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

test('Local reattach renders a fresh projected step even if it repeats committed text', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('bash', { command: 'printf ready' }, { text: answer }),
      fauxHang(answer),
    ],
  })
  const window = windowHarness('local', t.sessionId)
  await t.ready()
  try {
    await t.runtime.prompt(t.sessionId, { text: 'run checks' })
    const deadline = Date.now() + 3000
    let liveState = await t.runtime.sessions.getLiveState(t.sessionId)
    while (t.model.calls.length < 2 || liveState.liveTurn?.text !== answer) {
      if (Date.now() >= deadline)
        throw new Error('Fixture did not reach the unfinished second step')
      await Bun.sleep(5)
      liveState = await t.runtime.sessions.getLiveState(t.sessionId)
    }
    const page = await t.runtime.sessions.messages({ sessionId: t.sessionId })
    const first = page.messages.filter(
      (message) => message.role === 'assistant',
    )
    expect(first.map((message) => message.text)).toEqual([answer])
    window.history(
      page.messages.flatMap((message) =>
        message.role === 'assistant' || message.role === 'user'
          ? [row(t.sessionId, message.id, message.role, message.text)]
          : [],
      ),
    )
    await window.dispatcher.hydrateFromLiveState(t.sessionId, liveState)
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
    window.dispatcher.applyLiveStatePatch(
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
    window.dispatcher.applyLiveStatePatch(
      {
        type: 'live_turn_patch',
        sessionId,
        baseRevision: 1,
        revision: 2,
        durableThroughSeq: 1,
        patch: {
          kind: 'deltas',
          runId,
          ops: [{ kind: 'text_delta', contentIndex: 0, delta: 'Status:' }],
        },
      },
      async () => undefined,
    )
    window.dispatcher.applyLiveStatePatch(
      {
        type: 'live_turn_patch',
        sessionId,
        baseRevision: 2,
        revision: 3,
        durableThroughSeq: 2,
        patch: {
          kind: 'step_committed',
          runId,
          messageId: 'internal-1',
          role: 'assistant',
          committedToolIds: [],
          stepText: 'Status:',
          stepThinking: '',
          stepBlocks: [{ type: 'text', text: 'Status:', index: 0 }],
        },
      },
      async () => undefined,
    )
    await window.dispatcher.settle(sessionId)
    window.history([
      row(sessionId, 'external-user', 'user', 'run checks'),
      {
        ...row(sessionId, 'external-answer', 'assistant', answer),
        sourceMessageId: 'internal-1',
      },
    ])
    const afterHistory = window.visible() ?? ''
    window.dispatcher.applyLiveStatePatch(
      {
        type: 'live_turn_patch',
        sessionId,
        baseRevision: 3,
        revision: 4,
        durableThroughSeq: 2,
        patch: {
          kind: 'deltas',
          runId,
          ops: [{ kind: 'text_delta', contentIndex: 0, delta: answer }],
        },
      },
      async () => undefined,
    )
    await window.dispatcher.settle(sessionId)
    expect([afterHistory, window.visible()]).toEqual(['', answer])
  } finally {
    window.dispatcher.dispose()
  }
})
