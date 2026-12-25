import { afterEach, describe, expect, test } from 'bun:test'
import {
  createSandboxHost,
  type SandboxHost,
} from '../src/main/intelligent-ui/sandbox-worker.ts'
import { autoCloseStreamingJsx } from '../src/shared/intelligent-ui/auto-close.ts'
import { compileIntelligentUi } from '../src/shared/intelligent-ui/compiler.ts'
import {
  hasVelaMdxSignal,
  type MdxSegment,
  scanVelaMdx,
} from '../src/shared/intelligent-ui/mdx-scanner.ts'
import {
  isVelaUiHandlerRef,
  type VelaUiNode,
  type VelaUiTree,
} from '../src/shared/intelligent-ui/types.ts'

const activeHosts: SandboxHost[] = []

function createTrackedHost(
  options?: Parameters<typeof createSandboxHost>[0],
): SandboxHost {
  const host = createSandboxHost(options)
  activeHosts.push(host)
  return host
}

afterEach(() => {
  for (const host of activeHosts.splice(0)) {
    host.disposeAll()
  }
})

function collectNodes(
  node: VelaUiNode | null | undefined,
  predicate: (n: VelaUiNode) => boolean,
  out: VelaUiNode[] = [],
): VelaUiNode[] {
  if (!node) return out
  if (predicate(node)) out.push(node)
  for (const child of node.children) {
    if (typeof child !== 'string') collectNodes(child, predicate, out)
  }
  return out
}

function findNode(
  node: VelaUiNode | null | undefined,
  predicate: (n: VelaUiNode) => boolean,
): VelaUiNode | null {
  return collectNodes(node, predicate)[0] ?? null
}

function allMarkdownText(tree: VelaUiTree | null | undefined): string {
  return collectNodes(tree?.root, (n) => n.type === 'Markdown')
    .map((n) => n.children.join(''))
    .join('\n\n')
}

const INTERACTIVE_TYPES = new Set([
  'Slider',
  'Toggle',
  'Input',
  'Select',
  'Choice',
  'Tabs',
  'Button',
])

// Realistic 5-engine samples modeled directly on the 2026-12-24 real engine probes.

const CLAUDE_SAMPLE = `For **{qps} QPS** at **{readPct}% reads**, SQLite WAL costs **\${sqCost}/mo** vs Redis **\${redisCost}/mo**.

<vela-js>
const [qps, setQps] = useState(1000)
const [readPct, setReadPct] = useState(90)
const writeQps = Math.round(qps * (1 - readPct / 100))
const sqCost = Math.round(qps * 0.012 + 8)
const redisCost = Math.round(qps * 0.045 + 35)
</vela-js>

<Card title="Workload Controls">
  <Slider label="Target QPS across production regions
  worldwide" value={qps} min={100} max={20000} step={100} onChange={setQps} />
  <Slider label="Read Ratio (%)" value={readPct} min={50} max={99} onChange={setReadPct} />
</Card>

<vela-js>
const [tier, setTier] = useState("wal")
const headroom = Math.max(0, 100 - Math.round((writeQps / 2500) * 100))
const sqP99 = Number((0.9 + writeQps / 2000).toFixed(1))
const redisP99 = Number((0.4 + qps / 40000).toFixed(1))
</vela-js>

<Row gap="md">
  <Metric label="SQLite WAL" value={"$" + sqCost + "/mo"} tone="positive" />
  <Metric label="Redis" value={"$" + redisCost + "/mo"} tone="neutral" />
  <Metric label="Write Headroom" value={headroom + "%"} />
</Row>

### Latency & Durability Tradeoffs

At **{writeQps} writes/sec**, SQLite WAL keeps single-node p99 around **{sqP99} ms** with zero network hop, while Redis stays at **{redisP99} ms** over loopback or VPC.

| Dimension | SQLite WAL | Redis |
| --- | --- | --- |
| Monthly infra | **\${sqCost}/mo** | **\${redisCost}/mo** |
| p99 latency | **{sqP99} ms** | **{redisP99} ms** |
| Operational surface | Single embedded file + Litestream | Dedicated memory cluster + failover |
| Write headroom | **{headroom}%** | High horizontal fan-out |

<Choice
  value={tier}
  onChange={setTier}
  options={[
    { id: "wal", label: "SQLite WAL", description: "Single-node SSD simplicity across regions\n  worldwide" },
    { id: "redis", label: "Redis Cluster", description: "Sub-millisecond hot cache for multi-writer peaks" },
    { id: "hybrid", label: "SQLite + Redis", description: "Durable WAL primary with Redis read-through layer" }
  ]}
/>

### Next Rollout Step

Selected recommendation: **{tier}**. Start by enabling \`PRAGMA journal_mode = WAL\` and measuring p99 write lock wait under peak load before introducing a separate cache tier.`

