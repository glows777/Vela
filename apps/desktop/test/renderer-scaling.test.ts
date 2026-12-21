import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  createRuntime,
  type RuntimeEvent,
  type VelaRuntime,
} from '@glows777/vela'
import { createFauxModel } from '@glows777/vela/testing'
import { $ } from 'bun'
import {
  fetchDesktopMessages,
  toDesktopMessage,
} from '../src/main/runtime-history.ts'
import {
  clipToolInput,
  extractToolCalls,
  mapStreamDeltaEvent,
  mapStreamRuntimeEvent,
} from '../src/main/runtime-stream.ts'
import { createSessionStreamDispatcher } from '../src/main/runtime-stream-dispatcher.ts'
import { parseTodoItems } from '../src/renderer/components/todo-model.ts'
import { extractRawToolArg } from '../src/renderer/components/tool-summary.ts'
import {
  createMessageCache,
  createSnapshotMessageCache,
  MESSAGE_CACHE_LIMIT,
  prependLocalMessages,
} from '../src/renderer/store-cache.ts'
import { createLocalHistoryController } from '../src/renderer/store-history.ts'
import { shallowEqual } from '../src/renderer/store-snapshot.ts'
import { initialSnapshot, type Snapshot } from '../src/renderer/store-state.ts'
import type { Event, Message, Session } from '../src/shared/bridge.ts'

const BASE_TIME = '2026-12-16T00:00:00.000Z'
const ts = (seconds: number) =>
  new Date(Date.UTC(2026, 11, 16, 0, 0, seconds)).toISOString()

type MockRow = {
  id: string
  sessionId: string
  runId: string | null
  seq: number
  kind: string
  role: 'user' | 'assistant' | 'tool' | 'system' | null
  text: string
  content: unknown
  display?: boolean
  createdAt: string
}

