import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type BridgeServer, createBridgeServer } from '../src/bridge/server.ts'
import { HerdrLiveStreamHub } from '../src/main/herdr/live-stream-hub.ts'
import { encodeOsc7599Frame } from '../src/main/herdr/osc-7599.ts'
import { encodePiCwd } from '../src/main/herdr/parsers/normalize.ts'
import { HerdrTranscriptService } from '../src/main/herdr/transcript-service.ts'
import type { Message } from '../src/shared/bridge.ts'
import {
  projectLivePreviewDisplay,
  projectMarkdownDisplaySegments,
} from '../src/shared/display-projection/index.ts'
import type {
  CanonicalDisplaySegment,
  CanonicalProjectInline,
} from '../src/shared/display-projection/types.ts'
import type {
  HerdrLivePreview,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'
import {
  projectCanonicalTurns,
  withCanonicalTurns,
} from '../src/shared/herdr-projectors/turn-merge.ts'
import { formatUiTurnPrompt } from '../src/shared/intelligent-ui/ui-turn-contract.ts'
import {
  HerdrLivePreviewSchema,
  HerdrTranscriptStateSchema,
} from '../src/shared/protocol/herdr-wire-schemas.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'

const activeServices: HerdrTranscriptService[] = []
const activeHubs: HerdrLiveStreamHub[] = []
const activeBridges: BridgeServer[] = []
const activeCores: FakeHerdrCore[] = []
const activeSockets: WebSocket[] = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const ws of activeSockets.splice(0)) {
    try {
      ws.close()
    } catch {
      // Ignore already closed sockets.
    }
  }
  for (const bridge of activeBridges.splice(0)) {
    await bridge.dispose()
  }
  for (const core of activeCores.splice(0)) {
    await core.close()
  }
  for (const hub of activeHubs.splice(0)) {
    hub.dispose()
  }
  for (const svc of activeServices.splice(0)) {
    svc.dispose()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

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
    cols: 120,
    rows: 36,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'idle', app: 'pi' },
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