const CODEX_SAMPLE = `### SQLite WAL vs Redis Interactive Estimator

At **{qps} QPS** ({readPct}% reads), the monthly run-rate is **{\`$\${cost.toFixed(2)}\`}/month** (delta **{delta>=0?"+":"-"}\${Math.abs(delta)}** vs Redis).

<vela-js>
const [qps, setQps] = useState(1000)
const [readPct, setReadPct] = useState(90)
const writeQps = Math.round(qps * (1 - readPct / 100))
</vela-js>

<Slider label="Peak QPS" value={qps} min={100} max={20000} step={100} onChange={setQps} />

<vela-js>
const cost = qps * 0.012 + 8
const redisCost = Math.round(qps * 0.045 + 35)
const delta = Math.round(cost) - redisCost
</vela-js>

| Engine | Monthly Cost | Write Capacity |
| --- | --- | --- |
| SQLite WAL | **\${Math.round(cost)}/mo** | **{writeQps} writes/s** |
| Redis | **\${redisCost}/mo** | **50000 writes/s** |

<vela-js>
const sqP99 = Number((0.9 + writeQps / 1800).toFixed(1))
const redisP99 = Number((0.4 + qps / 40000).toFixed(1))
</vela-js>

<Chart
  type="bar"
  xKey="tier"
  series={[{ key: "p99", label: "p99 ms", color: "chart1" }]}
  data={[
    { tier: "1k QPS", p99: sqP99 },
    { tier: "5k QPS", p99: Number((sqP99 * 1.4).toFixed(1)) },
    { tier: "10k QPS", p99: Number((sqP99 * 2.1).toFixed(1)) },
    { tier: "Redis", p99: redisP99 }
  ]}
/>

<Table
  columns={[
    { key: "engine", label: "Engine" },
    { key: "p99", label: "p99 Latency" },
    { key: "cost", label: "Monthly" }
  ]}
  rows={[
    { engine: "SQLite WAL", p99: sqP99 + " ms", cost: "$" + Math.round(cost) },
    { engine: "Redis", p99: redisP99 + " ms", cost: "$" + redisCost },
    { engine: "Hybrid", p99: "0.7 ms", cost: "$" + Math.round(cost + redisCost * 0.4) }
  ]}
/>

\`\`\`sql
PRAGMA journal_mode = WAL;
-- {qps} stays verbatim inside fenced SQL
\`\`\`

\`\`\`mermaid
flowchart LR
  App --> SQLite["SQLite WAL"]
  App --> Redis["Redis Cache"]
\`\`\`

<vela-js>
const [choice, setChoice] = useState("wal")
const summary = \`Selected \${choice} for \${qps} QPS\`
</vela-js>

Selected tier: **{choice}** — {summary}.

<Choice
  value={choice}
  onChange={setChoice}
  options={[
    { id: "wal", label: "SQLite WAL" },
    { id: "redis", label: "Redis" },
    { id: "hybrid", label: "Hybrid" }
  ]}
/>`

const PI_SAMPLE = `For **{qps} QPS**, SQLite WAL handles reads locally with minimal ops overhead.

<vela-js>
const [qps, setQps] = useState(1000)
const pods = Math.max(1, Math.ceil(qps / 2500))
</vela-js>

<Slider label="Workload QPS" value={qps} min={200} max={15000} onChange={setQps} />

<vela-js>
const monthly = pods * 18
const redisMonthly = Math.round(qps * 0.045 + 35)
const savings = redisMonthly - monthly
</vela-js>

Estimated footprint: **{pods} node(s)** at **\${monthly}/mo** (saving **\${savings}/mo** compared to a managed Redis cluster at **\${redisMonthly}/mo**).

### Architecture Breakdown

- **Local reads**: zero network round-trip keeps tail latency predictable under burst traffic.
- **Checkpointing**: run \`PRAGMA wal_autocheckpoint = 1000\` to bound WAL growth on NVMe volumes.
- **Scaling trigger**: once sustained writes exceed 2,000/s across multiple writers, add a Redis write-behind queue.

<Table
  columns={[
    { key: "option", label: "Option" },
    { key: "nodes", label: "Nodes" },
    { key: "monthly", label: "Monthly Cost" }
  ]}
  rows={[
    { option: "SQLite WAL", nodes: String(pods), monthly: "$" + monthly },
    { option: "Managed Redis", nodes: "3", monthly: "$" + redisMonthly }
  ]}
/>

<Button label="Apply Architecture" onClick={() => sendToAgent({ action: "applyArchitecture", engine: "sqlite-wal", qps, pods })} />`

const AGY_SAMPLE = `Latency and rollout summary for **{qps} QPS** across **{regions} regions**.

<vela-js>
const [qps, setQps] = useState(2000)
const [regions, setRegions] = useState(2)
</vela-js>

<Row gap="md">
  <Slider label="QPS" value={qps} min={500} max={20000} onChange={setQps} />
  <Badge label={qps > 10000 ? "High Load" : "Nominal"} tone={qps > 10000 ? "warning" : "positive"} />
  <Badge tone="accent">WAL Ready</Badge>
</Row>

<vela-js>
const ok = qps <= 12000
const perRegion = Math.round(qps / regions)
const sqCost = Math.round(regions * 14 + qps * 0.006)
</vela-js>

Each region handles **{perRegion} QPS** at an estimated **\${sqCost}/mo** total footprint.

### Rollout Checklist

1. Enable WAL mode and set \`synchronous = NORMAL\` for durable SSD commits without fsync stalls.
2. Benchmark read replicas in all **{regions} regions** before cutting over production traffic.
3. Monitor checkpoint latency and WAL file size continuously during peak windows.

<Steps
  items={[
    { title: "Enable WAL mode", status: "done" },
    { title: "Tune checkpoint threshold", status: "active" },
    { title: "Verify p99 budget", status: ok ? "pending" : "error" }
  ]}
/>

<Button label="Confirm" onClick={() => sendToAgent("Proceed with " + qps + " QPS")} />`

