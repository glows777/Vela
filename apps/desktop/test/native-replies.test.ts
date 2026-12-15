import { expect, test } from 'bun:test'
import type { RuntimeEvent } from '@glows777/vela'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { publishDesktopRuntimeEvent } from '../src/main/runtime-events.ts'
import {
  DesktopClientIdTracker,
  needsCommitMetadata,
  toDesktopMessage,
} from '../src/main/runtime-history.ts'
import { MessageView } from '../src/renderer/components/message.tsx'
import { visibleMessages } from '../src/renderer/format.ts'
import { applyStreamEvent } from '../src/renderer/session/stream-state.ts'
import {
  applyLocalEventState,
  initialSnapshot,
  mergeSessionMessages,
  reconcileLarkMessagesSnapshot,
  type Snapshot,
} from '../src/renderer/store-state.ts'
import type { Message, Session, StreamEvent } from '../src/shared/bridge.ts'

const sessionId = 'session'
const runId = 'run'
const turn = { sessionId, runId }
const timestamp = '2026-12-01T00:00:00Z'
const session: Session = {
  ...turn,
  channel: 'local',
  chatId: null,
  projectId: null,
  chatKind: 'quick',
  task: '',
  state: 'running',
  requester: { id: 'owner', name: 'You' },
  updatedAt: timestamp,
  engine: { driver: 'codex' },
}
const tool = {
  id: 'call',
  name: 'read',
  status: 'completed',
  output: 'file contents',
}
const first = { nativePart: { final: false }, tools: [tool] }
const last = { nativePart: { final: true } }
const part = (id: string, text: string, details: unknown) =>
  toDesktopMessage({
    ...turn,
    id,
    kind: 'message',
    role: 'assistant',
    text,
    content: [{ type: 'text', text }],
    details,
    createdAt: timestamp,
  })!

test('a split reply follows its intervening input and retains both fork points live and after reload', () => {
  let snapshot: Snapshot = initialSnapshot
  const stream = (event: StreamEvent) => {
    snapshot = {
      ...snapshot,
      ...applyStreamEvent({ ...snapshot, channel: 'local', event }),
    }
  }
  const tracker = new DesktopClientIdTracker()
  const commit = (
    messageId: string,
    seq: number,
    text: string,
    details: Extract<RuntimeEvent, { type: 'message_committed' }>['details'],
    role: 'assistant' | 'user' = 'assistant',
  ) => {
    const event = {
      ...turn,
      projectId: null,
      timestamp,
      type: 'message_committed' as const,
      seq,
      messageId,
      message: { role, content: text },
      details,
    }
    const persistedMeta =
      messageId === 'opaque-z' ? { details: first } : undefined
    expect(needsCommitMetadata(event)).toBe(Boolean(persistedMeta))
    publishDesktopRuntimeEvent({
      event,
      info: { channel: 'local', session, chatId: null },
      persistedMeta,
      clientIdTracker: tracker,
      retryTimersBySession: new Map(),
      isDisposed: () => false,
      commitDeltaSeq: seq,
      publish: (frame) => {
        if (frame.type === 'stream') stream(frame.value)
        if (frame.type !== 'local') return
        applyLocalEventState({
          snapshot,
          value: frame.value,
          attempts: new Map(),
          mergeSessions: () => {},
          publish: () => {},
          mergeMessages: (id, rows, streams) => {
            snapshot = {
              ...snapshot,
              streams: streams ?? snapshot.streams,
              messages: {
                [id]: mergeSessionMessages(snapshot.messages[id] ?? [], rows),
              },
            }
          },
        })
      },
    })
  }
  stream({ ...turn, type: 'run_started' })
  stream({ ...turn, type: 'text_delta', seq: 1, delta: 'Alpha' })
  const liveDetails = {
    nativePart: { final: false },
    tools: [{ id: 'call', name: 'read', status: 'completed' }],
  }
  commit('opaque-z', 1, 'Alpha', liveDetails)
  expect(snapshot.streams[sessionId]?.text).toBe('')
  commit(
    'image',
    2,
    '',
    { clientMessageIds: ['client'], attachments: [{ name: 'photo.png' }] },
    'user',
  )
  stream({ ...turn, type: 'text_delta', seq: 3, delta: 'Beta' })
  commit('opaque-z', 1, 'Alpha', liveDetails)
  expect(snapshot.streams[sessionId]?.text).toBe('Beta')
  commit('opaque-a', 3, 'Beta', last)
  stream({ ...turn, type: 'text_delta', seq: 3, delta: 'Beta' })
  expect(snapshot.streams[sessionId]?.text).toBe('')
  stream({ ...turn, type: 'run_finished' })
  const live = visibleMessages(snapshot, sessionId)
  expect(live).toHaveLength(2)
  commit('opaque-z', 1, 'Alpha', liveDetails)
  expect(visibleMessages(snapshot, sessionId)).toEqual(live)
  expect(live[1]).toMatchObject({
    id: 'opaque-a',
    text: 'Alpha\n\nBeta',
    tools: [{ id: 'call', status: 'done', output: 'file contents' }],
  })
  expect(live[0]).toMatchObject({
    clientMessageId: 'client',
    text: '',
    images: [{ name: 'photo.png', source: 'original' }],
  })
  const history = [
    part('opaque-z', 'Alpha', first),
    toDesktopMessage({
      ...turn,
      id: 'image',
      kind: 'message',
      role: 'user',
      text: '',
      content: '',
      details: { attachments: [{ name: 'photo.png' }] },
      clientMessageIds: ['client'],
      createdAt: timestamp,
    })!,
    part('opaque-a', 'Beta', last),
  ]
  const cold = visibleMessages(
    { ...initialSnapshot, messages: { [sessionId]: history } },
    sessionId,
  )
  expect(cold).toEqual(live)
  const markup = renderToStaticMarkup(
    createElement(MessageView, {
      message: cold[1]!,
      actionsForPart: (id) =>
        createElement('button', { type: 'button' }, `Fork ${id}`),
    }),
  )
  expect(markup.match(/data-role="assistant"/g)).toHaveLength(1)
  for (const id of ['opaque-z', 'opaque-a'])
    expect(markup.split(`data-message-id="${id}"`)).toHaveLength(2)
  for (const word of ['Alpha', 'Beta', 'Fork opaque-z', 'Fork opaque-a'])
    expect(markup.split(word)).toHaveLength(2)
})

