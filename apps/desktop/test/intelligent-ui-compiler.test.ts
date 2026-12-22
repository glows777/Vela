import { describe, expect, test } from 'bun:test'
import { autoCloseStreamingJsx } from '../src/shared/intelligent-ui/auto-close.ts'
import { compileIntelligentUi } from '../src/shared/intelligent-ui/compiler.ts'
import {
  isVelaUiHandlerRef,
  isVelaUiNodeType,
  isVelaUiSvgColor,
  isVelaUiSvgElementType,
  isVelaUiTone,
  VELA_UI_ALL_TYPES,
  VELA_UI_GAPS,
  VELA_UI_LIMITS,
  VELA_UI_PRIMITIVES,
  VELA_UI_SVG_COLORS,
  VELA_UI_SVG_ELEMENTS,
  VELA_UI_TONES,
  type VelaUiChartReferenceLine,
  type VelaUiChartSeries,
  type VelaUiChild,
  type VelaUiChoiceOption,
  type VelaUiErrorCode,
  type VelaUiGap,
  type VelaUiNodeType,
  type VelaUiPrimitiveType,
  type VelaUiPropValue,
  type VelaUiRenderStatus,
  type VelaUiSelectOption,
  type VelaUiStepItem,
  type VelaUiSvgColor,
  type VelaUiSvgElementType,
  type VelaUiTabItem,
  type VelaUiTableColumn,
  type VelaUiTone,
} from '../src/shared/intelligent-ui/types.ts'

describe('Intelligent UI shared types contract', () => {
  test('exposes all approved primitives, controlled SVG elements, tokens, and guards', () => {
    expect(VELA_UI_PRIMITIVES).toEqual([
      'Stack',
      'Row',
      'Grid',
      'Divider',
      'Card',
      'Heading',
      'Text',
      'Markdown',
      'Metric',
      'Badge',
      'Table',
      'Chart',
      'Diff',
      'Steps',
      'Tabs',
      'Slider',
      'Toggle',
      'Input',
      'Select',
      'Choice',
      'Button',
    ])
    expect(VELA_UI_SVG_ELEMENTS).toEqual([
      'Svg',
      'G',
      'Rect',
      'Circle',
      'Line',
      'Path',
      'SvgText',
    ])
    expect(VELA_UI_ALL_TYPES.length).toBe(
      VELA_UI_PRIMITIVES.length + VELA_UI_SVG_ELEMENTS.length,
    )
    expect(VELA_UI_TONES).toContain('positive')
    expect(VELA_UI_GAPS).toEqual(['sm', 'md', 'lg'])
    expect(VELA_UI_SVG_COLORS).toContain('chart4')
    expect(VELA_UI_LIMITS.memoryBytes).toBe(16 * 1024 * 1024)
    expect(VELA_UI_LIMITS.evalTimeoutMs).toBe(30)
    expect(VELA_UI_LIMITS.maxNodes).toBe(400)
    expect(VELA_UI_LIMITS.maxDepth).toBe(16)

    expect(isVelaUiHandlerRef({ __velaHandler: 'h_0' })).toBe(true)
    expect(isVelaUiHandlerRef({ __velaHandler: 'h_0', extra: 1 })).toBe(false)
    expect(isVelaUiHandlerRef('h_0')).toBe(false)
    expect(isVelaUiNodeType('Slider')).toBe(true)
    expect(isVelaUiNodeType('script')).toBe(false)
    expect(isVelaUiSvgElementType('Rect')).toBe(true)
    expect(isVelaUiSvgElementType('Card')).toBe(false)
    expect(isVelaUiTone('accent')).toBe(true)
    expect(isVelaUiTone('#ff0000')).toBe(false)
    expect(isVelaUiSvgColor('chart1')).toBe(true)
    expect(isVelaUiSvgColor('url(#evil)')).toBe(false)

    // Verify structured prop types stay exported and mutually consistent.
    const col: VelaUiTableColumn = {
      key: 'name',
      label: 'Name',
      sortable: true,
    }
    const series: VelaUiChartSeries = { key: 'rps', color: 'chart1' }
    const refLine: VelaUiChartReferenceLine = { value: 500, tone: 'positive' }
    const tab: VelaUiTabItem = { id: 'a', label: 'A' }
    const sel: VelaUiSelectOption = { value: 'v1', label: 'V1' }
    const choice: VelaUiChoiceOption = { id: '1A', label: 'Option 1A' }
    const step: VelaUiStepItem = { title: 'Step 1', status: 'active' }
    const prim: VelaUiPrimitiveType = 'Stack'
    const svgEl: VelaUiSvgElementType = 'Svg'
    const nodeType: VelaUiNodeType = prim
    const tone: VelaUiTone = 'neutral'
    const gap: VelaUiGap = 'md'
    const svgColor: VelaUiSvgColor = 'ink'
    const status: VelaUiRenderStatus = 'ready'
    const errCode: VelaUiErrorCode = 'timeout'
    const propVal: VelaUiPropValue = {
      col,
      series,
      refLine,
      tab,
      sel,
      choice,
      step,
      status,
      errCode,
    }
    const child: VelaUiChild = {
      key: `${svgEl}[0]`,
      type: nodeType,
      props: { tone, gap, svgColor, propVal },
      children: ['ok'],
    }
    expect(child.type).toBe('Stack')
  })
})

