import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'
import { type BridgeServer, createBridgeServer } from '../src/bridge/server.ts'
import { HerdrLiveStreamHub } from '../src/main/herdr/live-stream-hub.ts'
import { encodeOsc7599Frame } from '../src/main/herdr/osc-7599.ts'
import { encodePiCwd } from '../src/main/herdr/parsers/normalize.ts'
import { HerdrTranscriptService } from '../src/main/herdr/transcript-service.ts'
import type { Message } from '../src/shared/bridge.ts'
import {
  MAX_ARTIFACT_INLINE_SOURCE_BYTES,
  normalizeUserTurnDisplay,
  projectLivePreviewDisplay,
  projectMarkdownDisplaySegments,
  protectProseMathAndCurrency,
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
import { CanonicalTurnSchema } from '../src/shared/protocol/canonical-models.ts'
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

function collectTransitiveForbiddenImports(entryPaths: string[]): string[] {
  const visited = new Set<string>()
  const violations: string[] = []
  const forbiddenAlways = new Set(['electron', 'react', 'react-dom', 'bun'])

  const visit = (filePath: string) => {
    const abs = resolve(filePath)
    if (visited.has(abs)) return
    visited.add(abs)
    const source = readFileSync(abs, 'utf8')
    const sf = ts.createSourceFile(abs, source, ts.ScriptTarget.Latest, true)
    const inspect = (node: ts.Node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteralLike(node.moduleSpecifier)
      ) {
        const spec = node.moduleSpecifier.text
        let typeOnly = ts.isExportDeclaration(node) && node.isTypeOnly
        if (ts.isImportDeclaration(node)) {
          const clause = node.importClause
          typeOnly =
            Boolean(clause?.isTypeOnly) ||
            Boolean(
              clause &&
                !clause.name &&
                clause.namedBindings &&
                ts.isNamedImports(clause.namedBindings) &&
                clause.namedBindings.elements.length > 0 &&
                clause.namedBindings.elements.every((el) => el.isTypeOnly),
            )
        }
        if (
          forbiddenAlways.has(spec) ||
          spec.startsWith('electron/') ||
          spec.startsWith('node:') ||
          spec.startsWith('bun:') ||
          (!typeOnly && spec === 'zod')
        ) {
          violations.push(`${abs} -> ${spec}`)
        } else if (spec.startsWith('.')) {
          const base = resolve(dirname(abs), spec)
          if (
            base.includes('/src/renderer/') ||
            base.includes('/src/main/') ||
            base.includes('/src/bridge/') ||
            base.includes('/src/preload/')
          ) {
            violations.push(`${abs} -> ${spec}`)
          } else if (!typeOnly) {
            const candidates = [
              base,
              `${base}.ts`,
              `${base}.tsx`,
              join(base, 'index.ts'),
            ]
            const target = candidates.find((candidate) => existsSync(candidate))
            if (target) visit(target)
          }
        }
      }
      ts.forEachChild(node, inspect)
    }
    inspect(sf)
  }

  for (const entry of entryPaths) visit(entry)
  return violations
}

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

describe('shared/display-projection architecture & boundary invariants', () => {
  test('is strictly Electron-free, DOM-free, Node-free, React-free, and runtime-Zod-free', () => {
    const dir = resolve(import.meta.dir, '../src/shared/display-projection')
    const entries = [
      'types.ts',
      'math-currency.ts',
      'artifact-classify.ts',
      'artifact-deliverables.ts',
      'fence-scanner.ts',
      'project-inline.ts',
      'prose-guard.ts',
      'plain-preview.ts',
      'projector.ts',
      'index.ts',
    ].map((file) => join(dir, file))
    expect(collectTransitiveForbiddenImports(entries)).toEqual([])
  })
})

