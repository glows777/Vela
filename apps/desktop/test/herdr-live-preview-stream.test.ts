import { describe, expect, test } from 'bun:test'
import type { StreamDeltaEvent } from '@glows777/vela'
import type { HerdrAttachHandlers } from '../src/main/herdr/commands.ts'
import {
  HerdrLivePreviewStream,
  supportsOsc7599Stream,
} from '../src/main/herdr/live-preview-stream.ts'
import {
  type HerdrLivePreviewUpdate,
  HerdrLiveStreamHub,
  type LivePreviewTerminalContext,
} from '../src/main/herdr/live-stream-hub.ts'
import { encodeOsc7599Frame } from '../src/main/herdr/osc-7599.ts'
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
    address: 't-pi',
    machine: null,
    engine: 'pi',
    name: null,
    title: 'pi',
    labels: {},
    argv: ['pi'],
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
    status: { state: 'working', app: 'pi' },
    status_ms: 1,
    records: {},
    foreground: {
      pid: 101,
      name: 'pi',
      argv: ['pi'],
      cwd: '/workspace/demo',
    },
    first_message: null,
    template: null,
    identity: 'id-t-pi',
    ...overrides,
  }
}

function makeContext(
  overrides: Partial<LivePreviewTerminalContext> = {},
): LivePreviewTerminalContext {
  return {
    address: 't-pi',
    engine: 'pi',
    machine: null,
    state: 'live',
    statusState: 'working',
    turn: 1,
    watched: true,
    bound: true,
    awaitingReply: true,
    totalLines: 4,
    lastMessageId: 'u1',
    lastAssistantText: null,
    ...overrides,
  }
}

