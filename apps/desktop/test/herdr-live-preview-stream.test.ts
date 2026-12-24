import { describe, expect, test } from 'bun:test'
import type { StreamDeltaEvent } from '@glows777/vela'
import type { HerdrAttachHandlers } from '../src/main/herdr/commands.ts'
import { extractHerdrLivePreview } from '../src/main/herdr/live-preview-screen.ts'
import {
  HeadlessScreenBuffer,
  HerdrLivePreviewStream,
} from '../src/main/herdr/live-preview-stream.ts'
import {
  type HerdrLivePreviewUpdate,
  HerdrLiveStreamHub,
  type LivePreviewTerminalContext,
} from '../src/main/herdr/live-stream-hub.ts'
import { HerdrTranscriptService } from '../src/main/herdr/transcript-service.ts'
import type { Message } from '../src/shared/bridge.ts'
import type {
  HerdrAttachHandle,
  HerdrLivePreview,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(
  check: () => boolean,
  label: string,
  timeoutMs = 1000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await wait(5)
  }
  if (!check()) throw new Error(`Timed out waiting for: ${label}`)
}

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    machine: null,
    engine: 'claude',
    name: null,
    title: 'Claude',
    labels: {},
    argv: ['claude'],
    cwd: '/workspace/demo',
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
    foreground: {
      pid: 101,
      name: 'claude',
      argv: ['claude'],
      cwd: '/workspace/demo',
    },
    first_message: null,
    template: null,
    identity: 'id-t1',
    ...overrides,
  }
}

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
    lastUserPrompt: 'Describe Amberlake',
    lastAssistantText: null,
    ...overrides,
  }
}

const RULE_80 = '─'.repeat(80)
const claudeFrame = (body: string) =>
  [
    '\x1b[2J\x1b[H',
    `● ${body}`,
    '',
    '✢ Thinking… (2s)',
    '',
    RULE_80,
    '❯',
    RULE_80,
    '  ⏵⏵ auto mode on · esc to interrupt',
  ].join('\r\n')

describe('HeadlessScreenBuffer (@xterm/headless)', () => {
  test('preserves pi bg-filled boxes, italic thinking, and prose across SGR serialization', async () => {
    const buf = new HeadlessScreenBuffer(80, 24)
    try {
      const piRaw = [
        '\x1b[?1049h\x1b[H',
        '\x1b[0;48;2;45;59;71m Explain 97                                                                    \x1b[0m',
        '',
        ' \x1b[3;38;2;157;157;157mChecking primes 2, 3, 5, 7.\x1b[0m',
        '',
        ' 97 is prime because no smaller prime divides it.',
        '',
        `\x1b[38;2;97;147;140m── ⠸ Working ${'─'.repeat(67)}\x1b[0m`,
        '',
        `\x1b[38;2;97;147;140m${RULE_80}\x1b[0m`,
        '~/repo (main)',
        '1.0%/1.0M (auto)     claude-sonnet-5-5 • medium',
      ].join('\r\n')
      await new Promise<void>((resolve) => buf.write(piRaw, resolve))

      expect(buf.isAlternateBuffer()).toBe(true)
      const styled = buf.readStyledScreen()
      const extracted = extractHerdrLivePreview('pi', styled, null, {
        lastUserPrompt: 'Explain 97',
      })
      expect(extracted).toEqual({
        text: '97 is prime because no smaller prime divides it.',
        thinking: 'Checking primes 2, 3, 5, 7.',
      })
    } finally {
      buf.dispose()
      expect(buf.isDisposed).toBe(true)
    }
  })

  test('detects synchronized output mode (DEC 2026) and agy alt-buffer vs normal-buffer styled frames', async () => {
    const buf = new HeadlessScreenBuffer(120, 30)
    try {
      await new Promise<void>((resolve) => buf.write('\x1b[?2026h', resolve))
      expect(buf.isSynchronizedOutput()).toBe(true)
      await new Promise<void>((resolve) => buf.write('\x1b[?2026l', resolve))
      expect(buf.isSynchronizedOutput()).toBe(false)

      const agyRule = '─'.repeat(100)
      const agyRaw = [
        '─'.repeat(60),
        '> Explain 97',
        '',
        '▾ Thought for 4s',
        '  \x1b[2mChecking divisors up to sqrt(97).\x1b[0m',
        '',
        '  97 is prime.',
        '⡿  Generating...',
        agyRule,
        '>',
        agyRule,
        'esc to cancel                                          auto · Gemini 4 Carbon · medium',
      ].join('\r\n')
      await new Promise<void>((resolve) => buf.write(agyRaw, resolve))
      expect(buf.isAlternateBuffer()).toBe(false)

      const extracted = extractHerdrLivePreview(
        'agy',
        buf.readStyledScreen(),
        null,
        { lastUserPrompt: 'Explain 97', isAltBuffer: buf.isAlternateBuffer() },
      )
      expect(extracted).toEqual({
        text: '97 is prime.',
        thinking: 'Checking divisors up to sqrt(97).',
      })

      // Entering alternate buffer (e.g., workspace trust modal) flips isAlternateBuffer -> fail closed.
      await new Promise<void>((resolve) =>
        buf.write('\x1b[?1049h\x1b[HDo you trust the contents?', resolve),
      )
      expect(buf.isAlternateBuffer()).toBe(true)
      expect(
        extractHerdrLivePreview('agy', buf.readStyledScreen(), null, {
          isAltBuffer: buf.isAlternateBuffer(),
        }),
      ).toBeNull()
    } finally {
      buf.dispose()
    }
  })
})