describe('single-point user turn normalization', () => {
  test('keeps full wireText intact while computing clean displayText and plainSummary', () => {
    const request = 'Compare SQLite vs Postgres for local telemetry'
    const wireText = formatUiTurnPrompt(request)
    const normalized = normalizeUserTurnDisplay(wireText)
    expect(normalized.wireText).toBe(wireText)
    expect(normalized.displayText).toBe(request)
    expect(normalized.plainSummary).toBe(request)

    const [turn] = projectCanonicalTurns([
      {
        id: 'u-1',
        sessionId: 's-1',
        role: 'user',
        text: wireText,
        createdAt: '2026-12-26T00:00:00.000Z',
      },
    ])
    expect(turn!.message.text).toBe(wireText)
    expect(turn!.displayText).toBe(request)
    expect(turn!.plainPreview).toBe(request)
    expect(CanonicalTurnSchema.parse(turn)).toBeDefined()
  })
})

describe('container-aware fences, streaming table holdback, and math/currency protection', () => {
  test('holds back partial quoted, list, and 4-column-tab fences in streaming mode and preserves finalized quoted code', () => {
    const quotedPartialOpen = projectMarkdownDisplaySegments(
      '> Quoted intro\n> ```ts',
      { baseId: 'q1', streaming: true },
    )
    expect(quotedPartialOpen.displaySegments).toHaveLength(1)
    expect(quotedPartialOpen.displaySegments[0]).toMatchObject({
      kind: 'prose',
      markdown: '> Quoted intro',
    })

    const quotedPartialClose = projectMarkdownDisplaySegments(
      '> Quoted intro\n> ```ts\n> const a = 1\n> ``',
      { baseId: 'q2', streaming: true },
    )
    expect(quotedPartialClose.displaySegments).toHaveLength(1)
    const q2 = quotedPartialClose.displaySegments[0]!
    expect(q2.kind).toBe('prose')
    if (q2.kind === 'prose') {
      expect(q2.markdown).toBe('> Quoted intro\n> ```ts\n> const a = 1')
    }

    const listTabPartialOpen = projectMarkdownDisplaySegments(
      '- Step 1\n\t```py',
      { baseId: 'q3', streaming: true },
    )
    expect(listTabPartialOpen.displaySegments).toHaveLength(1)
    expect(listTabPartialOpen.displaySegments[0]).toMatchObject({
      kind: 'prose',
      markdown: '- Step 1',
    })

    // Top-level 4-space indented text is indented code, never a fenced block opener.
    const indentedCode = projectMarkdownDisplaySegments(
      'Intro:\n\n    ```ts\n    const x = 1\n    ```',
      { baseId: 'q4', streaming: false },
    )
    expect(indentedCode.displaySegments.every((s) => s.kind === 'prose')).toBe(
      true,
    )

    // Finalized quoted fence must keep [[thread:...]], Open Artifacts URLs, and <Card/> inert.
    const quotedFinal = projectMarkdownDisplaySegments(
      [
        '> Example:',
        '> ```md',
        '> [[thread:fake-inside-quote]]',
        '> http://127.0.0.1:4800/a/art_quoted123',
        '> <Card title="not-mdx" />',
        '> ```',
        '',
        'Real link [[thread:th-real]]',
      ].join('\n'),
      { baseId: 'q5', streaming: false },
    )
    expect(quotedFinal.displaySegments.some((s) => s.kind === 'mdx')).toBe(
      false,
    )
    expect(
      quotedFinal.displaySegments.some((s) => s.kind === 'artifact_card'),
    ).toBe(false)
    const pills = quotedFinal.displaySegments.filter(
      (s) => s.kind === 'project_inline',
    )
    expect(pills).toHaveLength(1)
    expect(pills[0]).toMatchObject({
      kind: 'project_inline',
      inline: { kind: 'thread_pill', threadId: 'th-real' },
    })
  })

  test('holds back incomplete GFM table headers during streaming and releases once delimiter arrives', () => {
    const partial = projectMarkdownDisplaySegments(
      'Benchmark results:\n\n| Engine | Latency',
      { baseId: 'tbl', streaming: true },
    )
    expect(partial.displaySegments).toHaveLength(1)
    expect(partial.displaySegments[0]).toMatchObject({
      kind: 'prose',
      markdown: 'Benchmark results:',
    })

    const complete = projectMarkdownDisplaySegments(
      'Benchmark results:\n\n| Engine | Latency |\n| --- | --- |\n| pi | 42ms |',
      { baseId: 'tbl', streaming: true },
    )
    expect(complete.displaySegments).toHaveLength(1)
    const seg = complete.displaySegments[0]!
    expect(seg.kind).toBe('prose')
    if (seg.kind === 'prose') {
      expect(seg.markdown).toContain('| Engine | Latency |')
      expect(seg.markdown).toContain('| pi | 42ms |')
    }

    // Finalized turns never hold back trailing text.
    const finalized = projectMarkdownDisplaySegments('| Col A | Col B', {
      baseId: 'tbl-final',
      streaming: false,
    })
    expect(finalized.displaySegments[0]).toMatchObject({
      kind: 'prose',
      markdown: '| Col A | Col B',
    })
  })

  test('protects currency and shell env vars while preserving genuine inline/display TeX math', () => {
    const currencyOnly = projectMarkdownDisplaySegments(
      'Budget is $5 to $10 and uses $HOME and $PATH with PID $$.',
      { baseId: 'cur', streaming: false },
    )
    const curSeg = currencyOnly.displaySegments[0]!
    expect(curSeg.kind).toBe('prose')
    if (curSeg.kind === 'prose') {
      expect(curSeg.hasMath).toBeUndefined()
      expect(curSeg.markdown).toContain('\\$5')
      expect(curSeg.markdown).toContain('\\$10')
      expect(curSeg.markdown).toContain('\\$HOME')
    }
    expect(currencyOnly.plainPreview).toBe(
      'Budget is $5 to $10 and uses $HOME and $PATH with PID $$.',
    )

    const mixed = protectProseMathAndCurrency(
      'Price from $5 to $10 with growth $50%$ and $E = mc^2$.',
    )
    expect(mixed.hasMath).toBe(true)
    expect(mixed.markdown).toContain('\\$5')
    expect(mixed.markdown).toContain('\\$10')
    expect(mixed.markdown).toContain('$50\\%$')
    expect(mixed.markdown).toContain('$E = mc^2$')

    const displayMath = protectProseMathAndCurrency(
      'Formula:\n\n$$\n\\sum_{i=1}^n x_i\n$$',
    )
    expect(displayMath.hasMath).toBe(true)
  })
})

