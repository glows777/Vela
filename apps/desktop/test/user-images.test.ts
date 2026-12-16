import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import type { RuntimeEvent, VelaRuntime } from '@glows777/vela'
import { readOutputImage } from '../src/main/output-images.ts'
import { publishDesktopRuntimeEvent } from '../src/main/runtime-events.ts'
import {
  type BridgedMessage,
  DesktopClientIdTracker,
  localCommitMetadata,
  toDesktopMessage,
} from '../src/main/runtime-history.ts'
import { readUserImage } from '../src/main/user-images.ts'
import {
  mergeSessionMessages,
  reconcileLocalMessages,
} from '../src/renderer/store-state.ts'
import type { Message, Session } from '../src/shared/bridge.ts'
import { bluePNG, redPNG } from './image-draft-renderer.ts'

const mimeType = 'image/png'
const original = { blobId: 'r', name: 'same.png', mimeType }
const row: BridgedMessage = {
  sessionId: 's',
  id: 'm',
  role: 'user',
  kind: 'message',
  runId: 'run',
  text: '',
  createdAt: '2026-01-01T00:00:00Z',
  content: [{ type: 'image', data: bluePNG, mimeType }],
  details: { attachments: [original] },
}

test('user history exposes ordered image slots without original bytes or storage IDs', () => {
  for (const text of ['', 'mixed']) {
    for (const content of [row.content, text]) {
      const message = toDesktopMessage({ ...row, content, text })!
      expect(message).toMatchObject({
        text,
        images: [{ name: 'same.png', source: 'original' }],
      })
      expect(JSON.stringify(message)).not.toContain(bluePNG)
      expect(JSON.stringify(message)).not.toContain('blobId')
    }
  }
  expect(toDesktopMessage({ ...row, details: undefined })).toMatchObject({
    images: [{ source: 'retained' }],
  })
})

test('a visible extension message keeps its caption without looking up a user attachment', async () => {
  const { rt, state } = fixture()
  Object.assign(state.row, {
    kind: 'custom_message',
    display: true,
    text: 'Note',
  })
  const event = {
    type: 'message_committed',
    sessionId: 's',
    messageId: 'm',
    customType: 'note',
    display: true,
    message: { role: 'user', content: row.content },
  } as Extract<RuntimeEvent, { type: 'message_committed' }>
  expect(await localCommitMetadata(rt, event)).toBeUndefined()
  expect(state.queries).toHaveLength(0)
  const message = toDesktopMessage(state.row)
  expect(message?.text).toBe('Note')
  expect(message?.images).toBeUndefined()
})

test('an image with the same caption never consumes a text steer or a pending image by text', () => {
  const tracker = new DesktopClientIdTracker()
  tracker.trackSteer('s', 'same', 'text')
  const live: Message[] = []
  for (const image of [true, false]) {
    const event = {
      type: 'message_committed',
      sessionId: 's',
      messageId: image ? 'picture' : 'note',
      runId: 'run',
      message: {
        role: 'user',
        content: image
          ? [
              { type: 'text', text: 'same' },
              { type: 'image', data: redPNG, mimeType },
            ]
          : 'same',
      },
    } as Extract<RuntimeEvent, { type: 'message_committed' }>
    publishDesktopRuntimeEvent({
      event,
      clientIdTracker: tracker,
      info: {
        session: { sessionId: 's' } as Session,
        channel: 'local',
        chatId: null,
      },
      persistedMeta: image
        ? { details: row.details, clientMessageIds: ['photo'] }
        : undefined,
      retryTimersBySession: new Map(),
      isDisposed: () => false,
      publish(e) {
        if (e.type === 'local' && e.value.type === 'message')
          live.push(e.value.data)
      },
    })
  }
  expect(live.map((m) => m.clientMessageId)).toEqual(['photo', 'text'])
  const [picture, note] = live.map((m) => ({
    ...m,
    clientMessageId: undefined,
    clientMessageIds: undefined,
    createdAt: row.createdAt,
  }))
  for (const [pending, incoming] of [
    [picture!, note!],
    [note!, picture!],
    [picture!, picture!],
  ] as const) {
    expect(
      reconcileLocalMessages([{ ...pending, id: 'pending:1' }], [incoming]),
    ).toHaveLength(2)
  }
})

