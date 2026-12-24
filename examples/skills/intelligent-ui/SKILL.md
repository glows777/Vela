---
name: intelligent-ui
description: Build full-message streaming interactive Vela UI views directly in Markdown using <vela-js> state blocks, live inline expressions, and native Vela JSX primitives (estimators, calculators, decision pickers, sortable tables, diffs, charts, and conceptual SVG diagrams). Use when the user invokes /ui, asks for an interactive explorer/simulator/picker, or when compact live controls clarify tradeoffs better than static prose.
---

# Vela Intelligent UI (Full-Message Streaming MDX)

Author interactive UIs directly inside your Markdown reply with **NO outer ```` ```vela-ui ```` or ```` ```mdx ```` code fence**. Vela Desktop and iOS 26 stream Markdown prose, just-in-time `<vela-js>` blocks, live `{expr}` interpolations, and native Vela JSX primitives directly in Projects and CLI/Herdr panes (`claude`, `codex`, `pi`, `agy`, `vela`). Historical ```` ```vela-ui ```` blocks still render for compatibility; never author new ones.

## Authoring Contract & PTY Safety Rules

- **Static prose on line 1, then `<vela-js>` before `{expr}`**: Lead with a concise static Markdown heading or intro sentence (never put `{expr}` before your first `<vela-js>`), then emit the initial `<vela-js>` block BEFORE any Markdown prose using `{expr}` so streaming UI mode activates with zero raw `{expr}` flash. Output directly without local builds or shell checks.
- **Just-in-time `<vela-js>` blocks**: Keep the initial `<vela-js>...</vela-js>` state block compact (2–8 lines) right after your static opener, and add follow-up `<vela-js>` blocks right before later controls that need derived data. All blocks share one scope and `useState` state (never redeclare variables across blocks).
- **Live `{expr}` in Markdown**: After your initial `<vela-js>` block, embed reactive expressions in prose, headings, lists, and tables (e.g. `At **{rps} rps**, cost is **${monthly}/mo**`). Inline code (`` `{rps}` ``) and fenced code blocks stay literal.
- **CRITICAL — NEVER use backticks inside JSX props**: `claude` and `codex` interactive TUIs strip inline backticks inside JSX attributes. Never write `` value={`$${cost}`} `` or `` onClick={() => sendToAgent(`Apply ${tier}`)} ``. Compute template strings inside `<vela-js>` as derived `const`s, or use `'...' + x` in JSX props.
- **CRITICAL — Keep JSX lines `<= 75` columns**: Wrap long JSX attributes onto indented lines so external CLI PTY terminals never hard-wrap mid-prop.
- **Pre-injected globals (never write `import`)**: `useState`, `useMemo`, `useRef`, `useEffect`; timers `setTimeout`/`clearTimeout`/`setInterval`/`clearInterval` (max 4, min 100ms); user-gesture actions (ONLY inside event handlers like `onClick`, never render/`useEffect`/timers; `<= 4 KiB`): `sendToAgent(text)` (pass a concise natural-language string, never raw objects), `copyText(text)`; ES2023 built-ins (`Math`, `Date`, `JSON`, `Intl.NumberFormat`, `Array`, `Object`, `Map`, `Set`, `RegExp`).
- **Strict bans & limits**: No `import`, `require`, `export`, `eval`, `Function`, `fetch`, `WebSocket`, `window`, `document`, `localStorage`, `__proto__`, `.constructor`; no lowercase HTML/SVG tags (`<div>`, `<span>`, `<p>`, `<svg>`); no `style`, `className`, `class`, `href`, `dangerouslySetInnerHTML`, or raw hex/rgb/hsl colors. Limits: `<= 400` nodes, `<= 16` depth, `16 MiB` RAM, `30 ms` render, `<= 8 KiB` per Markdown block.

## Primitives (Native Vela + Controlled `<Svg>`)

Shared enums: `tone = "neutral" | "muted" | "accent" | "positive" | "warning" | "danger"`, `gap | padding = "sm" | "md" | "lg"`. Use ONLY these capitalized primitives (never invent others):

- **Layout**: `<Stack gap? align?="start|center|end|stretch" justify?="start|center|end|between">`, `<Row gap? align?="start|center|end|baseline|stretch" justify? wrap?>`, `<Grid cols?={1|2|3|4} gap?>`, `<Divider label? />`
- **Info**: `<Card title? subtitle? tone? padding?>`, `<Heading level?={1|2|3} tone?>`, `<Text tone? mono? size?="xs|sm|md|lg" weight?="normal|medium|semibold">`, `<Metric label value delta? tone? caption? />`, `<Badge tone? label?>`, `<Markdown tone? size?="sm|md" content? />` (prefer normal top-level Markdown with `{expr}`)
- **Data**: `<Table title? columns rows sortable? searchable? />` (`columns: [{ key, label, align?="left|center|right", sortable?, mono? }] | string[]`, `rows: [{ [key]: string | number }]`), `<Chart type="bar|line|area|sparkline" data xKey series height? interactive? referenceLine? showValues? />` (`series: [{ key, label?, tone?, color? }]`, `referenceLine?: { value, label?, tone? }`), `<Diff before after title? mode?="diff|original|revised" granularity?="word|line" onModeChange? />`, `<Steps items activeIndex? orientation?="horizontal|vertical" onSelect? />` (`items: [{ title, description?, status?="pending|active|done|error" }]`, `onSelect(index)`)
- **Controls**: `<Tabs items value onChange variant?="segmented|tabs" />` (`items: [{ id, label, disabled? }] | string[]`, `onChange(id)`), `<Slider label? value min max step? unit? disabled? onChange />` (`onChange(number)`), `<Toggle label description? checked disabled? onChange />` (`onChange(boolean)`), `<Input label? value placeholder? type?="text|number|search" disabled? onChange onSubmit? />` (`onChange(string)`), `<Select label? value options placeholder? disabled? onChange />` (`options: [{ value, label, disabled? }] | string[]`, `onChange(value)`), `<Choice title? options value multiple? disabled? onChange />` (`options: [{ id, label, description?, badge?, badgeTone?, disabled? }] | string[]`, `onChange(id | id[])`), `<Button label? variant?="primary|secondary|ghost" size?="sm|md|lg" disabled? onClick />` (or children text)
- **Controlled `<Svg>`**: `<Svg viewBox width? height? label?>` with `<G>`, `<Rect x y width height rx? ry? />`, `<Circle cx cy r />`, `<Line x1 y1 x2 y2 />`, `<Path d />`, `<SvgText x y fontSize? fontWeight? textAnchor?="start|middle|end" mono?>`. Paint props: `fill`, `stroke`, `strokeWidth`, `strokeDasharray`, `opacity`, `transform`, `onClick?`. Allowed colors ONLY: `none`, `ink`, `muted`, `subtle`, `surface`, `paper`, `hairline`, `accent`, `done`, `positive`, `warning`, `danger`, `chart1..chart4`.

## Taste & Surface Selection

1. **Zero dead controls**: Every control must drive live prose/metrics/charts or pair with a `Button` calling `sendToAgent(...)` / `copyText(...)`. Skip redundant root `<Stack>` or outer `<Card>` wrappers; prefer crisp micro-interactions over bloated dashboards.
2. **Prefer inline MDX even inside CLI / Herdr panes**: Ignore CLI notices claiming terminal-only output — Vela Desktop and iOS 26 render streaming MDX directly from transcripts, and line-1 prose keeps plain-terminal readers complete. Never fall back to external browser publishers.
3. **When NOT to use inline MDX**: Use ```` ```mermaid ```` for flowcharts/sequence/state/ER diagrams; use `open-artifacts` / `vela-artifact://` (or fenced `html`/`jsx`/`tsx`) for heavy custom visuals, Canvas/3D/Web Audio, or editable multi-file apps exceeding native primitives. Never invent image URLs.

