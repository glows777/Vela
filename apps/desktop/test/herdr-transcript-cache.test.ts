import { afterEach, describe, expect, test } from 'bun:test'
import {
  clearHerdrRendererCaches,
  herdrTerminalCacheIdentity,
  readCachedHerdrModel,
  readCachedHerdrTranscript,
  reconcileTranscriptState,
  writeCachedHerdrModel,
  writeCachedHerdrTranscript,
} from '../src/renderer/herdr/herdr-transcript-cache.ts'
import type { DisplayMessage } from '../src/renderer/session/native-replies.ts'
import type { Message } from '../src/shared/bridge.ts'
import type {
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import type { HerdrModelState } from '../src/shared/herdr-model.ts'
import {
  messagesStructurallyEqual,
  reconcileMessagesById,
} from '../src/shared/message-equal.ts'

afterEach(() => {
  clearHerdrRendererCaches()
})

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    machine: null,
    engine: 'claude-code',
    name: null,
    title: 'Test',
    labels: {},
    argv: ['claude'],
    cwd: '/tmp/repo',
    state: 'live',
    created_ms: 1000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 100,
    rows: 30,
    keep: false,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 2,
    reported: false,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 2000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: 'ident-a',
    ...overrides,
  }
}

function makeMessage(
  id: string,
  text: string,
  extra?: Partial<Message>,
): Message {
  return {
    id,
    sessionId: 't1',
    role: 'assistant',
    text,
    createdAt: '2026-12-18T00:00:00Z',
    ...extra,
  }
}

function makeTranscriptState(
  terminal: string,
  messages: Message[],
  kind: 'file' | 'vela-rpc' | 'pending' | 'unbound' = 'file',
): HerdrTranscriptState<Message> {
  const binding =
    kind === 'file'
      ? {
          kind: 'file' as const,
          engine: 'claude' as const,
          sessionId: `s-${terminal}`,
          source: 'label' as const,
        }
      : kind === 'vela-rpc'
        ? {
            kind: 'vela-rpc' as const,
            engine: 'vela' as const,
            sessionId: `s-${terminal}`,
            source: 'label' as const,
          }
        : kind === 'pending'
          ? {
              kind: 'pending' as const,
              engine: 'claude',
              reason: 'awaiting_transcript' as const,
            }
          : {
              kind: 'unbound' as const,
              engine: 'claude',
              reason: 'not_found',
            }
  return {
    terminal,
    binding,
    messages,
    hasEarlier: false,
    totalLines: messages.length,
  }
}

function makeModelState(terminal: string, model: string): HerdrModelState {
  return {
    terminal,
    via: 'claude',
    binding: `bind-${terminal}`,
    capabilities: { model: 'live', effort: 'live', mode: 'live' },
    current: { model, effort: 'high', mode: 'default' },
    models: [{ id: model, label: model }],
    efforts: ['low', 'medium', 'high'],
    modes: [{ id: 'default', label: 'Default' }],
    persistsDefault: false,
  }
}