describe('Projects v2 project_inline tokens and structured cards', () => {
  test('parses [[thread:<id>]] outside fences, holds back partial streaming tokens, and parses proposal/P2P cards', () => {
    const md = [
      'Spawned [[thread:th-backend]] and [[thread:mbp/t9x|iOS Parity]] for parallel work.',
      'Inline code `[[thread:ignore-inline]]` and escaped \\[[thread:ignore-escaped]] stay prose.',
      '',
      '```txt',
      '[[thread:ignore-fence]]',
      '```',
      '',
      '```vela-project-propose',
      JSON.stringify({
        proposalId: 'prop-1',
        projectSlug: 'vela',
        title: 'Start new threads',
        status: 'pending',
        items: [
          {
            itemId: 'i-1',
            title: 'Build H1 projector',
            prompt: 'Implement display-projection',
            engine: 'claude',
            status: 'pending',
          },
          {
            itemId: 'i-2',
            title: 'Wire iOS Swift tests',
            prompt: 'Add Codable parity tests',
            engine: 'codex',
          },
        ],
      }),
      '```',
      '',
      '```vela-project-p2p',
      JSON.stringify({
        requestId: 'p2p-1',
        fromProject: 'vela',
        toProject: 'website',
        mode: 'ask',
        messageBody: 'Ready to sync v0.15 docs?',
        correlationId: 'corr-9',
        hop: 1,
        status: 'pending',
      }),
      '```',
    ].join('\n')

    const result = projectMarkdownDisplaySegments(md, {
      baseId: 'proj',
      streaming: false,
    })

    const inlineTokens = result.displaySegments
      .filter(
        (
          s,
        ): s is Extract<CanonicalDisplaySegment, { kind: 'project_inline' }> =>
          s.kind === 'project_inline',
      )
      .map((s) => s.inline)

    expect(inlineTokens).toEqual<CanonicalProjectInline[]>([
      {
        kind: 'thread_pill',
        threadId: 'th-backend',
        raw: '[[thread:th-backend]]',
      },
      {
        kind: 'thread_pill',
        threadId: 'mbp/t9x',
        label: 'iOS Parity',
        raw: '[[thread:mbp/t9x|iOS Parity]]',
      },
      {
        kind: 'propose_threads_card',
        proposalId: 'prop-1',
        projectSlug: 'vela',
        title: 'Start new threads',
        status: 'pending',
        items: [
          {
            itemId: 'i-1',
            title: 'Build H1 projector',
            prompt: 'Implement display-projection',
            engine: 'claude',
            status: 'pending',
          },
          {
            itemId: 'i-2',
            title: 'Wire iOS Swift tests',
            prompt: 'Add Codable parity tests',
            engine: 'codex',
          },
        ],
      },
      {
        kind: 'p2p_approval_card',
        requestId: 'p2p-1',
        fromProject: 'vela',
        toProject: 'website',
        mode: 'ask',
        messageBody: 'Ready to sync v0.15 docs?',
        correlationId: 'corr-9',
        hop: 1,
        status: 'pending',
      },
    ])

    // Raw [[thread:th-backend]] must NOT leak into prose segments.
    for (const seg of result.displaySegments) {
      if (seg.kind === 'prose') {
        expect(seg.markdown).not.toContain('[[thread:th-backend]]')
        expect(seg.markdown).not.toContain('[[thread:mbp/t9x|iOS Parity]]')
      }
    }
    expect(result.plainPreview).toContain('th-backend')
    expect(result.plainPreview).toContain('iOS Parity')
    expect(result.plainPreview).not.toContain('[[thread:th-backend]]')
    expect(result.plainPreview).not.toContain('[[thread:mbp/t9x')
    expect(result.plainPreview).toContain('[[thread:ignore-inline]]')

    // Streaming holds back partial `[[thread:th-` at EOF cleanly.
    const streamingPartial = projectMarkdownDisplaySegments(
      'Check [[thread:th-open',
      { baseId: 'proj-stream', streaming: true },
    )
    expect(streamingPartial.displaySegments).toEqual([
      { kind: 'prose', id: 'proj-stream:prose:0', markdown: 'Check' },
    ])

    // Unclosed streaming project-card JSON envelope is held back cleanly; invalid closed JSON falls back to `code`.
    const streamingPropose = projectMarkdownDisplaySegments(
      'Thinking...\n\n```vela-project-propose\n{"proposalId":"p1"',
      { baseId: 'proj-stream-card', streaming: true },
    )
    expect(streamingPropose.displaySegments).toEqual([
      {
        kind: 'prose',
        id: 'proj-stream-card:prose:0',
        markdown: 'Thinking...',
      },
    ])

    const invalidClosedPropose = projectMarkdownDisplaySegments(
      '```vela-project-propose\n{not valid json}\n```',
      { baseId: 'proj-bad-card', streaming: false },
    )
    expect(invalidClosedPropose.displaySegments[0]).toMatchObject({
      kind: 'code',
      lang: 'vela-project-propose',
      isClosed: true,
    })

    // Tool-emitted proposal/P2P JSON outputs and raw unfenced HTML/SVG documents + unsafe image sanitization.
    const rawHtmlAndToolMsg: Message = {
      id: 'm-extra',
      sessionId: 's-extra',
      role: 'assistant',
      text: [
        'See ![bad](vela-artifact://deadbeef) and ![good](https://example.com/ok.png).',
        '',
        '<!DOCTYPE html>',
        '<html>',
        '<head><title>Unfenced Doc</title></head>',
        '<body><h1>Hello</h1><p>Raw standalone HTML document.</p></body>',
        '</html>',
        '',
        '```html',
        '<!DOCTYPE html>',
        '<html>',
        '<body><h1>Streaming Board</h1>',
      ].join('\n'),
      tools: [
        {
          id: 't-prop',
          name: 'bash',
          status: 'done',
          output: JSON.stringify({
            kind: 'propose_threads_card',
            proposalId: 'tool-prop-1',
            items: [
              {
                itemId: 'item-1',
                title: 'Run benchmarks',
                prompt: 'Benchmark display projection',
              },
            ],
          }),
        },
      ],
      createdAt: '2026-12-26T00:00:00.000Z',
    }
    const [extraTurn] = projectCanonicalTurns([rawHtmlAndToolMsg])
    const extraSegs = extraTurn!.displaySegments!
    const firstProse = extraSegs.find((s) => s.kind === 'prose')
    expect(firstProse?.kind).toBe('prose')
    if (firstProse?.kind === 'prose') {
      expect(firstProse.markdown).not.toContain('vela-artifact://')
      expect(firstProse.markdown).toContain('bad')
      expect(firstProse.markdown).toContain(
        '![good](https://example.com/ok.png)',
      )
    }
    expect(
      extraSegs.some(
        (s) =>
          s.kind === 'artifact_card' &&
          s.card.kind === 'html' &&
          s.card.title === 'Unfenced Doc',
      ),
    ).toBe(true)
    expect(
      extraSegs.some(
        (s) =>
          s.kind === 'project_inline' &&
          s.inline.kind === 'propose_threads_card' &&
          s.inline.proposalId === 'tool-prop-1',
      ),
    ).toBe(true)

    // Streaming unclosed HTML artifact fence emits isStreaming: true card immediately.
    const streamingHtml = projectMarkdownDisplaySegments(
      'Building:\n\n```html\n<!DOCTYPE html>\n<html>\n<body><h1>Streaming Board</h1>',
      { baseId: 'stream-html', streaming: true },
    )
    expect(streamingHtml.displaySegments[1]).toMatchObject({
      kind: 'artifact_card',
      card: {
        kind: 'html',
        title: 'Streaming Board',
        isStreaming: true,
      },
    })

    // Oversized container-nested quoted fence (> 36 lines) offloads safely to artifact_card.
    const hugeQuotedLines = [
      '> Quoted huge code:',
      '> ```ts',
      ...Array.from({ length: 45 }, (_, i) => `> const line${i} = ${i}`),
      '> ```',
    ].join('\n')
    const hugeQuoted = projectMarkdownDisplaySegments(hugeQuotedLines, {
      baseId: 'q-huge',
      streaming: false,
    })
    expect(
      hugeQuoted.displaySegments.some(
        (s) =>
          s.kind === 'artifact_card' &&
          s.card.kind === 'code' &&
          s.card.lineCount === 45,
      ),
    ).toBe(true)
  })
})

