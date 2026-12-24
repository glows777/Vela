import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { maskScrapedIntelligentUiPreview } from '../src/renderer/herdr/herdr-live-iui-mask.ts'
import { HerdrLivePreviewLeaf } from '../src/renderer/herdr/herdr-live-preview-turn.tsx'
import {
  HerdrRevealStore,
  HerdrStreamingRevealState,
  reconcileLivePreview,
} from '../src/renderer/herdr/use-herdr-streaming-reveal.ts'

describe('maskScrapedIntelligentUiPreview (Layer 1 PTY live preview)', () => {
  test('masks fence-stripped agy/claude/codex/pi vela-ui outputs while preserving leading prose', () => {
    // 1. Standalone `vela-ui` language header line + 2-space TUI indent (early stream before JSX arrives)
    const agyEarly = [
      'Here is a capacity estimator to tune replicas against your 60 ms SLO.',
      '',
      '  vela-ui',
      '  const [rps, setRps] = useState(400)',
      '  const [tier, setTier] = useState("balanced")',
    ].join('\n')
    expect(maskScrapedIntelligentUiPreview(agyEarly)).toEqual({
      prose:
        'Here is a capacity estimator to tune replicas against your 60 ms SLO.',
      maskedIntelligentUi: true,
    })

    // 2. Fence + language header both stripped, with multi-line const PRESETS preamble above useState
    const claudeScraped = [
      'Adjust peak load or tier to see replica counts and estimated p95.',
      '',
      '  const PRESETS = {',
      '    lean: 0.7,',
      '    balanced: 1,',
      '    fast: 1.5,',
      '  }',
      '  const [rps, setRps] = useState(400)',
      '  const [tier, setTier] = useState("balanced")',
      '  return (',
      '    <Stack gap="md">',
      '      <Tabs value={tier} onChange={setTier} items={[]} />',
      '      <Slider label="Peak load" value={rps} min={100} max={1000} onChange={setRps} />',
      `      <Markdown>{\`At **\${rps} rps**\`}</Markdown>`,
    ].join('\n')
    expect(maskScrapedIntelligentUiPreview(claudeScraped)).toEqual({
      prose:
        'Adjust peak load or tier to see replica counts and estimated p95.',
      maskedIntelligentUi: true,
    })

    // 3. Codex/Pi scraped `export default function` with <Svg> conceptual diagram
    const codexSvg = [
      'Here is how the cache segments map to hits and misses.',
      '',
      'export default function CacheMap() {',
      '  const [mutated, setMutated] = useState(false)',
      '  return (',
      '    <Stack gap="md">',
      '      <Svg viewBox="0 0 600 120" label="Cache">',
      '        <Rect x={10} y={20} width={40} height={40} fill="positive" />',
    ].join('\n')
    expect(maskScrapedIntelligentUiPreview(codexSvg)).toEqual({
      prose: 'Here is how the cache segments map to hits and misses.',
      maskedIntelligentUi: true,
    })

    // 4. Action-only early body (`sendToAgent` / `copyText`) + bare `return (` without `useState`
    const returnOnly = [
      'Pick an action below.',
      '',
      'const label = "Apply"',
      'return (',
      '  <Row justify="end">',
      '    <Button onClick={() => sendToAgent("Apply config")}>{label}</Button>',
    ].join('\n')
    expect(maskScrapedIntelligentUiPreview(returnOnly)).toEqual({
      prose: 'Pick an action below.',
      maskedIntelligentUi: true,
    })

    // 5. Code-only reply with zero leading prose
    const codeOnly = [
      'const [pick, setPick] = useState("wal")',
      'return (',
      '  <Stack gap="md">',
      '    <Choice title="Pick" value={pick} onChange={setPick} options={[]} />',
    ].join('\n')
    expect(maskScrapedIntelligentUiPreview(codeOnly)).toEqual({
      prose: '',
      maskedIntelligentUi: true,
    })

    // 6. Earlier normal fenced bash block preserved while trailing unfenced vela-ui is masked
    const mixedWithNormalFence = [
      'Run the benchmark first:',
      '',
      '```bash',
      'bun run bench',
      '```',
      '',
      'Then explore the sizing tradeoffs:',
      '',
      'const [rps, setRps] = useState(400)',
      'return (',
      '  <Stack gap="md">',
      '    <Slider value={rps} min={100} max={1000} onChange={setRps} />',
    ].join('\n')
    expect(maskScrapedIntelligentUiPreview(mixedWithNormalFence)).toEqual({
      prose: [
        'Run the benchmark first:',
        '',
        '```bash',
        'bun run bench',
        '```',
        '',
        'Then explore the sizing tradeoffs:',
      ].join('\n'),
      maskedIntelligentUi: true,
    })
    // 7. Destructured const preambles above useState are absorbed cleanly into the masked block
    const destructuredPreamble = [
      'Here is the live calculator.',
      '',
      '  const { minRps, maxRps } = { minRps: 100, maxRps: 1000 }',
      '  const [defaultRps] = [400]',
      '  const [rps, setRps] = useState(defaultRps)',
      '  return (',
      '    <Stack gap="md">',
      '      <Slider value={rps} min={minRps} max={maxRps} onChange={setRps} />',
    ].join('\n')
    expect(maskScrapedIntelligentUiPreview(destructuredPreamble)).toEqual({
      prose: 'Here is the live calculator.',
      maskedIntelligentUi: true,
    })
  })

  test('passes through real fenced vela-ui, normal fenced tsx, React/HTML tutorials, and plain prose untouched', () => {
    // 1. vela-rpc real fenced ```vela-ui stream must NOT be masked
    const velaRpcFenced = [
      'Here is your live estimator.',
      '',
      '```vela-ui',
      'const [rps, setRps] = useState(400)',
      'return (',
      '  <Stack gap="md">',
      '    <Slider value={rps} min={100} max={1000} onChange={setRps} />',
    ].join('\n')
    expect(maskScrapedIntelligentUiPreview(velaRpcFenced)).toEqual({
      prose: velaRpcFenced,
      maskedIntelligentUi: false,
    })

    // 2. Normal fenced ```tsx code block mentioning useState and <Stack>
    const fencedTsx = [
      'Example component:',
      '',
      '```tsx',
      'const [n, setN] = useState(1)',
      'return (',
      '  <Stack gap="md">',
      '    <Button onClick={() => setN(n + 1)}>Inc</Button>',
      '  </Stack>',
      ')',
      '```',
    ].join('\n')
    expect(maskScrapedIntelligentUiPreview(fencedTsx)).toEqual({
      prose: fencedTsx,
      maskedIntelligentUi: false,
    })

    // 3. Unfenced React tutorial with `import` + MUI `<Stack>` (no lowercase HTML)
    const reactMuiImport = [
      'Here is how to wire MUI Stack:',
      '',
      "import { useState } from 'react'",
      "import { Stack, Button } from '@mui/material'",
      '',
      'export default function Counter() {',
      '  const [n, setN] = useState(0)',
      '  return (',
      '    <Stack spacing={2}>',
      '      <Button onClick={() => setN(n + 1)}>{n}</Button>',
      '    </Stack>',
      '  )',
      '}',
    ].join('\n')
    expect(maskScrapedIntelligentUiPreview(reactMuiImport)).toEqual({
      prose: reactMuiImport,
      maskedIntelligentUi: false,
    })

    // 4. Unfenced React snippet without `import` that uses lowercase HTML tags (<div>/<span>/<button>)
    const reactHtml = [
      'Minimal counter component:',
      '',
      'const [count, setCount] = useState(0)',
      'return (',
      '  <Stack>',
      '    <div className="counter"><span>{count}</span></div>',
      '    <button onClick={() => setCount(count + 1)}>+</button>',
      '  </Stack>',
      ')',
    ].join('\n')
    expect(maskScrapedIntelligentUiPreview(reactHtml)).toEqual({
      prose: reactHtml,
      maskedIntelligentUi: false,
    })

    // 5. Plain prose mentioning `useState`, `<Stack>`, and `sendToAgent` inline
    const plainProse = [
      'To build an inline view, keep `const [rps, setRps] = useState(400)` compact at the top.',
      'Then render `<Stack gap="md">` with `<Slider>` and call `sendToAgent(text)` on click.',
      '- You can use <Stack> or <Row> to arrange controls.',
      '',
      'The block language name is',
      'vela-ui',
      'and Vela renders it natively without HTML artifacts.',
    ].join('\n')
    expect(maskScrapedIntelligentUiPreview(plainProse)).toEqual({
      prose: plainProse,
      maskedIntelligentUi: false,
    })

    // 6. Fence-stripped non-vela-ui language header (tsx/jsx/ts/js/html/vue/svelte) disqualifies Rule (b),
    // including `export default function` blocks containing inner `useState` / `return (` lines.
    for (const lang of ['tsx', 'jsx', 'typescript', 'javascript', 'vue']) {
      const strippedOtherLang = [
        'MUI Stack example:',
        '',
        `  ${lang}`,
        '  const [n, setN] = useState(0)',
        '  return (',
        '    <Stack gap="md">',
        '      <Button onClick={() => setN(n + 1)}>{n}</Button>',
        '    </Stack>',
        '  )',
      ].join('\n')
      expect(maskScrapedIntelligentUiPreview(strippedOtherLang)).toEqual({
        prose: strippedOtherLang,
        maskedIntelligentUi: false,
      })
    }

    const strippedExportDefault = [
      'Example:',
      '',
      '  jsx',
      '  export default function App() {',
      '    return (',
      '      <Card title="Hi"><Text>ok</Text></Card>',
      '    )',
      '  }',
    ].join('\n')
    expect(maskScrapedIntelligentUiPreview(strippedExportDefault)).toEqual({
      prose: strippedExportDefault,
      maskedIntelligentUi: false,
    })

    const strippedTsxExportWithState = [
      'Example:',
      '',
      '  tsx',
      '  export default function Counter() {',
      '    const [n, setN] = useState(0)',
      '    useEffect(() => {}, [])',
      '    return (',
      '      <Stack gap="md">',
      '        <Button onClick={() => setN(n + 1)}>{n}</Button>',
      '      </Stack>',
      '    )',
      '  }',
    ].join('\n')
    expect(maskScrapedIntelligentUiPreview(strippedTsxExportWithState)).toEqual(
      {
        prose: strippedTsxExportWithState,
        maskedIntelligentUi: false,
      },
    )
  })
})