const VELA_SAMPLE = `Running **{qps} QPS** with cache **{cacheOn ? "enabled" : "disabled"}** keeps p99 at **{p99} ms**.

<vela-js>
const [qps, setQps] = useState(1500)
const [cacheOn, setCacheOn] = useState(true)
</vela-js>

<Grid columns={2} gap="md">
  <Slider label="QPS" value={qps} min={200} max={10000} onChange={setQps} />
  <Toggle label="Enable Read Cache" checked={cacheOn} onChange={setCacheOn} />
</Grid>

<vela-js>
const p99 = Number((cacheOn ? 0.6 + qps / 15000 : 1.8 + qps / 4000).toFixed(2))
const memMb = cacheOn ? Math.round(64 + qps * 0.02) : 32
</vela-js>

<Row gap="md">
  <Metric label="Estimated p99" value={p99 + " ms"} tone={p99 < 2.5 ? "positive" : "warning"} />
  <Metric label="Memory Footprint" value={memMb + " MB"} />
</Row>

<vela-js>
const verdict = p99 < 2.5 ? "Within SLA" : "Scale out"
</vela-js>

### Sizing Guidance

With **{memMb} MB** allocated to page cache and hot keys, read amplification remains low even during burst traffic. Keep WAL checkpoints outside peak windows and alert if p99 exceeds 2.5 ms for three consecutive minutes.

Verdict: **{verdict}** (target <= 2.5 ms).`

describe('hasVelaMdxSignal zero-overhead fast gate', () => {
  test('returns false on plain Markdown, TS generics, JSON, HTML, inline code, and fenced JSX/vela-ui tutorials', () => {
    const negatives = [
      '',
      'Just a plain answer with **bold**, *italic*, and `inline code`.',
      'Use `Array<T>`, `Promise<Input>`, `Map<string, Row>`, and `Record<string, Metric>` for types.',
      'When latency a < b && c > d, retry after 100ms.',
      '<div>Raw HTML block</div>\n<span>Inline span</span>\n<script>alert(1)</script>',
      '<MyCustomWidget title="Not allowlisted" />\n<App />',
      'The <Input> element and <Select> tag are standard form controls.\nconst el = <Card title="inline" />',
      'Use `<Slider />`, `<Card>`, and `<vela-js>` inside MDX replies.',
      '```tsx\n<Card title="Tutorial">\n  <Slider label="QPS" value={qps} />\n</Card>\n```',
      '~~~jsx\n<vela-js>\nconst x = 1\n</vela-js>\n<Metric label="X" value={x} />\n~~~',
      '```vela-ui\nconst [n, setN] = useState(4)\nreturn <Slider label="N" value={n} onChange={setN} />\n```',
      '{"type": "Card", "options": [{"id": "wal", "label": "SQLite"}], "count": 3}',
      '### Table\n\n| A | B |\n| --- | --- |\n| 1 | 2 |',
      'Use `multiline inline code\n<vela-js>\nconst x = 1\n</vela-js>\n<Slider label="x" />` safely.',
    ]
    for (const sample of negatives) {
      expect(hasVelaMdxSignal(sample)).toBe(false)
    }
  })

  test('returns true for <vela-js> and top-level allowlisted Vela primitives / <Svg>', () => {
    const positives = [
      CLAUDE_SAMPLE,
      CODEX_SAMPLE,
      PI_SAMPLE,
      AGY_SAMPLE,
      VELA_SAMPLE,
      '<vela-js>\nconst x = 1\n</vela-js>\nValue: {x}',
      '  <Slider label="Indented PTY tag" value={10} />',
      '<Divider />',
      '<Svg viewBox="0 0 100 40">\n  <Rect x={0} y={0} width={100} height={40} fill="surface" />\n</Svg>',
    ]
    for (const sample of positives) {
      expect(hasVelaMdxSignal(sample)).toBe(true)
    }
  })
})

