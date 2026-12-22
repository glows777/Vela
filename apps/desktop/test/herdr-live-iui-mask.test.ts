import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { maskScrapedIntelligentUiPreview } from '../src/renderer/herdr/herdr-live-iui-mask.ts'
import { HerdrLivePreviewLeaf } from '../src/renderer/herdr/herdr-live-preview-turn.tsx'
import { HerdrRevealStore } from '../src/renderer/herdr/use-herdr-streaming-reveal.ts'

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
})