test('a channel receipt replaces the final-only row and retires both committed previews by identity', () => {
  let snapshot: Snapshot = initialSnapshot
  const apply = (event: StreamEvent) => {
    snapshot = {
      ...snapshot,
      ...applyStreamEvent({ ...snapshot, channel: 'lark', event }),
    }
  }
  apply({ ...turn, type: 'run_started' })
  apply({
    ...turn,
    type: 'tool_started',
    toolCallId: tool.id,
    toolName: tool.name,
  })
  apply({
    ...turn,
    type: 'tool_finished',
    toolCallId: tool.id,
    toolName: tool.name,
    isError: false,
    output: tool.output,
  })
  for (const [messageId, delta] of [
    ['first', 'A'],
    ['last', 'B'],
  ] as const) {
    apply({ ...turn, type: 'text_delta', delta })
    apply({ ...turn, type: 'message_committed', role: 'assistant', messageId })
  }
  expect(snapshot.streams[sessionId]?.text).toBe('A\n\nB')
  const receipt = toDesktopMessage({
    ...turn,
    id: 'channel',
    role: 'assistant',
    kind: 'message',
    text: 'A\n\nB',
    content: [
      { type: 'thinking', text: 'Summary' },
      { type: 'text', text: 'B' },
    ],
    details: {
      nativePart: { final: true, messageIds: ['first', 'last'] },
      tools: [tool],
    },
    delivery: { messageId: 'last' },
    createdAt: timestamp,
  })!
  const shown = [part('last', 'B', last), receipt]
  snapshot = {
    ...snapshot,
    ...reconcileLarkMessagesSnapshot(snapshot, sessionId, shown),
  }
  apply({ ...turn, type: 'text_delta', sourceMessageId: 'first', delta: 'A' })
  expect(snapshot.streams[sessionId]?.text).toBe('')
  expect(snapshot.streams[sessionId]?.tools).toEqual([])
  const rows = visibleMessages(snapshot, sessionId)
  expect(rows).toEqual([receipt])
  expect(rows[0]).toMatchObject({
    text: 'A\n\nB',
    thinking: 'Summary',
    tools: [{ id: 'call' }],
  })
  expect(
    visibleMessages(
      { ...initialSnapshot, messages: { [sessionId]: [receipt] } },
      sessionId,
    ),
  ).toEqual(rows)
})

test('a queued turn, ordinary assistant messages and incomplete coverage stay distinct', () => {
  const partial = part('one', 'only so far', first)
  const plain = part('external-result-not-a-part', 'plain', {})
  const queued: Message = {
    ...part('two', 'only so far', last),
    nativePart: { runId: 'queue', final: true },
  }
  const rows = [partial, plain, queued]
  expect(
    visibleMessages(
      { ...initialSnapshot, messages: { [sessionId]: rows } },
      sessionId,
    ),
  ).toEqual(rows)
})

test('equal parts stay distinct at the final position and late first IDs cannot move the answer', () => {
  const a = part('a', 'Same', { nativePart: { final: false } })
  const b = part('b', 'Same', last)
  const steer: Message = {
    id: 'steer',
    sessionId,
    role: 'user',
    text: 'follow-up',
    createdAt: timestamp,
  }
  const next: Message = { ...steer, id: 'next' }
  const display = (rows: Message[]) =>
    visibleMessages(
      { ...initialSnapshot, messages: { [sessionId]: rows } },
      sessionId,
    )
  const expected = [steer, { ...b, text: 'Same\n\nSame', parts: [a, b] }, next]
  expect(display([a, steer, b, next, a])).toEqual(expected)
  expect(display([steer, b, next, a])).toEqual(expected)
  const blank = part('empty', '  ', last)
  expect(display([a, steer, blank])).toEqual([
    steer,
    { ...blank, text: 'Same', parts: [a, blank] },
  ])
  expect(display([steer, blank])).toEqual([steer])
})
