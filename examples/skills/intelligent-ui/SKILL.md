---
name: intelligent-ui
description: Build interactive inline Vela UI views inside ```vela-ui JSX blocks (estimators, calculators, decision pickers, sortable tables, diffs, charts, and conceptual SVG diagrams). Use when the user invokes /ui, asks for an interactive explorer/simulator/picker, or when compact live controls clarify tradeoffs better than static prose.
---

# Vela Intelligent UI (`vela-ui`)

Render lightweight, theme-native interactive UIs inline inside chat with one fenced `vela-ui` JSX block. Vela Desktop and iOS 26 parse `vela-ui` blocks natively in both Projects and CLI/Herdr panes (QuickJS-NG / JavaScriptCore) and map primitives directly to native Vela controls.

## Contract & Sandbox Rules

- **Fence**: One ```` ```vela-ui ```` block; output directly without running local builds or shell checks. **Entry** (shorthand preferred): `const [x, setX] = useState(4); return (<Stack gap="md">...</Stack>)` or `export default function App() { ... }`.
- **Pre-injected globals (never write `import`)**:
  - Hooks: `useState`, `useMemo`, `useRef`, `useEffect`; Timers: `setTimeout`/`clearTimeout`/`setInterval`/`clearInterval` (max 4, min 100ms).
  - Actions (ONLY inside user event handlers like `onClick` — never in render, `useEffect`, or timers; <= 4 KiB): `sendToAgent(text)`, `copyText(text)`.
  - Standard ES2023 built-ins: `Math`, `Date`, `JSON`, `Intl.NumberFormat`, `Array`, `Object`, `Map`, `Set`, `RegExp`.
- **Strict bans (rejected by compiler/VM)**:
  - No `import`, `require`, `export ... from`, `eval`, `Function`, `fetch`, `WebSocket`, `window`, `document`, `localStorage`, `__proto__`, `.constructor`.
  - No lowercase HTML/SVG tags (`<div>`, `<span>`, `<p>`, `<svg>`, `<rect>`); use ONLY capitalized primitives below (plus local PascalCase helper functions).
  - No `style`, `className`, `class`, `href`, `dangerouslySetInnerHTML`, or raw hex/rgb/hsl colors.
- **Limits**: <= 400 nodes, <= 16 depth, 16 MiB memory, 30 ms per render.

## Primitives (19 Native + Controlled `<Svg>`)

Shared enums: `tone = "neutral" | "muted" | "accent" | "positive" | "warning" | "danger"`, `gap | padding = "sm" | "md" | "lg"`.

- **Layout (4)**:
  - `<Stack gap? align?="start|center|end|stretch" justify?="start|center|end|between">`
  - `<Row gap? align?="start|center|end|baseline|stretch" justify? wrap?>`
  - `<Grid cols?={1|2|3|4} gap?>`, `<Divider label? />`
- **Information (6)**:
  - `<Card title? subtitle? tone? padding?>`, `<Heading level?={1|2|3} tone?>...</Heading>`
  - `<Text tone? mono? size?="sm|md|lg" weight?="normal|medium|semibold">...</Text>`
  - `<Metric label value delta? tone? caption? />`, `<Badge tone?>...</Badge>`
  - `` <Markdown tone? size?="sm|md">{`...`}</Markdown> `` (or `content="..."`) — reactive prose from state: **bold**, `` `code` ``, lists, quotes, tables, safe `https:` links; no images, HTML, or nested fences; <= 8 KiB.
- **Data & Visuals (4)**:
  - `<Table title? columns rows sortable? searchable? />` — `columns: [{ key, label, align?="left|center|right", sortable?, mono? }]`, `rows: [{ [key]: string | number }]`
  - `<Chart type="bar|line|area|sparkline" data xKey series height? interactive? referenceLine? showValues? />` — `series: [{ key, label?, tone?, color? }]`, `referenceLine?: { value, label?, tone? }`
  - `<Diff before after title? mode?="diff|original|revised" granularity?="word|line" onModeChange? />`
  - `<Steps items activeIndex? onSelect? />` — `items: [{ title, description?, status?="pending|active|done|error" }]`, `onSelect(index)`
- **Interaction & Decision (5 groups)**:
  - `<Tabs items value onChange variant?="segmented|tabs" />` — `items: [{ id, label, disabled? }]`, `onChange(id)`
  - `<Slider label? value min max step? unit? disabled? onChange />` — `onChange(number)`
  - `<Toggle label checked disabled? onChange />` — `onChange(boolean)`
  - `<Input label? value placeholder? type?="text|number|search" disabled? onChange onSubmit? />` — `onChange(string)`
  - `<Select label? value options placeholder? disabled? onChange />` — `options: [{ value, label, disabled? }]`, `onChange(value)`
  - `<Choice title? options value multiple? disabled? onChange />` — `options: [{ id, label, description?, badge?, badgeTone?, disabled? }]`, `onChange(id | id[])`
  - `<Button label? variant?="primary|secondary|ghost" disabled? onClick />` (or children text)
- **Controlled `<Svg>` (conceptual diagrams)**:
  - `<Svg viewBox width? height? label?>` with `<G>`, `<Rect x y width height rx? ry? />`, `<Circle cx cy r />`, `<Line x1 y1 x2 y2 />`, `<Path d />`, `<SvgText x y fontSize? fontWeight? textAnchor?="start|middle|end" mono?>...</SvgText>`.
  - Paint props: `fill`, `stroke`, `strokeWidth`, `strokeDasharray`, `opacity`, `transform`, `onClick?`.
  - Allowed `fill`/`stroke` tokens ONLY: `none`, `ink`, `muted`, `subtle`, `surface`, `paper`, `hairline`, `accent`, `done`, `positive`, `warning`, `danger`, `chart1`, `chart2`, `chart3`, `chart4`.