describe('HerdrLivePreviewStream (OSC 7599 zero-emulation byte-stream tap)', () => {
  test('allows local/remote vela and local/remote pi, rejecting claude, codex, and agy', () => {
    expect(supportsOsc7599Stream('pi', null)).toBe(true)
    expect(supportsOsc7599Stream('pi', 'sshbox')).toBe(true)
    expect(supportsOsc7599Stream('vela', 'sshbox')).toBe(true)
    expect(supportsOsc7599Stream('vela', null)).toBe(true)
    expect(supportsOsc7599Stream('claude', null)).toBe(false)
    expect(supportsOsc7599Stream('claude', 'sshbox')).toBe(false)
    expect(supportsOsc7599Stream('codex', null)).toBe(false)
    expect(supportsOsc7599Stream('agy', null)).toBe(false)

    let attachCalls = 0
    const attached: string[] = []
    const terminals = new Map<string, HerdrTerminal>([
      ['t-claude', makeTerminal({ address: 't-claude', engine: 'claude' })],
      ['t-codex', makeTerminal({ address: 't-codex', engine: 'codex' })],
      ['t-agy', makeTerminal({ address: 't-agy', engine: 'agy' })],
      [
        't-vela-local',
        makeTerminal({ address: 't-vela-local', engine: 'vela' }),
      ],
    ])
    const stream = new HerdrLivePreviewStream({
      attach: async (opts) => {
        attachCalls++
        attached.push(opts.terminal)
        return {
          terminal: terminals.get(opts.terminal)!,
          automaticInput: false,
          resizeNotifications: false,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }
      },
      findTerminal: (addr) => terminals.get(addr),
      isStopped: () => false,
      onStructuredDelta: () => {},
    })
    try {
      expect(stream.ensureAttached('t-claude', 'claude')).toBe(false)
      expect(stream.ensureAttached('t-codex', 'codex')).toBe(false)
      expect(stream.ensureAttached('t-agy', 'agy')).toBe(false)
      expect(attachCalls).toBe(0)
      expect(stream.activeCount).toBe(0)

      expect(stream.ensureAttached('t-vela-local', 'vela')).toBe(true)
      expect(attachCalls).toBe(1)
      expect(attached).toEqual(['t-vela-local'])
      expect(stream.activeCount).toBe(1)
    } finally {
      stream.dispose()
    }
  })

  test('attaches observe: true with immediate synchronous CREDIT ack, coalesced OSC 7599 decoding, and clean teardown', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    const terminal = makeTerminal({ cols: 80, rows: 24 })
    const ctx = makeContext()

    let attachCount = 0
    let closeCount = 0
    let totalAcked = 0
    let activeHandlers: HerdrAttachHandlers | null = null

    const hub = new HerdrLiveStreamHub({
      localSettlingTtlMs: 80,
      attach: async (opts, handlers): Promise<HerdrAttachHandle> => {
        expect(opts.observe).toBe(true)
        expect(opts.history).toBe(0)
        expect(opts.resizeNotifications).toBe(false)
        attachCount++
        activeHandlers = handlers
        return {
          terminal,
          automaticInput: false,
          resizeNotifications: false,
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
      hub.sync('t-pi')
      await wait(15)
      expect(attachCount).toBe(1)
      expect(hub.activeStreamCount).toBe(1)

      const chunk1 = Buffer.from(
        [
          encodeOsc7599Frame('s', 1, 'm1'),
          encodeOsc7599Frame('t', 2, 'First '),
          encodeOsc7599Frame('t', 3, 'structured chunk'),
        ].join(''),
        'utf8',
      )
      activeHandlers!.onData(chunk1)
      // Immediate synchronous CREDIT ack (zero headless parser buffering).
      expect(totalAcked).toBe(chunk1.byteLength)
      expect(updates).toHaveLength(1)
      expect(updates[0]).toMatchObject({
        terminal: 't-pi',
        engine: 'pi',
        source: 'structured',
        text: 'First structured chunk',
        phase: 'streaming',
      })

      // Transition to idle closes the attach stream immediately while holding settling preview.
      ctx.statusState = 'idle'
      hub.sync('t-pi')
      expect(closeCount).toBe(1)
      expect(hub.activeStreamCount).toBe(0)
      expect(updates.at(-1)?.phase).toBe('settling')
      expect(updates.at(-1)?.text).toBe('First structured chunk')
    } finally {
      hub.dispose()
      expect(hub.activeStreamCount).toBe(0)
    }
  })

  test('closes late-resolving attach handles and exhausts cleanly after 3 consecutive failures or empty closes', async () => {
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
      onStructuredDelta: () => {},
    })
    expect(stream.ensureAttached('t-pi', 'pi')).toBe(true)
    expect(stream.activeCount).toBe(1)
    stream.close('t-pi')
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

    // 2. Repeated empty attach closes stop after 3 attempts (no infinite reconnect loop).
    let attachAttempts = 0
    const hub = new HerdrLiveStreamHub({
      streamReconnectBaseMs: 10,
      attach: async (_opts, handlers): Promise<HerdrAttachHandle> => {
        attachAttempts++
        queueMicrotask(() => {
          handlers.onClose?.(null)
        })
        return {
          terminal,
          automaticInput: false,
          resizeNotifications: false,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }
      },
      findTerminal: () => terminal,
      getContext: () => ctx,
      onPreview: () => {},
    })

    try {
      hub.sync('t-pi')
      await wait(160)
      expect(attachAttempts).toBe(3)
      expect(hub.activeStreamCount).toBe(0)
    } finally {
      hub.dispose()
    }
  })
})

