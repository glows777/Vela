import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  createIntelligentUiPool,
  type IntelligentUiPool,
} from '../src/main/intelligent-ui/pool.ts'
import {
  SandboxValidationError,
  validateSandboxTree,
} from '../src/main/intelligent-ui/validate.ts'
import { VelaUiTreeRenderer } from '../src/renderer/intelligent-ui/renderer.tsx'
import {
  isVelaUiHandlerRef,
  VELA_UI_LIMITS,
  type VelaUiNode,
  type VelaUiPropValue,
  type VelaUiTree,
} from '../src/shared/intelligent-ui/types.ts'

const activePools: IntelligentUiPool[] = []

afterEach(async () => {
  for (const pool of activePools.splice(0)) await pool.dispose()
})

function trackedPool(
  options?: Parameters<typeof createIntelligentUiPool>[0],
): IntelligentUiPool {
  const pool = createIntelligentUiPool(options)
  activePools.push(pool)
  return pool
}

const md = (
  key: string,
  props: Record<string, VelaUiPropValue>,
  children: readonly string[] = [],
): VelaUiNode => ({ key, type: 'Markdown', props, children })

const stackTree = (...children: VelaUiNode[]): VelaUiTree => ({
  version: 1,
  root: { key: 'Stack[0]', type: 'Stack', props: {}, children },
  nodeCount: children.length + 1,
  maxDepth: 2,
})

function renderMarkdown(
  text: string,
  props: Record<string, VelaUiPropValue> = {},
) {
  return renderToStaticMarkup(
    createElement(VelaUiTreeRenderer, {
      tree: stackTree(md('Stack[0]/Markdown[0]', props, [text])),
      instanceId: 'md-test',
      live: false,
      onDispatch: () => {},
    }),
  )
}

function findNode(
  node: VelaUiNode | null | undefined,
  type: VelaUiNode['type'],
): VelaUiNode | null {
  if (!node) return null
  if (node.type === type) return node
  for (const child of node.children) {
    if (typeof child === 'string') continue
    const hit = findNode(child, type)
    if (hit) return hit
  }
  return null
}

function wireTree(root: VelaUiNode): unknown {
  return JSON.parse(
    JSON.stringify({ version: 1, root, nodeCount: 1, maxDepth: 1 }),
  )
}