describe('herdr-transcript-cache', () => {
  test('herdrTerminalCacheIdentity changes when terminal identity or created_ms changes', () => {
    const a = herdrTerminalCacheIdentity(
      makeTerminal({ identity: 'id-1', created_ms: 100 }),
    )
    const b = herdrTerminalCacheIdentity(
      makeTerminal({ identity: 'id-2', created_ms: 100 }),
    )
    const c = herdrTerminalCacheIdentity(
      makeTerminal({ identity: 'id-1', created_ms: 200 }),
    )
    expect(a).not.toBe(b)
    expect(a).not.toBe(c)
  })

  test('transcript cache stores file/vela-rpc states, ignores pending, clears unbound, and invalidates on identity change', () => {
    const id1 = herdrTerminalCacheIdentity(makeTerminal({ identity: 'i1' }))
    const id2 = herdrTerminalCacheIdentity(makeTerminal({ identity: 'i2' }))
    const fileState = makeTranscriptState(
      't1',
      [makeMessage('m1', 'hello')],
      'file',
    )
    const rpcState = makeTranscriptState(
      't2',
      [makeMessage('m2', 'vela')],
      'vela-rpc',
    )
    const pendingState = makeTranscriptState('t3', [], 'pending')

    writeCachedHerdrTranscript('t1', id1, fileState)
    writeCachedHerdrTranscript('t2', id1, rpcState)
    writeCachedHerdrTranscript('t3', id1, pendingState)

    expect(readCachedHerdrTranscript('t1', id1)).toBe(fileState)
    expect(readCachedHerdrTranscript('t2', id1)).toBe(rpcState)
    expect(readCachedHerdrTranscript('t3', id1)).toBeNull()

    // Identity mismatch evicts stale entry for reused terminal address.
    expect(readCachedHerdrTranscript('t1', id2)).toBeNull()
    expect(readCachedHerdrTranscript('t1', id1)).toBeNull()

    // Unbound deletes previously cached entry.
    writeCachedHerdrTranscript(
      't2',
      id1,
      makeTranscriptState('t2', [], 'unbound'),
    )
    expect(readCachedHerdrTranscript('t2', id1)).toBeNull()
  })

  test('transcript and model caches enforce bounded 32-entry LRU eviction', () => {
    for (let i = 0; i < 32; i++) {
      writeCachedHerdrTranscript(
        `t-${i}`,
        'id',
        makeTranscriptState(`t-${i}`, [makeMessage(`m-${i}`, `msg ${i}`)]),
      )
      writeCachedHerdrModel(
        `scope-${i}`,
        'id',
        makeModelState(`t-${i}`, `m-${i}`),
      )
    }
    // Touch entry 0 so entry 1 becomes least-recently-used.
    expect(readCachedHerdrTranscript('t-0', 'id')).not.toBeNull()
    expect(readCachedHerdrModel('scope-0', 'id')).not.toBeNull()

    writeCachedHerdrTranscript(
      't-32',
      'id',
      makeTranscriptState('t-32', [makeMessage('m-32', 'msg 32')]),
    )
    writeCachedHerdrModel('scope-32', 'id', makeModelState('t-32', 'm-32'))

    expect(readCachedHerdrTranscript('t-0', 'id')).not.toBeNull()
    expect(readCachedHerdrTranscript('t-1', 'id')).toBeNull()
    expect(readCachedHerdrTranscript('t-32', 'id')).not.toBeNull()

    expect(readCachedHerdrModel('scope-0', 'id')).not.toBeNull()
    expect(readCachedHerdrModel('scope-1', 'id')).toBeNull()
    expect(readCachedHerdrModel('scope-32', 'id')).not.toBeNull()
  })

  test('reconcileTranscriptState preserves object identity on unchanged historical messages while streaming tail updates', () => {
    const prev = makeTranscriptState('t1', [
      makeMessage('u1', 'Question', { role: 'user' }),
      makeMessage('a1', 'Historical answer', {
        thinking: 'step 1',
        tools: [
          { id: 'tc1', name: 'Read', status: 'done', input: { path: 'a.ts' } },
        ],
      }),
      makeMessage('a2', 'Streaming partial'),
    ])
    const incoming = makeTranscriptState('t1', [
      makeMessage('u1', 'Question', { role: 'user' }),
      makeMessage('a1', 'Historical answer', {
        thinking: 'step 1',
        tools: [
          { id: 'tc1', name: 'Read', status: 'done', input: { path: 'a.ts' } },
        ],
      }),
      makeMessage('a2', 'Streaming partial + more tokens'),
    ])

    const reconciled = reconcileTranscriptState(prev, incoming)
    expect(reconciled.messages[0]).toBe(prev.messages[0])
    expect(reconciled.messages[1]).toBe(prev.messages[1])
    expect(reconciled.messages[2]).toBe(incoming.messages[2])
    expect(reconciled.messages[2]?.text).toBe('Streaming partial + more tokens')

    // Identical follow-up snapshot preserves the entire messages array reference.
    const repeat = reconcileTranscriptState(
      reconciled,
      makeTranscriptState('t1', [
        makeMessage('u1', 'Question', { role: 'user' }),
        makeMessage('a1', 'Historical answer', {
          thinking: 'step 1',
          tools: [
            {
              id: 'tc1',
              name: 'Read',
              status: 'done',
              input: { path: 'a.ts' },
            },
          ],
        }),
        makeMessage('a2', 'Streaming partial + more tokens'),
      ]),
    )
    expect(repeat.messages).toBe(reconciled.messages)
  })

  test('reconcileMessagesById preserves identity of unchanged merged multi-step assistant turns', () => {
    const prev: DisplayMessage[] = [
      {
        ...makeMessage('a1', 'Done'),
        mergedMessageIds: ['a1', 'a2'],
        tools: [{ id: 'tc1', name: 'Bash', status: 'done' }],
      },
      makeMessage('a3', 'Tail v1'),
    ]
    const next: DisplayMessage[] = [
      {
        ...makeMessage('a1', 'Done'),
        mergedMessageIds: ['a1', 'a2'],
        tools: [{ id: 'tc1', name: 'Bash', status: 'done' }],
      },
      makeMessage('a3', 'Tail v2'),
    ]

    expect(messagesStructurallyEqual(prev[0]!, next[0]!)).toBe(true)
    expect(messagesStructurallyEqual(prev[1]!, next[1]!)).toBe(false)

    const reconciled = reconcileMessagesById(prev, next)
    expect(reconciled[0]).toBe(prev[0])
    expect(reconciled[1]).toBe(next[1])

    const unchanged = reconcileMessagesById(
      reconciled,
      structuredClone(reconciled),
    )
    expect(unchanged).toBe(reconciled)
  })
})