## Taste & Surface Selection

1. **Brief prose first**: Write 1–3 concise Markdown sentences with the conclusion BEFORE the `vela-ui` fence so CLI, Lark, and plain-text readers stay complete.
2. **No invented image URLs**: Draw concept visuals with `Svg`, `Chart`, `Steps`, or `mermaid`.
3. **Zero dead controls**: Every interactive control must update live derived output or pair with a `Button` calling `sendToAgent(...)` / `copyText(...)`. Skip redundant outer `Card` wrappers around the root `Stack`.
4. **Prefer inline `vela-ui` over HTML artifacts — even inside CLI / Herdr panes**: Vela Desktop and iOS 26 render ```` ```vela-ui ```` directly from CLI agent transcripts (`claude`, `codex`, `pi`, `agy`, `vela`). Do **not** switch to standalone HTML files or external browser-artifact publishers (such as `publish_artifact`) just because your CLI wrapper says replies are read in a terminal or editor; the brief prose above the fence already covers plain-terminal readers.
5. **Fast first frame**: Keep only `useState` and the main controls above `return (<Stack>...)`; declare derived math and view helpers as `function calc(...) { ... }` / `function Plan(...) { ... }` BELOW the return (Example 1). Hoisting makes them available, and the controls stream in before the helpers finish.
6. **Micro-interactions welcome**: A compact 5–15 line view (e.g. `Tabs` + `<Markdown>` command switcher, unit converter) often clarifies better than a dashboard; do not over-build. Use `<Markdown>` for live prose instead of stitching `Text` fragments.
- **When NOT to use `vela-ui`**: Use ```` ```mermaid ```` for flowcharts/sequence/state/ER diagrams; use HTML/Artifact views only for 3D/Canvas/Web Audio, multi-file apps, or full-page tools that exceed the 19 primitives.

## Verified Examples

### 1. Capacity Estimator (`Tabs` + `Slider` + `Markdown` + `Metric` + `Chart` + `sendToAgent`)

```vela-ui
const [rps, setRps] = useState(400)
const [tier, setTier] = useState('balanced')
return (
  <Stack gap="md">
    <Tabs value={tier} onChange={setTier} items={[{ id: 'lean', label: 'Lean' }, { id: 'balanced', label: 'Balanced' }, { id: 'fast', label: 'Headroom' }]} />
    <Slider label="Peak load" value={rps} min={100} max={1000} step={50} unit=" rps" onChange={setRps} />
    <Plan rps={rps} tier={tier} />
  </Stack>
)
// Hoisted helpers stream last; the controls above render first.
function Plan({ rps, tier }) {
  const { pods, p95, monthly, data } = calc(rps, tier)
  return (
    <Stack gap="md">
      <Markdown>{`At **${rps} rps** the *${tier}* tier needs **${pods} pods** (\`$${monthly}/mo\`) and ${p95 <= 60 ? 'meets' : '**misses**'} the 60 ms p95 SLO.`}</Markdown>
      <Grid cols={3} gap="sm">
        <Metric label="Replicas" value={`${pods} pods`} />
        <Metric label="Est. p95" value={`${p95} ms`} tone={p95 <= 60 ? 'positive' : 'warning'} />
        <Metric label="Monthly" value={`$${monthly}`} />
      </Grid>
      <Chart type="bar" data={data} xKey="load" series={[{ key: 'p95', label: 'p95 (ms)', tone: 'accent' }]} referenceLine={{ value: 60, label: '60ms SLO', tone: 'positive' }} height={150} />
      <Row justify="end" gap="sm">
        <Button variant="primary" onClick={() => sendToAgent(`Apply ${tier} profile: ${pods} pods for ${rps} rps (~$${monthly}/mo)`)}>Apply sizing</Button>
      </Row>
    </Stack>
  )
}
function calc(rps, tier) {
  const mult = tier === 'fast' ? 1.5 : tier === 'lean' ? 0.7 : 1
  const pods = Math.max(2, Math.ceil((rps * mult) / 180))
  const p95At = (load) => Math.round(28 + (load / (pods * 180)) * 42)
  const data = [200, 400, 600, 800, 1000].map((load) => ({ load: `${load}`, p95: p95At(load) }))
  return { pods, p95: p95At(rps), monthly: pods * 48, data }
}
```

### 2. Decision Picker (`Choice` + `Diff` + `sendToAgent`)

```vela-ui
const [pick, setPick] = useState('wal')
return (
  <Stack gap="md">
    <Choice
      title="Select caching strategy"
      value={pick}
      onChange={setPick}
      options={[
        { id: 'wal', label: 'SQLite WAL + LRU', description: 'Zero extra ops, 2ms reads', badge: 'Recommended' },
        { id: 'redis', label: 'Shared Redis', description: 'Multi-node coherence, extra hop', badgeTone: 'neutral' },
      ]}
    />
    <Diff
      title="Config preview"
      granularity="word"
      before="cache: { driver: 'memory', ttlMs: 30000 }"
      after={pick === 'wal' ? "cache: { driver: 'sqlite-wal', ttlMs: 300000 }" : "cache: { driver: 'redis', ttlMs: 300000 }"}
    />
    <Row justify="end" gap="sm">
      <Button variant="primary" onClick={() => sendToAgent(`Proceed with ${pick} caching strategy.`)}>Confirm choice</Button>
    </Row>
  </Stack>
)
```
