import { afterAll, describe, expect, test } from 'bun:test'
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HerdrClient } from '../src/main/herdr/client.ts'
import { createStyledScreenReader } from '../src/main/herdr/live-preview-pi.ts'
import {
  HerdrLivePreviewPoller,
  type HerdrLivePreviewUpdate,
  type LivePreviewTerminalContext,
} from '../src/main/herdr/live-preview-poller.ts'
import { encodeClaudeCwd } from '../src/main/herdr/parsers/normalize.ts'
import { HerdrTranscriptService } from '../src/main/herdr/transcript-service.ts'
import type {
  HerdrLivePreview,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'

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

  test('re-arms polling cleanly if turn advances or status bounces working -> blocked -> working while readScreen is in flight', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    let releaseFirst:
      | ((v: { text: string; complete: boolean }) => void)
      | null = null
    let rejectThird: ((e: Error) => void) | null = null
    let calls = 0
    const ctx = makeContext({ address: 'ssh/rearm', machine: 'ssh', turn: 1 })

    const poller = new HerdrLivePreviewPoller({
      pollIntervalMs: 12,
      blockedSettlingTtlMs: 300,
      readScreen: () => {
        calls++
        if (calls === 1) {
          return new Promise((resolve) => {
            releaseFirst = resolve
          })
        }
        if (calls === 2) {
          return Promise.resolve({
            text: claudeLive('Turn 2 fresh reply'),
            complete: true,
          })
        }
        if (calls === 3) {
          return new Promise((_resolve, reject) => {
            rejectThird = reject
          })
        }
        return Promise.resolve({
          text: claudeLive('Resumed after approval'),
          complete: true,
        })
      },
      getContext: () => ctx,
      onPreview: (u) => updates.push(u),
    })

    try {
      // Path A: turn advances while call #1 is in flight -> stale result dropped, polling re-arms for turn 2!
      poller.sync('ssh/rearm')
      await wait(25)
      expect(calls).toBe(1)
      ctx.turn = 2
      poller.sync('ssh/rearm')
      releaseFirst!({ text: claudeLive('Stale turn 1'), complete: true })
      await wait(35)
      expect(calls).toBeGreaterThanOrEqual(2)
      expect(updates.some((u) => u.text === 'Stale turn 1')).toBe(false)
      expect(updates.some((u) => u.text === 'Turn 2 fresh reply')).toBe(true)

      // Path B: working -> blocked -> working while call #3 is in flight and rejects -> polling re-arms!
      await wait(20)
      expect(calls).toBe(3)
      ctx.statusState = 'blocked'
      poller.sync('ssh/rearm')
      ctx.statusState = 'working'
      poller.sync('ssh/rearm')
      rejectThird!(new Error('ssh reset'))
      await wait(45)
      expect(calls).toBeGreaterThanOrEqual(4)
      expect(updates.at(-1)?.text).toBe('Resumed after approval')
    } finally {
      poller.dispose()
    }
  })
})

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