test('batched client IDs retire pending rows without replacing a prior commit', () => {
  const saved = { ...toDesktopMessage(row)!, clientMessageId: 'shared' }
  const pending = ['shared', 'second', 'other'].map((clientMessageId) => ({
    ...saved,
    id: `pending:${clientMessageId}`,
    clientMessageId,
  }))
  const batch = {
    ...saved,
    id: 'batch',
    clientMessageIds: ['second', 'shared'],
  }
  const live = mergeSessionMessages([saved, ...pending], [batch])
  expect(live.map((m) => m.id)).toEqual(['m', 'pending:other', 'batch'])
  expect(mergeSessionMessages(live, [batch, saved])).toEqual(live)
})

const input = { sessionId: 's', messageId: 'm', index: 0 }
const bytes = Buffer.from(redPNG, 'base64')
function fixture() {
  const listeners = new Set<(event: RuntimeEvent) => void>()
  const navigate = () => {
    for (const listener of listeners)
      listener({
        type: 'branch_changed',
        sessionId: 's',
        navigation: true,
      } as RuntimeEvent)
  }
  const state = {
    row: { ...row },
    blob: {
      id: 'r',
      sessionId: 's',
      messageId: null,
      direction: 'inbound',
      mimeType,
      sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    },
    reads: [] as string[],
    queries: [] as unknown[],
    switchAt: '',
  }
  const rt = {
    sessions: {
      get: async () => ({
        id: 's',
        kind: 'work',
        location: { environment: 'local', cwd: '/p' },
      }),
      messages: async (query: unknown) => {
        state.queries.push(query)
        if (state.switchAt === 'lookup') navigate()
        if (state.switchAt === 'before')
          throw Error(
            'This message is no longer on the active session branch. Search again.',
          )
        return { messages: [state.row] }
      },
    },
    channels: { list: async () => [] },
    bindings: { list: async () => [] },
    projects: { list: async () => [] },
    events: {
      subscribe: (fn: (event: RuntimeEvent) => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    },
    blobs: {
      get: async () => {
        if (state.switchAt === 'get') navigate()
        return state.blob
      },
      read: async (id: string) => {
        state.reads.push(id)
        if (state.switchAt === 'read') navigate()
        return bytes
      },
    },
  } as unknown as VelaRuntime
  return { state, rt, listeners, read: () => readUserImage(rt, input, ['/p']) }
}

test('the active message slot selects the original, or only the retained part on legacy rows', async () => {
  const { state, read, rt } = fixture()
  expect(await read()).toBe(`data:image/png;base64,${redPNG}`)
  expect(
    await readUserImage(rt, { ...input, index: 1 }, ['/p']),
  ).toBeUndefined()
  expect(await readUserImage(rt, input, [])).toBeUndefined()
  state.row.details = undefined
  expect(await read()).toBe(`data:image/png;base64,${bluePNG}`)
  for (const data of ['https://example.invalid/p.png', '/tmp/image.png', '']) {
    state.row.content = [{ type: 'image', data, mimeType }]
    expect(await read()).toBeUndefined()
  }
  expect(state.reads).toEqual(['r'])
  expect(
    state.queries.every(
      (q) =>
        JSON.stringify(q) ===
        JSON.stringify({ sessionId: 's', aroundMessageId: 'm', limit: 1 }),
    ),
  ).toBe(true)
})

test('a returned image is read only through its active owning result and session', async () => {
  const { state, rt, listeners } = fixture()
  state.row.role = 'assistant'
  state.row.details = {
    tools: [
      {
        id: 'tool',
        name: 'imageGeneration',
        output: [{ type: 'image-ref', blobId: 'r' }],
      },
    ],
  }
  Object.assign(state.blob, { direction: 'outbound' })
  const read = (callId = 'tool') =>
    readOutputImage(
      rt,
      {
        sessionId: 's',
        ref: { kind: 'native', messageId: 'm', callId, item: 0 },
      },
      ['/p'],
    )
  expect(await read()).toBe(`data:image/png;base64,${redPNG}`)
  expect(await read('other-call')).toBeUndefined()
  Object.assign(state.blob, { sessionId: 'foreign' })
  expect(await read()).toBeUndefined()
  Object.assign(state.blob, { sessionId: 's', messageId: 'other-message' })
  expect(await read()).toBeUndefined()
  expect(state.reads).toEqual(['r'])
  state.row.details = {
    tools: [
      {
        id: 'tool',
        name: 'imageGeneration',
        output: [{ type: 'image-ref', fileId: 'file-only' }],
      },
    ],
  }
  expect(await read()).toBeUndefined()
  state.row.content = [
    { type: 'file', mediaType: 'image/png', data: '/private/secret.png' },
  ]
  expect(
    await readOutputImage(
      rt,
      { sessionId: 's', ref: { kind: 'message', messageId: 'm', part: 0 } },
      ['/p'],
    ),
  ).toBeUndefined()
  Object.assign(state.blob, { messageId: null })
  state.row.details = {
    tools: [
      {
        id: 'tool',
        name: 'imageGeneration',
        output: [{ type: 'image-ref', blobId: 'r' }],
      },
    ],
  }
  state.switchAt = 'lookup'
  expect(await read()).toBeUndefined()
  state.switchAt = 'get'
  expect(await read()).toBeUndefined()
  expect(state.reads).toEqual(['r'])
  expect(listeners.size).toBe(0)
})

test('foreign or missing originals never read bytes or silently substitute the retained version', async () => {
  for (const change of [
    { sessionId: 'other' },
    { role: 'assistant' },
    { kind: 'custom_message' },
    { id: 'other' },
  ]) {
    const { state, read } = fixture()
    Object.assign(state.row, change)
    expect(await read()).toBeUndefined()
    expect(state.reads).toEqual([])
  }
  for (const change of [
    { sessionId: 'other' },
    { id: 'other' },
    { direction: 'outbound' },
    { messageId: 'other' },
    { mimeType: 'text/plain' },
    { mimeType: 'image/jpeg' },
    null,
  ]) {
    const { state, read } = fixture()
    if (change) Object.assign(state.blob, change)
    else Reflect.deleteProperty(state, 'blob')
    expect(await read()).toBeUndefined()
    expect(state.reads).toEqual([])
  }
  const { state, read } = fixture()
  state.blob.sha256 = 'changed'
  expect(await read()).toBeUndefined()
})

test('a navigation during exact commit lookup or blob I/O discards the old result', async () => {
  for (const point of ['before', 'lookup', 'get', 'read', '']) {
    const { rt, state, read, listeners } = fixture()
    state.switchAt = point
    const event = {
      type: 'message_committed',
      sessionId: 's',
      messageId: 'm',
      message: { role: 'user', content: row.content },
    } as Extract<RuntimeEvent, { type: 'message_committed' }>
    expect(
      await localCommitMetadata(rt, {
        ...event,
        message: { role: 'user', content: 'ordinary' },
      }),
    ).toBeUndefined()
    expect(state.queries).toHaveLength(0)
    const meta = await localCommitMetadata(rt, event)
    if (point === 'before' || point === 'lookup') expect(meta).toBeNull()
    else expect(meta?.details).toEqual(row.details)
    expect(await read()).toBe(
      point ? undefined : `data:image/png;base64,${redPNG}`,
    )
    expect(state.reads).toHaveLength(!point || point === 'read' ? 1 : 0)
    expect(listeners.size).toBe(0)
  }
})