describe('HerdrLivePreviewStream & persistent observe attach', () => {
  test('maintains a single persistent observe attach with ack flow control, resize, and zero readScreen polling', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    const terminal = makeTerminal({ cols: 80, rows: 24 })
    const ctx = makeContext()

    let attachCount = 0
    let closeCount = 0
    let readScreenCount = 0
    let totalAcked = 0
    let activeHandlers: HerdrAttachHandlers | null = null

    const poller = new HerdrLiveStreamHub({
      streamExtractIntervalMs: 12,
      localSettlingTtlMs: 80,
      readScreen: async () => {
        readScreenCount++
        return { text: '', complete: true }
      },
      attach: async (opts, handlers): Promise<HerdrAttachHandle> => {
        expect(opts.observe).toBe(true)
        expect(opts.history).toBe(0)
        expect(opts.resizeNotifications).toBe(true)
        attachCount++
        activeHandlers = handlers
        return {
          terminal: { ...terminal, cols: 100, rows: 30 },
          automaticInput: false,
          resizeNotifications: true,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: (bytes) => {
            totalAcked += bytes
          },
          close: async () => {
            closeCount++
          },
        }
      },
      findTerminal: () => terminal,
      getContext: () => ctx,
      onPreview: (u) => updates.push(u),
    })

    try {
      poller.sync('t1')
      await wait(15)
      expect(attachCount).toBe(1)
      expect(poller.activeStreamCount).toBe(1)

      const chunk1 = Buffer.from(claudeFrame('First persistent chunk'), 'utf8')
      activeHandlers!.onData(chunk1)
      // True backpressure: ack fires only after @xterm/headless parses the chunk, never synchronously.
      expect(totalAcked).toBe(0)
      await waitUntil(
        () => updates.at(-1)?.text === 'First persistent chunk',
        'first persistent chunk preview',
      )
      expect(updates.at(-1)?.text).toBe('First persistent chunk')
      expect(updates.at(-1)?.source).toBe('pty')
      expect(totalAcked).toBe(chunk1.byteLength)

      // Resize and push second chunk on the SAME persistent attach handle.
      activeHandlers!.onResize?.(120, 36)
      const chunk2 = Buffer.from(
        claudeFrame('First persistent chunk grows smoothly'),
        'utf8',
      )
      activeHandlers!.onData(chunk2)
      await waitUntil(
        () => updates.at(-1)?.text === 'First persistent chunk grows smoothly',
        'second persistent chunk preview',
      )
      expect(updates.at(-1)?.text).toBe('First persistent chunk grows smoothly')
      expect(attachCount).toBe(1)
      expect(readScreenCount).toBe(0)
      expect(totalAcked).toBe(chunk1.byteLength + chunk2.byteLength)

      // Transition to idle closes the attach stream immediately while holding settling preview.
      ctx.statusState = 'idle'
      poller.sync('t1')
      expect(closeCount).toBe(1)
      expect(poller.activeStreamCount).toBe(0)
      expect(updates.at(-1)?.phase).toBe('settling')
      expect(updates.at(-1)?.text).toBe('First persistent chunk grows smoothly')
    } finally {
      poller.dispose()
      expect(poller.activeStreamCount).toBe(0)
    }
  })

  test('closes late-resolving attach handles on unwatch/pause and falls back to readScreen after repeated attach failures', async () => {
    const terminal = makeTerminal()
    const ctx = makeContext()

    // 1. Late-resolving attach handle is immediately closed when unwatched before resolve.
    let lateClosed = 0
    let resolveAttach: ((h: HerdrAttachHandle) => void) | null = null
    const stream = new HerdrLivePreviewStream({
      attach: () =>
        new Promise<HerdrAttachHandle>((resolve) => {
          resolveAttach = resolve
        }),
      findTerminal: () => terminal,
      isStopped: () => false,
      onFrame: () => {},
    })
    stream.ensureAttached('t1', 'claude')
    expect(stream.activeCount).toBe(1)
    stream.close('t1')
    expect(stream.activeCount).toBe(0)
    resolveAttach!({
      terminal,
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
    stream.dispose()

    // 2. Persistent attach failures fall back gracefully to readScreen polling.
    const updates: HerdrLivePreviewUpdate[] = []
    let attachAttempts = 0
    let readScreenCalls = 0
    const poller = new HerdrLiveStreamHub({
      pollIntervalMs: 15,
      streamReconnectBaseMs: 10,
      attach: async () => {
        attachAttempts++
        throw new Error('observe attach rejected')
      },
      readScreen: async () => {
        readScreenCalls++
        return {
          text: claudeFrame('Fallback readScreen reply'),
          complete: true,
        }
      },
      findTerminal: () => terminal,
      getContext: () => ctx,
      onPreview: (u) => updates.push(u),
    })

    try {
      poller.sync('t1')
      await wait(140)
      expect(attachAttempts).toBe(3)
      expect(readScreenCalls).toBeGreaterThanOrEqual(1)
      expect(updates.at(-1)?.text).toBe('Fallback readScreen reply')
    } finally {
      poller.dispose()
    }
  })

  test('holds already-streamed prose across transient null frames and clears after nullHoldMs expires', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    const ctx = makeContext()
    let screen = claudeFrame('Streamed sentence so far')

    const poller = new HerdrLiveStreamHub({
      pollIntervalMs: 15,
      nullHoldMs: 90,
      readScreen: async () => ({ text: screen, complete: true }),
      getContext: () => ctx,
      onPreview: (u) => updates.push(u),
    })

    try {
      poller.sync('t1')
      await wait(30)
      expect(updates.at(-1)?.text).toBe('Streamed sentence so far')

      // Transient null redraw (e.g., collapsed tool hint) for 45ms (< 90ms nullHoldMs) must NOT flash null.
      screen = claudeFrame('Bash(ls)')
      await wait(45)
      expect(updates.some((u) => u.text === null)).toBe(false)
      expect(poller.getPreview('t1')?.text).toBe('Streamed sentence so far')

      // Prose resumes cleanly without ever blank-flashing.
      screen = claudeFrame('Streamed sentence so far, continuing smoothly.')
      await wait(30)
      expect(updates.at(-1)?.text).toBe(
        'Streamed sentence so far, continuing smoothly.',
      )
      expect(updates.some((u) => u.text === null)).toBe(false)

      // Sustained null beyond nullHoldMs (real tool execution) clears cleanly.
      screen = claudeFrame('Bash(ls)')
      await wait(130)
      expect(updates.at(-1)?.text).toBeNull()
    } finally {
      poller.dispose()
    }
  })

  test('falls back to readScreen after repeated empty attach closes (no infinite reconnect loop)', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    const terminal = makeTerminal()
    const ctx = makeContext()
    let attachAttempts = 0
    let readScreenCalls = 0

    const poller = new HerdrLiveStreamHub({
      pollIntervalMs: 15,
      streamReconnectBaseMs: 10,
      attach: async (_opts, handlers): Promise<HerdrAttachHandle> => {
        attachAttempts++
        queueMicrotask(() => {
          handlers.onClose?.(null)
        })
        return {
          terminal,
          automaticInput: false,
          resizeNotifications: true,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }
      },
      readScreen: async () => {
        readScreenCalls++
        return {
          text: claudeFrame('Recovered via readScreen fallback'),
          complete: true,
        }
      },
      findTerminal: () => terminal,
      getContext: () => ctx,
      onPreview: (u) => updates.push(u),
    })

    try {
      poller.sync('t1')
      await wait(160)
      expect(attachAttempts).toBe(3)
      expect(poller.activeStreamCount).toBe(0)
      expect(readScreenCalls).toBeGreaterThanOrEqual(1)
      expect(updates.at(-1)?.text).toBe('Recovered via readScreen fallback')
    } finally {
      poller.dispose()
    }
  })

  test('resets prior-turn snapshot when ctx.turn advances before sync() arrives on a stream frame', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    const terminal = makeTerminal()
    const ctx = makeContext({ turn: 1 })
    let activeHandlers: HerdrAttachHandlers | null = null
    let attachCount = 0

    const poller = new HerdrLiveStreamHub({
      streamExtractIntervalMs: 10,
      attach: async (_opts, handlers): Promise<HerdrAttachHandle> => {
        attachCount++
        activeHandlers = handlers
        return {
          terminal,
          automaticInput: false,
          resizeNotifications: true,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }
      },
      findTerminal: () => terminal,
      getContext: () => ctx,
      onPreview: (u) => updates.push(u),
    })

    try {
      poller.sync('t1')
      await wait(15)
      activeHandlers!.onData(
        Buffer.from(
          claudeFrame('Turn 1 line A\r\n  Turn 1 anchor line'),
          'utf8',
        ),
      )
      await wait(30)
      expect(updates.at(-1)?.text).toBe('Turn 1 line A\nTurn 1 anchor line')

      // Turn advances in context BEFORE sync() is called; stale Turn-1 scrolled frame must trigger reset, not stitch!
      ctx.turn = 2
      activeHandlers!.onData(
        Buffer.from(
          [
            '\x1b[2J\x1b[H',
            '  Turn 1 anchor line',
            '  Stale Turn 1 tail',
            '',
            '✢ Thinking… (2s)',
            '',
            RULE_80,
            '❯',
            RULE_80,
            '  ⏵⏵ auto mode on · esc to interrupt',
          ].join('\r\n'),
          'utf8',
        ),
      )
      await wait(35)
      expect(attachCount).toBeGreaterThanOrEqual(2)
      expect(updates.some((u) => u.text?.includes('Stale Turn 1 tail'))).toBe(
        false,
      )
      expect(updates.at(-1)?.text).toBeNull()
    } finally {
      poller.dispose()
    }
  })
})