describe('streaming JSX auto-closer', () => {
  test('returns pending before any JSX tag opens during streaming', () => {
    const res = autoCloseStreamingJsx(
      'const [workers, setWorkers] = useState(4)\nconst rps = workers * ',
    )
    expect(res.status).toBe('pending')
    expect(res.autoClosedCount).toBe(0)
  })

  test('closes open ancestor JSX tags, outer parens, and strips partial trailing attributes', () => {
    const partialAttr = `const [workers, setWorkers] = useState(4)
return (
  <Stack gap="md">
    <Slider label="Workers" min={1} ma`
    const closed = autoCloseStreamingJsx(partialAttr)
    expect(closed.status).toBe('ready')
    expect(closed.autoClosedCount).toBeGreaterThanOrEqual(3)
    expect(closed.source).toContain('<Slider label="Workers" min={1} />')
    expect(closed.source).toContain('</Stack>)')

    const compiled = compileIntelligentUi(partialAttr, { streaming: true })
    expect(compiled.status).toBe('ok')
  })

  test('drops incomplete attribute arrow expressions, unclosed JSX {expr}, and half-typed tags', () => {
    const samples = [
      `const [w, setW] = useState(4)\nreturn (\n  <Stack>\n    <Slider min={1} onChange={(v) => setW(`,
      `const [w, setW] = useState(4)\nreturn (\n  <Stack>\n    <Text>Total: {w + `,
      `const [w, setW] = useState(4)\nreturn (\n  <Stack>\n    <Text>Hello</Text>\n    <Met`,
      `const [w, setW] = useState(4)\nreturn (\n  <Stack>\n    <Text>Hello</Te`,
      `const [w, setW] = useState(4)\nreturn (\n  <Stack>\n    <Text>Hello</Text>\n    {w > 0 && <Ca`,
      `const [w, setW] = useState(4)\nreturn (\n  <><Text>Fragment text`,
      `const [w, setW] = useState(4)\nreturn (\n  <Stack>\n    <Text>Ok</Text> // trailing comment`,
    ]
    for (const sample of samples) {
      const compiled = compileIntelligentUi(sample, { streaming: true })
      expect(compiled.status).toBe('ok')
    }
  })

  test('preserves JS comparison operators (< / <=) and nested .map JSX lists while streaming', () => {
    const source = `const items = ["a", "b"]
const MAX = 100
const p95 = 82
const ok = p95 <= 95 && p95 < MAX
return (
  <Stack gap="md">
    <Badge label={ok ? "OK" : "High"} tone={p95 < MAX ? "positive" : "danger"} />
    {items.map((item) => (
      <Badge label={item} />`
    const compiled = compileIntelligentUi(source, { streaming: true })
    expect(compiled.status).toBe('ok')
    if (compiled.status === 'ok') {
      expect(compiled.autoClosedCount).toBeGreaterThan(0)
      expect(compiled.code).toContain('__h(Badge')
      expect(compiled.code).not.toContain('__source')
      expect(compiled.code).not.toContain('__self')
    }
  })

  test('tracks template literal interpolations inside JSX attributes without stranding closing braces', () => {
    const completeAttr = `const [workers, setWorkers] = useState(4)
return (
  <Stack gap="md">
    <Button label="Apply" onClick={() => sendToAgent(\`Apply \${workers} pods\`)} />
    <Text>Done`
    const closed = autoCloseStreamingJsx(completeAttr)
    expect(closed.status).toBe('ready')
    expect(closed.source).toContain('<Text>Done</Text></Stack>)')
    expect(closed.source).not.toContain('Done}')
    expect(compileIntelligentUi(completeAttr, { streaming: true }).status).toBe(
      'ok',
    )

    // Cut mid-template inside JSX attribute strips partial attribute cleanly.
    const midTemplate = `const [workers, setWorkers] = useState(4)
return (
  <Stack gap="md">
    <Button label="Apply" onClick={() => sendToAgent(\`Apply \${work`
    const midClosed = autoCloseStreamingJsx(midTemplate)
    expect(midClosed.status).toBe('ready')
    expect(midClosed.source).toContain('<Button label="Apply" />')
    expect(compileIntelligentUi(midTemplate, { streaming: true }).status).toBe(
      'ok',
    )
  })

  test('streams direct template and string literals inside JSX children (Case A) and truncates unclosed template interpolations (Case B)', () => {
    // Case A: direct template literal streams text incrementally instead of blanking out.
    const midMarkdown = `const rps = 400
return (
  <Stack gap="md">
    <Markdown>{\`At **\${rps} rps** the latency is about 42ms and`
    const closedA = autoCloseStreamingJsx(midMarkdown)
    expect(closedA.status).toBe('ready')
    expect(closedA.source).toContain(
      `<Markdown>{\`At **\${rps} rps** the latency is about 42ms and\`}</Markdown>`,
    )
    expect(compileIntelligentUi(midMarkdown, { streaming: true }).status).toBe(
      'ok',
    )

    // Case A: direct double/single-quoted strings and closing quote right before `}`.
    const directStrings = [
      `return (<Stack><Markdown>{"Streaming **bold** prose`,
      `return (<Stack><Markdown>{'Single-quoted prose`,
      `return (<Stack><Markdown>{\`Complete literal waiting for brace\``,
      `return (<Stack><Markdown>{\`Line 1\\n\\n- **Item** with \\\`code\\\``,
      `return (<Stack><Markdown>{\`Price is $`,
      `return (<Stack><Markdown>{\`Escaped dollar \\$`,
    ]
    for (const sample of directStrings) {
      const closed = autoCloseStreamingJsx(sample)
      expect(closed.status).toBe('ready')
      expect(closed.source).toContain('}</Markdown>')
      expect(compileIntelligentUi(sample, { streaming: true }).status).toBe(
        'ok',
      )
    }

    // Trailing backslashes and incomplete unicode/hex escapes must never escape the synthetic closing quote.
    const oddBackslash = `return (<Stack><Markdown>{\`path C:\\\\dir\\`
    const closedOdd = autoCloseStreamingJsx(oddBackslash)
    expect(closedOdd.status).toBe('ready')
    expect(closedOdd.source).toContain('path C:\\\\dir`}</Markdown>')
    expect(compileIntelligentUi(oddBackslash, { streaming: true }).status).toBe(
      'ok',
    )

    const evenBackslash = `return (<Stack><Markdown>{\`path C:\\\\`
    const closedEven = autoCloseStreamingJsx(evenBackslash)
    expect(closedEven.status).toBe('ready')
    expect(closedEven.source).toContain('path C:\\\\`}</Markdown>')
    expect(
      compileIntelligentUi(evenBackslash, { streaming: true }).status,
    ).toBe('ok')

    const escapedBacktick = `return (<Stack><Markdown>{\`inline \\\`code\\\``
    const closedTick = autoCloseStreamingJsx(escapedBacktick)
    expect(closedTick.status).toBe('ready')
    expect(closedTick.source).toContain('inline \\`code\\``}</Markdown>')
    expect(
      compileIntelligentUi(escapedBacktick, { streaming: true }).status,
    ).toBe('ok')

    const incompleteUnicode = `return (<Stack><Markdown>{\`arrow \\u21`
    expect(
      compileIntelligentUi(incompleteUnicode, { streaming: true }).status,
    ).toBe('ok')

    // Case B: unclosed `${...` (including nested parens/brackets/braces and nested templates) truncates to `${` cleanly.
    const caseBSamples = [
      `const rps = 400\nreturn (<Stack><Markdown>{\`At **\${rps`,
      `const rps = 400\nconst pods = 3\nreturn (<Stack><Markdown>{\`At **\${rps} rps** (\${Math.max(2, [pods`,
      `const rps = 400\nconst tier = 'fast'\nreturn (<Stack><Markdown>{\`At **\${rps} rps** \${tier === 'fast' ? \`headroom \${rps`,
      `const rps = 400\nreturn (<Stack><Markdown>{\`At **\${rps} rps** \${({ a: 1`,
    ]
    for (const sample of caseBSamples) {
      const closed = autoCloseStreamingJsx(sample)
      expect(closed.status).toBe('ready')
      expect(closed.source).toContain('At **')
      expect(closed.source).toContain('`}</Markdown>')
      expect(compileIntelligentUi(sample, { streaming: true }).status).toBe(
        'ok',
      )
    }

    // Case C: non-direct JSX expressions containing template/string literals still drop cleanly without broken syntax.
    const caseCSamples = [
      `const cond = true\nreturn (<Stack><Markdown>{cond ? \`a\` : \`b`,
      `const fn = (s: string) => s\nreturn (<Stack><Markdown>{fn(\`abc`,
      `const b = 'x'\nreturn (<Stack><Markdown>{\`a\` + b`,
      `return (<Stack><Markdown>{\`a\` + \`b`,
    ]
    for (const sample of caseCSamples) {
      const closed = autoCloseStreamingJsx(sample)
      expect(closed.status).toBe('ready')
      expect(closed.source).toContain('<Markdown></Markdown>')
      expect(compileIntelligentUi(sample, { streaming: true }).status).toBe(
        'ok',
      )
    }

    // Non-direct JSX expressions that already contain completed JSX + an unclosed template interpolation
    // must close the enclosing template literal cleanly before closing outer delimiters.
    const completedJsxThenTemplate = [
      `const cond = true, err = "x"\nreturn (<Stack>{cond ? <Badge label="ok" /> : \`err \${err`,
      `const cond = true, err = "x"\nreturn (<Stack>{cond ? <Badge label="ok" /> : \`err \${err + `,
      `const n = 1\nreturn (<Stack>{[<Badge label="ok" />, \`Count: \${n`,
      `const n = 1, ok = true\nreturn (<Stack>{[<Badge label="ok" />, \`Count: \${ok ? \`inner \${n`,
    ]
    for (const sample of completedJsxThenTemplate) {
      const closed = autoCloseStreamingJsx(sample)
      expect(closed.status).toBe('ready')
      expect(closed.source).toContain('</Stack>)')
      expect(compileIntelligentUi(sample, { streaming: true }).status).toBe(
        'ok',
      )
    }

    // Security check: synthetic closing never bypasses static security checks inside template interpolations.
    const maliciousTemplate = `return (<Stack><Markdown>{\`Leak: \${({}).constructor} trailing`
    const secResult = compileIntelligentUi(maliciousTemplate, {
      streaming: true,
    })
    expect(secResult.status).toBe('error')
    if (secResult.status === 'error') {
      expect(secResult.error.code).toBe('security_error')
    }
  })
})