describe('Host HerdrTranscriptService, HerdrLiveStreamHub, and Bridge WS integration', () => {
  test('populates displayText, displaySegments, and plainPreview on HerdrTranscriptService + HerdrLiveStreamHub + Bridge WS (leaks=0)', async () => {
    const homeDir = makeTempDir('vela-h1-home-')
    const workspaceDir = makeTempDir('vela-h1-repo-')
    const sessionId = 'pi-sess-h1'
    const encodedCwd = encodePiCwd(workspaceDir)
    const piDir = join(homeDir, '.pi', 'agent', 'sessions', encodedCwd)
    mkdirSync(piDir, { recursive: true })
    const transcriptPath = join(
      piDir,
      `2026-12-26T00-00-00-000Z_${sessionId}.jsonl`,
    )

    const userWire = formatUiTurnPrompt('Ship display projection')
    const assistantReply = [
      'Completed [[thread:th-h1]] for $5 to $10 with $E = mc^2$.',
      '',
      '```mermaid',
      'flowchart LR',
      '  Host --> Swift',
      '```',
    ].join('\n')

    writeFileSync(
      transcriptPath,
      `${[
        JSON.stringify({ type: 'session', id: sessionId, cwd: workspaceDir }),
        JSON.stringify({
          type: 'message',
          id: 'e1',
          parentId: null,
          timestamp: '2026-12-26T00:00:00.000Z',
          message: { role: 'user', content: userWire },
        }),
        JSON.stringify({
          type: 'message',
          id: 'e2',
          parentId: 'e1',
          timestamp: '2026-12-26T00:00:02.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: assistantReply }],
          },
        }),
      ].join('\n')}\n`,
      'utf8',
    )

    // 1. Direct HerdrTranscriptService check
    const terminal = makeTerminal({
      address: 't-pi-h1',
      cwd: workspaceDir,
      labels: { 'pi.session_file': transcriptPath },
      foreground: {
        pid: 101,
        name: 'pi',
        argv: ['pi'],
        cwd: workspaceDir,
      },
    })
    const snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/fake.sock',
      version: '0.1.23',
      coreName: 'local',
      features: [],
      terminals: [terminal],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }
    const service = new HerdrTranscriptService({
      homeDir,
      client: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        fileRead: async ({ path: p }) => {
          const text = readFileSync(p, 'utf8')
          const lines = text.split('\n').filter(Boolean).length
          return { text, first: 1, last: lines, lines }
        },
        machineExec: async () => ({
          stdout: '',
          stderr: '',
          stdoutBytes: new Uint8Array(),
          stderrBytes: new Uint8Array(),
          stdoutBase64: '',
          stderrBase64: '',
          code: 1,
          signal: null,
          truncated: false,
          timed_out: false,
          ms: 0,
        }),
      },
    })
    activeServices.push(service)

    const transcript = await service.getTranscript('t-pi-h1', false)
    const parsedState = HerdrTranscriptStateSchema.parse(transcript)
    expect(parsedState.canonicalTurns).toHaveLength(2)
    expect(parsedState.canonicalTurns![0]!.displayText).toBe(
      'Ship display projection',
    )
    expect(parsedState.canonicalTurns![0]!.plainPreview).toBe(
      'Ship display projection',
    )
    const assistantSegments = parsedState.canonicalTurns![1]!.displaySegments!
    expect(assistantSegments.map((s) => s.kind)).toEqual([
      'prose',
      'project_inline',
      'prose',
      'artifact_card',
    ])
    expect(parsedState.canonicalTurns![1]!.plainPreview).toContain('th-h1')
    expect(parsedState.canonicalTurns![1]!.plainPreview).toContain('$5 to $10')

    // 2. Direct HerdrLiveStreamHub check (OSC 7599 streaming -> HerdrLivePreviewSchema)
    const previews: HerdrLivePreview[] = []
    let onDataHandler: ((data: Uint8Array) => void) | null = null
    const liveTerminal = makeTerminal({
      address: 't-live',
      cwd: workspaceDir,
      status: { state: 'working', app: 'pi' },
    })
    const hub = new HerdrLiveStreamHub({
      localSettlingTtlMs: 50,
      emitCoalesceMs: 0,
      attach: async (_opts, handlers) => {
        onDataHandler = handlers.onData
        return {
          terminal: liveTerminal,
          automaticInput: false,
          resizeNotifications: false,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }
      },
      findTerminal: () => liveTerminal,
      getContext: () => ({
        address: 't-live',
        engine: 'pi',
        machine: null,
        state: 'live',
        statusState: 'working',
        turn: 2,
        watched: true,
        bound: true,
        awaitingReply: true,
        totalLines: 2,
        lastMessageId: 'e1',
      }),
      onPreview: (p) => previews.push(p),
    })
    activeHubs.push(hub)
    hub.sync('t-live')
    await waitFor(() => onDataHandler !== null, 2_000)

    const frame = Buffer.from(
      [
        encodeOsc7599Frame('s', 1, 'turn-2'),
        encodeOsc7599Frame(
          't',
          2,
          'Live update [[thread:th-stream]]\n\n| A | B',
        ),
      ].join(''),
      'utf8',
    )
    onDataHandler!(frame)
    expect(previews.length).toBeGreaterThanOrEqual(1)
    const live = HerdrLivePreviewSchema.parse(previews.at(-1)!)
    expect(live.displaySegments).toEqual([
      { kind: 'prose', id: 'live:t-live:2:prose:0', markdown: 'Live update' },
      {
        kind: 'project_inline',
        id: 'live:t-live:2:proj:0',
        inline: {
          kind: 'thread_pill',
          threadId: 'th-stream',
          raw: '[[thread:th-stream]]',
        },
      },
    ])
    expect(live.plainPreview).toBe('Live update th-stream')

    // Clear preview omits displaySegments/plainPreview cleanly.
    const emptyLive = projectLivePreviewDisplay(null, {
      terminal: 't-live',
      turn: 2,
    })
    expect(emptyLive).toEqual({})

    // 3. Real Bridge WS round-trip over FakeHerdrCore verifying JSON wire payload
    const core = new FakeHerdrCore()
    core.terminals.set(
      't-bridge',
      makeTerminalRecord('t-bridge', {
        engine: 'pi',
        cwd: workspaceDir,
        labels: { 'pi.session_file': transcriptPath },
        foreground: {
          pid: 101,
          name: 'pi',
          argv: ['pi'],
          cwd: workspaceDir,
        },
      }),
    )
    await core.listen()
    activeCores.push(core)

    const bridgeCfgDir = makeTempDir('vela-h1-bridge-')
    const bridge = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'H1 Test Host',
      configOptions: { configPath: join(bridgeCfgDir, 'mobile-bridge.json') },
      herdrOptions: { socketPath: core.socketPath, home: homeDir },
      userDataDir: bridgeCfgDir,
      enableVelaDaemon: false,
      isHerdrFrontmost: async () => false,
      notificationEnv: {},
    })
    activeBridges.push(bridge)
    await waitFor(
      () => bridge.runtime.client.getSnapshot().connection === 'connected',
      3_000,
    )

    const wsUrl = `${bridge.baseUrl.replace(/^http/, 'ws')}/v1/ws`
    const ws = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${bridge.config.token}` },
    } as unknown as string[])
    activeSockets.push(ws)
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.addEventListener('open', () => resolveOpen(), { once: true })
      ws.addEventListener('error', (err) => rejectOpen(err), { once: true })
    })

    const resPromise = new Promise<Record<string, unknown>>((resolveRes) => {
      const onMsg = (ev: MessageEvent) => {
        const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>
        if (parsed.type === 'res' && parsed.id === 'req-h1') {
          ws.removeEventListener('message', onMsg)
          resolveRes(parsed)
        }
      }
      ws.addEventListener('message', onMsg)
    })
    ws.send(
      JSON.stringify({
        type: 'req',
        id: 'req-h1',
        scope: 'herdr',
        payload: {
          method: 'getTranscript',
          terminal: 't-bridge',
          watch: false,
        },
      }),
    )
    const wireRes = await resPromise
    expect(wireRes.ok).toBe(true)
    const wireState = HerdrTranscriptStateSchema.parse(wireRes.data)
    expect(wireState.canonicalTurns).toHaveLength(2)
    expect(wireState.canonicalTurns![1]!.displaySegments?.length).toBe(4)

    // Sanity check withCanonicalTurns helper directly too.
    const manual = withCanonicalTurns(transcript)
    expect(manual.canonicalTurns![1]!.plainPreview).toContain('th-h1')
  })

  test('retains latest deliverable write and preserves ref-link defs across structural segment boundaries', () => {
    // 1. Last-wins deduplication for repeated tool writes to the same deliverable path
    const [latestTurn] = projectCanonicalTurns(
      [
        {
          id: 'm-latest',
          sessionId: 's-latest',
          role: 'assistant',
          text: 'Updated both deliverables.',
          tools: [
            {
              id: 'w1',
              name: 'write_file',
              status: 'done',
              input: { path: 'reports/out.html', content: '<h1>Old</h1>' },
            },
            {
              id: 'w2',
              name: 'write_file',
              status: 'done',
              input: {
                path: '/Users/alice/.gemini/antigravity/brain/c1/plan.md',
                content: '# Old Plan\nv1',
              },
            },
            {
              id: 'w3',
              name: 'write_file',
              status: 'done',
              input: {
                path: 'reports/out.html',
                content: '<h1>Updated</h1>\n<p>Second line</p>',
              },
            },
            {
              id: 'w4',
              name: 'write_file',
              status: 'done',
              input: {
                path: '/Users/alice/.gemini/antigravity/brain/c1/plan.md',
                content: '# Final Plan\nv2\nline3',
              },
            },
          ],
          createdAt: '2026-12-26T00:00:00.000Z',
        },
      ],
      { workspaceCwd: '/Users/alice/repo' },
    )
    const latestCards = (latestTurn!.displaySegments ?? [])
      .filter(
        (s): s is Extract<CanonicalDisplaySegment, { kind: 'artifact_card' }> =>
          s.kind === 'artifact_card',
      )
      .map((s) => s.card)
    expect(latestCards).toHaveLength(2)
    expect(latestCards[0]).toMatchObject({
      sourcePath: 'reports/out.html',
      lineCount: 2,
      inlineSource: '<h1>Updated</h1>\n<p>Second line</p>',
    })
    expect(latestCards[1]).toMatchObject({
      sourcePath: 'brain/c1/plan.md',
      title: 'Final Plan',
      lineCount: 3,
      inlineSource: '# Final Plan\nv2\nline3',
    })

    // 2. Reference-link definitions preserved across code fences, artifact cards, and [[thread:...]] pills
    const crossBoundary = projectMarkdownDisplaySegments(
      [
        'See [Download][report] on [[thread:th-ref]] and check [Spec][spec].',
        '',
        '```ts',
        'const x = 1',
        '[fake]: https://evil.example/fake',
        '```',
        '',
        '```mermaid',
        'flowchart LR',
        '  A --> B',
        '```',
        '',
        '[report]: https://example.com/report',
        '[spec]: https://example.com/spec',
      ].join('\n'),
      { baseId: 'ref-cross', streaming: false },
    )
    const refProse = crossBoundary.displaySegments.filter(
      (s): s is Extract<CanonicalDisplaySegment, { kind: 'prose' }> =>
        s.kind === 'prose',
    )
    expect(refProse).toHaveLength(2)
    expect(refProse[0]!.markdown).toContain(
      '[report]: https://example.com/report',
    )
    expect(refProse[0]!.markdown).not.toContain('https://example.com/spec')
    expect(refProse[1]!.markdown).toContain('[spec]: https://example.com/spec')
    expect(refProse[1]!.markdown).not.toContain('evil.example')
  })
})