function makeTailRuntime(
  rows: readonly MockRow[],
  options: { pageSize?: number; events?: readonly RuntimeEvent[] } = {},
) {
  const { pageSize = 500, events = [] } = options
  const messageCalls: Array<{
    cursor?: string
    before?: string
    recent?: boolean
    limit?: number
  }> = []
  const sampleSession = {
    id: 's-1',
    name: 'Big session',
    kind: 'work',
    projectId: 'p-1',
    archived: false,
    location: { environment: 'local', cwd: '/proj' },
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
  }
  const runtime = {
    sessions: {
      get: async () => sampleSession,
      messages: async (input: {
        cursor?: string
        before?: string
        recent?: boolean
        limit?: number
      }) => {
        messageCalls.push({
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
          ...(input.before !== undefined ? { before: input.before } : {}),
          ...(input.recent !== undefined ? { recent: input.recent } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        })
        const limit = Math.min(input.limit ?? 100, pageSize)
        if (input.before !== undefined || input.recent === true) {
          const beforeSeq =
            input.before !== undefined ? Number(input.before) : Infinity
          const eligible = rows.filter((row) => row.seq < beforeSeq)
          const slice = eligible.slice(Math.max(0, eligible.length - limit))
          const hasMore = eligible.length > slice.length
          return {
            messages: slice as never,
            ...(hasMore && slice[0]
              ? { prevCursor: String(slice[0].seq) }
              : {}),
          }
        }
        const afterSeq = input.cursor !== undefined ? Number(input.cursor) : -1
        const eligible = rows.filter((row) => row.seq > afterSeq)
        const slice = eligible.slice(0, limit)
        const hasMore = eligible.length > slice.length
        return {
          messages: slice as never,
          ...(hasMore && slice.at(-1)
            ? { nextCursor: String(slice.at(-1)!.seq) }
            : {}),
        }
      },
    },
    bindings: { list: async () => [] },
    channels: { list: async () => [] },
    projects: {
      get: async () => ({
        id: 'p-1',
        name: 'Proj',
        cwd: '/proj',
        hubSessionId: null,
        archived: false,
        createdAt: BASE_TIME,
        updatedAt: BASE_TIME,
      }),
    },
    events: {
      list: async ({
        afterSeq,
        types,
        order,
        limit,
      }: {
        afterSeq?: number
        types?: readonly string[]
        order?: 'asc' | 'desc'
        limit?: number
      } = {}) => {
        let matched = events.filter(
          (event) =>
            (afterSeq === undefined || event.seq > afterSeq) &&
            (types === undefined || types.includes(event.type)),
        )
        if (order === 'desc') matched = [...matched].reverse()
        return limit === undefined ? matched : matched.slice(0, limit)
      },
    },
  } as unknown as VelaRuntime
  return { runtime, messageCalls }
}

function makeMsg(
  id: string,
  createdAt = BASE_TIME,
  sessionId = 's-1',
): Message {
  return { id, sessionId, role: 'user', text: id, createdAt }
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

test('tail-first local paging fetches 1 page of 60 visible rows from 1,000 and walks backward via prevCursor', async () => {
  const rows: MockRow[] = Array.from({ length: 1000 }, (_, i) => ({
    id: `m-${i + 1}`,
    sessionId: 's-1',
    runId: null,
    seq: i + 1,
    kind: 'message',
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `Message ${i + 1}`,
    content: `Message ${i + 1}`,
    createdAt: ts(i + 1),
  }))
  const { runtime, messageCalls } = makeTailRuntime(rows)
  const tail = await fetchDesktopMessages(
    runtime,
    { sessionId: 's-1', recent: true, limit: 60 },
    new Map(),
  )
  expect(messageCalls).toHaveLength(1)
  expect(messageCalls[0]?.recent).toBe(true)
  expect(tail.messages).toHaveLength(60)
  expect(tail.messages[0]?.id).toBe('m-941')
  expect(tail.messages.at(-1)?.id).toBe('m-1000')
  expect(tail.prevCursor).toBe('941')

  const older = await fetchDesktopMessages(
    runtime,
    { sessionId: 's-1', before: tail.prevCursor, limit: 60 },
    new Map(),
  )
  expect(messageCalls).toHaveLength(2)
  expect(older.messages).toHaveLength(60)
  expect(older.messages[0]?.id).toBe('m-881')
  expect(older.messages.at(-1)?.id).toBe('m-940')
  expect(older.prevCursor).toBe('881')

  // Reject mutually exclusive or malformed tail/backward parameters loudly.
  await expect(
    fetchDesktopMessages(
      runtime,
      { sessionId: 's-1', before: '10', recent: true },
      new Map(),
    ),
  ).rejects.toThrow(/before cannot be combined/)
  await expect(
    fetchDesktopMessages(
      runtime,
      { sessionId: 's-1', recent: true, cursor: '1' },
      new Map(),
    ),
  ).rejects.toThrow(/recent cannot be combined/)
  await expect(
    fetchDesktopMessages(
      runtime,
      { sessionId: 's-1', before: 'not-a-seq' },
      new Map(),
    ),
  ).rejects.toThrow(/Invalid messages before/)
})

test('tail-first paging skips tool/hidden rows, anchors prevCursor to first drawn seq, and folds cross-page tool results', async () => {
  const rows: MockRow[] = [
    {
      id: 'sys-hidden',
      sessionId: 's-1',
      runId: null,
      seq: 1,
      kind: 'message',
      role: 'system',
      display: false,
      text: 'hidden',
      content: 'hidden',
      createdAt: ts(1),
    },
    {
      id: 'u-1',
      sessionId: 's-1',
      runId: null,
      seq: 2,
      kind: 'message',
      role: 'user',
      text: 'run it',
      content: 'run it',
      createdAt: ts(2),
    },
    {
      id: 'a-1',
      sessionId: 's-1',
      runId: 'r-1',
      seq: 3,
      kind: 'message',
      role: 'assistant',
      text: '',
      content: [
        {
          type: 'tool_call',
          toolCallId: 'tc-1',
          toolName: 'bash',
          input: { command: 'echo hi' },
        },
      ],
      createdAt: ts(3),
    },
    {
      id: 't-1',
      sessionId: 's-1',
      runId: 'r-1',
      seq: 4,
      kind: 'message',
      role: 'tool',
      text: '',
      content: [
        {
          type: 'tool_result',
          toolCallId: 'tc-1',
          output: { type: 'text', value: 'hi\n' },
          isError: false,
        },
      ],
      createdAt: ts(4),
    },
    {
      id: 'u-2',
      sessionId: 's-1',
      runId: null,
      seq: 5,
      kind: 'message',
      role: 'user',
      text: 'next',
      content: 'next',
      createdAt: ts(5),
    },
    {
      id: 'a-2',
      sessionId: 's-1',
      runId: 'r-2',
      seq: 6,
      kind: 'message',
      role: 'assistant',
      text: 'done',
      content: 'done',
      createdAt: ts(6),
    },
  ]

  // Small chunk size splits `t-1` (seq 4) from `a-1` (seq 3).
  const { runtime } = makeTailRuntime(rows, { pageSize: 2 })
  const tail = await fetchDesktopMessages(
    runtime,
    { sessionId: 's-1', recent: true, limit: 2 },
    new Map(),
  )
  expect(tail.messages.map((m) => m.id)).toEqual(['u-2', 'a-2'])
  expect(tail.prevCursor).toBe('5')

  const older = await fetchDesktopMessages(
    runtime,
    { sessionId: 's-1', before: tail.prevCursor, limit: 2 },
    new Map(),
  )
  expect(older.messages.map((m) => m.id)).toEqual(['u-1', 'a-1'])
  expect(older.messages[1]?.tools?.[0]?.status).toBe('done')
  expect(older.messages[1]?.tools?.[0]?.output).toBe('hi\n')
  expect(older.prevCursor).toBeUndefined()

  // Direct `before: '4'` cuts strictly between assistant `a-1` (seq 3) and tool `t-1` (seq 4).
  const split = await fetchDesktopMessages(
    runtime,
    { sessionId: 's-1', before: '4', limit: 2 },
    new Map(),
  )
  expect(split.messages.map((m) => m.id)).toEqual(['u-1', 'a-1'])
  expect(split.messages[1]?.tools?.[0]?.status).toBe('done')
  expect(split.messages[1]?.tools?.[0]?.output).toBe('hi\n')
})

test('tail-first paging partitions failure messages strictly by page window without duplicates or gaps', async () => {
  const rows: MockRow[] = [
    {
      id: 'm-1',
      sessionId: 's-1',
      runId: null,
      seq: 1,
      kind: 'message',
      role: 'user',
      text: 'one',
      content: 'one',
      createdAt: ts(10),
    },
    {
      id: 'm-2',
      sessionId: 's-1',
      runId: null,
      seq: 2,
      kind: 'message',
      role: 'user',
      text: 'two',
      content: 'two',
      createdAt: ts(20),
    },
    {
      id: 'm-3',
      sessionId: 's-1',
      runId: null,
      seq: 3,
      kind: 'message',
      role: 'user',
      text: 'three',
      content: 'three',
      createdAt: ts(30),
    },
  ]
  const fail = (seq: number, runId: string, sec: number): RuntimeEvent =>
    ({
      type: 'run_finished',
      seq,
      sessionId: 's-1',
      runId,
      status: 'failed',
      error: `err-${runId}`,
      timestamp: ts(sec),
    }) as RuntimeEvent
  const events: RuntimeEvent[] = [
    fail(1, 'r-before-all', 5),
    fail(2, 'r-mid-gap', 25),
    fail(3, 'r-exact-tail', 30),
    fail(4, 'r-after-tail', 35),
  ]
  const { runtime } = makeTailRuntime(rows, { events })

  const p1 = await fetchDesktopMessages(
    runtime,
    { sessionId: 's-1', recent: true, limit: 1 },
    new Map(),
  )
  expect(p1.messages.map((m) => m.id)).toEqual([
    'failed-r-exact-tail',
    'm-3',
    'failed-r-after-tail',
  ])
  expect(p1.prevCursor).toBe('3')

  const p2 = await fetchDesktopMessages(
    runtime,
    { sessionId: 's-1', before: p1.prevCursor, limit: 1 },
    new Map(),
  )
  expect(p2.messages.map((m) => m.id)).toEqual(['m-2', 'failed-r-mid-gap'])
  expect(p2.prevCursor).toBe('2')

  const p3 = await fetchDesktopMessages(
    runtime,
    { sessionId: 's-1', before: p2.prevCursor, limit: 1 },
    new Map(),
  )
  expect(p3.messages.map((m) => m.id)).toEqual(['failed-r-before-all', 'm-1'])
  expect(p3.prevCursor).toBeUndefined()
})

test('createLocalHistoryController loads tail page, deduplicates loadOlder, and clears cursors on invalidation', async () => {
  const calls: Array<{
    sessionId: string
    recent?: boolean
    before?: string
    limit?: number
  }> = []
  const replaced: Array<{ id: string; count: number; hasEarlier?: boolean }> =
    []
  const prepended: Array<{ id: string; ids: string[]; hasEarlier: boolean }> =
    []
  let olderGate = Promise.withResolvers<void>()
  let holdOlder = false

  const ctrl = createLocalHistoryController({
    hasMessages: () => false,
    onMerge: () => {},
    onReplace: (id, incoming, _live, hasEarlier) => {
      replaced.push({ id, count: incoming.length, hasEarlier })
    },
    onPrepend: (id, incoming, hasEarlier) => {
      prepended.push({ id, ids: incoming.map((m) => m.id), hasEarlier })
    },
    report: () => {},
    fetchMessages: async (input) => {
      calls.push({
        sessionId: input.sessionId,
        recent: input.recent,
        before: input.before,
        limit: input.limit,
      })
      if (input.recent) {
        return { messages: [makeMsg('m-2', ts(2))], prevCursor: '2' }
      }
      if (holdOlder) await olderGate.promise
      return { messages: [makeMsg('m-1', ts(1))], prevCursor: undefined }
    },
  })

  await ctrl.load('quick', 's-1')
  expect(calls).toEqual([{ sessionId: 's-1', recent: true, limit: 60 }])
  expect(replaced).toEqual([{ id: 's-1', count: 1, hasEarlier: true }])

  holdOlder = true
  const pA = ctrl.loadOlder('quick', 's-1')
  const pB = ctrl.loadOlder('quick', 's-1')
  expect(ctrl.hasInFlight('s-1')).toBe(true)
  expect(calls).toHaveLength(2)
  olderGate.resolve()
  await Promise.all([pA, pB])
  expect(ctrl.hasInFlight('s-1')).toBe(false)
  expect(prepended).toEqual([{ id: 's-1', ids: ['m-1'], hasEarlier: false }])

  // Exhausted cursor returns false without fetching.
  expect(await ctrl.loadOlder('quick', 's-1')).toBe(false)
  expect(calls).toHaveLength(2)

  // clearSession discards an in-flight older load and clears prevCursor.
  ctrl.clearSession('s-1')
  holdOlder = false
  await ctrl.load('quick', 's-1')
  holdOlder = true
  olderGate = Promise.withResolvers<void>()
  const stale = ctrl.loadOlder('quick', 's-1')
  ctrl.clearSession('s-1')
  olderGate.resolve()
  expect(await stale).toBe(false)
  expect(prepended).toHaveLength(1)
  expect(await ctrl.loadOlder('quick', 's-1')).toBe(false)
})

test('createLocalHistoryController supersedes in-flight loadOlder when load runs after deleteComplete', async () => {
  const beforeCursors: string[] = []
  const replaced: Array<{ ids: string[]; hasEarlier?: boolean }> = []
  const prepended: Array<{ ids: string[]; hasEarlier: boolean }> = []
  const reported: string[] = []
  const staleOlderGate = Promise.withResolvers<void>()
  let tailCount = 0

  const ctrl = createLocalHistoryController({
    hasMessages: () => false,
    onMerge: () => {},
    onReplace: (_id, incoming, _live, hasEarlier) => {
      replaced.push({ ids: incoming.map((m) => m.id), hasEarlier })
    },
    onPrepend: (_id, incoming, hasEarlier) => {
      prepended.push({ ids: incoming.map((m) => m.id), hasEarlier })
    },
    report: (_place, message) => {
      reported.push(message)
    },
    fetchMessages: async (input) => {
      if (input.recent) {
        tailCount += 1
        return tailCount === 1
          ? { messages: [makeMsg('m-141', ts(141))], prevCursor: '141' }
          : { messages: [makeMsg('m-142', ts(142))], prevCursor: '142' }
      }
      beforeCursors.push(input.before ?? '')
      if (input.before === '141') {
        await staleOlderGate.promise
        return { messages: [makeMsg('m-81', ts(81))], prevCursor: '81' }
      }
      return { messages: [makeMsg('m-141', ts(141))], prevCursor: '100' }
    },
  })

  await ctrl.load('quick', 's-1')
  const staleOlder = ctrl.loadOlder('quick', 's-1')
  expect(beforeCursors).toEqual(['141'])

  ctrl.deleteComplete('s-1')
  await ctrl.load('quick', 's-1')
  expect(replaced).toEqual([
    { ids: ['m-141'], hasEarlier: true },
    { ids: ['m-142'], hasEarlier: true },
  ])

  staleOlderGate.resolve()
  expect(await staleOlder).toBe(false)
  expect(prepended).toEqual([])
  expect(reported).toEqual([])

  expect(await ctrl.loadOlder('quick', 's-1')).toBe(true)
  expect(beforeCursors).toEqual(['141', '142'])
  expect(prepended).toEqual([{ ids: ['m-141'], hasEarlier: true }])
})

test('message cache caps 12 non-protected sessions, respects all protection pins, and keeps other state intact', () => {
  expect(MESSAGE_CACHE_LIMIT).toBe(12)
  const evicted: string[] = []
  const visible = new Set<string>(['s-19'])
  const inFlight = new Set<string>(['s-2'])
  let state: Snapshot = {
    ...initialSnapshot,
    sessions: Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [
        `s-${i}`,
        { sessionId: `s-${i}`, channel: 'local' } as Session,
      ]),
    ),
    failures: { 's-0': { message: 'keep failure' } },
    finishedRuns: { 's-0': ['run-old'] },
    streams: {
      's-1': {
        channel: 'local',
        runId: 'r-live',
        text: 'hi',
        thinking: '',
        thinkingActive: false,
        tools: [],
      },
    },
  }
  const cache = createSnapshotMessageCache({
    getSnapshot: () => state,
    rawPublish: (change) => {
      state = { ...state, ...change }
    },
    isVisible: (sid) => visible.has(sid),
    hasInFlight: (sid) => inFlight.has(sid),
    onEvict: (sid) => evicted.push(sid),
  })

  for (let i = 0; i < 20; i++) {
    const sid = `s-${i}`
    const msg =
      i === 3
        ? { ...makeMsg('pending:c1', ts(i), sid), clientMessageId: 'c1' }
        : makeMsg(`m-${i}`, ts(i), sid)
    cache.replace(sid, [msg], undefined, true)
  }

  // Protected: s-1 (stream), s-2 (in-flight), s-3 (pending:*), s-19 (visible) -> 4 protected.
  // Non-protected cached: 12 most recent (s-7..s-18). Evicted: s-0, s-4, s-5, s-6.
  expect(evicted).toEqual(['s-0', 's-4', 's-5', 's-6'])
  expect(state.messages['s-0']).toBeUndefined()
  expect(state.earlier['s-0']).toBeUndefined()
  expect(state.messages['s-1']).toBeDefined()
  expect(state.messages['s-2']).toBeDefined()
  expect(state.messages['s-3']).toBeDefined()
  expect(state.messages['s-19']).toBeDefined()
  const nonProtected = Object.keys(state.messages).filter(
    (sid) => !['s-1', 's-2', 's-3', 's-19'].includes(sid),
  )
  expect(nonProtected).toHaveLength(12)
  expect(state.sessions['s-0']).toBeDefined()
  expect(state.failures['s-0']).toEqual({ message: 'keep failure' })
  expect(state.finishedRuns['s-0']).toEqual(['run-old'])
  expect(state.streams['s-1']).toBeDefined()

  // Ending s-1's stream makes s-1 evictable; since s-1 is oldest, it is pruned on stream shrink.
  cache.publish({ streams: {} })
  expect(state.messages['s-1']).toBeUndefined()
  expect(evicted).toContain('s-1')

  // Touching refreshes recency.
  const low = createMessageCache(2)
  low.touch('a')
  low.touch('b')
  low.touch('a')
  low.touch('c')
  const res = low.prune(
    { a: [], b: [], c: [] },
    {},
    () => false,
    () => {},
  )
  expect(res.evicted).toEqual(['b'])

  // prependLocalMessages keeps older before newer on identical timestamps and retires pending matches.
  const sameTs = '2026-12-16T00:00:00.000Z'
  const merged = prependLocalMessages(
    [
      { ...makeMsg('pending:k', sameTs), clientMessageId: 'k' },
      makeMsg('newer', sameTs),
    ],
    [{ ...makeMsg('older', sameTs), clientMessageId: 'k' }],
  )
  expect(merged.map((m) => m.id)).toEqual(['older', 'newer'])
})