describe('host-side compiler normalization and static security checks', () => {
  test('normalizes shorthand body, export default function, arrow export, bare JSX, and fenced blocks', () => {
    const variants = [
      `const [n, setN] = useState<number>(2)\nreturn (<Stack><Metric label="N" value={n} /></Stack>)`,
      `export default function App() {\n  const [n] = useState<number>(3)\n  return <Card title="Demo"><Text>{n}</Text></Card>\n}`,
      `export default () => <Row><Badge label="Ready" tone="positive" /></Row>`,
      `<Card title="Bare"><Text>Instant</Text></Card>`,
      '```vela-ui\nconst x = 1\nreturn <Text>{x}</Text>\n```',
    ]
    for (const src of variants) {
      const res = compileIntelligentUi(src, { streaming: false })
      expect(res.status).toBe('ok')
      if (res.status === 'ok') {
        expect(res.code).toContain('__h(')
        expect(res.code).not.toContain('useState<number>')
      }
    }
  })

  test('rejects imports, prototype escapes, constructor chains, eval, Function, and oversized source', () => {
    const malicious = [
      `import fs from 'node:fs'\nreturn <Text>{String(fs)}</Text>`,
      `const m = import('node:os')\nreturn <Text>{String(m)}</Text>`,
      `export const leaked = 1\nexport default function App() { return <Text>x</Text> }`,
      `const x = ({}).__proto__\nreturn <Text>{String(x)}</Text>`,
      `const x = ({}).constructor.constructor('return 1')()\nreturn <Text>{x}</Text>`,
      `const x = ({})?.constructor\nreturn <Text>{String(x)}</Text>`,
      `const x = ({})['constructor']\nreturn <Text>{String(x)}</Text>`,
      `const x = ({})["__proto__"]\nreturn <Text>{String(x)}</Text>`,
      `const x = \`val:\${({}).constructor}\`\nreturn <Text>{x}</Text>`,
      `const x = eval('1 + 1')\nreturn <Text>{x}</Text>`,
      `const x = new Function('return 1')()\nreturn <Text>{x}</Text>`,
      `Object.setPrototypeOf({}, null)\nreturn <Text>x</Text>`,
      `Reflect.construct(Date, [])\nreturn <Text>x</Text>`,
      // Regex literal smuggling attempts (must not swallow subsequent tokens as strings)
      `const r = /'/; Object.setPrototypeOf({}, null); const s = /'/; return <Text>ok</Text>`,
      `const r = /\`/; eval("1"); const s = /\`/; return <Text>ok</Text>`,
      `const r = /["'/]/; const x = ({}).constructor; const s = /"/; return <Text>{String(x)}</Text>`,
      `if (true) /'/; Object.setPrototypeOf({}, null); const s = /'/; return <Text>ok</Text>`,
      `while (false) /\`/; eval("1"); const s = /\`/; return <Text>ok</Text>`,
    ]
    for (const bad of malicious) {
      const res = compileIntelligentUi(bad, { streaming: false })
      expect(res.status).toBe('error')
      if (res.status === 'error') {
        expect(res.error.code).toBe('security_error')
      }
    }

    // Benign division (including after expression parens) + regex literal expressions remain allowed.
    const benignRegex = `const ratio = (10 + 2) / 3
const ok = /^v\\d+$/.test("v1")
return <Text>{ratio} {String(ok)}</Text>`
    expect(compileIntelligentUi(benignRegex, { streaming: false }).status).toBe(
      'ok',
    )

    // Prose containing those words inside JSX text must NOT false-positive.
    const benignProse = `return (
      <Card title="Security overview">
        <Text>Never use import, eval, Function, __proto__, or constructor tricks here.</Text>
      </Card>
    )`
    const ok = compileIntelligentUi(benignProse, { streaming: false })
    expect(ok.status).toBe('ok')

    // Source exceeding maxSourceBytes fails loudly.
    const huge = `return <Text>${'a'.repeat(VELA_UI_LIMITS.maxSourceBytes + 64)}</Text>`
    const tooBig = compileIntelligentUi(huge, { streaming: false })
    expect(tooBig.status).toBe('error')
    if (tooBig.status === 'error') {
      expect(tooBig.error.code).toBe('compile_error')
    }
  })

  test('reports adjusted line/column on final syntax error', () => {
    const broken = `const a = 1\nreturn (<Stack><Text>Unclosed</Stack>)`
    const res = compileIntelligentUi(broken, { streaming: false })
    expect(res.status).toBe('error')
    if (res.status === 'error') {
      expect(res.error.code).toBe('compile_error')
      expect(res.error.line).toBe(2)
    }
  })
})
