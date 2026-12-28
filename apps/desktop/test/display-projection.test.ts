import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'
import type { Message } from '../src/shared/bridge.ts'
import {
  MAX_ARTIFACT_INLINE_SOURCE_BYTES,
  normalizeUserTurnDisplay,
  projectMarkdownDisplaySegments,
  protectProseMathAndCurrency,
} from '../src/shared/display-projection/index.ts'
import type { CanonicalDisplaySegment } from '../src/shared/display-projection/types.ts'
import { projectCanonicalTurns } from '../src/shared/herdr-projectors/turn-merge.ts'
import { formatUiTurnPrompt } from '../src/shared/intelligent-ui/ui-turn-contract.ts'
import { CanonicalTurnSchema } from '../src/shared/protocol/canonical-models.ts'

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

  test('blocks traversal/out-of-workspace paths, scans adversarial images in O(N), preserves inline code/quoted fences, and finds Open Artifacts past 32KB', () => {
    const writeTool = (id: string, path: string, content?: string) => ({
      id,
      name: 'write_file',
      status: 'done' as const,
      input: content ? { path, content } : { path },
    })

    // 1. Path traversal & out-of-workspace host path rejection
    const traversalTools: Message['tools'] = [
      writeTool('bad-1', '../../etc/secret.html', '<h1>nope</h1>'),
      writeTool('bad-2', 'sub/../../secret.pdf'),
      writeTool('bad-3', 'foo/..'),
      writeTool('bad-4', 'foo/./bar.html'),
      writeTool('bad-5', '/Users/alice/.ssh/key.png'),
      writeTool('bad-6', '/Users/alice/repo-evil/leak.html'),
      writeTool('bad-7', 'reports/\u0000evil.html'),
      writeTool('bad-8', 'reports/\nevil.html'),
      writeTool('bad-9', '/Users/alice/../brain/c1/evil.md', '# No'),
      writeTool('bad-10', '/tmp/brain/c1/no-inline.md'),
      writeTool(
        'good-1',
        '/Users/alice/repo/reports/safe.html',
        '<!DOCTYPE html><html><body>ok</body></html>',
      ),
      writeTool('good-2', './reports/rel.pdf'),
      writeTool(
        'good-3',
        '/Users/alice/.gemini/antigravity/brain/conv-1/plan.md',
        '# Architecture Plan\nDetails.',
      ),
    ]

    const [secTurn] = projectCanonicalTurns(
      [
        {
          id: 'm-sec',
          sessionId: 's-sec',
          role: 'assistant',
          text: 'Done.',
          tools: traversalTools,
          createdAt: '2026-12-26T00:00:00.000Z',
        },
      ],
      { workspaceCwd: '/Users/alice/repo' },
    )
    const secCards = (secTurn!.displaySegments ?? [])
      .filter(
        (s): s is Extract<CanonicalDisplaySegment, { kind: 'artifact_card' }> =>
          s.kind === 'artifact_card',
      )
      .map((s) => s.card)
    expect(secCards.map((c) => [c.sourcePath, c.previewRef])).toEqual([
      ['reports/safe.html', 'workspace:reports/safe.html'],
      ['reports/rel.pdf', 'workspace:reports/rel.pdf'],
      ['brain/conv-1/plan.md', 'inline:brain:brain/conv-1/plan.md'],
    ])
    for (const c of secCards) {
      expect(c.sourcePath).not.toContain('..')
      expect(c.sourcePath).not.toContain('/Users/alice')
      expect(c.previewRef).not.toContain('/Users/alice')
    }

    // Without workspaceCwd, arbitrary absolute paths and traversals are still rejected.
    const [noCwdTurn] = projectCanonicalTurns([
      {
        id: 'm-nocwd',
        sessionId: 's-sec',
        role: 'assistant',
        text: 'Done.',
        tools: [
          writeTool('nc-1', '/etc/secret.html'),
          writeTool('nc-2', '../escape.pdf'),
          writeTool('nc-3', 'reports/ok.xlsx'),
        ],
        createdAt: '2026-12-26T00:00:00.000Z',
      },
    ])
    const noCwdCards = (noCwdTurn!.displaySegments ?? [])
      .filter(
        (s): s is Extract<CanonicalDisplaySegment, { kind: 'artifact_card' }> =>
          s.kind === 'artifact_card',
      )
      .map((s) => s.card)
    expect(noCwdCards.map((c) => [c.sourcePath, c.previewRef])).toEqual([
      ['reports/ok.xlsx', 'workspace:reports/ok.xlsx'],
    ])

    // 2. O(N) adversarial `![a](<` latency + inline backtick code span preservation
    const inlineCodeCheck = projectMarkdownDisplaySegments(
      'Do not write `![img](file:///etc/passwd)` in docs; see [ok](https://example.com) and ![bad](file:///etc/shadow).',
      { baseId: 'img-code', streaming: false },
    )
    expect(inlineCodeCheck.displaySegments).toEqual([
      {
        kind: 'prose',
        id: 'img-code:prose:0',
        markdown:
          'Do not write `![img](file:///etc/passwd)` in docs; see [ok](https://example.com) and bad.',
      },
    ])

    const pathological = `${'![a](<'.repeat(20_000)})>`
    const t0 = performance.now()
    projectMarkdownDisplaySegments(pathological, {
      baseId: 'img-perf',
      streaming: false,
    })
    const elapsedMs = performance.now() - t0
    expect(elapsedMs).toBeLessThan(100)

    // 3. Large multi-line blockquote (> 3.2KB, < 12.8KB) keeps quoted shell fence atomic & preserves `$`
    const bigQuoteLines = [
      ...Array.from(
        { length: 42 },
        (_, i) =>
          `> Paragraph note line ${i}: discussing shell environment variables and cost details cleanly.`,
      ),
      '> ```sh',
      '> echo $HOME and $PATH and $100',
      '> echo $USER and $5',
      '> ```',
      '> Trailing summary line.',
    ].join('\n')
    const bigQuote = projectMarkdownDisplaySegments(bigQuoteLines, {
      baseId: 'big-quote',
      streaming: false,
    })
    const quoteProse = bigQuote.displaySegments
      .filter(
        (s): s is Extract<CanonicalDisplaySegment, { kind: 'prose' }> =>
          s.kind === 'prose',
      )
      .map((s) => s.markdown)
    expect(quoteProse.length).toBeGreaterThanOrEqual(2)
    const fenceChunk = quoteProse.find((m) => m.includes('> ```sh'))
    expect(fenceChunk).toBeDefined()
    expect(fenceChunk).toContain(
      '> ```sh\n> echo $HOME and $PATH and $100\n> echo $USER and $5\n> ```',
    )
    expect(fenceChunk).not.toContain('\\$HOME')
    expect(fenceChunk).not.toContain('\\$PATH')
    expect(fenceChunk).not.toContain('\\$USER')

    // 4. Streaming container-nested tilde fence (`> ~~~tsx`) is never corrupted by pre-MDX masking
    const quotedTilde = projectMarkdownDisplaySegments(
      '> ~~~tsx\n> Total: {total}\n> ~~~',
      { baseId: 'q-tilde', streaming: true },
    )
    expect(quotedTilde.displaySegments).toEqual([
      {
        kind: 'prose',
        id: 'q-tilde:prose:0',
        markdown: '> ~~~tsx\n> Total: {total}\n> ~~~',
      },
    ])

    const mixedQuotedTilde = projectMarkdownDisplaySegments(
      '> Intro\n> ~~~tsx\n> Total: {total}\n> ~~~\n> Trailing **bold',
      { baseId: 'q-tilde-mix', streaming: true },
    )
    expect(mixedQuotedTilde.displaySegments).toEqual([
      {
        kind: 'prose',
        id: 'q-tilde-mix:prose:0',
        markdown:
          '> Intro\n> ~~~tsx\n> Total: {total}\n> ~~~\n> Trailing **bold**',
      },
    ])

    // 5. Open Artifacts URLs past 32KB in prose AND tool output are extracted cleanly
    const pad36k = `${'Summary paragraph content for testing offset past 32KB.\n\n'.repeat(650)}`
    expect(pad36k.length).toBeGreaterThan(34_000)
    const [oaTailTurn] = projectCanonicalTurns([
      {
        id: 'm-oa-tail',
        sessionId: 's-oa',
        role: 'assistant',
        text: `${pad36k}Final links: open-artifacts://artifact/art_tail99 and [Tail Deck](http://127.0.0.1:4123/a/art_deck99).`,
        tools: [
          {
            id: 't-oa-tail',
            name: 'bash',
            status: 'done',
            output: `${pad36k}Created open-artifacts://artifact/art_tool99`,
          },
        ],
        createdAt: '2026-12-26T00:00:00.000Z',
      },
    ])
    const oaTailCards = (oaTailTurn!.displaySegments ?? [])
      .filter(
        (s): s is Extract<CanonicalDisplaySegment, { kind: 'artifact_card' }> =>
          s.kind === 'artifact_card' && s.card.kind === 'open-artifacts',
      )
      .map((s) => ({
        previewRef: s.card.previewRef,
        title: s.card.title,
        url: s.card.url,
      }))
    expect(oaTailCards).toEqual([
      {
        previewRef: 'open-artifacts:art_deck99',
        title: 'Tail Deck',
        url: 'http://127.0.0.1:4123/a/art_deck99',
      },
      {
        previewRef: 'open-artifacts:art_tail99',
        title: 'Interactive Artifact',
        url: 'open-artifacts://artifact/art_tail99',
      },
      {
        previewRef: 'open-artifacts:art_tool99',
        title: 'Interactive Artifact',
        url: 'open-artifacts://artifact/art_tool99',
      },
    ])

    // 6. CommonMark 4-space / tab indented code blocks preserve leading indentation
    const indented = projectMarkdownDisplaySegments(
      '\n\n    const first = 1\n    const second = 2\n\n',
      { baseId: 'indent-code', streaming: false },
    )
    expect(indented.displaySegments).toEqual([
      {
        kind: 'prose',
        id: 'indent-code:prose:0',
        markdown: '    const first = 1\n    const second = 2',
      },
    ])
  })
})
