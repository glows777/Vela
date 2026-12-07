import { expect, test } from 'bun:test'
import type { RuntimeEvent } from '@glows777/vela'
import {
  commitFrameBeforeRefresh,
  publishDesktopRuntimeEvent,
} from '../src/main/runtime-events.ts'
import { DesktopClientIdTracker } from '../src/main/runtime-history.ts'
import type { Event, Session } from '../src/shared/bridge.ts'

const session: Session = {
  sessionId: 'hub-order',
  projectId: null,
  task: 'Group chat',
  state: 'running',
  requester: { id: 'ou_alice', name: 'Alice' },
  updatedAt: '2026-12-07T08:00:00.000Z',
  channel: 'lark',
  topic: { rootId: 'om_root', threadId: 'omt_1' },
  runId: 'r-order',
} as Session

function commitEvent(overrides: Partial<RuntimeEvent> = {}): RuntimeEvent {
  return {
    type: 'message_committed',
    seq: 11,
    sessionId: session.sessionId,
    projectId: null,
    timestamp: '2026-12-07T08:00:01.000Z',
    runId: 'r-order',
    messageId: 'om_reply',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'Group answer after cancel.' }],
    },
    deltaSeq: 5,
    ...overrides,
  } as RuntimeEvent
}

test('a Lark assistant commit yields the frame that must precede the session refresh', () => {
  const lark = () => 'lark' as const

  const early = commitFrameBeforeRefresh(commitEvent(), lark)
  expect(early?.type).toBe('stream')
  expect(early).toMatchObject({
    type: 'stream',
    channel: 'lark',
    value: {
      type: 'message_committed',
      messageId: 'om_reply',
      text: 'Group answer after cancel.',
      deltaSeq: 5,
    },
  })

  // A Local commit is published with its message; a tool or user commit names no live step; an
  // unknown channel cannot be routed to the renderer yet.
  expect(commitFrameBeforeRefresh(commitEvent(), () => 'local')).toBeUndefined()
  expect(
    commitFrameBeforeRefresh(commitEvent(), () => undefined),
  ).toBeUndefined()
  expect(
    commitFrameBeforeRefresh(
      commitEvent({
        message: { role: 'tool', content: 'ok' },
      } as Partial<RuntimeEvent>),
      lark,
    ),
  ).toBeUndefined()
  expect(
    commitFrameBeforeRefresh(
      commitEvent({
        message: { role: 'user', content: 'hi' },
      } as Partial<RuntimeEvent>),
      lark,
    ),
  ).toBeUndefined()
  expect(
    commitFrameBeforeRefresh(
      commitEvent({ type: 'run_finished' } as Partial<RuntimeEvent>),
      lark,
    ),
  ).toBeUndefined()
})

function publishSequence({
  early,
  streamPublished,
}: {
  early: boolean
  streamPublished: boolean
}): string[] {
  const published: string[] = []
  const event = commitEvent()
  const publish = (value: Event) => {
    published.push(
      value.type === 'stream'
        ? `stream:${value.value.type}`
        : `${value.type}:${value.channel}`,
    )
  }
  const frame = early
    ? commitFrameBeforeRefresh(event, () => 'lark')
    : undefined
  if (frame) publish(frame)
  // The competing path: a Lark commit makes the outbox deliver, which emits
  // `channel_history_changed` and drives the renderer's history read.
  publish({
    type: 'channel',
    channel: 'lark',
    value: { type: 'channel_history_changed', chatId: 'oc_group' },
  })
  publishDesktopRuntimeEvent({
    event,
    info: { session, chatId: 'oc_group', channel: 'lark' },
    clientIdTracker: new DesktopClientIdTracker(),
    retryTimersBySession: new Map(),
    isDisposed: () => false,
    publish,
    ...(streamPublished ? { streamPublished: true } : {}),
  })
  return published
}

test('a Lark commit frame reaches the renderer before the history refresh', () => {
  // The fix: the commit boundary is published first, then the refresh that can carry the row,
  // and `streamPublished` keeps the refresh from publishing that frame a second time.
  const ordered = publishSequence({ early: true, streamPublished: true })
  expect(ordered).toEqual(['stream:message_committed', 'channel:lark'])

  // Control: without the flag the refresh publishes the commit frame again, after the row.
  const duplicated = publishSequence({ early: true, streamPublished: false })
  expect(duplicated).toEqual([
    'stream:message_committed',
    'channel:lark',
    'stream:message_committed',
  ])

  // And without the early publish the frame only arrives after the refresh — the ordering that
  // let the row draw beside its own live copy.
  const late = publishSequence({ early: false, streamPublished: false })
  expect(late).toEqual(['channel:lark', 'stream:message_committed'])
})
