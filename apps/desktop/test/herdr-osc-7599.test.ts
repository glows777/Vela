import { describe, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ensurePiTelemetryExtensionFile } from '../src/main/herdr/adapters/pi/telemetry-extension.ts'
import { stripAnsi } from '../src/main/herdr/ansi.ts'
import type { HerdrAttachHandlers } from '../src/main/herdr/commands.ts'
import {
  type HerdrLivePreviewUpdate,
  HerdrLiveStreamHub,
  type LivePreviewTerminalContext,
} from '../src/main/herdr/live-stream-hub.ts'
import {
  encodeOsc7599Delta,
  encodeOsc7599Frame,
  type HerdrStructuredDelta,
  OSC_7599_MAX_CHUNK_BYTES,
  OSC_7599_MAX_FRAME_BYTES,
  Osc7599Decoder,
  splitUtf8Chunks,
} from '../src/main/herdr/osc-7599.ts'
import { HerdrStreamingRevealState } from '../src/renderer/herdr/streaming-reveal-pacer.ts'
import type { HerdrAttachHandle, HerdrTerminal } from '../src/shared/herdr.ts'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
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
    identity: 'id-t1',
    ...overrides,
  }
}

function makeContext(
  overrides: Partial<LivePreviewTerminalContext> = {},
): LivePreviewTerminalContext {
  return {
    address: 't1',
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

describe('OSC 7599 codec (Osc7599Decoder + chunked encoder)', () => {
  test('splits multi-byte UTF-8 (ASCII, CJK, emoji surrogate pairs) strictly <= 384 raw bytes without corruption', () => {
    const sample = `${'A'.repeat(120)}${'你好世界'.repeat(80)}${'🚀✨🧪'.repeat(60)}`
    const chunks = splitUtf8Chunks(sample)
    expect(chunks.length).toBeGreaterThan(2)
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(
        OSC_7599_MAX_CHUNK_BYTES,
      )
      // Verify no lone UTF-16 surrogates.
      expect(Buffer.from(chunk, 'utf8').toString('utf8')).toBe(chunk)
    }
    expect(chunks.join('')).toBe(sample)

    let seq = 0
    const frames = encodeOsc7599Delta(
      { type: 'text_delta', delta: sample },
      () => ++seq,
    )
    expect(frames.length).toBe(chunks.length)
    for (const frame of frames) {
      expect(Buffer.byteLength(frame, 'utf8')).toBeLessThanOrEqual(600)
    }

    const decoder = new Osc7599Decoder()
    const decoded = decoder.feed(frames.join(''))
    const reconstructed = decoded
      .filter(
        (d): d is Extract<HerdrStructuredDelta, { type: 'text_delta' }> =>
          d.type === 'text_delta',
      )
      .map((d) => d.delta)
      .join('')
    expect(reconstructed).toBe(sample)
  })

  test('decodes BEL and ST frames split byte-by-byte across arbitrary chunks and recovers from aborted ESC sequences', () => {
    const decoder = new Osc7599Decoder()
    const stText = `\x1b]7599;v1:t:2:${Buffer.from('world!', 'utf8').toString('base64url')}\x1b\\`
    const stream = [
      'visible-before',
      encodeOsc7599Frame('s', 1, 'run-42'),
      '\x1b]7599;v1:t:99:truncated-no-term',
      // Immediately aborted by a valid ST-terminated frame!
      stText,
      '\x1b]7599;v1:k:3:bad!base64\x07', // malformed base64url dropped
      encodeOsc7599Frame('c', 3, 'note'),
      encodeOsc7599Frame('e', 4, ''),
      'visible-after',
    ].join('')

    const raw = Buffer.from(stream, 'utf8')
    const out: HerdrStructuredDelta[] = []
    for (let i = 0; i < raw.byteLength; i++) {
      out.push(...decoder.feed(raw.subarray(i, i + 1)))
    }

    expect(out).toEqual([
      { type: 'turn_start', turnId: 'run-42', seq: 1 },
      { type: 'text_delta', delta: 'world!', seq: 2 },
      { type: 'commentary_delta', delta: 'note', seq: 3 },
      { type: 'turn_end', seq: 4 },
    ])
  })

  test('enforces monotonic seq within a turn, drops duplicates/out-of-order, and allows seq reset on new turn_start after turn_end', () => {
    const decoder = new Osc7599Decoder()
    const out = decoder.feed(
      [
        encodeOsc7599Frame('s', 1, 'turn-1'),
        encodeOsc7599Frame('t', 2, 'Hello '),
        encodeOsc7599Frame('t', 2, 'DUPLICATE'),
        encodeOsc7599Frame('t', 1, 'STALE'),
        encodeOsc7599Frame('t', 3, 'world'),
        encodeOsc7599Frame('e', 4, ''),
        encodeOsc7599Frame('t', 4, 'STALE_AFTER_END'),
        encodeOsc7599Frame('s', 1, 'turn-2'),
        encodeOsc7599Frame('t', 2, 'Fresh turn'),
      ].join(''),
    )
    expect(out).toEqual([
      { type: 'turn_start', turnId: 'turn-1', seq: 1 },
      { type: 'text_delta', delta: 'Hello ', seq: 2 },
      { type: 'text_delta', delta: 'world', seq: 3 },
      { type: 'turn_end', seq: 4 },
      { type: 'turn_start', turnId: 'turn-2', seq: 1 },
      { type: 'text_delta', delta: 'Fresh turn', seq: 2 },
    ])
  })

  test('drops oversize frames (> 2048 B) without memory growth and resumes cleanly on the next valid frame', () => {
    const decoder = new Osc7599Decoder()
    const hugePayload = 'A'.repeat(OSC_7599_MAX_FRAME_BYTES + 256)
    const oversizeBel = `\x1b]7599;v1:t:1:${hugePayload}\x07`
    const oversizeSt = `\x1b]7599;v1:t:2:${hugePayload}\x1b\\`
    const validAfter = encodeOsc7599Frame('t', 3, 'survived')

    // Exact boundary check: 2048 total bytes passes, 2049 drops.
    const validOut = decoder.feed(oversizeBel + oversizeSt + validAfter)
    expect(validOut).toEqual([
      { type: 'text_delta', delta: 'survived', seq: 3 },
    ])
  })

  test('anti-spoofing gate suppresses frames during tool_start..tool_end without corrupting lastSeq and handles parallel tools', () => {
    const decoder = new Osc7599Decoder()
    const out = decoder.feed(
      [
        encodeOsc7599Frame('s', 1, 'run-sec'),
        encodeOsc7599Frame('t', 2, 'Before tool.'),
        encodeOsc7599Frame('u', 3, 'tc-1'),
        // Malicious `cat evil.txt` payload attempts:
        encodeOsc7599Frame('t', 999, 'SPOOFED_TEXT'),
        encodeOsc7599Frame('k', 1000, 'SPOOFED_THINKING'),
        encodeOsc7599Frame('c', 1001, 'SPOOFED_COMMENTARY'),
        encodeOsc7599Frame('u', 1002, 'spoofed-arbitrary-seq-tool'),
        encodeOsc7599Frame('v', 1002, 'wrong-tool-id'),
        encodeOsc7599Frame('v', 1003, ''), // anonymous close cannot close named tc-1
        encodeOsc7599Frame('e', 1004, ''), // fake turn_end blocked while in tool
        encodeOsc7599Frame('s', 1005, 'fake-turn'), // fake turn_start blocked while in tool
        // Parallel tool tc-2 starts with consecutive seq 4 while tc-1 is still active:
        encodeOsc7599Frame('u', 4, 'tc-2'),
        encodeOsc7599Frame('v', 5, 'tc-1'),
        // Still inside tc-2 -> spoofed text MUST still be blocked!
        encodeOsc7599Frame('t', 6, 'SPOOFED_WHILE_TC2'),
        // Real tc-2 ends with real seq 6 (not blocked by spoofed seq 999..1005!):
        encodeOsc7599Frame('v', 6, 'tc-2'),
        encodeOsc7599Frame('t', 7, 'After tools.'),
        encodeOsc7599Frame('e', 8, ''),
        // Post-turn_end frames with higher seq MUST be dropped until a fresh `s`:
        encodeOsc7599Frame('t', 9, 'POST_END_IGNORED'),
        encodeOsc7599Frame('u', 10, 'post-end-tool'),
        encodeOsc7599Frame('v', 11, 'unmatched-tool-end'),
      ].join(''),
    )

    expect(decoder.inTool).toBe(false)
    expect(out).toEqual([
      { type: 'turn_start', turnId: 'run-sec', seq: 1 },
      { type: 'text_delta', delta: 'Before tool.', seq: 2 },
      { type: 'tool_start', toolId: 'tc-1', seq: 3 },
      { type: 'tool_start', toolId: 'tc-2', seq: 4 },
      { type: 'tool_end', toolId: 'tc-1', seq: 5 },
      { type: 'tool_end', toolId: 'tc-2', seq: 6 },
      { type: 'text_delta', delta: 'After tools.', seq: 7 },
      { type: 'turn_end', seq: 8 },
    ])

    // Unmatched `v` on a fresh decoder is dropped (never promotes structured mode), and U+FEFF at chunk start is preserved.
    const fresh = new Osc7599Decoder()
    expect(fresh.feed(encodeOsc7599Frame('v', 1, 'stray'))).toEqual([])
    expect(fresh.feed(encodeOsc7599Frame('t', 2, '\uFEFFbom-ok'))).toEqual([
      { type: 'text_delta', delta: '\uFEFFbom-ok', seq: 2 },
    ])
  })

  test('stripAnsi removes OSC 7599 frames cleanly with zero visible text leak', () => {
    const mixed = [
      'VISIBLE_BEFORE\r\n',
      encodeOsc7599Frame('s', 1, 'r1'),
      encodeOsc7599Frame('k', 2, 'hidden thinking'),
      encodeOsc7599Frame('t', 3, '<Slider value={10} />'),
      encodeOsc7599Frame('e', 4, ''),
      'VISIBLE_AFTER\r\n',
    ].join('')
    const plain = stripAnsi(mixed, 'screen')
    expect(plain).toContain('VISIBLE_BEFORE')
    expect(plain).toContain('VISIBLE_AFTER')
    expect(plain).not.toContain('7599')
    expect(plain).not.toContain('hidden thinking')
    expect(plain).not.toContain('<Slider')
  })
})

describe('HerdrLiveStreamHub Tier 1 structured orchestration (zero PTY scraping)', () => {
  test('streams local pi over OSC 7599 while never attaching claude, codex, or agy', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    const terminals = new Map<string, HerdrTerminal>([
      ['t-pi', makeTerminal({ address: 't-pi', engine: 'pi' })],
      ['t-claude', makeTerminal({ address: 't-claude', engine: 'claude' })],
      ['t-codex', makeTerminal({ address: 't-codex', engine: 'codex' })],
      ['t-agy', makeTerminal({ address: 't-agy', engine: 'agy' })],
    ])
    const contexts = new Map<string, LivePreviewTerminalContext>([
      ['t-pi', makeContext({ address: 't-pi', engine: 'pi', turn: 1 })],
      [
        't-claude',
        makeContext({ address: 't-claude', engine: 'claude', turn: 1 }),
      ],
      [
        't-codex',
        makeContext({ address: 't-codex', engine: 'codex', turn: 1 }),
      ],
      ['t-agy', makeContext({ address: 't-agy', engine: 'agy', turn: 1 })],
    ])
    let activeHandlers: HerdrAttachHandlers | null = null
    const attached: string[] = []
    let closeCount = 0

    const hub = new HerdrLiveStreamHub({
      localSettlingTtlMs: 120,
      attach: async (opts, handlers): Promise<HerdrAttachHandle> => {
        attached.push(opts.terminal)
        activeHandlers = handlers
        return {
          terminal: terminals.get(opts.terminal)!,
          automaticInput: false,
          resizeNotifications: false,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {
            closeCount++
          },
        }
      },
      findTerminal: (addr) => terminals.get(addr),
      getContext: (addr) => contexts.get(addr) ?? null,
      onPreview: (u) => updates.push(u),
    })

    try {
      // claude, codex, agy must NEVER open observe attach or emit PTY previews.
      hub.sync('t-claude')
      hub.sync('t-codex')
      hub.sync('t-agy')
      await wait(15)
      expect(attached).toEqual([])
      expect(hub.activeCount).toBe(0)
      expect(hub.activeStreamCount).toBe(0)

      // pi opens observe attach and streams lossless OSC 7599 frames (ignoring non-OSC PTY bytes).
      hub.sync('t-pi')
      await wait(15)
      expect(attached).toEqual(['t-pi'])

      const turn1Bytes = Buffer.from(
        [
          encodeOsc7599Frame('s', 1, 'r1'),
          encodeOsc7599Frame('k', 2, 'Lossless thought'),
          encodeOsc7599Frame('t', 3, 'Exact **MDX** `<Slider />`'),
          'Plain terminal noise that must never be scraped\r\n',
        ].join(''),
        'utf8',
      )
      activeHandlers!.onData(turn1Bytes)
      await wait(25)

      expect(updates.every((u) => u.source === 'structured')).toBe(true)
      expect(
        updates.some((u) => u.text?.includes('Plain terminal noise')),
      ).toBe(false)
      expect(updates.at(-1)).toMatchObject({
        terminal: 't-pi',
        source: 'structured',
        thinking: 'Lossless thought',
        text: 'Exact **MDX** `<Slider />`',
        phase: 'streaming',
      })

      // Turn 1 completes -> idle -> settling -> committed.
      activeHandlers!.onData(
        Buffer.from(encodeOsc7599Frame('e', 4, ''), 'utf8'),
      )
      expect(updates.at(-1)?.phase).toBe('settling')
      const piCtx = contexts.get('t-pi')!
      piCtx.statusState = 'idle'
      piCtx.awaitingReply = false
      hub.notifyTranscriptCommitted('t-pi', {
        totalLines: 5,
        lastMessageId: 'a1',
        awaitingReply: false,
        lastAssistantText: 'Exact **MDX** `<Slider />`',
      })
      expect(updates.at(-1)?.text).toBeNull()
      expect(hub.activeCount).toBe(0)
      expect(hub.activeStreamCount).toBe(0)
      expect(closeCount).toBe(1)
    } finally {
      hub.dispose()
      expect(hub.activeCount).toBe(0)
      expect(hub.activeStreamCount).toBe(0)
    }
  })

  test('streams remote vela via OSC 7599 over observe attach with source: structured and rejects OSC while idle', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    const remoteVela = makeTerminal({
      address: 'sshbox/t-vela',
      machine: 'sshbox',
      engine: 'vela',
      argv: ['vela'],
      status: { state: 'working', app: 'vela' },
      foreground: { pid: 500, name: 'vela', argv: ['vela'], cwd: '/srv/app' },
    })
    const ctx = makeContext({
      address: 'sshbox/t-vela',
      machine: 'sshbox',
      engine: 'vela',
      statusState: 'working',
      // Even before remoteWorkingPollMs fetches u2, remote vela OSC 7599 still attaches immediately!
      awaitingReply: false,
    })
    let activeHandlers: HerdrAttachHandlers | null = null

    const hub = new HerdrLiveStreamHub({
      remoteSettlingTtlMs: 120,
      attach: async (_opts, handlers): Promise<HerdrAttachHandle> => {
        activeHandlers = handlers
        return {
          terminal: remoteVela,
          automaticInput: false,
          resizeNotifications: false,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }
      },
      findTerminal: () => remoteVela,
      getContext: () => ctx,
      onPreview: (u) => updates.push(u),
    })

    try {
      // Idle terminal rejects pushed OSC structured delta (working-state gate).
      ctx.statusState = 'idle'
      hub.pushStructuredDelta('sshbox/t-vela', {
        type: 'text_delta',
        delta: 'SHOULD_BE_BLOCKED_WHILE_IDLE',
        seq: 1,
      })
      expect(updates).toHaveLength(0)

      // Working remote vela attaches and streams OSC 7599 with source: 'structured'.
      ctx.statusState = 'working'
      hub.sync('sshbox/t-vela')
      await wait(15)
      expect(activeHandlers).not.toBeNull()

      activeHandlers!.onData(
        Buffer.from(
          [
            encodeOsc7599Frame('s', 1, 'remote-run-1'),
            encodeOsc7599Frame('t', 2, 'Hello from '),
            encodeOsc7599Frame('t', 3, 'remote vela!'),
          ].join(''),
          'utf8',
        ),
      )
      expect(updates.at(-1)).toMatchObject({
        terminal: 'sshbox/t-vela',
        engine: 'vela',
        source: 'structured',
        text: 'Hello from remote vela!',
        phase: 'streaming',
      })
    } finally {
      hub.dispose()
      expect(hub.activeCount).toBe(0)
      expect(hub.activeStreamCount).toBe(0)
    }
  })

  test('HerdrStreamingRevealState passes structured interactive MDX through verbatim without PTY masking', () => {
    const mdxStream = [
      'Here is your interactive widget:',
      '<vela-js>',
      'const [count, setCount] = useState(1)',
      '</vela-js>',
      '<Card><Metric label="Count" value={count} /></Card>',
    ].join('\n')

    const state = new HerdrStreamingRevealState()
    const out = state.sync({
      sessionKey: 'structured-1',
      committedMessageId: null,
      committedText: '',
      livePreviewText: mdxStream,
      following: true,
      reducedMotion: true,
    })
    expect(out.previewText).toBe(mdxStream)
  })

  test('keeps observe attach and Osc7599Decoder anti-spoofing alive across mid-turn tool commits, settling TTL expiry, and notifySent steering', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    const remoteVela = makeTerminal({
      address: 'sshbox/t-mid',
      machine: 'sshbox',
      engine: 'vela',
      argv: ['vela'],
      status: { state: 'working', app: 'vela' },
    })
    const ctx = makeContext({
      address: 'sshbox/t-mid',
      machine: 'sshbox',
      engine: 'vela',
      statusState: 'working',
      totalLines: 2,
      lastMessageId: 'u1',
    })
    let attachCount = 0
    let closeCount = 0
    let handlers: HerdrAttachHandlers | null = null

    const hub = new HerdrLiveStreamHub({
      remoteSettlingTtlMs: 35,
      attach: async (_opts, h): Promise<HerdrAttachHandle> => {
        attachCount++
        handlers = h
        return {
          terminal: remoteVela,
          automaticInput: false,
          resizeNotifications: true,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {
            closeCount++
          },
        }
      },
      findTerminal: () => remoteVela,
      getContext: () => ctx,
      onPreview: (u) => updates.push(u),
    })

    try {
      hub.sync('sshbox/t-mid')
      await wait(15)
      expect(attachCount).toBe(1)

      // Pre-tool prose + tool_start enters settling.
      handlers!.onData(
        Buffer.from(
          [
            encodeOsc7599Frame('s', 1, 'r1'),
            encodeOsc7599Frame('t', 2, 'Step 1 prose'),
            encodeOsc7599Frame('u', 3, 't1'),
          ].join(''),
          'utf8',
        ),
      )
      expect(updates.at(-1)).toMatchObject({
        text: 'Step 1 prose',
        phase: 'settling',
      })

      // Mid-turn pre-tool commit clears displayed preview WITHOUT closing attach or resetting decoder!
      hub.notifyTranscriptCommitted('sshbox/t-mid', {
        totalLines: 3,
        lastMessageId: 'a1-tool',
        lastMessageRole: 'assistant',
        awaitingReply: true,
        lastAssistantText: null,
      })
      expect(updates.at(-1)?.text).toBeNull()
      expect(attachCount).toBe(1)
      expect(closeCount).toBe(0)
      expect(hub.activeStreamCount).toBe(1)

      // While tool t1 is STILL open, spoofed OSC 7599 from tool stdout MUST stay blocked!
      handlers!.onData(
        Buffer.from(encodeOsc7599Frame('t', 999, 'SPOOFED_DURING_T1'), 'utf8'),
      )
      expect(updates.some((u) => u.text?.includes('SPOOFED'))).toBe(false)

      // Tool t1 finishes, Step 2 streams on the SAME attach handle!
      handlers!.onData(
        Buffer.from(
          [
            encodeOsc7599Frame('v', 4, 't1'),
            encodeOsc7599Frame('t', 5, 'Step 2 prefix '),
          ].join(''),
          'utf8',
        ),
      )
      expect(updates.at(-1)?.text).toBe('Step 2 prefix ')

      // Mid-turn steering via notifySent must NOT wipe accumulated Step 2 prefix or close attach!
      hub.notifySent('sshbox/t-mid')
      expect(closeCount).toBe(0)
      handlers!.onData(
        Buffer.from(encodeOsc7599Frame('t', 6, 'continues intact.'), 'utf8'),
      )
      await wait(25)
      expect(updates.at(-1)?.text).toBe('Step 2 prefix continues intact.')

      // Long-running second tool (> settlingTtlMs 35ms) expires settling preview WITHOUT tearing down attach!
      handlers!.onData(Buffer.from(encodeOsc7599Frame('u', 7, 't2'), 'utf8'))
      await wait(60)
      expect(updates.at(-1)?.text).toBeNull()
      expect(closeCount).toBe(0)
      expect(hub.activeStreamCount).toBe(1)

      handlers!.onData(
        Buffer.from(
          [
            encodeOsc7599Frame('v', 8, 't2'),
            encodeOsc7599Frame('t', 9, 'Step 3 after long tool'),
          ].join(''),
          'utf8',
        ),
      )
      expect(updates.at(-1)?.text).toBe('Step 3 after long tool')
      expect(attachCount).toBe(1)
    } finally {
      hub.dispose()
      expect(hub.activeCount).toBe(0)
      expect(hub.activeStreamCount).toBe(0)
    }
  })

  test('drains buffered trailing OSC 7599 frames on working -> done, guards stale/user-only commits, and resets attach exhaustion and empty localVelaDirect', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    const terminal = makeTerminal({
      address: 'sshbox/t-edge',
      machine: 'sshbox',
      engine: 'pi',
      status: { state: 'working', app: 'pi' },
    })
    const ctx = makeContext({
      address: 'sshbox/t-edge',
      machine: 'sshbox',
      engine: 'pi',
      statusState: 'working',
      totalLines: 2,
      lastMessageId: 'a1',
      awaitingReply: true,
    })

    let bufferedChunk: Buffer | null = null
    let activeHandlers: HerdrAttachHandlers | null = null
    let attachAttempts = 0
    let failAttach = false

    const hub = new HerdrLiveStreamHub({
      streamReconnectBaseMs: 5,
      remoteSettlingTtlMs: 200,
      maxBytes: 10,
      attach: async (_opts, h): Promise<HerdrAttachHandle> => {
        attachAttempts++
        if (failAttach) throw new Error('ssh blip')
        activeHandlers = h
        return {
          terminal,
          automaticInput: false,
          resizeNotifications: false,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          flush: () => {
            if (bufferedChunk) {
              const chunk = bufferedChunk
              bufferedChunk = null
              h.onData(chunk)
            }
          },
          close: async () => {
            bufferedChunk = null
          },
        }
      },
      findTerminal: () => terminal,
      getContext: () => ctx,
      onPreview: (u) => updates.push(u),
    })

    try {
      hub.sync('sshbox/t-edge')
      await wait(15)

      // 1. Truncation latch (maxBytes = 10): 3x3B CJK = 9B + 3B CJK truncated -> subsequent 1B ASCII MUST NOT sneak past!
      activeHandlers!.onData(
        Buffer.from(
          [
            encodeOsc7599Frame('s', 1, 't-turn'),
            encodeOsc7599Frame('t', 2, '你好世'), // 9 UTF-8 bytes
            encodeOsc7599Frame('t', 3, '界'), // exceeds 10 B -> truncated & latched
            encodeOsc7599Frame('t', 4, '!'), // 1 B ASCII must NOT append after dropped '界'
          ].join(''),
          'utf8',
        ),
      )
      expect(updates.at(-1)?.text).toBe('你好世')

      // 2. Stale Turn 1 read (same baseTotalLines=2, baseLastMessageId='a1', awaitingReply=false) MUST NOT clear Turn 2!
      hub.notifyTranscriptCommitted('sshbox/t-edge', {
        totalLines: 2,
        lastMessageId: 'a1',
        lastMessageRole: 'assistant',
        awaitingReply: false,
        lastAssistantText: 'Turn 1 answer',
      })
      expect(updates.at(-1)?.text).toBe('你好世')

      // 3. Buffered trailing frame in coalescer is drained when working -> done arrives!
      activeHandlers!.onData(
        Buffer.from(encodeOsc7599Frame('s', 1, 't-turn-2'), 'utf8'),
      )
      bufferedChunk = Buffer.from(
        [
          encodeOsc7599Frame('t', 2, 'Final!'),
          encodeOsc7599Frame('e', 3, ''),
        ].join(''),
        'utf8',
      )
      ctx.statusState = 'done'
      hub.sync('sshbox/t-edge')
      expect(updates.at(-1)).toMatchObject({
        source: 'structured',
        text: 'Final!',
        phase: 'settling',
      })

      // 4. User-only commit while settling MUST NOT clear settling preview before assistant reply arrives!
      hub.notifyTranscriptCommitted('sshbox/t-edge', {
        totalLines: 3,
        lastMessageId: 'u2',
        lastMessageRole: 'user',
        awaitingReply: true,
        lastAssistantText: null,
      })
      expect(updates.at(-1)).toMatchObject({
        text: 'Final!',
        phase: 'settling',
      })

      // 5. Remote vela stream failure resets cleanly on the next turn (not permanently blacklisted!).
      ctx.engine = 'vela'
      ctx.turn = 2
      ctx.statusState = 'working'
      failAttach = true
      const attemptsBefore = attachAttempts
      hub.sync('sshbox/t-edge')
      await wait(90)
      expect(attachAttempts - attemptsBefore).toBe(3)

      // Next turn clears failure blacklist and attaches cleanly!
      failAttach = false
      ctx.turn = 3
      const attemptsBeforeT3 = attachAttempts
      hub.sync('sshbox/t-edge')
      await wait(25)
      expect(attachAttempts).toBe(attemptsBeforeT3 + 1)

      // 6. Empty localVelaDirect entry (prose-less toolcall_end) clears on rebind to pi and attaches cleanly!
      const localPi = makeTerminal({
        address: 't-local',
        machine: null,
        engine: 'pi',
        status: { state: 'working', app: 'pi' },
      })
      const localCtx = makeContext({
        address: 't-local',
        machine: null,
        engine: 'vela',
        statusState: 'working',
      })
      let localPiHandlers: HerdrAttachHandlers | null = null
      const localHub = new HerdrLiveStreamHub({
        attach: async (_opts, h) => {
          localPiHandlers = h
          return {
            terminal: localPi,
            automaticInput: false,
            resizeNotifications: false,
            write: () => {},
            resize: () => {},
            focus: () => {},
            ack: () => {},
            close: async () => {},
          }
        },
        findTerminal: (a) => (a === 't-local' ? localPi : undefined),
        getContext: (a) => (a === 't-local' ? localCtx : null),
        onPreview: (u) => updates.push(u),
      })
      try {
        localHub.handleVelaDaemonDelta(
          {
            type: 'toolcall_end',
            sessionId: 's-v',
            runId: 'r-v',
            contentIndex: 0,
            toolCall: { toolCallId: 'tc0', toolName: 'bash', input: {} },
            seq: 1,
          },
          [
            {
              address: 't-local',
              sessionId: 's-v',
              totalLines: 1,
              lastMessageId: 'u1',
              turn: 1,
            },
          ],
        )
        // Rebind terminal from local vela to pi -> localVelaDirect must clear and attach pi!
        localCtx.engine = 'pi'
        localHub.sync('t-local')
        await wait(20)
        expect(localPiHandlers).not.toBeNull()
        localPiHandlers!.onData(
          Buffer.from(
            [
              encodeOsc7599Frame('s', 1, 'pi-rebind'),
              encodeOsc7599Frame('t', 2, 'Rebound Pi'),
            ].join(''),
            'utf8',
          ),
        )
        expect(updates.at(-1)).toMatchObject({
          terminal: 't-local',
          engine: 'pi',
          source: 'structured',
          text: 'Rebound Pi',
        })
      } finally {
        localHub.dispose()
      }
    } finally {
      hub.dispose()
    }
  })
})