describe('allowlisted MDX vs non-allowlisted JSX and streaming masking', () => {
  test('emits mdx segments for allowlisted full-message MDX and fenced vela-ui, ignoring non-allowlisted JSX', () => {
    const mdxSource = [
      '## Cost Estimator',
      '',
      '<vela-js>',
      'const [seats, setSeats] = useState(5)',
      '</vela-js>',
      '',
      'Estimated monthly total for {seats} seats.',
      '',
      '<Slider label="Seats" value={seats} min={1} max={50} onChange={setSeats} />',
    ].join('\n')

    const finalized = projectMarkdownDisplaySegments(mdxSource, {
      baseId: 'mdx1',
      streaming: false,
    })
    expect(finalized.displaySegments).toEqual([
      {
        kind: 'mdx',
        id: 'mdx1:mdx:0',
        source: mdxSource,
        mode: 'mdx',
        isClosed: true,
      },
    ])
    expect(finalized.plainPreview).toContain('Cost Estimator')
    expect(finalized.plainPreview).not.toContain('useState')

    const unclosedStream = projectMarkdownDisplaySegments(
      'Summary\n\n<vela-js>\nconst [n] = useState(1)',
      { baseId: 'mdx2', streaming: true },
    )
    expect(unclosedStream.displaySegments[0]).toMatchObject({
      kind: 'mdx',
      mode: 'mdx',
      isClosed: false,
    })

    // Pre-signal streaming masks leading {expr} and partial <vela-js tag prefix.
    const preSignal = projectMarkdownDisplaySegments(
      'Total cost is {total} USD\n<vela-j',
      { baseId: 'mdx3', streaming: true },
    )
    expect(preSignal.displaySegments).toHaveLength(1)
    expect(preSignal.displaySegments[0]).toMatchObject({
      kind: 'prose',
      markdown: 'Total cost is … USD',
    })

    // Historical fenced vela-ui block.
    const fencedUi = projectMarkdownDisplaySegments(
      'Intro\n\n```vela-ui\nexport default () => <Card title="Hi" />\n```',
      { baseId: 'mdx4', streaming: false },
    )
    expect(fencedUi.displaySegments.map((s) => s.kind)).toEqual([
      'prose',
      'mdx',
    ])
    expect(fencedUi.displaySegments[1]).toMatchObject({
      kind: 'mdx',
      mode: 'fenced',
      isClosed: true,
    })

    // Non-allowlisted JSX / HTML / TypeScript generics stay plain prose (never mdx).
    const nonAllowlisted = projectMarkdownDisplaySegments(
      'Use `Array<string>` or:\n\n<CustomWidget foo="bar" />\n\n<div>plain html</div>',
      { baseId: 'mdx5', streaming: false },
    )
    expect(
      nonAllowlisted.displaySegments.every((s) => s.kind === 'prose'),
    ).toBe(true)
  })
})