describe('HerdrLiveStreamHub 16ms per-terminal IPC coalescing', () => {
  test('coalesces 100 rapid local vela daemon deltas into minimal IPC emissions with 0ms first chunk and synchronous flush on turn end / settle', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    let nowMs = 1_000
    const ctx = makeContext({
      address: 't-vela',
      engine: 'vela',
      machine: null,
    })

    const hub = new HerdrLiveStreamHub({
      emitCoalesceMs: 16,
      localSettlingTtlMs: 200,
      now: () => nowMs,
      getContext: (a) => (a === 't-vela' ? ctx : null),
      onPreview: (u) => updates.push(u),
    })

    const target = {
      address: 't-vela',
      sessionId: 'sess-coal-1',
      totalLines: 1,
      lastMessageId: 'u1',
      turn: 1,
    }

    try {
      // 100 rapid token deltas arriving within a single 5ms burst.
      const tokens: string[] = []
      for (let i = 1; i <= 100; i++) {
        const tok = `w${i} `
        tokens.push(tok)
        hub.handleVelaDaemonDelta(
          {
            type: 'text_delta',
            sessionId: 'sess-coal-1',
            runId: 'run-coal-1',
            contentIndex: 0,
            delta: tok,
            seq: i,
          },
          [target],
        )
        if (i % 20 === 0) nowMs += 1
      }
      const expectedText = tokens.join('')

      // First chunk emitted immediately at 0ms; the remaining 99 deltas are coalesced!
      expect(updates).toHaveLength(1)
      expect(updates[0]).toMatchObject({
        terminal: 't-vela',
        text: 'w1 ',
        phase: 'streaming',
      })
      // getPreview() always reflects latest state immediately even while IPC is coalescing.
      expect(hub.getPreview('t-vela')?.text).toBe(expectedText)

      // Turn end / toolcall_end flushes synchronously with ALL 100 deltas in one settling IPC!
      hub.handleVelaDaemonDelta(
        {
          type: 'toolcall_end',
          sessionId: 'sess-coal-1',
          runId: 'run-coal-1',
          contentIndex: 1,
          toolCall: { toolCallId: 'tc1', toolName: 'bash', input: {} },
          seq: 101,
        },
        [target],
      )
      expect(updates).toHaveLength(2)
      expect(updates[1]).toMatchObject({
        terminal: 't-vela',
        text: expectedText,
        phase: 'settling',
      })

      // Step 2: phase transition settling -> streaming emits immediately at 0ms,
      // subsequent rapid deltas coalesce and flush on the 16ms timer, and a quiet gap (>= 16ms) emits at 0ms!
      updates.length = 0
      hub.handleVelaDaemonDelta(
        {
          type: 'text_delta',
          sessionId: 'sess-coal-1',
          runId: 'run-coal-1',
          contentIndex: 0,
          delta: 'Burst2-A ',
          seq: 102,
        },
        [target],
      )
      expect(updates).toHaveLength(1)
      expect(updates[0]?.text).toBe('Burst2-A ')

      for (let i = 103; i <= 150; i++) {
        hub.handleVelaDaemonDelta(
          {
            type: 'text_delta',
            sessionId: 'sess-coal-1',
            runId: 'run-coal-1',
            contentIndex: 0,
            delta: `x${i}`,
            seq: i,
          },
          [target],
        )
      }
      expect(updates).toHaveLength(1)

      // Advance clock and wait for the 16ms timer to fire once.
      nowMs += 20
      await waitUntil(() => updates.length === 2, '16ms coalesced timer flush')
      expect(updates).toHaveLength(2)
      expect(updates[1]?.text).toContain('x150')

      // After >= 16ms quiet gap, next chunk emits immediately at 0ms.
      nowMs += 20
      hub.handleVelaDaemonDelta(
        {
          type: 'text_delta',
          sessionId: 'sess-coal-1',
          runId: 'run-coal-1',
          contentIndex: 0,
          delta: ' after-quiet',
          seq: 151,
        },
        [target],
      )
      expect(updates).toHaveLength(3)
      expect(updates[2]?.text?.endsWith(' after-quiet')).toBe(true)

      // Pending coalesced delta flushes synchronously on dispose() with zero timer leaks.
      hub.handleVelaDaemonDelta(
        {
          type: 'text_delta',
          sessionId: 'sess-coal-1',
          runId: 'run-coal-1',
          contentIndex: 0,
          delta: ' final-before-dispose',
          seq: 152,
        },
        [target],
      )
      expect(updates).toHaveLength(3)
      hub.dispose()
      expect(updates).toHaveLength(4)
      expect(updates[3]?.text?.endsWith(' final-before-dispose')).toBe(true)
    } finally {
      hub.dispose()
    }
  })

  test('coalesces 100 rapid OSC 7599 chunks on remote vela / pi and flushes synchronously on turn_end', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    let nowMs = 5_000
    const terminal = makeTerminal({
      address: 'sshbox/t-pi',
      machine: 'sshbox',
      engine: 'pi',
    })
    const ctx = makeContext({
      address: 'sshbox/t-pi',
      machine: 'sshbox',
      engine: 'pi',
    })
    let activeHandlers: HerdrAttachHandlers | null = null

    const hub = new HerdrLiveStreamHub({
      emitCoalesceMs: 16,
      remoteSettlingTtlMs: 200,
      now: () => nowMs,
      attach: async (_opts, handlers): Promise<HerdrAttachHandle> => {
        activeHandlers = handlers
        return {
          terminal,
          automaticInput: false,
          resizeNotifications: false,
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
      hub.sync('sshbox/t-pi')
      await wait(15)
      expect(activeHandlers).not.toBeNull()

      activeHandlers!.onData(
        Buffer.from(encodeOsc7599Frame('s', 1, 'osc-run-1'), 'utf8'),
      )
      const tokens: string[] = []
      for (let i = 1; i <= 100; i++) {
        const tok = `t${i} `
        tokens.push(tok)
        activeHandlers!.onData(
          Buffer.from(encodeOsc7599Frame('t', i + 1, tok), 'utf8'),
        )
        if (i % 25 === 0) nowMs += 1
      }
      expect(updates).toHaveLength(1)
      expect(updates[0]?.text).toBe('t1 ')

      // OSC 7599 turn_end flushes synchronously with all 100 chunks!
      activeHandlers!.onData(
        Buffer.from(encodeOsc7599Frame('e', 102, ''), 'utf8'),
      )
      expect(updates).toHaveLength(2)
      expect(updates[1]).toMatchObject({
        terminal: 'sshbox/t-pi',
        source: 'structured',
        text: tokens.join(''),
        phase: 'settling',
      })
    } finally {
      hub.dispose()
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
    let localHandlers: HerdrAttachHandlers | null = null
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
            localHandlers = handlers
            return {
              terminal,
              automaticInput: false,
              resizeNotifications: false,
              write: () => {},
              resize: () => {},
              focus: () => {},
              ack: () => {},
              close: async () => {},
            }
          }
          remoteHandlers = handlers
          return {
            terminal: remoteVelaTerminal,
            automaticInput: false,
            resizeNotifications: false,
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

      // Wait for 16ms IPC coalescer to flush the rapid burst.
      await waitUntil(
        () => previews.at(-1)?.text === 'Let me check status.',
        'coalesced local vela delta',
      )
      expect(previews.every((p) => p.terminal === 't-vela')).toBe(true)
      expect(previews.length).toBeLessThanOrEqual(2)
      expect(previews.at(-1)).toMatchObject({
        terminal: 't-vela',
        engine: 'vela',
        source: 'structured',
        thinking: 'Checking git status first.',
        text: 'Let me check status.',
        phase: 'streaming',
      })
      expect(readScreenCalls).toBe(0)
      // Both local and remote vela open observe: true attach for in-band OSC 7599 streaming.
      expect([...attachedTerminals].sort()).toEqual(['sshbox/t-vela', 't-vela'])
      expect(localHandlers).not.toBeNull()
      expect(remoteHandlers).not.toBeNull()

      // 2. toolcall_end transitions step 1 to settling synchronously and resets accumulator for step 2 on same runId.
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
      // Next delta appends cleanly onto the preserved prefix (quiet gap > 16ms -> 0ms immediate emit)!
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

  test('streams local vela via in-band OSC 7599 observe attach and refreshes mid-turn SQLite commits without daemon RPC', async () => {
    const sessionId = 'vela-local-osc-sess'
    const terminal = makeTerminal({
      address: 't-vela-osc',
      machine: null,
      engine: 'vela',
      argv: ['vela', '--session', sessionId],
      labels: { 'vela.session': sessionId },
      status: { state: 'working', app: 'vela' },
      foreground: { pid: 401, name: 'vela', argv: ['vela'], cwd: '/demo' },
    })
    let persisted: Message[] = [
      {
        id: 'u1',
        sessionId,
        role: 'user',
        text: 'Inspect repo',
        createdAt: '2026-12-20T10:00:00.000Z',
      },
    ]
    let localHandlers: HerdrAttachHandlers | null = null
    const previews: HerdrLivePreview[] = []
    const transcripts: HerdrTranscriptState[] = []

    const service = new HerdrTranscriptService({
      remoteWorkingPollMs: 35,
      livePreviewSettlingTtlMs: 300,
      fetchVelaMessages: async () => ({ messages: [...persisted] }),
      client: {
        getSnapshot: (): HerdrSnapshot => ({
          connection: 'connected',
          socketPath: '/tmp/herdr.sock',
          version: '0.1.24',
          coreName: 'herdr-core',
          features: [],
          terminals: [terminal],
          machines: [],
          docs: {},
          templates: [],
          herdrAppAvailable: false,
          sessionTitles: {},
        }),
        subscribe: () => () => {},
        fileRead: async () => {
          throw new Error('vela-rpc does not read files')
        },
        machineExec: async () => {
          throw new Error('local vela does not use machineExec')
        },
        readScreen: async () => ({
          text: '',
          complete: true,
          how: 'screen',
          why: null,
        }),
        attach: async (opts, handlers) => {
          expect(opts.terminal).toBe('t-vela-osc')
          expect(opts.observe).toBe(true)
          localHandlers = handlers
          return {
            terminal,
            automaticInput: false,
            resizeNotifications: false,
            write: () => {},
            resize: () => {},
            focus: () => {},
            ack: () => {},
            close: async () => {},
          }
        },
      },
    })
    service.onLivePreview((p) => previews.push(p))
    service.onUpdate((s) => transcripts.push(s))

    try {
      await service.getTranscript('t-vela-osc', true)
      await waitUntil(() => localHandlers !== null, 'local vela OSC attach')

      localHandlers!.onData(
        Buffer.from(
          [
            encodeOsc7599Frame('s', 1, 'turn-1'),
            encodeOsc7599Frame('k', 2, 'Reading files'),
            encodeOsc7599Frame('t', 3, 'Local OSC stream works.'),
          ].join(''),
          'utf8',
        ),
      )
      await waitUntil(
        () => previews.at(-1)?.text === 'Local OSC stream works.',
        'local vela OSC 7599 preview',
      )
      expect(previews.at(-1)).toMatchObject({
        terminal: 't-vela-osc',
        engine: 'vela',
        source: 'structured',
        thinking: 'Reading files',
        text: 'Local OSC stream works.',
        phase: 'streaming',
      })

      // Mid-turn SQLite commit refreshes automatically while working without notifyVelaSessionChanged.
      persisted = [
        ...persisted,
        {
          id: 'a1-tool',
          sessionId,
          role: 'assistant',
          text: '',
          tools: [
            {
              id: 'tc1',
              name: 'bash',
              input: { command: 'git status' },
              status: 'done',
            },
          ],
          blocks: [{ type: 'tool', id: 'tc1' }],
          createdAt: '2026-12-20T10:00:01.000Z',
        },
      ]
      await waitUntil(
        () => transcripts.at(-1)?.messages.at(-1)?.id === 'a1-tool',
        'local vela mid-turn SQLite working poll refresh',
      )
    } finally {
      service.dispose()
    }
  })
})