describe('pi telemetry extension OSC 7599 emitter (vela-pi-telemetry.mjs)', () => {
  const createHcStubDir = (parentDir: string): string => {
    const dir = join(parentDir, 'bin')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'hc'), '#!/bin/sh\nexit 0\n', 'utf8')
    chmodSync(join(dir, 'hc'), 0o755)
    return dir
  }

  test('emits chunked OSC 7599 frames across thinking, text, parallel tools, anti-spoofing, and turn_end before phase labels (0 bytes outside hc or non-tui)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'vela-pi-osc-'))
    const stubBinDir = createHcStubDir(tempDir)
    const sockPath = join(tempDir, 'hc.sock')
    const prevHcId = process.env.HC_TERMINAL_ID
    const prevHcSock = process.env.HC_TERMINAL_SOCKET
    const prevPath = process.env.PATH
    const origWrite = process.stdout.write.bind(process.stdout)
    const captured: string[] = []
    const activeSockets = new Set<Socket>()
    const server = createServer((socket) => {
      activeSockets.add(socket)
      socket.once('close', () => activeSockets.delete(socket))
      let buf = ''
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let nl = buf.indexOf('\n')
        while (nl >= 0) {
          const line = buf.slice(0, nl)
          buf = buf.slice(nl + 1)
          const req = JSON.parse(line) as { id: string }
          socket.write(
            `${JSON.stringify({ id: req.id, jsonrpc: '2.0', result: {} })}\n`,
          )
          nl = buf.indexOf('\n')
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(sockPath, resolve))
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
      )
      return true
    }) as typeof process.stdout.write

    try {
      process.env.PATH = `${stubBinDir}:${prevPath ?? ''}`
      process.env.HC_TERMINAL_SOCKET = sockPath
      const extPath = ensurePiTelemetryExtensionFile({ dir: tempDir })
      expect(extPath).not.toBeNull()
      const mod = (await import(
        `${pathToFileURL(extPath!).href}?t=${Date.now()}`
      )) as {
        default: (api: {
          on: (
            event: string,
            handler: (event?: unknown, ctx?: unknown) => void,
          ) => void
          getThinkingLevel?: () => string
        }) => void
      }

      // 1. Outside hc (HC_TERMINAL_ID absent): 0 hooks registered, 0 bytes written.
      delete process.env.HC_TERMINAL_ID
      const outsideHandlers = new Map<
        string,
        (event?: unknown, ctx?: unknown) => void
      >()
      mod.default({
        on: (ev, fn) => outsideHandlers.set(ev, fn),
      })
      expect(outsideHandlers.size).toBe(0)
      expect(captured).toHaveLength(0)

      // 2. Inside hc: register handlers and verify non-TUI modes emit 0 OSC bytes.
      process.env.HC_TERMINAL_ID = 't-pi-unit'
      const handlers = new Map<
        string,
        (event?: unknown, ctx?: unknown) => void
      >()
      mod.default({
        on: (ev, fn) => handlers.set(ev, fn),
        getThinkingLevel: () => 'medium',
      })
      for (const nonTuiMode of ['print', 'json', 'rpc']) {
        const ctx = { mode: nonTuiMode }
        handlers.get('turn_start')!({ turnIndex: 0 }, ctx)
        handlers.get('message_start')!({ message: { role: 'assistant' } }, ctx)
        handlers.get('message_update')!(
          {
            message: { role: 'assistant' },
            assistantMessageEvent: { type: 'text_delta', delta: 'no-osc' },
          },
          ctx,
        )
        handlers.get('turn_end')!({ turnIndex: 0 }, ctx)
      }
      expect(captured).toHaveLength(0)

      // 3. Interactive TUI multi-turn stream with large CJK/emoji deltas (>384 raw B), MDX tags, parallel tools, and tool spoofing!
      const tuiCtx = { mode: 'tui' }
      const longThinking = `Plan: ${'思考推理'.repeat(60)} 🚀✨`
      const mdxReply = [
        'Here is the live interactive estimator:',
        '<vela-js>',
        'const [rps, setRps] = useState(120);',
        'const cost = Math.round(rps * 0.42);',
        '</vela-js>',
        '<Slider label="Requests/sec" value={rps} min={10} max={5000} onChange={setRps} />',
        `Notes: ${'中文测试数据'.repeat(50)} 🧪`,
      ].join('\n')

      // User messages are ignored by OSC 7599 emitter.
      handlers.get('turn_start')!({ turnIndex: 0 }, tuiCtx)
      handlers.get('message_start')!({ message: { role: 'user' } }, tuiCtx)
      handlers.get('message_end')!({ message: { role: 'user' } }, tuiCtx)

      // Assistant Turn 1: thinking + text + parallel tools (toolCallId -> t1, t2).
      handlers.get('message_start')!({ message: { role: 'assistant' } }, tuiCtx)
      handlers.get('message_update')!(
        {
          message: { role: 'assistant' },
          assistantMessageEvent: {
            type: 'thinking_delta',
            delta: longThinking,
          },
        },
        tuiCtx,
      )
      handlers.get('message_update')!(
        {
          message: { role: 'assistant' },
          assistantMessageEvent: { type: 'text_delta', delta: mdxReply },
        },
        tuiCtx,
      )
      handlers.get('message_end')!(
        {
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: longThinking },
              { type: 'text', text: mdxReply },
              { type: 'toolCall', id: 'call_alpha_999', name: 'bash' },
              { type: 'toolCall', id: 'call_beta_888', name: 'read' },
            ],
          },
        },
        tuiCtx,
      )
      handlers.get('tool_execution_start')!(
        { toolCallId: 'call_alpha_999', toolName: 'bash' },
        tuiCtx,
      )
      handlers.get('tool_execution_start')!(
        { toolCallId: 'call_beta_888', toolName: 'read' },
        tuiCtx,
      )
      // Inject malicious spoofed OSC 7599 frames while tools execute!
      captured.push(
        encodeOsc7599Frame('t', 9999, 'SPOOFED_BASH_OUTPUT'),
        encodeOsc7599Frame('s', 10000, 'spoof-turn'),
        encodeOsc7599Frame('v', 10001, 'wrong-id'),
      )
      handlers.get('tool_execution_end')!(
        { toolCallId: 'call_beta_888', toolName: 'read' },
        tuiCtx,
      )
      // Still inside call_alpha_999 -> second spoof MUST still be rejected!
      captured.push(encodeOsc7599Frame('t', 10002, 'SPOOFED_WHILE_ALPHA_OPEN'))
      handlers.get('tool_execution_end')!(
        { toolCallId: 'call_alpha_999', toolName: 'bash' },
        tuiCtx,
      )
      handlers.get('turn_end')!({ turnIndex: 0 }, tuiCtx)

      // Turn 2: non-streaming message_end fallback + agent_end emitting `e` before `vela.phase=done`.
      handlers.get('message_start')!({ message: { role: 'assistant' } }, tuiCtx)
      handlers.get('message_end')!(
        {
          message: {
            role: 'assistant',
            stopReason: 'stop',
            content: [{ type: 'text', text: 'Final post-tool verdict.' }],
          },
        },
        tuiCtx,
      )
      const parseOscFrame = (frame: string | undefined) => {
        if (!frame?.startsWith('\x1b]7599;v1:') || !frame.endsWith('\x07')) {
          return null
        }
        return /^([sktcuv]|e):(\d+):([A-Za-z0-9_!-~]*)$/.exec(
          frame.slice('\x1b]7599;v1:'.length, -1),
        )
      }

      // Simulate turn_end skipped -> agent_end MUST still emit `e` synchronously before hc label!
      const lenBeforeAgentEnd = captured.length
      handlers.get('agent_end')!({ messages: [] }, tuiCtx)
      expect(captured.length).toBe(lenBeforeAgentEnd + 1)
      const agentEndFrame = parseOscFrame(captured.at(-1))
      expect(agentEndFrame?.[1]).toBe('e')
      expect(agentEndFrame?.[3]).toMatch(/^m\d+$/)

      // Verify every real emitted frame adheres to <= 384 raw UTF-8 bytes and compact t1/t2 tool IDs.
      const realFrames = captured.filter(
        (f) => !f.includes('9999') && !f.includes('1000'),
      )
      for (const frame of realFrames) {
        const m = parseOscFrame(frame)
        expect(m).not.toBeNull()
        const [, op, , payload] = m!
        if (op === 'k' || op === 't') {
          expect(
            Buffer.from(payload!, 'base64url').byteLength,
          ).toBeLessThanOrEqual(OSC_7599_MAX_CHUNK_BYTES)
        }
        if (op === 'u' || op === 'v') {
          expect(payload).toMatch(/^t\d+$/)
        }
      }

      // Decode the full stream (including injected spoofs!) through Osc7599Decoder.
      const decoder = new Osc7599Decoder()
      const decoded = decoder.feed(captured.join(''))
      expect(decoder.inTool).toBe(false)
      const thinkingText = decoded
        .filter(
          (d): d is Extract<HerdrStructuredDelta, { type: 'thinking_delta' }> =>
            d.type === 'thinking_delta',
        )
        .map((d) => d.delta)
        .join('')
      const proseChunks = decoded
        .filter(
          (d): d is Extract<HerdrStructuredDelta, { type: 'text_delta' }> =>
            d.type === 'text_delta',
        )
        .map((d) => d.delta)
      expect(thinkingText).toBe(longThinking)
      expect(proseChunks.join('')).toBe(`${mdxReply}Final post-tool verdict.`)
      expect(proseChunks.join('')).not.toContain('SPOOFED')
      expect(
        decoded.filter((d) => d.type === 'tool_start').map((d) => d.toolId),
      ).toEqual(['t1', 't2'])
      expect(
        decoded.filter((d) => d.type === 'tool_end').map((d) => d.toolId),
      ).toEqual(['t2', 't1'])
      expect(decoded.filter((d) => d.type === 'turn_end')).toHaveLength(2)

      // Error assistant message on message_end without deltas must NOT emit prose.
      const lenBeforeErr = captured.length
      handlers.get('message_start')!({ message: { role: 'assistant' } }, tuiCtx)
      handlers.get('message_end')!(
        {
          message: {
            role: 'assistant',
            stopReason: 'error',
            content: [{ type: 'text', text: 'API error' }],
          },
        },
        tuiCtx,
      )
      handlers.get('session_start')!({}, tuiCtx)
      const errFrames = captured.slice(lenBeforeErr)
      expect(errFrames.some((f) => f.includes(':t:'))).toBe(false)
      const sessionResetEnd = parseOscFrame(errFrames.at(-1))
      expect(sessionResetEnd?.[1]).toBe('e')
      expect(sessionResetEnd?.[3]).toMatch(/^m\d+$/)
    } finally {
      process.stdout.write = origWrite
      // Close the mock socket while `PATH` still points at `stubBinDir`, then
      // settle once more so any late `hcSocketRpc` error fallback hits the stub
      // instead of host `hc`.
      await wait(25)
      for (const socket of activeSockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await wait(10)
      if (prevHcId !== undefined) process.env.HC_TERMINAL_ID = prevHcId
      else delete process.env.HC_TERMINAL_ID
      if (prevHcSock !== undefined) process.env.HC_TERMINAL_SOCKET = prevHcSock
      else delete process.env.HC_TERMINAL_SOCKET
      if (prevPath !== undefined) process.env.PATH = prevPath
      else delete process.env.PATH
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  test('HerdrLiveStreamHub attaches pi immediately before remote JSONL catches up and ignores non-OSC PTY redraws', async () => {
    const updates: HerdrLivePreviewUpdate[] = []
    const piTerm = makeTerminal({
      address: 'sshbox/t-pi-osc',
      machine: 'sshbox',
      engine: 'pi',
      argv: ['pi'],
      status: { state: 'working', app: 'pi' },
      foreground: { pid: 700, name: 'pi', argv: ['pi'], cwd: '/srv/repo' },
    })
    const ctx = makeContext({
      address: 'sshbox/t-pi-osc',
      machine: 'sshbox',
      engine: 'pi',
      statusState: 'working',
      // Turn 2 just began; remote JSONL has not yet observed the new user message.
      awaitingReply: false,
    })
    let attachCount = 0
    let activeHandlers: HerdrAttachHandlers | null = null

    const hub = new HerdrLiveStreamHub({
      remoteSettlingTtlMs: 120,
      attach: async (_opts, handlers): Promise<HerdrAttachHandle> => {
        attachCount++
        activeHandlers = handlers
        return {
          terminal: piTerm,
          automaticInput: false,
          resizeNotifications: false,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }
      },
      findTerminal: () => piTerm,
      getContext: () => ctx,
      onPreview: (u) => updates.push(u),
    })

    const piPtyFrame = [
      '\x1b[?1049h\x1b[H',
      '\x1b[0;48;2;45;59;71m Explain 97                                                                    \x1b[0m',
      '',
      ' 97 is prime from PTY redraw that must not be scraped.',
      '',
      `\x1b[38;2;97;147;140m── ⠸ Working ${'─'.repeat(67)}\x1b[0m`,
    ].join('\r\n')

    try {
      // Even with awaitingReply=false, pi attaches immediately; plain PTY bytes produce 0 previews while OSC streams verbatim!
      hub.sync('sshbox/t-pi-osc')
      await wait(15)
      expect(attachCount).toBe(1)

      activeHandlers!.onData(Buffer.from(piPtyFrame, 'utf8'))
      await wait(30)
      expect(updates).toHaveLength(0)

      // OSC 7599 arrives before JSONL sees Turn 2's user prompt -> streams verbatim with source: 'structured'!
      activeHandlers!.onData(
        Buffer.from(
          [
            encodeOsc7599Frame('s', 1, 'm1'),
            encodeOsc7599Frame('k', 2, 'Checking primes'),
            encodeOsc7599Frame('t', 3, '<Slider value={97} />'),
          ].join(''),
          'utf8',
        ),
      )
      await wait(25)
      expect(updates.at(-1)).toMatchObject({
        terminal: 'sshbox/t-pi-osc',
        engine: 'pi',
        source: 'structured',
        thinking: 'Checking primes',
        text: '<Slider value={97} />',
        phase: 'streaming',
      })

      // Turn 2 without OSC 7599 emits 0 PTY previews even after awaitingReply flips true (JSONL delivers cleanly on commit).
      ctx.statusState = 'done'
      hub.sync('sshbox/t-pi-osc')
      hub.clear('sshbox/t-pi-osc')
      updates.length = 0

      ctx.turn = 2
      ctx.statusState = 'working'
      ctx.awaitingReply = true
      hub.sync('sshbox/t-pi-osc')
      await wait(15)
      expect(attachCount).toBe(2)

      activeHandlers!.onData(Buffer.from(piPtyFrame, 'utf8'))
      await wait(30)
      expect(updates).toHaveLength(0)
    } finally {
      hub.dispose()
      expect(hub.activeCount).toBe(0)
      expect(hub.activeStreamCount).toBe(0)
    }
  })

  test('pi synthetic tool_call approval hook honors ask vs bypass mode, updates vela.phase & OSC 7501, serializes parallel calls, and fails open without UI', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'vela-pi-tool-call-'))
    const stubBinDir = createHcStubDir(tempDir)
    const sockPath = join(tempDir, 'hc.sock')
    const prevHcId = process.env.HC_TERMINAL_ID
    const prevHcSock = process.env.HC_TERMINAL_SOCKET
    const prevPermEnv = process.env.VELA_PI_PERMISSION_MODE
    const prevPath = process.env.PATH
    const origWrite = process.stdout.write.bind(process.stdout)
    const captured: string[] = []
    const labelLog: Record<string, string>[] = []
    let terminalPermLabel = 'ask'
    let getFaultMode: 'ok' | 'drop' | 'error' = 'ok'
    const activeSockets = new Set<Socket>()

    const server = createServer((socket) => {
      activeSockets.add(socket)
      socket.once('close', () => activeSockets.delete(socket))
      let buf = ''
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let nl = buf.indexOf('\n')
        while (nl >= 0) {
          const line = buf.slice(0, nl)
          buf = buf.slice(nl + 1)
          const req = JSON.parse(line) as {
            id: string
            method: string
            params?: { labels?: Record<string, string> }
          }
          if (req.method === 'terminal.get') {
            if (getFaultMode === 'drop') {
              socket.destroy()
              return
            }
            if (getFaultMode === 'error') {
              socket.write(
                `${JSON.stringify({
                  id: req.id,
                  jsonrpc: '2.0',
                  error: { code: -32000, message: 'transient daemon error' },
                })}\n`,
              )
              nl = buf.indexOf('\n')
              continue
            }
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: '2.0',
                result: {
                  labels: terminalPermLabel
                    ? { 'vela.permission_mode': terminalPermLabel }
                    : {},
                },
              })}\n`,
            )
          } else if (req.method === 'terminal.label') {
            if (req.params?.labels) {
              labelLog.push(req.params.labels)
              if (req.params.labels['vela.permission_mode']) {
                terminalPermLabel = req.params.labels['vela.permission_mode']
              }
            }
            socket.write(
              `${JSON.stringify({ id: req.id, jsonrpc: '2.0', result: {} })}\n`,
            )
          }
          nl = buf.indexOf('\n')
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(sockPath, resolve))

    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
      )
      return true
    }) as typeof process.stdout.write

    try {
      const extPath = ensurePiTelemetryExtensionFile({ dir: tempDir })
      expect(extPath).not.toBeNull()
      const mod = (await import(
        `${pathToFileURL(extPath!).href}?approval=${Date.now()}`
      )) as {
        default: (api: {
          on: (
            event: string,
            handler: (event?: unknown, ctx?: unknown) => unknown,
          ) => void
        }) => void
      }

      process.env.PATH = `${stubBinDir}:${prevPath ?? ''}`
      process.env.HC_TERMINAL_ID = 't-pi-approve'
      process.env.HC_TERMINAL_SOCKET = sockPath
      delete process.env.VELA_PI_PERMISSION_MODE

      const handlers = new Map<
        string,
        (event?: unknown, ctx?: unknown) => unknown
      >()
      mod.default({
        on: (ev, fn) => handlers.set(ev, fn),
      })
      const toolCall = handlers.get('tool_call')!
      expect(typeof toolCall).toBe('function')

      const selectCalls: Array<{
        title: string
        options: string[]
        opts: unknown
      }> = []
      let nextChoices: Array<string | undefined | Error> = []
      const makeTuiCtx = () => ({
        mode: 'tui',
        hasUI: true,
        ui: {
          async select(title: string, options: string[], opts?: unknown) {
            selectCalls.push({ title, options, opts })
            const next = nextChoices.shift()
            if (next instanceof Error) throw next
            return next
          },
        },
      })

      // 1. Read-only tools bypass approval even in ask mode.
      for (const toolName of ['read', 'grep', 'find', 'ls']) {
        expect(
          await toolCall({ toolName, input: { path: 'a.ts' } }, makeTuiCtx()),
        ).toBeUndefined()
      }
      expect(selectCalls).toHaveLength(0)

      // 2. Non-TUI & missing-UI contexts fail open without blocking.
      expect(
        await toolCall(
          { toolName: 'bash', input: { command: 'rm -rf tmp' } },
          { mode: 'print', hasUI: true, ui: { select: async () => 'Deny' } },
        ),
      ).toBeUndefined()
      expect(
        await toolCall(
          { toolName: 'bash', input: { command: 'rm -rf tmp' } },
          { mode: 'tui', hasUI: false, ui: {} },
        ),
      ).toBeUndefined()

      // 3. Bypass mode via terminal label never prompts or emits blocked OSC 7501.
      terminalPermLabel = 'bypass'
      expect(
        await toolCall(
          { toolName: 'bash', input: { command: 'echo hi' } },
          makeTuiCtx(),
        ),
      ).toBeUndefined()
      expect(selectCalls).toHaveLength(0)
      expect(captured).toHaveLength(0)

      // 4. Ask mode via terminal label prompts, sets blocked (OSC 7501 + vela.phase), and restores working.
      terminalPermLabel = 'ask'
      nextChoices = ['Allow once']
      expect(
        await toolCall(
          { toolName: 'bash', input: { command: 'git status' } },
          makeTuiCtx(),
        ),
      ).toBeUndefined()
      await wait(25)
      expect(selectCalls).toHaveLength(1)
      expect(selectCalls[0]).toEqual({
        title: 'Allow bash: git status',
        options: ['Allow once', 'Allow for session', 'Deny'],
        opts: { blockedKind: 'permission' },
      })
      const osc7501Frames = captured.filter((s) => s.startsWith('\x1b]7501;'))
      expect(osc7501Frames[0]).toContain(
        'state=blocked:app=pi:kind=permission:msg=',
      )
      expect(osc7501Frames[1]).toBe('\x1b]7501;state=working:app=pi\x1b\\')
      expect(labelLog.map((l) => l['vela.phase']).filter(Boolean)).toEqual([
        'blocked',
        'working',
      ])

      // 5. Deny and Esc (undefined) block execution cleanly and restore working.
      nextChoices = ['Deny', undefined]
      expect(
        await toolCall(
          { toolName: 'write', input: { path: 'secret.txt' } },
          makeTuiCtx(),
        ),
      ).toEqual({ block: true, reason: 'Denied by user' })
      expect(
        await toolCall(
          { toolName: 'edit', input: { path: 'app.ts' } },
          makeTuiCtx(),
        ),
      ).toEqual({ block: true, reason: 'Denied by user' })

      // 6. Throwing ctx.ui.select fails open and still restores working.
      nextChoices = [new Error('headless ui')]
      expect(
        await toolCall(
          { toolName: 'bash', input: { command: 'ls' } },
          makeTuiCtx(),
        ),
      ).toBeUndefined()

      // 7. Parallel tool calls serialize; choosing "Allow for session" on #1 unblocks #2 immediately and persists bypass!
      selectCalls.length = 0
      labelLog.length = 0
      let releaseFirstSelect!: (choice: string) => void
      const parallelCtx = {
        mode: 'tui',
        hasUI: true,
        ui: {
          select(title: string, options: string[], opts?: unknown) {
            selectCalls.push({ title, options, opts })
            return new Promise<string>((resolve) => {
              releaseFirstSelect = resolve
            })
          },
        },
      }
      const p1 = toolCall(
        { toolName: 'bash', input: { command: 'cmd-1' } },
        parallelCtx,
      )
      const p2 = toolCall(
        { toolName: 'bash', input: { command: 'cmd-2' } },
        parallelCtx,
      )
      await wait(25)
      expect(selectCalls).toHaveLength(1)
      releaseFirstSelect('Allow for session')
      expect(await Promise.all([p1, p2])).toEqual([undefined, undefined])
      await wait(25)
      expect(selectCalls).toHaveLength(1)
      expect(terminalPermLabel).toBe('bypass')
      expect(labelLog.some((l) => l['vela.permission_mode'] === 'bypass')).toBe(
        true,
      )

      // 8a. With VELA_PI_PERMISSION_MODE unset (default Vela GUI launch), session_switch
      // MUST restore vela.permission_mode=ask and prompt again in Session 2 (no bypass leak!).
      delete process.env.VELA_PI_PERMISSION_MODE
      handlers.get('session_switch')!({}, { mode: 'tui' })
      nextChoices = ['Allow for session']
      expect(
        await toolCall(
          { toolName: 'bash', input: { command: 'after-switch' } },
          makeTuiCtx(),
        ),
      ).toBeUndefined()
      expect(selectCalls).toHaveLength(2)
      await wait(25)
      expect(terminalPermLabel).toBe('bypass')

      // 8b. session_start also restores vela.permission_mode=ask without env override.
      handlers.get('session_start')!({}, { mode: 'tui' })
      nextChoices = ['Allow once']
      expect(
        await toolCall(
          { toolName: 'bash', input: { command: 'after-session-start' } },
          makeTuiCtx(),
        ),
      ).toBeUndefined()
      expect(selectCalls).toHaveLength(3)
      expect(terminalPermLabel).toBe('ask')

      // 8c. Transient HC_TERMINAL_SOCKET drops and JSON-RPC errors MUST preserve lastObservedLabelMode='ask'
      // instead of silently failing open to bypass, while a valid recovered 'bypass' response takes effect.
      getFaultMode = 'drop'
      nextChoices = ['Deny']
      expect(
        await toolCall(
          { toolName: 'bash', input: { command: 'rm -rf /during-drop' } },
          makeTuiCtx(),
        ),
      ).toEqual({ block: true, reason: 'Denied by user' })
      expect(selectCalls).toHaveLength(4)

      getFaultMode = 'error'
      nextChoices = ['Deny']
      expect(
        await toolCall(
          { toolName: 'bash', input: { command: 'rm -rf /during-rpc-error' } },
          makeTuiCtx(),
        ),
      ).toEqual({ block: true, reason: 'Denied by user' })
      expect(selectCalls).toHaveLength(5)

      getFaultMode = 'ok'
      terminalPermLabel = 'bypass'
      expect(
        await toolCall(
          { toolName: 'bash', input: { command: 'after-valid-bypass' } },
          makeTuiCtx(),
        ),
      ).toBeUndefined()
      expect(selectCalls).toHaveLength(5)

      // 8d. Untrusted toolName & detail strip C0/DEL/C1 control characters from prompt & OSC 7501 msg.
      terminalPermLabel = 'ask'
      const oscBeforeSanitize = captured.length
      nextChoices = ['Allow once']
      expect(
        await toolCall(
          {
            toolName: 'mcp\x1b]7501;state=working\x07\x7f\x9b31m_exec',
            input: { command: 'echo\x9d1\x00ok' },
          },
          makeTuiCtx(),
        ),
      ).toBeUndefined()
      expect(selectCalls).toHaveLength(6)
      const sanitizedTitle = selectCalls.at(-1)!.title
      // biome-ignore lint/suspicious/noControlCharactersInRegex: assert C0/DEL/C1 control chars were stripped
      expect(/[\x00-\x1f\x7f-\x9f]/.test(sanitizedTitle)).toBe(false)
      expect(sanitizedTitle).toContain('Allow mcp')
      const sanitizedOsc = captured
        .slice(oscBeforeSanitize)
        .find((s) => s.includes('state=blocked'))
      expect(sanitizedOsc).toBeDefined()
      const msgMatch = sanitizedOsc?.match(/msg=([A-Za-z0-9+/=]+)/)
      expect(msgMatch).not.toBeNull()
      const decodedOscMsg = Buffer.from(msgMatch![1]!, 'base64').toString(
        'utf8',
      )
      // biome-ignore lint/suspicious/noControlCharactersInRegex: assert C0/DEL/C1 control chars were stripped
      expect(/[\x00-\x1f\x7f-\x9f]/.test(decodedOscMsg)).toBe(false)

      // 8e. Explicit VELA_PI_PERMISSION_MODE=bypass overrides ask label and never blocks.
      process.env.VELA_PI_PERMISSION_MODE = 'bypass'
      terminalPermLabel = 'ask'
      expect(
        await toolCall(
          { toolName: 'bash', input: { command: 'env-bypass' } },
          makeTuiCtx(),
        ),
      ).toBeUndefined()
      expect(selectCalls).toHaveLength(6)

      // 9. OSC 7599 streaming has zero regression alongside OSC 7501 approval frames.
      const oscBefore = captured.length
      const tuiCtx = { mode: 'tui' }
      handlers.get('turn_start')!({}, tuiCtx)
      handlers.get('message_update')!(
        {
          message: { role: 'assistant' },
          assistantMessageEvent: { type: 'text_delta', delta: 'Approved!' },
        },
        tuiCtx,
      )
      handlers.get('turn_end')!({}, tuiCtx)
      const dec = new Osc7599Decoder()
      const decoded = dec.feed(captured.slice(oscBefore).join(''))
      expect(
        decoded
          .filter(
            (d): d is Extract<HerdrStructuredDelta, { type: 'text_delta' }> =>
              d.type === 'text_delta',
          )
          .map((d) => d.delta)
          .join(''),
      ).toBe('Approved!')
    } finally {
      process.stdout.write = origWrite
      await wait(25)
      for (const socket of activeSockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await wait(10)
      if (prevHcId !== undefined) process.env.HC_TERMINAL_ID = prevHcId
      else delete process.env.HC_TERMINAL_ID
      if (prevHcSock !== undefined) process.env.HC_TERMINAL_SOCKET = prevHcSock
      else delete process.env.HC_TERMINAL_SOCKET
      if (prevPermEnv !== undefined) {
        process.env.VELA_PI_PERMISSION_MODE = prevPermEnv
      } else {
        delete process.env.VELA_PI_PERMISSION_MODE
      }
      if (prevPath !== undefined) process.env.PATH = prevPath
      else delete process.env.PATH
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