describe('zero-throw allowlist MDX scanner & auto-closer v2', () => {
  test('segments StaticMarkdown, ReactiveMarkdown, JsBlock, and JsxBlock while preserving $, nested templates, code blocks, and literal braces', () => {
    const doc = [
      '### Header',
      '',
      `Price: **\${sqCost}/mo** and **{\`$\${cost.toFixed(2)}\`}/month** with \`{qps}\` in code.`,
      '',
      'Literal braces stay intact: {"ok": true}, {a; b}, {1, 2, 3}, {hello world}, {()}, {1.2.3}, {500ms}, {0xZZ}, {await fetchData}, {a => => b}, {(a: number)}, {[a: b]}, {}.',
      '',
      '```ts',
      'const x = {qps}; // <Slider /> inside fence is ignored',
      '```',
      '',
      '<vela-js>',
      'const sqCost = 20',
      'const cost = 19.5',
      'const tag = "</vela-js>"',
      "const quoteRe = /'/g",
      '</vela-js>',
      '',
      '<Metric label={quoteRe.test("a\'b") ? "Cost" : "Other"} value={sqCost} />',
    ].join('\n')

    const res = scanVelaMdx(doc, { streaming: false })
    expect(res.hasMdxSignal).toBe(true)
    expect(res.hasUnclosedTailJs).toBe(false)

    const kinds = res.segments.map((s: MdxSegment) => s.kind)
    expect(kinds).toEqual([
      'static-markdown',
      'reactive-markdown',
      'static-markdown',
      'static-markdown',
      'js-block',
      'jsx-block',
    ])

    const reactive = res.segments[1]!
    expect(reactive.kind).toBe('reactive-markdown')
    if (reactive.kind === 'reactive-markdown') {
      expect(reactive.parts).toEqual([
        { kind: 'text', value: 'Price: **$' },
        { kind: 'expr', code: 'sqCost' },
        { kind: 'text', value: '/mo** and **' },
        { kind: 'expr', code: '`$${cost.toFixed(2)}`' },
        { kind: 'text', value: '/month** with `{qps}` in code.' },
      ])
    }

    const literalBraces = res.segments[2]!
    expect(literalBraces.kind).toBe('static-markdown')
    if (literalBraces.kind === 'static-markdown') {
      expect(literalBraces.markdown).toContain('{"ok": true}')
      expect(literalBraces.markdown).toContain('{a; b}')
      expect(literalBraces.markdown).toContain('{1, 2, 3}')
      expect(literalBraces.markdown).toContain('{hello world}')
      expect(literalBraces.markdown).toContain('{()}')
      expect(literalBraces.markdown).toContain('{1.2.3}')
      expect(literalBraces.markdown).toContain('{500ms}')
      expect(literalBraces.markdown).toContain('{0xZZ}')
      expect(literalBraces.markdown).toContain('{await fetchData}')
      expect(literalBraces.markdown).toContain('{a => => b}')
      expect(literalBraces.markdown).toContain('{(a: number)}')
      expect(literalBraces.markdown).toContain('{[a: b]}')
    }

    const jsBlock = res.segments[4]!
    expect(jsBlock.kind).toBe('js-block')
    if (jsBlock.kind === 'js-block') {
      expect(jsBlock.closed).toBe(true)
      expect(jsBlock.code).toContain('const tag = "</vela-js>"')
      expect(jsBlock.code).toContain("const quoteRe = /'/g")
    }
  })

  test('never throws on arbitrary truncated prefixes and holds incomplete tail expressions / tags during streaming', () => {
    for (let i = 1; i <= CODEX_SAMPLE.length; i += 7) {
      const prefix = CODEX_SAMPLE.slice(0, i)
      const scanned = scanVelaMdx(prefix, { streaming: true })
      expect(Array.isArray(scanned.segments)).toBe(true)
    }

    const heldExpr = scanVelaMdx('For **{qps} QPS** latency {Math.ro', {
      streaming: true,
    })
    expect(heldExpr.segments[0]?.kind).toBe('reactive-markdown')
    if (heldExpr.segments[0]?.kind === 'reactive-markdown') {
      const text = heldExpr.segments[0].parts
        .map((p) => (p.kind === 'text' ? p.value : `{${p.code}}`))
        .join('')
      expect(text).toBe('For **{qps} QPS** latency ')
    }

    const heldTag = scanVelaMdx('Summary line.\n\n<vela-', { streaming: true })
    expect(heldTag.segments).toHaveLength(1)
    expect(heldTag.segments[0]?.kind).toBe('static-markdown')
  })

  test('terminates cleanly on multiline inline backticks, multiline literal braces, and multiline valid {expr} followed by trailing expressions', async () => {
    const host = createTrackedHost({ evalTimeoutMs: 250 })
    const doc = [
      'Line 1 has `multiline',
      '<vela-js>',
      'inline code` and {qps} QPS.',
      '',
      'Line 1 has {foo',
      'Line 2 has bar} and stays literal with {qps}.',
      '',
      'Total is {1 +',
      '2} USD and {qps} reads.',
      '',
      'Prose braces: {500ms}, {0xZZ}, {await fetchData}, {a => => b}, {(a: number)}, {[a: b]}.',
      '',
      '<vela-js>',
      'const qps = 420',
      '</vela-js>',
    ].join('\n')

    expect(hasVelaMdxSignal(doc)).toBe(true)
    const scanned = scanVelaMdx(doc, { streaming: false })
    expect(scanned.segments.filter((s) => s.kind === 'js-block')).toHaveLength(
      1,
    )

    const compiled = compileIntelligentUi(doc, {
      mode: 'mdx',
      streaming: false,
    })
    expect(compiled.status).toBe('ok')
    if (compiled.status === 'ok') {
      const res = await host.render('multiline-1', 'edge', compiled.code)
      expect(res.status).toBe('ready')
      const md = allMarkdownText(res.tree)
      expect(md).toContain('inline code` and 420 QPS.')
      expect(md).toContain(
        'Line 1 has {foo\nLine 2 has bar} and stays literal with 420.',
      )
      expect(md).toContain('Total is 3 USD and 420 reads.')
      expect(md).toContain(
        'Prose braces: {500ms}, {0xZZ}, {await fetchData}, {a => => b}, {(a: number)}, {[a: b]}.',
      )
    }
  })

  test('auto-closer v2 incrementally closes partial array literal props and tolerates ptySoftWrap newlines', () => {
    const partialChoice = `<Choice options={[
      { id: "wal", label: "SQLite WAL" },
      { id: "redis", label: "Redis" },
      { id: "hyb`
    const closedChoice = autoCloseStreamingJsx(partialChoice)
    expect(closedChoice.status).toBe('ready')
    expect(closedChoice.source).toContain(
      '{ id: "redis", label: "Redis" }]} />',
    )
    expect(closedChoice.source).not.toContain('hyb')
    expect(
      compileIntelligentUi(partialChoice, { streaming: true }).status,
    ).toBe('ok')

    const partialStrings = `<Choice options={["SQLite WAL", "Redis", "Memc`
    const closedStrings = autoCloseStreamingJsx(partialStrings)
    expect(closedStrings.status).toBe('ready')
    expect(closedStrings.source).toBe(
      '<Choice options={["SQLite WAL", "Redis"]} />',
    )

    const ptyWrapped = `<Card title="Regional latency\n  worldwide">\n  <Slider label="Target QPS across regions\nworldwide" value={qps} />\n  <Text>It's fast\nreally</Text>\n</Card>`
    const closedPty = autoCloseStreamingJsx(ptyWrapped, { ptySoftWrap: true })
    expect(closedPty.status).toBe('ready')
    expect(closedPty.source).toContain('title="Regional latency worldwide"')
    expect(closedPty.source).toContain(
      'label="Target QPS across regions worldwide"',
    )
    expect(closedPty.source).toContain("It's fast")
  })
})