describe('artifact_card extraction, dense 4000-token guard, and bounded inlineSource', () => {
  test('extracts heavy HTML, SVG, TSX, Mermaid, Open-Artifacts, MCP App, Office-ZIP, and 4000-token dense runs inside vs outside fences', () => {
    const denseTokens4000 = Array.from(
      { length: 4_000 },
      (_, i) => `\`tok${i}\``,
    ).join(' ')
    const hugeHtml = [
      '<!DOCTYPE html>',
      '<html>',
      '<head><title>Revenue Board</title></head>',
      `<body><h1>Revenue Board</h1><p>${'x'.repeat(24_000)}</p></body>`,
      '</html>',
    ].join('\n')
    const svgCode =
      '<svg viewBox="0 0 100 100" aria-label="Topology"><circle cx="50" cy="50" r="40" /></svg>'
    const mermaidCode = '%% title: Sync Pipeline\nflowchart LR\n  Host --> iOS'
    const tsxCode = [
      'export default function BudgetExplorer() {',
      '  const total = 42',
      '  return (',
      '    <section>',
      '      <h1>Budget</h1>',
      '      <p>{total}</p>',
      '    </section>',
      '  )',
      '}',
    ].join('\n')
    const smallSwift = 'struct Ping {\n  let ok = true\n}'

    const assistantText = [
      'Here is the full package:',
      '',
      '```swift',
      smallSwift,
      '```',
      '',
      '```html',
      hugeHtml,
      '```',
      '',
      '```svg',
      svgCode,
      '```',
      '',
      '```mermaid',
      mermaidCode,
      '```',
      '',
      '```tsx',
      tsxCode,
      '```',
      '',
      'Open prototype [Morphology Prototype](open-artifacts://artifact/art_proto01) and skip `http://127.0.0.1:4800/a/art_in_inline_code`.',
      '',
      '```md',
      'Ignored OA inside fence: open-artifacts://artifact/art_in_fence',
      '```',
      '',
      denseTokens4000,
      '',
      '```text',
      denseTokens4000,
      '```',
    ].join('\n')

    const msg: Message = {
      id: 'm-heavy',
      sessionId: 's-heavy',
      role: 'assistant',
      text: assistantText,
      tools: [
        {
          id: 'tool-mcp',
          name: 'get_metrics_board',
          status: 'done',
          output: '{"status":"ok"}',
          mcpApp: {
            server: 'analytics',
            tool: 'get_metrics_board',
            resourceUri: 'ui://analytics/board.html',
          },
        },
        {
          id: 'tool-xlsx',
          name: 'write_file',
          status: 'done',
          input: {
            path: '/workspace/demo/reports/q4-summary.xlsx',
          },
        },
        {
          id: 'tool-zip',
          name: 'write_file',
          status: 'done',
          input: {
            path: '/workspace/demo/dist/bundle.zip',
          },
        },
        {
          id: 'tool-oa-frag',
          name: 'write_file',
          status: 'done',
          input: {
            path: '/workspace/demo/project/slides/cover.html',
            content: '<div class="slide">fragment</div>',
          },
        },
      ],
      createdAt: '2026-12-26T00:00:00.000Z',
    }

    const [turn] = projectCanonicalTurns([msg], {
      workspaceCwd: '/workspace/demo',
    })
    const segments = turn!.displaySegments!

    // Small Swift code stays `code`, while small md fence stays `code` too (without extracting art_in_fence).
    const codes = segments.filter((s) => s.kind === 'code')
    expect(codes.some((c) => c.lang === 'swift' && c.code === smallSwift)).toBe(
      true,
    )

    const cards = segments
      .filter(
        (s): s is Extract<CanonicalDisplaySegment, { kind: 'artifact_card' }> =>
          s.kind === 'artifact_card',
      )
      .map((s) => s.card)

    // HTML card has exact full byteLength (> 24 KiB) while inlineSource is bounded <= 16 KiB.
    const htmlCard = cards.find((c) => c.kind === 'html')
    expect(htmlCard).toBeDefined()
    expect(htmlCard!.title).toBe('Revenue Board')
    expect(htmlCard!.byteLength).toBeGreaterThan(24_000)
    expect(htmlCard!.inlineSourceTruncated).toBe(true)
    expect(
      new TextEncoder().encode(htmlCard!.inlineSource ?? '').byteLength,
    ).toBeLessThanOrEqual(MAX_ARTIFACT_INLINE_SOURCE_BYTES)

    expect(cards.find((c) => c.kind === 'svg')?.title).toBe('Topology')
    expect(cards.find((c) => c.kind === 'mermaid')?.title).toBe('Sync Pipeline')
    expect(cards.find((c) => c.kind === 'tsx')?.title).toBe('Budget Explorer')

    // Open Artifacts: only the real unfenced link is extracted (inline code & code fence ignored!).
    const oaCards = cards.filter((c) => c.kind === 'open-artifacts')
    expect(oaCards).toHaveLength(1)
    expect(oaCards[0]!.url).toBe('open-artifacts://artifact/art_proto01')
    expect(oaCards[0]!.title).toBe('Morphology Prototype')

    // Dense 4,000-token runs BOTH outside and inside code fences extracted as bounded code cards!
    const denseCards = cards.filter((c) => c.kind === 'code')
    expect(denseCards).toHaveLength(2)
    for (const dense of denseCards) {
      expect(dense.byteLength).toBeGreaterThan(25_000)
      expect(dense.inlineSourceTruncated).toBe(true)
      expect(
        new TextEncoder().encode(dense.inlineSource ?? '').byteLength,
      ).toBeLessThanOrEqual(MAX_ARTIFACT_INLINE_SOURCE_BYTES)
    }

    // No prose segment may contain the 4,000-token dense dump!
    for (const seg of segments) {
      if (seg.kind === 'prose') {
        expect(seg.markdown.length).toBeLessThanOrEqual(3_500)
        expect(seg.markdown).not.toContain('tok3999')
      }
    }

    // MCP App + Office-ZIP deliverables extracted, bare OA slide fragment excluded!
    expect(cards.find((c) => c.kind === 'mcp-app')).toMatchObject({
      title: 'Metrics Board',
      mcpServer: 'analytics',
      mcpTool: 'get_metrics_board',
      resourceUri: 'ui://analytics/board.html',
    })
    expect(cards.find((c) => c.kind === 'spreadsheet')).toMatchObject({
      title: 'q4-summary.xlsx',
      sourcePath: 'reports/q4-summary.xlsx',
    })
    expect(cards.find((c) => c.kind === 'archive')).toMatchObject({
      title: 'bundle.zip',
      sourcePath: 'dist/bundle.zip',
    })
    expect(cards.some((c) => c.sourcePath?.includes('cover.html'))).toBe(false)

    // Schema compliance!
    expect(CanonicalTurnSchema.parse(turn)).toBeDefined()
  })
})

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
})