function createPreviewStore(livePreviewText: string): HerdrRevealStore {
  const store = new HerdrRevealStore()
  store.sync({
    sessionKey: 'test:live-mask',
    committedMessageId: null,
    committedText: '',
    livePreviewText,
    livePreviewThinking: null,
    livePreviewPhase: 'streaming',
    following: true,
    reducedMotion: true,
  })
  return store
}

describe('HerdrLivePreviewLeaf masked vela-ui rendering', () => {
  test('renders leading prose + VelaUiPreparing placeholder without leaking raw JS/JSX', () => {
    const store = createPreviewStore(
      [
        'Here is your live estimator.',
        '',
        '  const [rps, setRps] = useState(400)',
        '  return (',
        '    <Stack gap="md">',
        `      <Markdown>{\`At **\${rps} rps**\`}</Markdown>`,
      ].join('\n'),
    )

    const html = renderToStaticMarkup(
      createElement(HerdrLivePreviewLeaf, {
        store,
        phase: 'streaming',
        assistantLabel: 'Claude',
        showHeader: true,
        runId: 'run-1',
        sessionId: 'sess-1',
      }),
    )
    expect(html).toContain('Here is your live estimator.')
    expect(html).toContain('data-vela-ui-preparing="true"')
    expect(html).toContain('Composing interactive view…')
    expect(html).not.toContain('useState(400)')
    expect(html).not.toContain('&lt;Markdown&gt;')
  })

  test('renders VelaUiPreparing alone when scraped preview has no leading prose', () => {
    const store = createPreviewStore(
      ['vela-ui', 'const [rps, setRps] = useState(400)'].join('\n'),
    )

    const html = renderToStaticMarkup(
      createElement(HerdrLivePreviewLeaf, {
        store,
        phase: 'streaming',
        assistantLabel: 'Antigravity',
        showHeader: false,
        runId: 'run-2',
        sessionId: 'sess-2',
      }),
    )
    expect(html).toContain('data-vela-ui-preparing="true"')
    expect(html).not.toContain('useState(400)')
  })

  test('passes real fenced vela-ui through to ReplyText untouched', () => {
    const store = createPreviewStore(
      [
        'Live estimator:',
        '',
        '```vela-ui',
        'const [rps, setRps] = useState(400)',
        'return (<Stack gap="md"><Slider value={rps} min={100} max={1000} onChange={setRps} /></Stack>)',
      ].join('\n'),
    )

    const html = renderToStaticMarkup(
      createElement(HerdrLivePreviewLeaf, {
        store,
        phase: 'streaming',
        assistantLabel: 'Vela',
        showHeader: false,
        runId: 'run-3',
        sessionId: 'sess-3',
      }),
    )
    expect(html).toContain('Live estimator:')
    expect(html).not.toContain('data-vela-ui-preparing="true"')
  })

  test('pre-pacer masking leaks zero raw JS/JSX frames under default reducedMotion: false multi-poll pacing', () => {
    const state = new HerdrStreamingRevealState()
    const baseInput = {
      sessionKey: 'herdr:paced-mask',
      committedMessageId: null,
      committedText: '',
      livePreviewThinking: null,
      livePreviewPhase: 'streaming' as const,
      following: true,
      reducedMotion: false,
    }

    // Hydrate empty session first so subsequent polls pace at 60fps instead of snapping on mount.
    state.sync({ ...baseInput, livePreviewText: null, nowMs: 0 })

    // Poll 1: leading prose starts streaming smoothly.
    const proseOnly = 'Here is a live estimator to compare replica sizing.'
    state.sync({ ...baseInput, livePreviewText: proseOnly, nowMs: 16 })
    for (let f = 0; f < 5; f++) {
      const { output } = state.step(16)
      expect(output.previewMaskedIntelligentUi).toBe(false)
      expect(output.previewText ?? '').not.toContain('useState')
      expect(output.previewText ?? '').not.toContain('<Stack')
    }

    // Poll 2: scraped vela-ui code arrives without fences (no vela-ui header).
    const scrapedWithCode = [
      proseOnly,
      '',
      '  const [rps, setRps] = useState(400)',
      '  return (',
      '    <Stack gap="md">',
      '      <Slider value={rps} min={100} max={1000} onChange={setRps} />',
    ].join('\n')
    const afterCode = state.sync({
      ...baseInput,
      livePreviewText: scrapedWithCode,
      nowMs: 120,
    })
    expect(afterCode.previewMaskedIntelligentUi).toBe(true)
    expect(afterCode.previewText ?? '').not.toContain('useState')
    expect(afterCode.previewText ?? '').not.toContain('<Stack')

    // Step 40 frames (640ms) to drain the pacer completely: zero raw JS/JSX ever leaks.
    for (let f = 0; f < 40; f++) {
      const { output } = state.step(16)
      expect(output.previewMaskedIntelligentUi).toBe(true)
      expect(output.previewText ?? '').not.toContain('useState')
      expect(output.previewText ?? '').not.toContain('return (')
      expect(output.previewText ?? '').not.toContain('<Stack')
    }
    expect(state.snapshot().previewText).toBe(proseOnly)

    // Also verify standalone `vela-ui` header variant never leaks `vela-ui` or `const` across paced frames.
    const headerState = new HerdrStreamingRevealState()
    headerState.sync({
      ...baseInput,
      sessionKey: 'herdr:paced-header',
      livePreviewText: null,
      nowMs: 0,
    })
    headerState.sync({
      ...baseInput,
      sessionKey: 'herdr:paced-header',
      livePreviewText: `${proseOnly}\n\n  vela-ui\n  const [rps, setRps] = useState(400)`,
      nowMs: 32,
    })
    for (let f = 0; f < 40; f++) {
      const { output } = headerState.step(16)
      expect(output.previewMaskedIntelligentUi).toBe(true)
      expect(output.previewText ?? '').not.toContain('vela-ui')
      expect(output.previewText ?? '').not.toContain('const [rps')
    }
    expect(headerState.snapshot().previewText).toBe(proseOnly)
  })

  test('reconciles standalone vela-ui header previews cleanly on commit and settling (zero duplicate turn)', () => {
    const proseWithHeader = [
      'Here is your live estimator.',
      '',
      '  vela-ui',
      '  const [rps, setRps] = useState(400)',
    ].join('\n')
    const committedWithProse = [
      'Here is your live estimator.',
      '',
      '```vela-ui',
      'const [rps, setRps] = useState(400)',
      'return (<Stack gap="md"><Slider value={rps} min={100} max={1000} onChange={setRps} /></Stack>)',
      '```',
    ].join('\n')
    expect(reconcileLivePreview(proseWithHeader, committedWithProse)).toBeNull()

    const codeOnlyWithHeader = [
      '  vela-ui',
      '  const [rps, setRps] = useState(400)',
    ].join('\n')
    const committedCodeOnly = [
      '```vela-ui',
      'const [rps, setRps] = useState(400)',
      'return (<Stack gap="md"><Slider value={rps} min={100} max={1000} onChange={setRps} /></Stack>)',
      '```',
    ].join('\n')
    expect(
      reconcileLivePreview(codeOnlyWithHeader, committedCodeOnly),
    ).toBeNull()

    // Unrelated earlier committed turn must NOT swallow a fresh live masked preview.
    expect(
      reconcileLivePreview(codeOnlyWithHeader, 'Earlier unrelated answer.'),
    ).toBe(codeOnlyWithHeader)

    // End-to-end HerdrStreamingRevealState transition: streaming -> committed + settling clears previewMaskedIntelligentUi!
    const state = new HerdrStreamingRevealState()
    state.sync({
      sessionKey: 'herdr:commit-code-only',
      committedMessageId: null,
      committedText: '',
      livePreviewText: null,
      following: true,
      reducedMotion: false,
      nowMs: 0,
    })
    const live = state.sync({
      sessionKey: 'herdr:commit-code-only',
      committedMessageId: null,
      committedText: '',
      livePreviewText: codeOnlyWithHeader,
      livePreviewPhase: 'streaming',
      following: true,
      reducedMotion: false,
      nowMs: 50,
    })
    expect(live.previewMaskedIntelligentUi).toBe(true)
    expect(live.previewText).toBeNull()

    const settled = state.sync({
      sessionKey: 'herdr:commit-code-only',
      committedMessageId: 'msg-2',
      committedText: committedCodeOnly,
      livePreviewText: codeOnlyWithHeader,
      livePreviewPhase: 'settling',
      following: true,
      reducedMotion: false,
      nowMs: 120,
    })
    expect(settled.previewMaskedIntelligentUi).toBe(false)
    expect(settled.previewText).toBeNull()
  })

  test('passes through structured streams and claude/codex full-message MDX while shielding agy PTY stripped-MDX raw JS', () => {
    // 1. Claude & Codex full-message MDX with `<vela-js>` + primitives streams live (NOT masked).
    const claudeMdx = [
      'For {qps} QPS at {readPct}% reads, SQLite WAL beats Redis on p99.',
      '',
      '<vela-js>',
      'const [qps, setQps] = useState(1000)',
      'const [readPct, setReadPct] = useState(90)',
      '</vela-js>',
      '',
      '<Slider label="Target QPS" value={qps} min={100} max={5000} onChange={setQps} />',
    ].join('\n')
    expect(
      maskScrapedIntelligentUiPreview(claudeMdx, {
        engine: 'claude',
        source: 'pty',
      }),
    ).toEqual({ prose: claudeMdx, maskedIntelligentUi: false })
    expect(
      maskScrapedIntelligentUiPreview(claudeMdx, {
        engine: 'codex',
        source: 'pty',
      }),
    ).toEqual({ prose: claudeMdx, maskedIntelligentUi: false })

    // Unclosed tail `<vela-js>` mid-stream on claude/codex PTY also passes straight into MDX scanner.
    const claudeUnclosedJs = [
      'Model your workload below:',
      '',
      '<vela-js>',
      'const [qps, setQps] = useState(1000)',
    ].join('\n')
    expect(
      maskScrapedIntelligentUiPreview(claudeUnclosedJs, {
        engine: 'claude',
        source: 'pty',
      }),
    ).toEqual({ prose: claudeUnclosedJs, maskedIntelligentUi: false })

    // Pure-primitive MDX without `<vela-js>` passes straight through.
    const primitiveOnlyMdx = [
      'Here is the current summary:',
      '',
      '<Card title="Latency">',
      '  <Metric label="P99" value="1.4 ms" tone="positive" />',
      '</Card>',
    ].join('\n')
    expect(
      maskScrapedIntelligentUiPreview(primitiveOnlyMdx, {
        engine: 'codex',
        source: 'pty',
      }),
    ).toEqual({ prose: primitiveOnlyMdx, maskedIntelligentUi: false })

    // Structured streams (`vela` / `pi`) always bypass PTY heuristic masking.
    const structuredRaw = [
      'const [qps, setQps] = useState(1000)',
      'return (<Stack><Slider value={qps} /></Stack>)',
    ].join('\n')
    expect(
      maskScrapedIntelligentUiPreview(structuredRaw, {
        engine: 'pi',
        source: 'structured',
      }),
    ).toEqual({ prose: structuredRaw, maskedIntelligentUi: false })

    // 2. Verified Agy 1.6.3 safeguard (`engine === "agy" && source === "pty"`):
    //    Agy strips `<vela-js>`, `</vela-js>`, and `<Slider />` leaving naked JS lines.
    const agyStrippedMdx = [
      'For {qps} QPS at {readPct}% reads, SQLite WAL stays well under budget.',
      '',
      'const RATE = 0.02',
      'const [qps, setQps] = useState(1000)',
      'const [readPct, setReadPct] = useState(90)',
      'const cost = Math.round(qps * RATE)',
    ].join('\n')
    expect(
      maskScrapedIntelligentUiPreview(agyStrippedMdx, {
        engine: 'agy',
        source: 'pty',
      }),
    ).toEqual({
      prose:
        'For {qps} QPS at {readPct}% reads, SQLite WAL stays well under budget.',
      maskedIntelligentUi: true,
    })

    // PTY-wrapped `const [x, setX] =\n  useState(4)` on agy PTY is also caught cleanly.
    const agyWrappedHook = [
      'Adjust replicas below:',
      '',
      '  const [replicaCount, setReplicaCount] =',
      '    useState(4)',
    ].join('\n')
    expect(
      maskScrapedIntelligentUiPreview(agyWrappedHook, {
        engine: 'agy',
        source: 'pty',
      }),
    ).toEqual({ prose: 'Adjust replicas below:', maskedIntelligentUi: true })

    // False-positive guards on agy PTY: fenced tsx, import tutorials, HTML tags, and non-vela-ui lang headers pass through.
    const agyFencedTsx = [
      'Sample hook:',
      '',
      '```tsx',
      'const [x, setX] = useState(1)',
      '```',
    ].join('\n')
    expect(
      maskScrapedIntelligentUiPreview(agyFencedTsx, {
        engine: 'agy',
        source: 'pty',
      }),
    ).toEqual({ prose: agyFencedTsx, maskedIntelligentUi: false })

    const agyTsxHeader = [
      'Sample hook:',
      '',
      '  tsx',
      '  const [x, setX] = useState(1)',
    ].join('\n')
    expect(
      maskScrapedIntelligentUiPreview(agyTsxHeader, {
        engine: 'agy',
        source: 'pty',
      }),
    ).toEqual({ prose: agyTsxHeader, maskedIntelligentUi: false })

    const agyHtmlSnippet = [
      'Sample component:',
      '',
      'const [x, setX] = useState(1)',
      'return <div>{x}</div>',
    ].join('\n')
    expect(
      maskScrapedIntelligentUiPreview(agyHtmlSnippet, {
        engine: 'agy',
        source: 'pty',
      }),
    ).toEqual({ prose: agyHtmlSnippet, maskedIntelligentUi: false })

    // Inline backtick `<vela-js>` mention in prose must NOT disable the agy raw-JS shield.
    const agyInlineBacktick = [
      'Avoid putting heavy loops inside `<vela-js>` blocks.',
      '',
      'const [qps, setQps] = useState(1000)',
    ].join('\n')
    expect(
      maskScrapedIntelligentUiPreview(agyInlineBacktick, {
        engine: 'agy',
        source: 'pty',
      }),
    ).toEqual({
      prose: 'Avoid putting heavy loops inside `<vela-js>` blocks.',
      maskedIntelligentUi: true,
    })

    // Unclosed lone backtick in an earlier paragraph must NOT swallow a later `<vela-js>` tag.
    const strayBacktickBeforeMdx = [
      'Here is a stray ` backtick in earlier prose.',
      '',
      '<vela-js>',
      'const [qps, setQps] = useState(1000)',
      '</vela-js>',
      '',
      '<Slider label="QPS" value={qps} min={100} max={5000} onChange={setQps} />',
    ].join('\n')
    expect(
      maskScrapedIntelligentUiPreview(strayBacktickBeforeMdx, {
        engine: 'claude',
        source: 'pty',
      }),
    ).toEqual({ prose: strayBacktickBeforeMdx, maskedIntelligentUi: false })

    // 3. Agy commit reconciliation: stripped PTY preview clears cleanly once transcript.jsonl commits full MDX!
    // 3a. Declarative / non-hook Agy MDX (leading prose + stripped `<Choice />` + trailing prose, maskedIntelligentUi === false).
    const agyDeclarativePreview = [
      'Choose a cache backend for this service:',
      '',
      'Both options stay under 5 ms p99.',
    ].join('\n')
    const committedAgyDeclarativeMdx = [
      'Choose a cache backend for this service:',
      '',
      '<Choice title="Backend" options={["SQLite WAL", "Redis"]} />',
      '',
      'Both options stay under 5 ms p99.',
    ].join('\n')
    expect(
      maskScrapedIntelligentUiPreview(agyDeclarativePreview, {
        engine: 'agy',
        source: 'pty',
      }),
    ).toEqual({ prose: agyDeclarativePreview, maskedIntelligentUi: false })
    expect(
      reconcileLivePreview(
        agyDeclarativePreview,
        committedAgyDeclarativeMdx,
        'pty',
        'agy',
      ),
    ).toBeNull()
    expect(
      reconcileLivePreview(
        agyDeclarativePreview,
        'Different committed declarative MDX:\n\n<Card title="Other" />\n\nUnrelated tail.',
        'pty',
        'agy',
      ),
    ).toBe(agyDeclarativePreview)

    // 3b. Stateful Agy MDX (leading prose + stripped `<vela-js>` + stripped `<Slider />`).
    const committedAgyMdx = [
      'For **{qps} QPS** at **{readPct}% reads**, SQLite WAL stays well under budget.',
      '',
      '<vela-js>',
      'const RATE = 0.02',
      'const [qps, setQps] = useState(1000)',
      'const [readPct, setReadPct] = useState(90)',
      'const cost = Math.round(qps * RATE)',
      '</vela-js>',
      '',
      '<Slider label="Target QPS" value={qps} min={100} max={5000} onChange={setQps} />',
    ].join('\n')

    expect(
      reconcileLivePreview(agyStrippedMdx, committedAgyMdx, 'pty', 'agy'),
    ).toBeNull()
    expect(
      reconcileLivePreview(
        agyStrippedMdx,
        'Earlier unrelated turn.',
        'pty',
        'agy',
      ),
    ).toBe(agyStrippedMdx)

    // JS-only Agy MDX (zero leading prose, two <vela-js> blocks split by a stripped <Slider />).
    const agyJsOnlyPreview = [
      'const [qps, setQps] = useState(1000)',
      'const [pick, setPick] = useState("wal")',
    ].join('\n')
    const committedAgyJsOnly = [
      '<vela-js>',
      'const [qps, setQps] = useState(1000)',
      '</vela-js>',
      '<Slider label="QPS" value={qps} min={100} max={5000} onChange={setQps} />',
      '<vela-js>',
      'const [pick, setPick] = useState("wal")',
      '</vela-js>',
      '<Choice options={["SQLite WAL", "Redis"]} value={pick} onChange={setPick} />',
    ].join('\n')
    expect(
      reconcileLivePreview(agyJsOnlyPreview, committedAgyJsOnly, 'pty', 'agy'),
    ).toBeNull()

    // Full HerdrStreamingRevealState transition on agy: zero raw JS flashes mid-stream, clean clear on commit.
    const reveal = new HerdrStreamingRevealState()
    reveal.sync({
      sessionKey: 'herdr:agy-mdx',
      committedMessageId: null,
      committedText: '',
      livePreviewText: null,
      livePreviewSource: 'pty',
      livePreviewEngine: 'agy',
      following: true,
      reducedMotion: false,
      nowMs: 0,
    })
    const during = reveal.sync({
      sessionKey: 'herdr:agy-mdx',
      committedMessageId: null,
      committedText: '',
      livePreviewText: agyStrippedMdx,
      livePreviewPhase: 'streaming',
      livePreviewSource: 'pty',
      livePreviewEngine: 'agy',
      following: true,
      reducedMotion: false,
      nowMs: 50,
    })
    expect(during.previewMaskedIntelligentUi).toBe(true)
    for (let f = 0; f < 40; f++) {
      const { output } = reveal.step(16)
      expect(output.previewText ?? '').not.toContain('useState')
      expect(output.previewText ?? '').not.toContain('const RATE')
    }
    const afterCommit = reveal.sync({
      sessionKey: 'herdr:agy-mdx',
      committedMessageId: 'agy-msg-1',
      committedText: committedAgyMdx,
      livePreviewText: agyStrippedMdx,
      livePreviewPhase: 'settling',
      livePreviewSource: 'pty',
      livePreviewEngine: 'agy',
      following: true,
      reducedMotion: false,
      nowMs: 800,
    })
    expect(afterCommit.previewMaskedIntelligentUi).toBe(false)
    expect(afterCommit.previewText).toBeNull()
  })
})
