import { describe, expect, test } from 'bun:test'
import {
  HerdrLivePreviewPoller,
  type HerdrLivePreviewUpdate,
  type LivePreviewTerminalContext,
} from '../src/main/herdr/live-preview-poller.ts'

const RULE = '─'.repeat(80)
const claudeLive = (body: string) =>
  [
    `● ${body}`,
    '',
    '✢ Thinking… (2s)',
    '',
    RULE,
    '❯',
    RULE,
    '  ⏵⏵ auto mode on · esc to interrupt',
  ].join('\n')

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function makeContext(
  overrides: Partial<LivePreviewTerminalContext> = {},
): LivePreviewTerminalContext {
  return {
    address: 't1',
    engine: 'claude',
    machine: null,
    state: 'live',
    statusState: 'working',
    turn: 1,
    watched: true,
    bound: true,
    awaitingReply: true,
    totalLines: 4,
    lastMessageId: 'u1',
    lastUserPrompt: 'hello',
    lastAssistantText: null,
    ...overrides,
  }
}

describe('HerdrLivePreviewPoller', () => {
  test('polls only watched working supported terminals and emits incremental previews', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    let screenText = claudeLive('First chunk')
    let reads = 0
    const ctx = makeContext()

    const poller = new HerdrLivePreviewPoller({
      pollIntervalMs: 15,
      localSettlingTtlMs: 60,
      readScreen: async () => {
        reads++
        return { text: screenText, complete: true }
      },
      getContext: (addr) => (addr === 't1' ? ctx : null),
      onPreview: (u) => updates.push(u),
    })

    try {
      poller.sync('t1')
      await wait(45)
      expect(reads).toBeGreaterThanOrEqual(1)
      expect(updates.at(-1)?.text).toBe('First chunk')
      expect(updates.at(-1)?.phase).toBe('streaming')

      screenText = claudeLive('First chunk and more')
      await wait(35)
      expect(updates.at(-1)?.text).toBe('First chunk and more')
      expect(poller.getPreview('t1')?.text).toBe('First chunk and more')
    } finally {
      poller.dispose()
      expect(poller.activeCount).toBe(0)
    }
  })

  test('never polls idle, unwatched, paused, unbound, or unsupported engines (agy/pi/vela)', async () => {
    let reads = 0
    const cases: LivePreviewTerminalContext[] = [
      makeContext({ address: 'idle', statusState: 'idle' }),
      makeContext({ address: 'unwatched', watched: false }),
      makeContext({ address: 'unbound', bound: false }),
      makeContext({ address: 'not-awaiting', awaitingReply: false }),
      makeContext({ address: 'agy', engine: 'agy' }),
      makeContext({ address: 'pi', engine: 'pi' }),
      makeContext({ address: 'vela', engine: 'vela' }),
      makeContext({ address: 'finished', state: 'finished' }),
    ]
    const map = new Map(cases.map((c) => [c.address, c]))
    const poller = new HerdrLivePreviewPoller({
      pollIntervalMs: 10,
      readScreen: async () => {
        reads++
        return { text: claudeLive('ignored'), complete: true }
      },
      getContext: (addr) => map.get(addr) ?? null,
      onPreview: () => {},
    })

    try {
      for (const c of cases) poller.sync(c.address)
      await wait(40)
      expect(reads).toBe(0)
      expect(poller.activeCount).toBe(0)
    } finally {
      poller.dispose()
    }
  })

  test('enforces strict single-flight dedup on slow SSH readScreen and drops stale responses', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    let inFlight = 0
    let maxInFlight = 0
    let calls = 0
    let releaseRead:
      | ((val: { text: string; complete: boolean }) => void)
      | null = null
    const ctx = makeContext({ address: 'ssh/t1', machine: 'ssh' })

    const poller = new HerdrLivePreviewPoller({
      pollIntervalMs: 10,
      remoteSettlingTtlMs: 80,
      readScreen: () => {
        calls++
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        return new Promise((resolve) => {
          releaseRead = (val) => {
            inFlight--
            resolve(val)
          }
        })
      },
      getContext: (addr) => (addr === 'ssh/t1' ? ctx : null),
      onPreview: (u) => updates.push(u),
    })

    try {
      poller.sync('ssh/t1')
      await wait(25)
      expect(calls).toBe(1)
      // Repeated syncs while slow SSH RPC is still in flight must NOT spawn a 2nd RPC.
      poller.sync('ssh/t1')
      poller.sync('ssh/t1')
      await wait(30)
      expect(calls).toBe(1)
      expect(maxInFlight).toBe(1)

      // Unwatch while in flight -> stale response arriving later is dropped cleanly.
      poller.unwatch('ssh/t1')
      expect(poller.activeCount).toBe(0)
      releaseRead!({ text: claudeLive('stale reply'), complete: true })
      await wait(20)
      expect(updates).toHaveLength(0)
      expect(calls).toBe(1)
    } finally {
      poller.dispose()
    }
  })

  test('holds settling preview on working -> idle, nudges JSONL refresh, and clears on commit or TTL', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    let refreshNudges = 0
    const ctx = makeContext()

    const poller = new HerdrLivePreviewPoller({
      pollIntervalMs: 12,
      localSettlingTtlMs: 80,
      readScreen: async () => ({
        text: claudeLive('Almost done streaming'),
        complete: true,
      }),
      getContext: () => ctx,
      onPreview: (u) => updates.push(u),
      onSettlingRefresh: () => {
        refreshNudges++
      },
    })

    try {
      poller.sync('t1')
      await wait(30)
      expect(updates.at(-1)?.text).toBe('Almost done streaming')
      expect(updates.at(-1)?.phase).toBe('streaming')

      // Transition working -> idle enters settling hold (no blank flash!) & nudges JSONL read.
      ctx.statusState = 'idle'
      poller.sync('t1')
      expect(refreshNudges).toBe(1)
      expect(updates.at(-1)?.text).toBe('Almost done streaming')
      expect(updates.at(-1)?.phase).toBe('settling')

      // Immediate clear the exact instant JSONL commits matching text.
      ctx.awaitingReply = false
      ctx.totalLines = 5
      ctx.lastMessageId = 'a1'
      ctx.lastAssistantText = 'Almost done streaming, final sentence.'
      poller.notifyTranscriptCommitted('t1', {
        totalLines: 5,
        lastMessageId: 'a1',
        awaitingReply: false,
        lastAssistantText: ctx.lastAssistantText,
      })
      expect(updates.at(-1)?.text).toBeNull()
      expect(poller.activeCount).toBe(0)

      // Now verify TTL expiry clears an interrupted/empty turn with no JSONL commit.
      ctx.turn = 2
      ctx.statusState = 'working'
      ctx.awaitingReply = true
      ctx.lastAssistantText = null
      poller.sync('t1')
      await wait(30)
      expect(updates.at(-1)?.text).toBe('Almost done streaming')

      ctx.statusState = 'idle'
      poller.sync('t1')
      expect(updates.at(-1)?.phase).toBe('settling')
      await wait(110)
      expect(updates.at(-1)?.text).toBeNull()
      expect(poller.activeCount).toBe(0)
    } finally {
      poller.dispose()
    }
  })

  test('stops immediately on setPaused(true), terminal exit, and clears after consecutive null frames', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    let screen = claudeLive('Streaming text')
    let reads = 0
    const ctx = makeContext()

    const poller = new HerdrLivePreviewPoller({
      pollIntervalMs: 12,
      localSettlingTtlMs: 200,
      readScreen: async () => {
        reads++
        return { text: screen, complete: true }
      },
      getContext: () => ctx,
      onPreview: (u) => updates.push(u),
    })

    try {
      poller.sync('t1')
      await wait(30)
      expect(updates.at(-1)?.text).toBe('Streaming text')

      // Pause clears immediately and halts polling.
      poller.setPaused(true)
      expect(updates.at(-1)?.text).toBeNull()
      expect(poller.activeCount).toBe(0)
      const readsAtPause = reads
      await wait(35)
      expect(reads).toBe(readsAtPause)

      // Resume -> poll again -> 2 consecutive null frames (tool started) clear stale preview.
      poller.setPaused(false)
      poller.sync('t1')
      await wait(30)
      expect(updates.at(-1)?.text).toBe('Streaming text')
      screen = claudeLive('Bash(ls)') // rejected tool call -> null extraction
      await wait(45)
      expect(updates.at(-1)?.text).toBeNull()

      // Terminal exit clears immediately with zero lingering timers.
      screen = claudeLive('Post-tool answer')
      await wait(30)
      expect(updates.at(-1)?.text).toBe('Post-tool answer')
      ctx.state = 'finished'
      poller.sync('t1')
      expect(updates.at(-1)?.text).toBeNull()
      expect(poller.activeCount).toBe(0)
    } finally {
      poller.dispose()
    }
  })

  test('suppresses preview immediately if JSONL already committed matching text while working', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    const ctx = makeContext({
      lastAssistantText: 'Already committed prose right here.',
    })
    const poller = new HerdrLivePreviewPoller({
      pollIntervalMs: 10,
      readScreen: async () => ({
        text: claudeLive('Already committed prose'),
        complete: true,
      }),
      getContext: () => ctx,
      onPreview: (u) => updates.push(u),
    })

    try {
      poller.sync('t1')
      await wait(35)
      expect(updates).toHaveLength(0)
      expect(poller.activeCount).toBe(0)
    } finally {
      poller.dispose()
    }
  })

  test('backs off on transient readScreen errors and recovers cleanly', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    let attempt = 0
    const ctx = makeContext()
    const poller = new HerdrLivePreviewPoller({
      pollIntervalMs: 10,
      maxBackoffMs: 40,
      readScreen: async () => {
        attempt++
        if (attempt === 1) throw new Error('transient rpc timeout')
        return { text: claudeLive('Recovered reply'), complete: true }
      },
      getContext: () => ctx,
      onPreview: (u) => updates.push(u),
    })

    try {
      poller.sync('t1')
      await wait(65)
      expect(attempt).toBeGreaterThanOrEqual(2)
      expect(updates.at(-1)?.text).toBe('Recovered reply')
    } finally {
      poller.dispose()
    }
  })
})