test('clipToolInput preserves metadata, edit hunks, todos, surrogate pairs, immutability, and applies on all 5 IPC sites + SQLite stays full', async () => {
  const bigWrite = { content: 'x'.repeat(200_000), path: 'src/big.ts' }
  const clippedWrite = clipToolInput(bigWrite) as {
    path: string
    content: string
  }
  expect(bigWrite.content).toHaveLength(200_000)
  expect(clippedWrite.path).toBe('src/big.ts')
  expect(clippedWrite.content.endsWith('\n…(truncated)')).toBe(true)
  expect(clippedWrite.content.length).toBeLessThanOrEqual(12_020)
  expect(JSON.stringify(clippedWrite).length).toBeLessThanOrEqual(24_000)
  expect(extractRawToolArg('write', clippedWrite)).toBe('src/big.ts')

  const bigEdit = {
    old_string: 'a'.repeat(100_000),
    new_string: 'b'.repeat(100_000),
    file_path: 'src/edit.ts',
  }
  const clippedEdit = clipToolInput(bigEdit) as Record<string, string>
  expect(clippedEdit.file_path).toBe('src/edit.ts')
  expect(clippedEdit.old_string?.startsWith('aaa')).toBe(true)
  expect(clippedEdit.new_string?.startsWith('bbb')).toBe(true)
  expect(JSON.stringify(clippedEdit).length).toBeLessThanOrEqual(24_000)

  const emoji = `a${'😀'.repeat(10_000)}`
  const clippedEmoji = clipToolInput({ text: emoji }) as { text: string }
  expect(hasLoneSurrogate(clippedEmoji.text)).toBe(false)

  const escaped = clipToolInput({ text: '\n'.repeat(30_000) })
  expect(JSON.stringify(escaped).length).toBeLessThanOrEqual(24_000)

  const cyclic: Record<string, unknown> = { path: 'x.ts' }
  cyclic.self = cyclic
  expect((clipToolInput(cyclic) as { self: string }).self).toBe('[circular]')

  const todoInput = {
    items: [
      { text: 'Check paging', status: 'done' },
      { text: 'Check cache', status: 'in_progress' },
    ],
  }
  expect(parseTodoItems(clipToolInput(todoInput))).toEqual([
    { text: 'Check paging', status: 'done' },
    { text: 'Check cache', status: 'in_progress' },
  ])

  let deepObj: Record<string, unknown> = { leaf: 'ok' }
  let deepArr: unknown = ['ok']
  for (let i = 0; i < 100; i++) {
    deepObj = { next: deepObj }
    deepArr = [deepArr]
  }
  const clippedDeepObj = clipToolInput(deepObj) as Record<string, unknown>
  const clippedDeepArr = clipToolInput(deepArr) as unknown[]
  expect(JSON.stringify(clippedDeepObj).length).toBeLessThanOrEqual(24_000)
  expect(JSON.stringify(clippedDeepArr).length).toBeLessThanOrEqual(24_000)
  let objCursor: unknown = clippedDeepObj
  let arrCursor: unknown = clippedDeepArr
  for (let i = 0; i < 64; i++) {
    objCursor = (objCursor as { next: unknown }).next
    arrCursor = (arrCursor as unknown[])[0]
  }
  expect(objCursor).toBe('[max depth]')
  expect(arrCursor).toBe('[max depth]')

  const protoInput = JSON.parse(
    `{"__proto__":{"polluted":true},"big":"${'x'.repeat(30_000)}"}`,
  ) as Record<string, unknown>
  const clippedProto = clipToolInput(protoInput) as Record<string, unknown>
  expect(Object.getPrototypeOf(clippedProto)).toBe(Object.prototype)
  expect(Object.hasOwn(clippedProto, '__proto__')).toBe(true)
  expect(
    Object.getOwnPropertyDescriptor(clippedProto, '__proto__')?.value,
  ).toEqual({
    polluted: true,
  })
  expect(({} as { polluted?: boolean }).polluted).toBeUndefined()
  const protoJson = JSON.stringify(clippedProto)
  expect(protoJson.length).toBeLessThanOrEqual(24_000)
  expect(protoJson).toContain('"__proto__":{"polluted":true}')

  const longTodoInput = {
    items: [
      { text: `First ${'a'.repeat(15_000)}`, status: 'done' },
      { text: `Second ${'b'.repeat(15_000)}`, status: 'in_progress' },
      { text: `Third ${'c'.repeat(15_000)}`, status: 'pending' },
    ],
  }
  const clippedLongTodo = clipToolInput(longTodoInput)
  expect(JSON.stringify(clippedLongTodo).length).toBeLessThanOrEqual(24_000)
  const parsedLongTodo = parseTodoItems(clippedLongTodo)
  expect(parsedLongTodo?.map((item) => item.status)).toEqual([
    'done',
    'in_progress',
    'pending',
  ])
  expect(parsedLongTodo?.every((item) => item.text.length > 0)).toBe(true)

  const manyTodoInput = {
    items: Array.from({ length: 800 }, (_, i) => ({
      text: `Task item number ${i}`,
      status: i % 2 === 0 ? 'done' : 'pending',
    })),
  }
  const clippedManyTodo = clipToolInput(manyTodoInput)
  expect(JSON.stringify(clippedManyTodo).length).toBeLessThanOrEqual(24_000)
  const parsedManyTodo = parseTodoItems(clippedManyTodo)
  expect(parsedManyTodo === null || Array.isArray(parsedManyTodo)).toBe(true)

  const huge = { path: 'src/huge.ts', content: 'z'.repeat(200_000) }

  // Site 1: extractToolCalls
  const [c1] = extractToolCalls([
    { type: 'tool_call', toolCallId: 't1', toolName: 'write', input: huge },
  ])
  expect(JSON.stringify(c1?.input).length).toBeLessThanOrEqual(24_000)

  // Site 2: mapStreamDeltaEvent (toolcall_end)
  const e2 = mapStreamDeltaEvent(
    {
      type: 'toolcall_end',
      sessionId: 's',
      runId: 'r',
      seq: 1,
      contentIndex: 0,
      toolCall: { toolCallId: 't2', toolName: 'write', input: huge },
    },
    'local',
  )
  expect(
    JSON.stringify(
      e2?.type === 'stream' && e2.value.type === 'toolcall_end'
        ? e2.value.input
        : undefined,
    ).length,
  ).toBeLessThanOrEqual(24_000)

  // Site 3: mapStreamRuntimeEvent (tool_started)
  const e3 = mapStreamRuntimeEvent({
    type: 'tool_started',
    seq: 1,
    sessionId: 's',
    runId: 'r',
    toolCallId: 't3',
    toolName: 'write',
    input: huge,
    timestamp: BASE_TIME,
  } as RuntimeEvent)
  expect(
    JSON.stringify(e3?.type === 'tool_started' ? e3.input : undefined).length,
  ).toBeLessThanOrEqual(24_000)

  // Site 4: nativeTools (toDesktopMessage)
  const m4 = toDesktopMessage({
    id: 'm4',
    sessionId: 's',
    runId: 'r',
    kind: 'message',
    role: 'assistant',
    text: '',
    content: '',
    details: {
      nativePart: { final: true },
      tools: [{ id: 't4', name: 'write', status: 'completed', input: huge }],
    },
    createdAt: BASE_TIME,
  })
  expect(JSON.stringify(m4?.tools?.[0]?.input).length).toBeLessThanOrEqual(
    24_000,
  )

  // Site 5: createSessionStreamDispatcher.hydrateFromLiveState clipped tool input
  const emitted: Event[] = []
  const dispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish: (ev) => emitted.push(ev),
  })
  await dispatcher.hydrateFromLiveState('s', {
    durableThroughSeq: 1,
    revision: 1,
    liveTurn: {
      sessionId: 's',
      runId: 'r',
      revision: 1,
      durableThroughSeq: 1,
      status: 'streaming',
      text: '',
      thinking: '',
      thinkingActive: false,
      blocks: [{ type: 'tool', id: 't5', index: 0 }],
      tools: [{ id: 't5', name: 'write', input: huge, status: 'pending' }],
    },
  })
  dispatcher.dispose()
  const started = emitted.find(
    (ev) => ev.type === 'stream' && ev.value.type === 'live_turn_snapshot',
  )
  expect(started).toBeDefined()
  expect(
    JSON.stringify(
      started?.type === 'stream' && started.value.type === 'live_turn_snapshot'
        ? started.value.liveTurn?.tools[0]?.input
        : undefined,
    ).length,
  ).toBeLessThanOrEqual(24_000)

  // SQLite retains full 200 KB tool.input while fetchDesktopMessages clips IPC projection.
  const dir = mkdtempSync(join(tmpdir(), 'vela-clip-input-'))
  const rt = createRuntime({
    agentDir: dir,
    mcp: false,
    defaultModel: createFauxModel(),
  })
  let db: DatabaseSync | undefined
  try {
    await rt.ready()
    const sess = await rt.sessions.create({ name: 'clip-test' })
    db = new DatabaseSync(join(dir, 'vela.db'))
    db.prepare(
      "INSERT INTO vela_messages(id,session_id,parent_id,run_id,seq,kind,role,content_json,created_at) VALUES('m-big',?,NULL,'r-1',1,'message','assistant',?,?)",
    ).run(
      sess.id,
      JSON.stringify({
        role: 'assistant',
        content: [
          {
            type: 'tool_call',
            toolCallId: 'tc-big',
            toolName: 'write',
            input: huge,
          },
        ],
      }),
      BASE_TIME,
    )
    db.prepare('UPDATE sessions SET leaf_message_id = ? WHERE id = ?').run(
      'm-big',
      sess.id,
    )
    const rawPage = await rt.sessions.messages({ sessionId: sess.id })
    const rawContent = rawPage.messages[0]?.content as Array<{
      input: { content: string }
    }>
    expect(rawContent[0]?.input.content).toHaveLength(200_000)

    const projected = await fetchDesktopMessages(
      rt,
      { sessionId: sess.id, recent: true, limit: 60 },
      new Map(),
    )
    const projInput = projected.messages[0]?.tools?.[0]?.input as {
      path: string
      content: string
    }
    expect(projInput.path).toBe('src/huge.ts')
    expect(projInput.content.length).toBeLessThanOrEqual(12_020)
    expect(JSON.stringify(projInput).length).toBeLessThanOrEqual(24_000)
  } finally {
    db?.close()
    await rt.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readImage thumbnail LRU cache reuses authorized hits, respects revocation/branch/runtime isolation, >32 MP guard, and 32-entry/16 MiB caps', async () => {
  const fixture = join(import.meta.dir, 'fixtures/thumbnail-cache.ts')
  const result = await $`${process.execPath} ${fixture}`.json()
  expect(result).toEqual({
    hitEqual: true,
    readsAfterHit: 1,
    resizesAfterHit: 1,
    revoked: undefined,
    offBranch: undefined,
    fullMatchesOriginal: true,
    midNav: undefined,
    readsBeforeRetry: 1,
    afterNavRetry: true,
    readsAfterRetry: 2,
    smallEqual: true,
    smallReads: 1,
    smallResized: 0,
    bombReads: 2,
    bombResized: 0,
    outEqual: true,
    outReads: 1,
    outRevoked: undefined,
    secondEqual: true,
    secondReads: 1,
    lruB0Reads: 1,
    lruB1Reads: 2,
    byteB0Reads: 2,
    byteB2Reads: 1,
  })
})

test('shallowEqual compares flat objects and primitives using Object.is', () => {
  const shared = { nested: 1 }
  expect(shallowEqual(shared, shared)).toBe(true)
  expect(shallowEqual({ a: 1, b: shared }, { a: 1, b: shared })).toBe(true)
  expect(shallowEqual({ a: Number.NaN }, { a: Number.NaN })).toBe(true)
  expect(shallowEqual({ a: 1 }, { a: 2 })).toBe(false)
  expect(shallowEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false)
  expect(shallowEqual(null, {})).toBe(false)
  expect(shallowEqual(undefined, undefined)).toBe(true)
})