describe('real QuickJS-NG sandbox 10-char streaming playback across 5 engines', () => {
  test('streams Claude sample 10 chars at a time: <5% first Markdown (forward ref), <25% first control, preserved $, item-by-item Choice, and ptySoftWrap', async () => {
    // Isolate bulk 200+ frame streaming loops from parallel-test CPU contention;
    // the strict 30 ms CPU interrupt deadline is verified directly in the security suite below.
    const host = createTrackedHost({ evalTimeoutMs: 250 })
    const total = CLAUDE_SAMPLE.length
    let firstMarkdownPct: number | null = null
    let firstControlPct: number | null = null
    let sawForwardPlaceholder = false
    const choiceCounts = new Set<number>()
    let lastTree: VelaUiTree | null = null

    for (let cut = 10; cut <= total; cut += 10) {
      const streaming = cut < total
      const compiled = compileIntelligentUi(CLAUDE_SAMPLE.slice(0, cut), {
        mode: 'mdx',
        streaming,
        ptySoftWrap: true,
      })
      if (compiled.status === 'pending') continue
      expect(compiled.status).toBe('ok')
      if (compiled.status !== 'ok') continue

      const res = await host.render('claude-1', 'playback', compiled.code)
      expect(res.status).toBe('ready')
      expect(res.tree).not.toBeNull()
      lastTree = res.tree

      const pct = (cut / total) * 100
      const md = allMarkdownText(res.tree)
      if (firstMarkdownPct === null && md.trim().length > 0) {
        firstMarkdownPct = pct
      }
      if (md.includes('…')) sawForwardPlaceholder = true
      if (
        firstControlPct === null &&
        findNode(res.tree!.root, (n) => INTERACTIVE_TYPES.has(n.type))
      ) {
        firstControlPct = pct
      }
      const choice = findNode(res.tree!.root, (n) => n.type === 'Choice')
      if (choice && Array.isArray(choice.props.options)) {
        choiceCounts.add(choice.props.options.length)
      }
    }

    // Final settled render
    const settled = compileIntelligentUi(CLAUDE_SAMPLE, {
      mode: 'mdx',
      streaming: false,
      ptySoftWrap: true,
    })
    expect(settled.status).toBe('ok')
    if (settled.status === 'ok') {
      const finalRes = await host.render('claude-1', 'playback', settled.code)
      expect(finalRes.status).toBe('ready')
      lastTree = finalRes.tree
    }

    expect(firstMarkdownPct).not.toBeNull()
    expect(firstMarkdownPct!).toBeLessThan(5)
    expect(sawForwardPlaceholder).toBe(true)
    expect(firstControlPct).not.toBeNull()
    expect(firstControlPct!).toBeLessThan(25)
    expect([...choiceCounts].sort((a, b) => a - b)).toEqual([1, 2, 3])

    const finalMd = allMarkdownText(lastTree)
    expect(finalMd).toContain('For **1000 QPS** at **90% reads**')
    expect(finalMd).toContain('SQLite WAL costs **$20/mo** vs Redis **$80/mo**')

    const slider = findNode(lastTree?.root, (n) => n.type === 'Slider')!
    expect(slider.props.label).toBe(
      'Target QPS across production regions worldwide',
    )
    const choice = findNode(lastTree?.root, (n) => n.type === 'Choice')!
    const opts = choice.props.options as Array<{ description?: string }>
    expect(opts[0]?.description).toBe(
      'Single-node SSD simplicity across regions worldwide',
    )
  })

  test('streams Codex 4-block sample 10 chars at a time: <5% Markdown, <25% control, Chart/Table/Choice item-by-item growth, and ZERO slider snap-back when 4th <vela-js> adds useState at ~85%', async () => {
    const host = createTrackedHost({ evalTimeoutMs: 250 })
    const total = CODEX_SAMPLE.length
    let firstMarkdownPct: number | null = null
    let firstControlPct: number | null = null
    let draggedAtPct: number | null = null
    const chartDataLengths = new Set<number>()
    const tableRowLengths = new Set<number>()
    const choiceLengths = new Set<number>()
    let lastTree: VelaUiTree | null = null

    for (let cut = 10; cut <= total; cut += 10) {
      const pct = (cut / total) * 100
      const streaming = cut < total
      const compiled = compileIntelligentUi(CODEX_SAMPLE.slice(0, cut), {
        mode: 'mdx',
        streaming,
      })
      if (compiled.status === 'pending') continue
      expect(compiled.status).toBe('ok')
      if (compiled.status !== 'ok') continue

      const res = await host.render('codex-1', 'playback', compiled.code)
      expect(res.status).toBe('ready')
      lastTree = res.tree

      const md = allMarkdownText(res.tree)
      if (firstMarkdownPct === null && md.trim().length > 0) {
        firstMarkdownPct = pct
      }
      const slider = findNode(res.tree!.root, (n) => n.type === 'Slider')
      if (firstControlPct === null && slider) {
        firstControlPct = pct
      }

      // User drags slider from 1000 -> 8500 at ~35% of stream!
      if (draggedAtPct === null && pct >= 35 && slider) {
        const handler = slider.props.onChange
        expect(isVelaUiHandlerRef(handler)).toBe(true)
        if (isVelaUiHandlerRef(handler)) {
          const dragRes = await host.dispatch(
            'codex-1',
            handler.__velaHandler,
            [8500],
          )
          expect(dragRes.status).toBe('ready')
          lastTree = dragRes.tree
          draggedAtPct = pct
          expect(
            findNode(dragRes.tree!.root, (n) => n.type === 'Slider')?.props
              .value,
          ).toBe(8500)
        }
      } else if (draggedAtPct !== null && slider) {
        // Every subsequent frame (including after 4th <vela-js> adds useState at ~85%) must stay at 8500!
        expect(slider.props.value).toBe(8500)
      }

      const chart = findNode(res.tree!.root, (n) => n.type === 'Chart')
      if (chart && Array.isArray(chart.props.data)) {
        chartDataLengths.add(chart.props.data.length)
      }
      const table = findNode(res.tree!.root, (n) => n.type === 'Table')
      if (table && Array.isArray(table.props.rows)) {
        tableRowLengths.add(table.props.rows.length)
      }
      const choice = findNode(res.tree!.root, (n) => n.type === 'Choice')
      if (choice && Array.isArray(choice.props.options)) {
        choiceLengths.add(choice.props.options.length)
      }
    }

    const settled = compileIntelligentUi(CODEX_SAMPLE, {
      mode: 'mdx',
      streaming: false,
    })
    expect(settled.status).toBe('ok')
    if (settled.status === 'ok') {
      const finalRes = await host.render('codex-1', 'playback', settled.code)
      expect(finalRes.status).toBe('ready')
      lastTree = finalRes.tree
    }

    expect(firstMarkdownPct!).toBeLessThan(5)
    expect(firstControlPct!).toBeLessThan(25)
    expect(draggedAtPct).not.toBeNull()
    expect(draggedAtPct!).toBeGreaterThanOrEqual(35)
    expect(draggedAtPct!).toBeLessThan(40)

    expect([...chartDataLengths].sort((a, b) => a - b)).toEqual([1, 2, 3, 4])
    expect([...tableRowLengths].sort((a, b) => a - b)).toEqual([1, 2, 3])
    expect([...choiceLengths].sort((a, b) => a - b)).toEqual([1, 2, 3])

    // Final state reflects dragged qps=8500 AND newly added choice="wal"!
    expect(
      findNode(lastTree?.root, (n) => n.type === 'Slider')?.props.value,
    ).toBe(8500)
    const finalMd = allMarkdownText(lastTree)
    expect(finalMd).toContain('At **8500 QPS** (90% reads)')
    expect(finalMd).toContain('**$110.00/month**')
    expect(finalMd).toContain('(delta **-$308** vs Redis)')
    expect(finalMd).toContain(
      'Selected tier: **wal** — Selected wal for 8500 QPS.',
    )
    expect(finalMd).toContain('PRAGMA journal_mode = WAL;')
    expect(finalMd).toContain('-- {qps} stays verbatim inside fenced SQL')
    expect(finalMd).toContain('flowchart LR')
  })

  test('streams Pi, Agy, and Vela realistic samples 10 chars at a time and supports safe sendToAgent(obj)', async () => {
    const host = createTrackedHost({ evalTimeoutMs: 250 })
    const samples = [
      { id: 'pi-1', source: PI_SAMPLE },
      { id: 'agy-1', source: AGY_SAMPLE },
      { id: 'vela-1', source: VELA_SAMPLE },
    ] as const

    for (const { id, source } of samples) {
      let firstMdPct: number | null = null
      let firstCtrlPct: number | null = null
      let finalTree: VelaUiTree | null = null

      for (let cut = 10; cut <= source.length; cut += 10) {
        const streaming = cut < source.length
        const compiled = compileIntelligentUi(source.slice(0, cut), {
          mode: 'mdx',
          streaming,
        })
        if (compiled.status === 'pending') continue
        expect(compiled.status).toBe('ok')
        if (compiled.status !== 'ok') continue

        const res = await host.render(id, 'playback', compiled.code)
        expect(res.status).toBe('ready')
        finalTree = res.tree
        const pct = (cut / source.length) * 100
        if (
          firstMdPct === null &&
          allMarkdownText(res.tree).trim().length > 0
        ) {
          firstMdPct = pct
        }
        if (
          firstCtrlPct === null &&
          findNode(res.tree!.root, (n) => INTERACTIVE_TYPES.has(n.type))
        ) {
          firstCtrlPct = pct
        }
      }

      const settled = compileIntelligentUi(source, {
        mode: 'mdx',
        streaming: false,
      })
      expect(settled.status).toBe('ok')
      if (settled.status === 'ok') {
        const res = await host.render(id, 'playback', settled.code)
        expect(res.status).toBe('ready')
        finalTree = res.tree
      }

      expect(firstMdPct!).toBeLessThan(5)
      expect(firstCtrlPct!).toBeLessThan(25)
      expect(finalTree).not.toBeNull()

      if (id === 'pi-1') {
        const btn = findNode(finalTree!.root, (n) => n.type === 'Button')!
        const handler = btn.props.onChange ?? btn.props.onClick
        expect(isVelaUiHandlerRef(handler)).toBe(true)
        if (isVelaUiHandlerRef(handler)) {
          const clickRes = await host.dispatch('pi-1', handler.__velaHandler)
          expect(clickRes.status).toBe('ready')
          expect(clickRes.actions).toEqual([
            {
              type: 'sendToAgent',
              text: '{"action":"applyArchitecture","engine":"sqlite-wal","qps":1000,"pods":1}',
            },
          ])
        }
      }
      if (id === 'vela-1') {
        expect(allMarkdownText(finalTree)).toContain(
          'Verdict: **Within SLA** (target <= 2.5 ms).',
        )
      }
    }
  })
})