describe('HerdrTranscriptService + HerdrLivePreviewPoller integration', () => {
  test('streams Layer 1 preview while working, holds settling on idle, commits JSONL first, then clears preview', async () => {
    const home = mkdtempSync(join(tmpdir(), 'vela-live-preview-svc-'))
    tempDirs.push(home)
    const cwd = '/workspace/live-demo'
    const sessionId = '11111111-2222-3333-4444-555555555555'
    const dir = join(home, '.claude', 'projects', encodeClaudeCwd(cwd))
    mkdirSync(dir, { recursive: true })
    const filePath = join(dir, `${sessionId}.jsonl`)
    writeFileSync(
      filePath,
      `${JSON.stringify({
        type: 'user',
        uuid: 'u1',
        timestamp: '2026-12-18T10:00:00.000Z',
        message: { role: 'user', content: 'Describe Amberlake.' },
      })}\n`,
      'utf8',
    )

    let terminal: HerdrTerminal = {
      address: 't1',
      machine: null,
      engine: 'claude',
      name: null,
      title: 'Claude',
      labels: { 'vela.session': `claude:id:${sessionId}` },
      argv: ['claude'],
      cwd,
      state: 'live',
      created_ms: 1,
      finished_ms: null,
      pid: 100,
      parent: null,
      cols: 100,
      rows: 30,
      keep: false,
      reason: null,
      exit_code: null,
      signal: null,
      turn: 1,
      reported: true,
      status: { state: 'working', app: 'claude-code' },
      status_ms: 1,
      records: {},
      foreground: { pid: 200, name: 'claude', argv: ['claude'], cwd },
      first_message: null,
      template: null,
      identity: 'id-t1',
    }
    const listeners = new Set<(snap: HerdrSnapshot) => void>()
    const makeSnapshot = (): HerdrSnapshot => ({
      connection: 'connected',
      socketPath: '/tmp/fake.sock',
      version: '0.1.23',
      coreName: 'herdr-core',
      features: [],
      terminals: [terminal],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    })
    const emitSnapshot = () => {
      const snap = makeSnapshot()
      for (const listener of listeners) listener(snap)
    }

    let readCount = 0
    const screenText = claudeLive('Amberlake opens beside a quiet valley')
    const service = new HerdrTranscriptService({
      homeDir: home,
      livePreviewPollMs: 15,
      livePreviewSettlingTtlMs: 300,
      client: {
        getSnapshot: makeSnapshot,
        subscribe: (l) => {
          listeners.add(l)
          return () => listeners.delete(l)
        },
        fileRead: async ({ path: target, offset = 1, limit = 200 }) => {
          const raw = readFileSync(target, 'utf8')
          const rows = (raw.endsWith('\n') ? raw.slice(0, -1) : raw).split('\n')
          const end = Math.min(rows.length, offset + limit - 1)
          return {
            text: `${rows.slice(offset - 1, end).join('\n')}\n`,
            first: offset,
            last: end,
            lines: rows.length,
          }
        },
        machineExec: async () => {
          throw new Error('local read only')
        },
        readScreen: async () => {
          readCount++
          return { text: screenText, complete: true, how: 'screen', why: null }
        },
      },
    })

    const timeline: string[] = []
    const previews: HerdrLivePreview[] = []
    const transcripts: HerdrTranscriptState[] = []
    service.onUpdate((state) => {
      transcripts.push(state)
      timeline.push(`transcript:${state.messages.length}`)
    })
    service.onLivePreview((preview) => {
      previews.push(preview)
      timeline.push(
        `preview:${preview.phase}:${preview.text === null ? 'null' : 'text'}`,
      )
    })

    try {
      await service.getTranscript('t1', true)
      await wait(50)
      expect(readCount).toBeGreaterThanOrEqual(1)
      expect(previews.at(-1)?.text).toBe(
        'Amberlake opens beside a quiet valley',
      )
      expect(previews.at(-1)?.phase).toBe('streaming')
      // Live preview must use dedicated channel, NOT re-emit full transcript state.
      expect(transcripts).toHaveLength(0)

      // Append final assistant JSONL right as terminal leaves `working` -> settling refresh commits first, clears preview second!
      appendFileSync(
        filePath,
        `${JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          timestamp: '2026-12-18T10:00:02.000Z',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'text',
                text: '**Amberlake** opens beside a quiet valley with a timber bridge.',
              },
            ],
          },
        })}\n`,
        'utf8',
      )
      terminal = {
        ...terminal,
        status: { state: 'idle', app: 'claude-code' },
      }
      emitSnapshot()
      await wait(60)

      expect(transcripts.length).toBeGreaterThanOrEqual(1)
      expect(previews.at(-1)?.text).toBeNull()
      // Verify commit-first, clear-second ordering (zero 1-frame blank flash!).
      const commitIdx = timeline.indexOf('transcript:2')
      const clearIdx = timeline.lastIndexOf('preview:settling:null')
      expect(commitIdx).toBeGreaterThanOrEqual(0)
      expect(clearIdx).toBeGreaterThan(commitIdx)

      const readsAfterCommit = readCount
      await wait(45)
      expect(readCount).toBe(readsAfterCommit)
    } finally {
      service.dispose()
    }
  })

  test('streams pi thinking and prose via observe-only attach and keeps remote working transcripts polling continuously', async () => {
    const PI_RULE = '─'.repeat(80)
    const PI_TOP = `\x1b[0m── ⠸ Working ${'─'.repeat(66)}\x1b[0m`
    const piStyled = (rows: string[]) =>
      [
        '\x18\x1b[!p\x1b[?1049h\x1b[H',
        '\x1b[0m\x1b[48;2;45;59;71m Explain 97 \x1b[0m',
        '',
        ...rows,
        '',
        PI_TOP,
        '',
        PI_RULE,
        '~/repo (main)',
        '1.0%/1.0M (auto)   claude-sonnet-5-5 • medium',
      ].join('\r\n')

    let currentStyled = piStyled([
      ' \x1b[0m\x1b[3m\x1b[38;2;157;157;157mChecking primes 2, 3, 5, 7.\x1b[0m',
    ])
    let jsonlRows = [
      JSON.stringify({
        type: 'session',
        id: 'sess-pi-remote',
        cwd: '/srv/repo',
        timestamp: '2026-12-18T12:00:00.000Z',
      }),
      JSON.stringify({
        type: 'message',
        id: 'u1',
        timestamp: '2026-12-18T12:00:01.000Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Explain 97' }],
        },
      }),
    ]

    let terminal: HerdrTerminal = {
      address: 'buildbox/t-pi',
      machine: 'buildbox',
      engine: 'pi',
      name: null,
      title: 'pi',
      labels: { 'pi.session_file': '/home/dev/.pi/agent/sessions/s1.jsonl' },
      argv: ['pi'],
      cwd: '/srv/repo',
      state: 'live',
      created_ms: 1_700_000_000_000,
      finished_ms: null,
      pid: 7100,
      parent: null,
      cols: 100,
      rows: 36,
      keep: true,
      reason: null,
      exit_code: null,
      signal: null,
      turn: 1,
      reported: true,
      status: { state: 'working', app: 'pi' },
      status_ms: 1_700_000_001_000,
      records: {},
      foreground: { pid: 7100, name: 'pi', argv: ['pi'], cwd: '/srv/repo' },
      first_message: null,
      template: null,
      identity: 'id-pi-remote',
    }
    const listeners = new Set<(snap: HerdrSnapshot) => void>()
    const emitSnapshot = () => {
      const snap: HerdrSnapshot = {
        connection: 'connected',
        socketPath: '/tmp/herdr.sock',
        version: '0.1.23',
        coreName: 'herdr-core',
        features: [],
        terminals: [terminal],
        machines: [],
        docs: {},
        templates: [],
        herdrAppAvailable: false,
        sessionTitles: {},
      }
      for (const l of listeners) l(snap)
    }

    let fileReadCount = 0
    let attachCount = 0
    let attachCloses = 0
    const service = new HerdrTranscriptService({
      homeDir: '/home/dev',
      livePreviewPollMs: 15,
      livePreviewStyledPollMs: 25,
      livePreviewSettlingTtlMs: 200,
      remoteWorkingPollMs: 35,
      client: {
        getSnapshot: () => ({
          connection: 'connected',
          socketPath: '/tmp/herdr.sock',
          version: '0.1.23',
          coreName: 'herdr-core',
          features: [],
          terminals: [terminal],
          machines: [],
          docs: {},
          templates: [],
          herdrAppAvailable: false,
          sessionTitles: {},
        }),
        subscribe: (fn) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        fileRead: async ({ offset, limit }) => {
          fileReadCount++
          const end = Math.min(jsonlRows.length, offset - 1 + limit)
          return {
            text: `${jsonlRows.slice(offset - 1, end).join('\n')}\n`,
            first: offset,
            last: end,
            lines: jsonlRows.length,
          }
        },
        machineExec: async () => {
          throw new Error('no exec needed when pi.session_file label is set')
        },
        readScreen: async () => ({
          text: '',
          complete: true,
          how: 'screen',
          why: null,
        }),
        attach: async (_opts, handlers) => {
          attachCount++
          queueMicrotask(() => {
            handlers.onData(Buffer.from(currentStyled, 'utf8'))
            handlers.onClose()
          })
          return {
            terminal,
            automaticInput: false,
            resizeNotifications: false,
            write: () => {},
            resize: () => {},
            focus: () => {},
            ack: () => {},
            close: async () => {
              attachCloses++
            },
          }
        },
      },
    })

    const previews: HerdrLivePreview[] = []
    const transcripts: HerdrTranscriptState[] = []
    service.onLivePreview((p) => previews.push(p))
    service.onUpdate((s) => transcripts.push(s))

    try {
      await service.getTranscript('buildbox/t-pi', true)
      await wait(70)
      // 1. Live thinking-only preview streams via styled attach BEFORE any JSONL commit.
      expect(attachCount).toBeGreaterThanOrEqual(1)
      expect(attachCloses).toBe(attachCount)
      expect(
        previews.some(
          (p) =>
            p.engine === 'pi' &&
            p.text === '' &&
            p.thinking === 'Checking primes 2, 3, 5, 7.' &&
            p.phase === 'streaming',
        ),
      ).toBe(true)

      // 2. Prose begins streaming below thinking.
      currentStyled = piStyled([
        ' \x1b[0m\x1b[3m\x1b[38;2;157;157;157mChecking primes 2, 3, 5, 7.\x1b[0m',
        '',
        ' 97 is prime because none of 2, 3, 5, 7 divide it.',
      ])
      await wait(70)
      expect(
        previews.some(
          (p) =>
            p.text === '97 is prime because none of 2, 3, 5, 7 divide it.' &&
            p.thinking === 'Checking primes 2, 3, 5, 7.',
        ),
      ).toBe(true)

      // 3. Continuous remote working polling picks up mid-turn JSONL tool-step flush with ZERO snapshot events.
      const readsBefore = fileReadCount
      jsonlRows = [
        ...jsonlRows,
        JSON.stringify({
          type: 'message',
          id: 'a-tool-step',
          timestamp: '2026-12-18T12:00:02.000Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Checking primes 2, 3, 5, 7.' },
              {
                type: 'toolCall',
                id: 'tc1',
                name: 'bash',
                arguments: { command: 'echo 97' },
              },
            ],
          },
        }),
      ]
      await wait(95)
      expect(fileReadCount).toBeGreaterThan(readsBefore)
      expect(transcripts.some((t) => t.totalLines === 3)).toBe(true)

      // 4. Final message_end + status -> done commits JSONL, clears live preview, and stops remote working poll.
      jsonlRows = [
        ...jsonlRows,
        JSON.stringify({
          type: 'message',
          id: 'a-final',
          timestamp: '2026-12-18T12:00:03.000Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Checking primes 2, 3, 5, 7.' },
              {
                type: 'text',
                text: '97 is prime because none of 2, 3, 5, 7 divide it.',
              },
            ],
          },
        }),
      ]
      terminal = { ...terminal, status: { state: 'done', app: 'pi' } }
      emitSnapshot()
      await wait(80)
      expect(previews.at(-1)?.text).toBeNull()
      expect(previews.at(-1)?.thinking).toBeNull()

      const readsAfterDone = fileReadCount
      const attachesAfterDone = attachCount
      await wait(95)
      expect(fileReadCount).toBe(readsAfterDone)
      expect(attachCount).toBe(attachesAfterDone)
    } finally {
      service.dispose()
    }
  })

  test('createStyledScreenReader enforces timeout, abortAll, late handle close, and 256 KiB truncation fail-closed', async () => {
    const liveTerm = {
      address: 't-pi',
      machine: null,
      state: 'live',
      cols: 100,
      rows: 36,
    } as HerdrTerminal
    let lateClosed = 0
    let resolveAttach:
      | ((h: Awaited<ReturnType<HerdrClient['attach']>>) => void)
      | null = null
    const reader = createStyledScreenReader({
      attach: () =>
        new Promise((resolve) => {
          resolveAttach = resolve
        }),
      findTerminal: () => liveTerm,
      isLocal: () => true,
      isStopped: () => false,
      idleMs: 10,
      localTimeoutMs: 30,
    })
    const timedOut = await reader.read('t-pi')
    expect(timedOut).toEqual({ text: '', complete: false })
    resolveAttach!({
      terminal: liveTerm,
      automaticInput: false,
      resizeNotifications: false,
      write: () => {},
      resize: () => {},
      focus: () => {},
      ack: () => {},
      close: async () => {
        lateClosed++
      },
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(lateClosed).toBe(1)

    // 256 KiB byte-cap truncation without sync frame boundary returns complete: false
    const cappedReader = createStyledScreenReader({
      attach: async (_opts, handlers) => {
        queueMicrotask(() => {
          handlers.onData(Buffer.alloc(260 * 1024, 'x'))
        })
        return {
          terminal: liveTerm,
          automaticInput: false,
          resizeNotifications: false,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }
      },
      findTerminal: () => liveTerm,
      isLocal: () => true,
      isStopped: () => false,
      idleMs: 10,
      localTimeoutMs: 100,
    })
    expect(await cappedReader.read('t-pi')).toEqual({
      text: '',
      complete: false,
    })

    // Post-alt sync boundary (\x1b[?2026h after alt-screen newline) completes immediately without waiting for timeout.
    const syncFrame =
      '\x1b[?1049h\x1b[H\x1b[0m\x1b[48;2;45;59;71m Hi \x1b[0m\r\n OK\x1b[?2026h'
    const syncReader = createStyledScreenReader({
      attach: async (_opts, handlers) => {
        queueMicrotask(() => {
          handlers.onData(Buffer.from(syncFrame, 'utf8'))
        })
        return {
          terminal: liveTerm,
          automaticInput: false,
          resizeNotifications: false,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }
      },
      findTerminal: () => liveTerm,
      isLocal: () => true,
      isStopped: () => false,
      idleMs: 500,
      localTimeoutMs: 1000,
    })
    const t0 = Date.now()
    const syncRes = await syncReader.read('t-pi')
    expect(syncRes.complete).toBe(true)
    expect(syncRes.text).toContain('OK')
    expect(Date.now() - t0).toBeLessThan(250)

    // Mid-transfer timeout with partial bytes (no sync boundary / no idle settle) fails closed.
    let partialTick: ReturnType<typeof setInterval> | undefined
    const partialReader = createStyledScreenReader({
      attach: async (_opts, handlers) => {
        handlers.onData(Buffer.from('\x1b[?1049h\x1b[Hpartial', 'utf8'))
        partialTick = setInterval(() => {
          handlers.onData(Buffer.from('.', 'utf8'))
        }, 8)
        return {
          terminal: liveTerm,
          automaticInput: false,
          resizeNotifications: false,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {
            if (partialTick) clearInterval(partialTick)
          },
        }
      },
      findTerminal: () => liveTerm,
      isLocal: () => true,
      isStopped: () => false,
      idleMs: 40,
      localTimeoutMs: 35,
    })
    expect(await partialReader.read('t-pi')).toEqual({
      text: '',
      complete: false,
    })
    if (partialTick) clearInterval(partialTick)

    // Unexpected attach() RPC rejection re-throws so HerdrLivePreviewPoller backoff engages.
    const failingReader = createStyledScreenReader({
      attach: async () => {
        throw new Error('ssh attach broken')
      },
      findTerminal: () => liveTerm,
      isLocal: () => true,
      isStopped: () => false,
    })
    await expect(failingReader.read('t-pi')).rejects.toThrow(
      'ssh attach broken',
    )
  })

  test('clears pi step-1 preview immediately on mid-turn tool commit and normalizes pi engine casing', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    const PI_TOP = `\x1b[0m── ⠸ Working ${'─'.repeat(66)}\x1b[0m`
    let styledStep = [
      '\x1b[?1049h\x1b[H',
      '\x1b[0m\x1b[48;2;45;59;71m Run tests \x1b[0m',
      '',
      ' \x1b[0m\x1b[3m\x1b[38;2;157;157;157mRunning the test suite first.\x1b[0m',
      '',
      ' Let me run the tests.',
      '',
      PI_TOP,
      '',
      '─'.repeat(80),
      '~/repo (main)',
      '1.0%/1.0M   claude-sonnet-5-5 • medium',
    ].join('\r\n')
    const ctx = makeContext({
      engine: 'PI',
      lastMessageId: 'u1',
      lastUserPrompt: 'Run tests',
    })
    let styledReads = 0
    const poller = new HerdrLivePreviewPoller({
      pollIntervalMs: 12,
      styledPollIntervalMs: 15,
      readScreen: async () => {
        throw new Error('pi must use readStyledScreen')
      },
      readStyledScreen: async () => {
        styledReads++
        return { text: styledStep, complete: true }
      },
      getContext: () => ctx,
      onPreview: (u) => updates.push(u),
    })

    try {
      poller.sync('t1')
      await wait(40)
      expect(styledReads).toBeGreaterThanOrEqual(1)
      expect(updates.at(-1)?.thinking).toBe('Running the test suite first.')
      expect(updates.at(-1)?.text).toBe('Let me run the tests.')

      // Mid-turn tool-call commit advances lastMessageId while still working & awaitingReply.
      ctx.lastMessageId = 'a1-tool'
      ctx.totalLines = 5
      ctx.afterToolStep = true
      poller.notifyTranscriptCommitted('t1', {
        totalLines: 5,
        lastMessageId: 'a1-tool',
        awaitingReply: true,
        lastAssistantText: null,
      })
      expect(updates.at(-1)?.text).toBeNull()
      expect(updates.at(-1)?.thinking).toBeNull()

      // Step 2 streams cleanly even when the tool box scrolled the user prompt off-screen!
      styledStep = [
        '\x1b[?1049h\x1b[H',
        '\x1b[0m\x1b[48;2;57;61;25m $ bun test \x1b[0m',
        '\x1b[0m\x1b[48;2;57;61;25m 42 pass \x1b[0m',
        '',
        ' \x1b[0m\x1b[3m\x1b[38;2;157;157;157mTests passed, writing summary.\x1b[0m',
        '',
        ' All 42 tests passed.',
        '',
        PI_TOP,
        '',
        '─'.repeat(80),
        '~/repo (main)',
        '1.0%/1.0M   claude-sonnet-5-5 • medium',
      ].join('\r\n')
      await wait(45)
      expect(updates.at(-1)?.thinking).toBe('Tests passed, writing summary.')
      expect(updates.at(-1)?.text).toBe('All 42 tests passed.')
    } finally {
      poller.dispose()
    }
  })

  test('does not poll unbound working terminals and respects post-completion cooldown after slow remote refreshes', async () => {
    const unboundTerm: HerdrTerminal = {
      address: 'buildbox/shell',
      machine: 'buildbox',
      engine: null,
      name: null,
      title: 'zsh',
      labels: {},
      argv: ['zsh'],
      cwd: '/srv/repo',
      state: 'live',
      created_ms: 1,
      finished_ms: null,
      pid: 10,
      parent: null,
      cols: 100,
      rows: 30,
      keep: false,
      reason: null,
      exit_code: null,
      signal: null,
      turn: 1,
      reported: true,
      status: { state: 'working', app: 'make' },
      status_ms: 1,
      records: {},
      foreground: { pid: 11, name: 'make', argv: ['make'], cwd: '/srv/repo' },
      first_message: null,
      template: null,
      identity: 'id-shell',
    }
    const remotePiTerm: HerdrTerminal = {
      ...unboundTerm,
      address: 'buildbox/slow-pi',
      engine: 'pi',
      title: 'pi',
      labels: { 'pi.session_file': '/home/dev/.pi/agent/sessions/slow.jsonl' },
      argv: ['pi'],
      status: { state: 'working', app: 'pi' },
      foreground: { pid: 12, name: 'pi', argv: ['pi'], cwd: '/srv/repo' },
      identity: 'id-slow-pi',
    }
    let execCalls = 0
    let slowFileReads = 0
    const slowReadStarts: number[] = []
    const slowReadEnds: number[] = []
    const jsonlRows = [
      JSON.stringify({
        type: 'session',
        id: 'slow-pi',
        cwd: '/srv/repo',
        timestamp: '2026-12-18T12:00:00.000Z',
      }),
      JSON.stringify({
        type: 'message',
        id: 'u1',
        timestamp: '2026-12-18T12:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      }),
    ]
    const snap: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/herdr.sock',
      version: '0.1.23',
      coreName: 'herdr-core',
      features: [],
      terminals: [unboundTerm, remotePiTerm],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }
    let trackPolls = false
    const service = new HerdrTranscriptService({
      homeDir: '/home/dev',
      remoteWorkingPollMs: 70,
      client: {
        getSnapshot: () => snap,
        subscribe: () => () => {},
        fileRead: async ({ offset = 1, limit = 200 }) => {
          if (trackPolls) {
            slowFileReads++
            slowReadStarts.push(Date.now())
            // Deliberately slower than remoteWorkingPollMs (90ms > 70ms)
            await wait(90)
            slowReadEnds.push(Date.now())
          }
          if (offset > jsonlRows.length) {
            return {
              text: '',
              first: offset,
              last: jsonlRows.length,
              lines: jsonlRows.length,
            }
          }
          const end = Math.min(jsonlRows.length, offset - 1 + limit)
          return {
            text: `${jsonlRows.slice(offset - 1, end).join('\n')}\n`,
            first: offset,
            last: end,
            lines: jsonlRows.length,
          }
        },
        machineExec: async () => {
          execCalls++
          return {
            stdout: '',
            stderr: '',
            stdoutBytes: new Uint8Array(),
            stderrBytes: new Uint8Array(),
            stdoutBase64: '',
            stderrBase64: '',
            code: 0,
            signal: null,
            truncated: false,
            timed_out: false,
            ms: 1,
          }
        },
      },
    })

    try {
      await service.getTranscript('buildbox/shell', true)
      const execAfterInitial = execCalls
      await wait(160)
      // Unbound working shell must NEVER trigger remote working polling.
      expect(execCalls).toBe(execAfterInitial)

      await service.getTranscript('buildbox/slow-pi', true)
      trackPolls = true
      await wait(360)
      // Expect >= 2 poll refreshes, and each subsequent poll must wait a full
      // post-completion cooldown (~70ms) instead of spinning every 10ms!
      expect(slowFileReads).toBeGreaterThanOrEqual(2)
      for (let i = 1; i < slowReadStarts.length; i++) {
        const gapAfterPrevEnd = slowReadStarts[i]! - slowReadEnds[i - 1]!
        expect(gapAfterPrevEnd).toBeGreaterThanOrEqual(55)
      }
    } finally {
      service.dispose()
    }
  })

  test('createStyledScreenReader detects sync boundary split byte-by-byte across chunks and ignores pre-newline sync', async () => {
    const liveTerm = {
      address: 't-pi-split',
      machine: null,
      state: 'live',
      cols: 120,
      rows: 40,
    } as unknown as HerdrTerminal
    let closed = false
    const reader = createStyledScreenReader({
      attach: async (_opts, handlers) => {
        // Pre-newline sync must NOT settle; split post-newline `\x1b[?2026h` MUST settle immediately.
        const parts = [
          '\x1b[?1049h\x1b[H\x1b[?2026hrow0',
          '\nfirst-paint-row',
          '\x1b',
          '[',
          '?',
          '2',
          '0',
          '2',
          '6',
          'h',
          'trailing-live-delta',
        ]
        for (const part of parts) {
          handlers.onData(Buffer.from(part, 'utf8'))
        }
        return {
          ack: () => {},
          resize: () => {},
          send: () => {},
          close: async () => {
            closed = true
          },
        }
      },
      findTerminal: () => liveTerm,
      isLocal: () => true,
      isStopped: () => false,
      idleMs: 250,
      localTimeoutMs: 500,
    })

    const started = Date.now()
    const res = await reader.read('t-pi-split')
    expect(res.complete).toBe(true)
    expect(res.text).toContain('first-paint-row')
    expect(res.text).not.toContain('trailing-live-delta')
    expect(closed).toBe(true)
    // Settled immediately on sync boundary rather than waiting for 250ms idle timer.
    expect(Date.now() - started).toBeLessThan(150)
  })
})
