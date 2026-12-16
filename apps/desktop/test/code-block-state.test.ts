import { expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  consumeCodeBlockHandoff,
  peekCodeBlockState,
  saveCodeBlockState,
} from '../src/renderer/components/code-block-state.ts'
import { LiveStreamTurn } from '../src/renderer/components/live-turn.tsx'
import {
  MessageView,
  messageRenderKey,
} from '../src/renderer/components/message.tsx'
import type { DisplayMessage } from '../src/renderer/session/native-replies.ts'
import type { Message } from '../src/shared/bridge.ts'

function wrapStates(markup: string): string[] {
  return Array.from(
    markup.matchAll(/aria-pressed="(true|false)"/g),
    (m) => m[1]!,
  )
}

test('adopting a live code-block handoff clears the live run key so a later step of the same Local run starts clean', () => {
  const sessionId = 'cb-multi-step-session'
  const runId = 'local-run-1'
  const liveSlot = {
    sessionId,
    runId,
    live: true,
    blockKey: '["",0]',
  }
  saveCodeBlockState(liveSlot, 0, { wrapped: true, scrollLeft: 140 })

  const step1 = {
    sessionId,
    runId,
    messageId: 'm-step-1',
    live: false,
    blockKey: '["",0]',
  }
  expect(consumeCodeBlockHandoff(step1, 0)).toEqual({
    wrapped: true,
    scrollLeft: 140,
  })
  // Committed step 1 retains its adopted state across StrictMode replays.
  expect(peekCodeBlockState(step1, 0)).toEqual({
    wrapped: true,
    scrollLeft: 140,
  })

  // Step 2 reuses the same Local runId at ["",0]:0 and must start unwrapped with scrollLeft 0.
  expect(peekCodeBlockState(liveSlot, 0)).toBeUndefined()
  expect(
    consumeCodeBlockHandoff(
      {
        sessionId,
        runId,
        messageId: 'm-step-2',
        live: false,
        blockKey: '["",0]',
      },
      0,
    ),
  ).toBeUndefined()

  const step2Markup = renderToStaticMarkup(
    createElement(LiveStreamTurn, {
      sessionId,
      stream: {
        channel: 'local',
        runId,
        text: '```ts\nconst stepTwo = 2\n```',
        thinking: '',
        thinkingActive: false,
        tools: [],
      },
    }),
  )
  expect(wrapStates(step2Markup)).toEqual(['false'])
})

test('split native-part answerMessage threads the (previousCall, textOrdinal) cursor without colliding with processMessage', () => {
  const sessionId = 'cb-split-native-session'
  const runId = 'native-run-1'
  const procCode = '```ts\nconst proc = 1\n```'
  const midCode = '```ts\nconst mid = 2\n```'
  const ansCode = '```ts\nconst ans = 3\n```'
  const answerPart: Message = {
    id: 'part-final',
    sessionId,
    role: 'assistant',
    runId,
    nativePart: { runId, final: true },
    text: ansCode,
    createdAt: '2026-12-17T02:00:00.000Z',
    tools: [{ id: 'call-1', name: 'read', status: 'done', input: {} }],
    blocks: [
      { type: 'text', text: procCode, commentary: true },
      { type: 'tool', id: 'call-1' },
      { type: 'text', text: midCode, commentary: true },
      { type: 'text', text: ansCode },
    ],
  }
  const display: DisplayMessage = {
    ...answerPart,
    parts: [answerPart],
  }

  // Case A: live handoff for the answer block at ["call-1",1]:0 is preserved on the split answerMessage.
  saveCodeBlockState(
    { sessionId, runId, live: true, blockKey: '["call-1",1]' },
    0,
    { wrapped: true, scrollLeft: 96 },
  )
  const handoffMarkup = renderToStaticMarkup(
    createElement(MessageView, { message: display }),
  )
  expect(wrapStates(handoffMarkup)).toEqual(['true'])

  // Case B: persisted state on processMessage's ["",0]:0 does not bleed into answerMessage.
  const collisionSession = 'cb-split-collision-session'
  saveCodeBlockState(
    {
      sessionId: collisionSession,
      runId,
      messageId: 'part-final',
      live: false,
      blockKey: '["",0]',
    },
    0,
    { wrapped: true, scrollLeft: 48 },
  )
  const collisionPart: Message = { ...answerPart, sessionId: collisionSession }
  const collisionMarkup = renderToStaticMarkup(
    createElement(MessageView, {
      message: { ...collisionPart, parts: [collisionPart] },
    }),
  )
  expect(wrapStates(collisionMarkup)).toEqual(['false'])
})

test('messageRenderKey keeps the first coalesced clientMessageId stable', () => {
  expect(
    messageRenderKey({
      id: 'pending:1',
      role: 'user',
      clientMessageId: 'idA',
    }),
  ).toBe('client:idA')
  expect(
    messageRenderKey({
      id: 'm-coalesced',
      role: 'user',
      clientMessageId: 'idB',
      clientMessageIds: ['idA', 'idB'],
    }),
  ).toBe('client:idA')
})