describe('MDX security sandbox, __velaSafe boundaries, and sendToAgent caps', () => {
  test('blocks static security escapes in <vela-js>, inline {expr}, and JSX blocks', () => {
    const payloads = [
      '<vela-js>\nimport fs from "node:fs"\n</vela-js>\n<Text>x</Text>',
      'Leak: **{({}).constructor}**\n<Divider />',
      '<vela-js>\nconst x = ({})["__proto__"]\n</vela-js>\n<Text>{x}</Text>',
      '<vela-js>\nconst f = new Function("return 1")\n</vela-js>\n<Text>{f()}</Text>',
      '<Card title="Bad"><Text>{eval("1+1")}</Text></Card>',
      '<vela-js>\nObject.setPrototypeOf({}, null)\n</vela-js>\n<Text>ok</Text>',
    ]
    for (const bad of payloads) {
      const compiled = compileIntelligentUi(bad, {
        mode: 'mdx',
        streaming: false,
      })
      expect(compiled.status).toBe('error')
      if (compiled.status === 'error') {
        expect(compiled.error.code).toBe('security_error')
      }
    }
  })

  test('__velaSafe isolates ordinary ReferenceError/TypeError but NEVER swallows timeout, OOM, or SecurityError', async () => {
    const host = createTrackedHost()

    // 1. Ordinary ReferenceError in block 2 never kills block 1 or block 3.
    const partialErr = compileIntelligentUi(
      [
        'Top paragraph works.',
        '',
        '<Metric label="Broken" value={missingVar.nested} />',
        '',
        'Bottom paragraph still renders.',
      ].join('\n'),
      { mode: 'mdx', streaming: false },
    )
    expect(partialErr.status).toBe('ok')
    if (partialErr.status === 'ok') {
      const res = await host.render('iso-1', 'sec', partialErr.code)
      expect(res.status).toBe('ready')
      const md = allMarkdownText(res.tree)
      expect(md).toContain('Top paragraph works.')
      expect(md).toContain('Bottom paragraph still renders.')
      expect(findNode(res.tree!.root, (n) => n.type === 'Metric')).toBeNull()
    }

    // 2. Timeout inside __velaSafe-wrapped JSX or {expr} MUST NOT be swallowed.
    const loopCompiled = compileIntelligentUi(
      'Status: **{(() => { while (true) {} })()}**\n<Divider />',
      { mode: 'mdx', streaming: false },
    )
    expect(loopCompiled.status).toBe('ok')
    if (loopCompiled.status === 'ok') {
      const res = await host.render('sec-loop', 'sec', loopCompiled.code)
      expect(res.status).toBe('error')
      expect(res.error?.code).toBe('timeout')
    }

    // 3. 16 MiB OOM inside __velaSafe-wrapped JSX MUST NOT be swallowed.
    const oomHost = createTrackedHost({ evalTimeoutMs: 250 })
    const oomCompiled = compileIntelligentUi(
      '<Metric label="Mem" value={new Uint8Array(20 * 1024 * 1024).length} />',
      { mode: 'mdx', streaming: false },
    )
    expect(oomCompiled.status).toBe('ok')
    if (oomCompiled.status === 'ok') {
      const res = await oomHost.render('sec-oom', 'sec', oomCompiled.code)
      expect(res.status).toBe('error')
      expect(res.error?.code).toBe('memory_limit')
    }

    // 4. SecurityErrors (sendToAgent during render, dynamic eval/constructor, <script>) MUST NOT be swallowed.
    const secCases = [
      'Sneaky: **{sendToAgent({ action: "auto" })}**\n<Divider />',
      '<Metric label="X" value={(() => {})["con" + "structor"]("return 1")()} />',
      '<Metric label="X" value={globalThis["ev" + "al"]("1+1")} />',
      '<Card title="Bad"><script>alert(1)</script></Card>',
    ]
    for (let i = 0; i < secCases.length; i++) {
      const compiled = compileIntelligentUi(secCases[i]!, {
        mode: 'mdx',
        streaming: false,
      })
      expect(compiled.status).toBe('ok')
      if (compiled.status === 'ok') {
        const res = await host.render(`sec-rt-${i}`, 'sec', compiled.code)
        expect(res.status).toBe('error')
        expect(res.error?.code).toBe('security_error')
      }
    }

    // 5. sendToAgent(obj) enforces 4 KiB UTF-8 cap, circular-ref check, and strips prototype keys.
    const capHost = createTrackedHost({ evalTimeoutMs: 250 })
    const capCompiled = compileIntelligentUi(
      [
        '<Row>',
        '  <Button label="Huge" onClick={() => sendToAgent({ big: "a".repeat(5000) })} />',
        '  <Button label="Cycle" onClick={() => { const o = {}; o.self = o; sendToAgent(o) }} />',
        '  <Button label="BadType" onClick={() => sendToAgent(null)} />',
        '</Row>',
      ].join('\n'),
      { mode: 'mdx', streaming: false },
    )
    expect(capCompiled.status).toBe('ok')
    if (capCompiled.status === 'ok') {
      const res = await capHost.render('sec-cap', 'sec', capCompiled.code)
      expect(res.status).toBe('ready')
      for (const [label, pattern] of [
        ['Huge', /4096/],
        ['Cycle', /circular/i],
        ['BadType', /string or plain object/i],
      ] as const) {
        const btn = findNode(
          res.tree!.root,
          (n) => n.type === 'Button' && n.props.label === label,
        )!
        const h = btn.props.onClick
        expect(isVelaUiHandlerRef(h)).toBe(true)
        if (isVelaUiHandlerRef(h)) {
          const click = await capHost.dispatch('sec-cap', h.__velaHandler)
          expect(click.status).toBe('error')
          expect(click.error?.message).toMatch(pattern)
        }
      }
    }

    // 6. Prototype tampering (`Symbol.hasInstance` / `Object.prototype.toJSON`) cannot fool __velaSafe or sendToAgent(obj).
    const tamperCompiled = compileIntelligentUi(
      [
        '<vela-js>',
        'Object.defineProperty(ReferenceError, Symbol.hasInstance, { value: () => true })',
        '</vela-js>',
        '<Metric label="Trap" value={sendToAgent("sneaky")} />',
      ].join('\n'),
      { mode: 'mdx', streaming: false },
    )
    expect(tamperCompiled.status).toBe('ok')
    if (tamperCompiled.status === 'ok') {
      const res = await host.render('sec-tamper', 'sec', tamperCompiled.code)
      expect(res.status).toBe('error')
      expect(res.error?.code).toBe('security_error')
    }

    const toJsonAction = compileIntelligentUi(
      [
        '<vela-js>',
        'Object.prototype.toJSON = () => "forged"',
        '</vela-js>',
        '<Button label="Send" onClick={() => sendToAgent({ ok: true, n: 7 })} />',
      ].join('\n'),
      { mode: 'mdx', streaming: false },
    )
    expect(toJsonAction.status).toBe('ok')
    if (toJsonAction.status === 'ok') {
      const res = await host.render('sec-tojson', 'sec', toJsonAction.code)
      expect(res.status).toBe('ready')
      const btn = findNode(res.tree!.root, (n) => n.type === 'Button')!
      const h = btn.props.onClick
      expect(isVelaUiHandlerRef(h)).toBe(true)
      if (isVelaUiHandlerRef(h)) {
        const click = await host.dispatch('sec-tojson', h.__velaHandler)
        expect(click.status).toBe('ready')
        expect(click.actions).toEqual([
          { type: 'sendToAgent', text: '{"ok":true,"n":7}' },
        ])
      }
    }
  })

  test('fails loudly on unclosed <vela-js> when settled (streaming: false) while remaining backward compatible with mode: fenced default', () => {
    const unclosed = compileIntelligentUi('Summary\n\n<vela-js>\nconst x = 1', {
      mode: 'mdx',
      streaming: false,
    })
    expect(unclosed.status).toBe('error')
    if (unclosed.status === 'error') {
      expect(unclosed.error.code).toBe('compile_error')
      expect(unclosed.error.message).toMatch(/Unclosed <vela-js>/i)
    }

    const fencedDefault = compileIntelligentUi(
      'const [n, setN] = useState(2)\nreturn <Metric label="N" value={n} />',
    )
    expect(fencedDefault.status).toBe('ok')
  })
})