describe('<Markdown> host validation budget', () => {
  const max = VELA_UI_LIMITS.maxMarkdownBytes

  test('accepts content up to the UTF-8 byte ceiling via children or content prop', () => {
    expect(max).toBe(8 * 1024)
    const exact = 'a'.repeat(max)
    expect(
      validateSandboxTree(wireTree(md('Markdown[0]', {}, [exact]))).nodeCount,
    ).toBe(1)
    expect(
      validateSandboxTree(wireTree(md('Markdown[0]', { content: exact })))
        .nodeCount,
    ).toBe(1)
  })

  test('rejects multi-byte content, split children, and content+children totals above 8 KiB', () => {
    // 2800 x "中" = 8400 UTF-8 bytes but only 2800 UTF-16 code units.
    const cjk = '中'.repeat(2800)
    const half = 'b'.repeat(max / 2 + 1)
    const cases: VelaUiNode[] = [
      md('Markdown[0]', { content: cjk }),
      md('Markdown[0]', {}, [cjk]),
      md('Markdown[0]', {}, [half, half]),
      md('Markdown[0]', { content: half }, [half]),
    ]
    for (const node of cases) {
      let caught: unknown
      try {
        validateSandboxTree(wireTree(node))
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(SandboxValidationError)
      expect((caught as SandboxValidationError).code).toBe('node_limit')
      expect((caught as SandboxValidationError).message).toContain(
        `${max} UTF-8 bytes`,
      )
    }
  })

  test('leaves other text primitives on the existing budget', () => {
    const long = 'c'.repeat(max + 10)
    const textNode: VelaUiNode = {
      key: 'Text[0]',
      type: 'Text',
      props: {},
      children: [long],
    }
    expect(validateSandboxTree(wireTree(textNode)).nodeCount).toBe(1)
  })
})

describe('<Markdown> Desktop renderer', () => {
  test('renders children or content prop as theme-native prose', () => {
    const html = renderMarkdown(
      [
        '### Plan',
        '',
        'Pick **8 cores** for *steady* load and run `bun test`.',
        '',
        '- first',
        '- second',
        '',
        '1. one',
        '',
        '> calm quote',
        '',
        '| Tier | Pods |',
        '| --- | --- |',
        '| lean | 2 |',
        '',
        '---',
      ].join('\n'),
    )
    expect(html).toContain('data-vela-ui="Markdown"')
    expect(html).toContain('vela-prose')
    expect(html).toContain('<h3>Plan</h3>')
    expect(html).toContain('<strong>8 cores</strong>')
    expect(html).toContain('<em>steady</em>')
    expect(html).toContain('<code>bun test</code>')
    expect(html).toContain('<li>second</li>')
    expect(html).toContain('<ol>')
    expect(html).toContain('<blockquote>')
    expect(html).toContain('class="vela-table"')
    expect(html).toContain('<td>lean</td>')
    expect(html).toContain('<hr/>')

    const viaProp = renderToStaticMarkup(
      createElement(VelaUiTreeRenderer, {
        tree: stackTree(
          md('Stack[0]/Markdown[0]', { content: 'Via **prop**' }),
        ),
        live: false,
        onDispatch: () => {},
      }),
    )
    expect(viaProp).toContain('<strong>prop</strong>')
  })

  test('maps tone and size to canonical token classes and skips empty content', () => {
    const muted = renderMarkdown('quiet', { tone: 'muted', size: 'sm' })
    expect(muted).toContain('data-tone="muted"')
    expect(muted).toContain('text-muted')
    expect(muted).toContain('data-size="sm"')
    expect(muted).toContain('calc(var(--vela-chat-text-size)-1.5px)')

    const fallback = renderMarkdown('plain', { tone: '#ff0000', size: 'xl' })
    expect(fallback).toContain('data-tone="neutral"')
    expect(fallback).toContain('data-size="md"')
    expect(fallback).not.toContain('#ff0000')

    expect(renderMarkdown('   ')).not.toContain('data-vela-ui="Markdown"')
  })

  test('never emits <img> or remote image URLs (alt text only)', () => {
    const html = renderMarkdown(
      'Chart: ![p95 trend](https://tracker.example/pixel.gif) and ![](http://x.example/a.png)',
    )
    expect(html).not.toContain('<img')
    expect(html).not.toContain('tracker.example')
    expect(html).not.toContain('x.example')
    expect(html).toContain('data-vela-md-image="blocked"')
    expect(html).toContain('p95 trend')
  })

  test('only http(s) links open; unsafe and relative schemes render inert text', () => {
    const html = renderMarkdown(
      [
        '[docs](https://example.com/docs)',
        '[plain](http://example.org)',
        '[xss](javascript:alert(1))',
        '[passwd](file:///etc/passwd)',
        '[blob](data:text/html,boom)',
        '[artifact](vela-artifact://x/index.html)',
        '[mail](mailto:liam@example.com)',
        '[rel](./notes.md)',
      ].join(' '),
    )
    const anchors = [...html.matchAll(/<a\b[^>]*>/g)].map((m) => m[0])
    expect(anchors).toHaveLength(2)
    expect(anchors[0]).toContain('href="https://example.com/docs"')
    expect(anchors[1]).toContain('href="http://example.org/"')
    for (const anchor of anchors) {
      expect(anchor).toContain('target="_blank"')
      expect(anchor).toContain('rel="noopener noreferrer"')
    }
    for (const banned of [
      'javascript:',
      'file:',
      'data:text',
      'vela-artifact:',
      'mailto:',
      'notes.md',
    ]) {
      expect(html).not.toContain(banned)
    }
    expect(html.match(/data-vela-md-link="inert"/g)).toHaveLength(6)
    expect(html).toContain('xss')
    expect(html).toContain('passwd')
  })

  test('drops raw HTML instead of rendering or escaping it into the DOM', () => {
    const html = renderMarkdown(
      'Safe <script>alert(1)</script> text <img src=x onerror="alert(2)"> <iframe src="https://evil.example"></iframe> end',
    )
    expect(html).not.toContain('<script')
    expect(html).not.toContain('<iframe')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('onerror')
    expect(html).toContain('Safe')
    expect(html).toContain('end')
  })

  test('renders nested vela-ui / mermaid / html fences as inert code, never recursing', () => {
    const html = renderMarkdown(
      [
        '```vela-ui',
        'return (<Stack><Button>nested</Button></Stack>)',
        '```',
        '',
        '```mermaid',
        'graph TD; A-->B',
        '```',
        '',
        '```html',
        '<div>artifact</div>',
        '```',
      ].join('\n'),
    )
    expect(html.match(/<pre\b/g)).toHaveLength(3)
    expect(html).toContain('class="language-vela-ui"')
    expect(html).toContain('return (&lt;Stack&gt;&lt;Button&gt;nested')
    expect(html).toContain('graph TD; A--&gt;B')
    expect(html).not.toContain('data-vela-ui-surface')
    expect(html).not.toContain('data-vela-ui="Button"')
    expect(html).not.toContain('data-vela-ui="Stack"><div data-vela-ui="Stack"')
    expect(html).not.toContain('<svg')
    expect(html).not.toContain('<div>artifact</div>')
  })
})

describe('<Markdown> sandbox end-to-end', () => {
  test('reactive prose follows useState through children and content prop', async () => {
    const pool = trackedPool()
    const source = `
      const [n, setN] = useState(4)
      return (
        <Stack gap="md">
          <Slider label="Cores" value={n} min={2} max={16} onChange={setN} />
          <Markdown>{\`With **\${n} cores** the job takes \\\`\${Math.ceil(64 / n)}s\\\`.\`}</Markdown>
          <Markdown tone="muted" size="sm" content={n > 8 ? '- past the **8-core** cliff' : '- inside the sweet spot'} />
        </Stack>
      )
    `
    const first = await pool.render({
      instanceId: 'md-live',
      scope: 'test:md',
      source,
      streaming: false,
    })
    expect(first.status).toBe('ready')
    const root = first.tree?.root
    const sentence = findNode(root, 'Markdown')
    expect(sentence?.children).toEqual([
      'With **4 cores** the job takes `16s`.',
    ])
    const slider = findNode(root, 'Slider')
    const onChange = slider?.props.onChange
    expect(isVelaUiHandlerRef(onChange)).toBe(true)
    if (!isVelaUiHandlerRef(onChange)) return

    const moved = await pool.dispatch({
      instanceId: 'md-live',
      handlerId: onChange.__velaHandler,
      args: [12],
    })
    expect(moved.status).toBe('ready')
    const markdownNodes = (moved.tree?.root?.children ?? []).filter(
      (child): child is VelaUiNode =>
        typeof child !== 'string' && child.type === 'Markdown',
    )
    expect(markdownNodes).toHaveLength(2)
    expect(markdownNodes[0]!.children).toEqual([
      'With **12 cores** the job takes `6s`.',
    ])
    expect(markdownNodes[1]!.props).toMatchObject({
      tone: 'muted',
      size: 'sm',
      content: '- past the **8-core** cliff',
    })

    const html = renderToStaticMarkup(
      createElement(VelaUiTreeRenderer, {
        tree: moved.tree,
        live: false,
        onDispatch: () => {},
      }),
    )
    expect(html).toContain('<strong>12 cores</strong>')
    expect(html).toContain('<code>6s</code>')
    expect(html).toContain('<strong>8-core</strong>')
  })

  test('oversized <Markdown> fails the settled render with a size-limit error', async () => {
    const pool = trackedPool({ evalTimeoutMs: 250 })
    const result = await pool.render({
      instanceId: 'md-big',
      scope: 'test:md',
      source: `return (<Markdown>{'中'.repeat(3000)}</Markdown>)`,
      streaming: false,
    })
    expect(result.status).toBe('error')
    expect(result.error?.code).toBe('node_limit')
  })

  test('hoisted function helpers let controls stream first, then latch until helpers land', async () => {
    const pool = trackedPool()
    const full = `const [rps, setRps] = useState(400)
return (
  <Stack gap="md">
    <Slider label="Peak" value={rps} min={100} max={1000} onChange={setRps} />
    <Markdown>{\`At **\${rps} rps** you need **\${calc(rps).pods} pods**.\`}</Markdown>
  </Stack>
)
function calc(load) {
  const pods = Math.ceil(load / 180)
  return { pods }
}
`
    const render = (cut: number, streaming: boolean) =>
      pool.render({
        instanceId: 'md-hoist',
        scope: 'test:md',
        source: full.slice(0, cut),
        streaming,
      })
    const types = (tree: VelaUiTree | null) =>
      (tree?.root?.children ?? []).map((c) =>
        typeof c === 'string' ? 'text' : c.type,
      )

    // Controls render before any helper exists (fast first frame).
    const controls = await render(full.indexOf('<Markdown>'), true)
    expect(controls.status).toBe('ready')
    expect(controls.stale).toBeFalsy()
    expect(types(controls.tree)).toEqual(['Slider'])

    // Helper still streaming: last good frame stays latched (zero flash).
    for (const marker of ['</Stack>', 'function calc', 'return { pods']) {
      const mid = await render(full.indexOf(marker), true)
      expect(mid.status).toBe('ready')
      expect(mid.stale).toBe(true)
      expect(types(mid.tree)).toEqual(['Slider'])
    }

    const settled = await render(full.length, false)
    expect(settled.status).toBe('ready')
    expect(types(settled.tree)).toEqual(['Slider', 'Markdown'])
    expect(findNode(settled.tree?.root, 'Markdown')?.children).toEqual([
      'At **400 rps** you need **3 pods**.',
    ])
  })

  test('streams <Markdown> template prose incrementally in QuickJS across completed and unclosed template interpolations', async () => {
    const pool = trackedPool()
    const full = `const [rps, setRps] = useState(400)
const [tier, setTier] = useState('balanced')
const pods = Math.max(2, Math.ceil(rps / 180))
const monthly = pods * 48
return (
  <Stack gap="md">
    <Slider label="Peak load" value={rps} min={100} max={1000} onChange={setRps} />
    <Markdown>{\`At **\${rps} rps** the *\${tier}* tier needs **\${pods} pods** (\\\`$\${monthly}/mo\\\`) and stays under budget.\`}</Markdown>
  </Stack>
)
`
    const mdStart = full.indexOf('<Markdown>')
    const checkpoints = [
      // Mid-first interpolation `${rps` -> shows `At **`
      full.indexOf('rps} rps**') + 2,
      // After `${rps} rps** the *` before `${tier}` completes -> shows `At **400 rps** the *`
      full.indexOf('tier}*') + 2,
      // After `${pods} pods**` inside escaped backtick code span
      full.indexOf('monthly}/mo') + 3,
      // Near end of template before closing `` `}` ``
      full.indexOf('under budget') + 'under'.length,
      // Full settled view
      full.length,
    ]

    expect(mdStart).toBeGreaterThan(0)
    const renderedTexts: string[] = []
    for (let i = 0; i < checkpoints.length; i++) {
      const cut = checkpoints[i]!
      const res = await pool.render({
        instanceId: 'md-stream-grow',
        scope: 'test:md',
        source: full.slice(0, cut),
        streaming: i < checkpoints.length - 1,
      })
      expect(res.status).toBe('ready')
      expect(res.stale).toBeFalsy()
      const mdNode = findNode(res.tree?.root, 'Markdown')
      expect(mdNode).not.toBeNull()
      renderedTexts.push(mdNode!.children.join(''))
    }

    expect(renderedTexts[0]).toBe('At **')
    expect(renderedTexts[1]).toBe('At **400 rps** the *')
    expect(renderedTexts[2]).toBe(
      'At **400 rps** the *balanced* tier needs **3 pods** (`$',
    )
    expect(renderedTexts[3]).toBe(
      'At **400 rps** the *balanced* tier needs **3 pods** (`$144/mo`) and stays under',
    )
    expect(renderedTexts[4]).toBe(
      'At **400 rps** the *balanced* tier needs **3 pods** (`$144/mo`) and stays under budget.',
    )
    for (let i = 1; i < renderedTexts.length; i++) {
      expect(renderedTexts[i]!.length).toBeGreaterThan(
        renderedTexts[i - 1]!.length,
      )
      expect(renderedTexts[i]!.startsWith(renderedTexts[i - 1]!)).toBe(true)
    }
  })
})