describe('Herdr local vela-rpc direct daemon live stream', () => {
  test('pipes thinking_delta + text_delta to HERDR_LIVE_PREVIEW, resets across tool steps, and hands off commit-first', async () => {
    const sessionId = 'vela-sess-live-1'
    let terminal = makeTerminal({
      address: 't-vela',
      engine: 'vela',
      title: 'Vela',
      labels: { 'vela.session': `vela:id:${sessionId}` },
      argv: ['vela'],
      status: { state: 'working', app: 'vela' },
      foreground: {
        pid: 300,
        name: 'vela',
        argv: ['vela'],
        cwd: '/workspace/demo',
      },
    })
    const remoteVelaTerminal = makeTerminal({
      address: 'sshbox/t-vela',
      machine: 'sshbox',
      engine: 'vela',
      title: 'Remote Vela',
      labels: { 'vela.session': `vela:id:${sessionId}` },
      argv: ['vela'],
      status: { state: 'working', app: 'vela' },
      foreground: { pid: 301, name: 'vela', argv: ['vela'], cwd: '/srv/demo' },
    })

    let persistedMessages: Message[] = [
      {
        id: 'u1',
        sessionId,
        role: 'user',
        text: 'Check status and summarize',
        createdAt: '2026-12-18T10:00:00.000Z',
      },
    ]
    let readScreenCalls = 0
    const attachedTerminals: string[] = []
    let remoteHandlers: HerdrAttachHandlers | null = null

    const service = new HerdrTranscriptService({
      livePreviewSettlingTtlMs: 300,
      fetchVelaMessages: async () => ({
        messages: persistedMessages,
        hasEarlier: false,
      }),
      client: {
        getSnapshot: (): HerdrSnapshot => ({
          connection: 'connected',
          socketPath: '/tmp/herdr.sock',
          version: '0.1.23',
          coreName: 'herdr-core',
          features: [],
          terminals: [terminal, remoteVelaTerminal],
          machines: [],
          docs: {},
          templates: [],
          herdrAppAvailable: false,
          sessionTitles: {},
        }),
        subscribe: () => () => {},
        fileRead: async () => {
          throw new Error('vela-rpc does not read transcript files')
        },
        machineExec: async () => ({
          stdout: JSON.stringify({
            messages: persistedMessages,
            hasEarlier: false,
          }),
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
        }),
        readScreen: async () => {
          readScreenCalls++
          return { text: '', complete: true, how: 'screen', why: null }
        },
        attach: async (opts, handlers) => {
          attachedTerminals.push(opts.terminal)
          if (opts.terminal === 't-vela') {
            throw new Error('vela local must not attach PTY')
          }
          remoteHandlers = handlers
          return {
            terminal: remoteVelaTerminal,
            automaticInput: false,
            resizeNotifications: true,
            write: () => {},
            resize: () => {},
            focus: () => {},
            ack: () => {},
            close: async () => {},
          }
        },
      },
    })

    const timeline: string[] = []
    const previews: HerdrLivePreview[] = []
    const transcripts: HerdrTranscriptState[] = []
    service.onUpdate((s) => {
      transcripts.push(s)
      timeline.push(`transcript:${s.terminal}:${s.messages.length}`)
    })
    service.onLivePreview((p) => {
      previews.push(p)
      timeline.push(
        `preview:${p.terminal}:${p.phase}:${p.text === null ? 'null' : p.text}`,
      )
    })

    const sendDelta = (delta: StreamDeltaEvent) => {
      service.notifyVelaStreamDelta(delta)
    }

    try {
      await service.getTranscript('t-vela', true)
      await service.getTranscript('sshbox/t-vela', true)

      // 1. Stream thinking_delta + text_delta token-by-token on local vela-rpc only.
      sendDelta({
        type: 'thinking_delta',
        sessionId,
        runId: 'run-1',
        contentIndex: 0,
        delta: 'Checking git status first.',
        seq: 1,
      })
      sendDelta({
        type: 'text_delta',
        sessionId,
        runId: 'run-1',
        contentIndex: 1,
        delta: 'Let me check ',
        seq: 2,
      })
      // Duplicate seq is ignored cleanly.
      sendDelta({
        type: 'text_delta',
        sessionId,
        runId: 'run-1',
        contentIndex: 1,
        delta: 'DUPLICATE',
        seq: 2,
      })
      sendDelta({
        type: 'text_delta',
        sessionId,
        runId: 'run-1',
        contentIndex: 1,
        delta: 'status.',
        seq: 3,
      })

      expect(previews.every((p) => p.terminal === 't-vela')).toBe(true)
      expect(previews.at(-1)).toMatchObject({
        terminal: 't-vela',
        engine: 'vela',
        source: 'structured',
        thinking: 'Checking git status first.',
        text: 'Let me check status.',
        phase: 'streaming',
      })
      expect(readScreenCalls).toBe(0)
      // Local vela uses direct daemon-rpc (0 PTY attach), while remote vela opens observe attach for OSC 7599.
      expect(attachedTerminals).toEqual(['sshbox/t-vela'])
      expect(remoteHandlers).not.toBeNull()

      // 2. toolcall_end transitions step 1 to settling and resets accumulator for step 2 on same runId.
      sendDelta({
        type: 'toolcall_end',
        sessionId,
        runId: 'run-1',
        contentIndex: 2,
        toolCall: {
          toolCallId: 'tc1',
          toolName: 'bash',
          input: { command: 'git status' },
        },
        seq: 4,
      })
      expect(previews.at(-1)?.phase).toBe('settling')

      sendDelta({
        type: 'text_delta',
        sessionId,
        runId: 'run-1',
        contentIndex: 0,
        delta: 'Workspace is clean.',
        seq: 5,
      })
      expect(previews.at(-1)).toMatchObject({
        text: 'Workspace is clean.',
        phase: 'streaming',
      })
      expect(previews.at(-1)?.thinking).toBeUndefined()

      // 3. Durable session change holds settling, refreshes after 50ms debounce, commits FIRST, clears SECOND.
      persistedMessages = [
        ...persistedMessages,
        {
          id: 'a1',
          sessionId,
          role: 'assistant',
          text: 'Workspace is clean.',
          createdAt: '2026-12-18T10:00:02.000Z',
        },
      ]
      terminal = { ...terminal, status: { state: 'idle', app: 'vela' } }
      service.notifyVelaSessionChanged(sessionId)
      expect(previews.at(-1)?.phase).toBe('settling')
      expect(previews.at(-1)?.text).toBe('Workspace is clean.')

      await wait(90)
      expect(
        transcripts.some(
          (t) => t.terminal === 't-vela' && t.messages.length === 2,
        ),
      ).toBe(true)
      expect(previews.at(-1)?.text).toBeNull()
      expect(previews.at(-1)?.thinking).toBeNull()

      const commitIdx = timeline.indexOf('transcript:t-vela:2')
      const clearIdx = timeline.lastIndexOf('preview:t-vela:settling:null')
      expect(commitIdx).toBeGreaterThanOrEqual(0)
      expect(clearIdx).toBeGreaterThan(commitIdx)

      // 4. Regression: mid-stream user message commit (`u2`) landing via notifyVelaSessionChanged BEFORE any
      //    subsequent delta must NOT flip active streaming to settling or clear streamed prefix tokens!
      terminal = {
        ...terminal,
        turn: 2,
        status: { state: 'working', app: 'vela' },
      }
      sendDelta({
        type: 'text_delta',
        sessionId,
        runId: 'run-2',
        contentIndex: 0,
        delta: 'Opening sentence ',
        seq: 1,
      })
      const previewsBeforeU2 = previews.length
      expect(previews.at(-1)?.text).toBe('Opening sentence ')
      expect(previews.at(-1)?.phase).toBe('streaming')
      // User message u2 lands via 50ms debounced refresh with NO intervening delta while terminal is still working.
      persistedMessages = [
        ...persistedMessages,
        {
          id: 'u2',
          sessionId,
          role: 'user',
          text: 'Second turn',
          createdAt: '2026-12-18T10:01:00.000Z',
        },
      ]
      service.notifyVelaSessionChanged(sessionId)
      await wait(80)
      expect(
        transcripts.some(
          (t) => t.terminal === 't-vela' && t.messages.at(-1)?.id === 'u2',
        ),
      ).toBe(true)
      expect(
        previews.slice(previewsBeforeU2).some((p) => p.text === null),
      ).toBe(false)
      expect(previews.at(-1)?.text).toBe('Opening sentence ')
      expect(previews.at(-1)?.phase).toBe('streaming')
      // Next delta appends cleanly onto the preserved prefix!
      sendDelta({
        type: 'text_delta',
        sessionId,
        runId: 'run-2',
        contentIndex: 0,
        delta: 'continues intact.',
        seq: 2,
      })
      expect(previews.at(-1)?.text).toBe('Opening sentence continues intact.')
      expect(previews.at(-1)?.phase).toBe('streaming')

      // Fast tool step: toolcall_end -> Step 2 delta arrives BEFORE Step 1 tool message commits.
      sendDelta({
        type: 'toolcall_end',
        sessionId,
        runId: 'run-2',
        contentIndex: 1,
        toolCall: {
          toolCallId: 'tc2',
          toolName: 'bash',
          input: { command: 'pwd' },
        },
        seq: 3,
      })
      sendDelta({
        type: 'text_delta',
        sessionId,
        runId: 'run-2',
        contentIndex: 0,
        delta: 'Step 2 answer ',
        seq: 4,
      })
      persistedMessages = [
        ...persistedMessages,
        {
          id: 'a2-tool',
          sessionId,
          role: 'assistant',
          text: '',
          tools: [
            {
              id: 'tc2',
              name: 'bash',
              input: { command: 'pwd' },
              status: 'done',
            },
          ],
          blocks: [{ type: 'tool', id: 'tc2' }],
          createdAt: '2026-12-18T10:01:01.000Z',
        },
      ]
      await wait(80)
      // Step 2 active streaming preview must survive Step 1's late tool commit!
      expect(previews.at(-1)?.text).toBe('Step 2 answer ')
      sendDelta({
        type: 'text_delta',
        sessionId,
        runId: 'run-2',
        contentIndex: 0,
        delta: 'done.',
        seq: 5,
      })
      expect(previews.at(-1)?.text).toBe('Step 2 answer done.')
    } finally {
      service.dispose()
    }
  })
})