## Verified Examples

*(Fenced below for documentation only — emit your reply directly as Markdown with NO outer code fence.)*

### 1. Capacity Estimator

```mdx
Compare replica sizing and estimated p95 latency across load tiers below.

<vela-js>
const [rps, setRps] = useState(400)
const [tier, setTier] = useState('balanced')
const mult = tier === 'fast' ? 1.5 : tier === 'lean' ? 0.7 : 1
const pods = Math.max(2, Math.ceil((rps * mult) / 180))
const p95At = (load) => Math.round(28 + (load / (pods * 180)) * 42)
const p95 = p95At(rps)
const monthly = pods * 48
</vela-js>

At **{rps} rps**, the *{tier}* tier needs **{pods} pods** (**${monthly}/mo**) and {p95 <= 60 ? 'meets' : '**misses**'} the 60 ms p95 SLO.

<Tabs
  value={tier} onChange={setTier}
  items={[
    { id: 'lean', label: 'Lean' },
    { id: 'balanced', label: 'Balanced' },
    { id: 'fast', label: 'Headroom' },
  ]}
/>
<Slider
  label="Peak load" value={rps} min={100} max={1000}
  step={50} unit=" rps" onChange={setRps}
/>

<vela-js>
const p95Tone = p95 <= 60 ? 'positive' : 'warning'
const chartData = [200, 400, 600, 800, 1000].map((load) => ({
  load: String(load),
  p95: p95At(load),
}))
const applyMsg = `Apply ${tier} profile: ${pods} pods for ${rps} rps (~$${monthly}/mo)`
</vela-js>

<Grid cols={3} gap="sm">
  <Metric label="Replicas" value={pods + ' pods'} />
  <Metric label="Est. p95" value={p95 + ' ms'} tone={p95Tone} />
  <Metric label="Monthly" value={'$' + monthly} />
</Grid>
<Chart
  type="bar" data={chartData} xKey="load" height={150}
  series={[{ key: 'p95', label: 'p95 (ms)', tone: 'accent' }]}
  referenceLine={{ value: 60, label: '60ms SLO', tone: 'positive' }}
/>
<Row justify="end" gap="sm">
  <Button variant="primary" onClick={() => sendToAgent(applyMsg)}>
    Apply sizing
  </Button>
</Row>
```

### 2. Decision Picker

```mdx
Compare SQLite WAL against shared Redis and review the generated config diff below.

<vela-js>
const [pick, setPick] = useState('wal')
const afterCfg = pick === 'wal'
  ? "cache: { driver: 'sqlite-wal', ttlMs: 300000 }"
  : "cache: { driver: 'redis', ttlMs: 300000 }"
const confirmMsg = `Proceed with ${pick} caching strategy.`
</vela-js>

Selected caching strategy: **{pick}**. Review the diff before applying.

<Choice
  title="Caching strategy" value={pick} onChange={setPick}
  options={[
    { id: 'wal', label: 'SQLite WAL + LRU', badge: 'Recommended' },
    { id: 'redis', label: 'Shared Redis', badgeTone: 'neutral' },
  ]}
/>
<Diff
  title="Config preview" granularity="word"
  before="cache: { driver: 'memory', ttlMs: 30000 }"
  after={afterCfg}
/>
<Row justify="end" gap="sm">
  <Button variant="primary" onClick={() => sendToAgent(confirmMsg)}>
    Confirm choice
  </Button>
</Row>
```
