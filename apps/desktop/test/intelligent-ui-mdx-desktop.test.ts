import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  createIntelligentUiPool,
  dispatchIntelligentUiRequest,
  type IntelligentUiPool,
} from '../src/main/intelligent-ui/pool.ts'
import {
  LiveMotionContext,
  type LiveMotionScopeValue,
} from '../src/renderer/components/live-motion-context.ts'
import { ReplyText } from '../src/renderer/components/streaming-markdown.tsx'
import {
  registerHerdrPreviewHandoff,
  resolveIntelligentUiInstanceId,
} from '../src/renderer/intelligent-ui/intelligent-ui-lifecycle.ts'
import {
  VelaUiSurface,
  VelaUiTreeRenderer,
} from '../src/renderer/intelligent-ui/renderer.tsx'
import {
  isVelaUiHandlerRef,
  type VelaUiNode,
  type VelaUiPropValue,
  type VelaUiTree,
} from '../src/shared/intelligent-ui/types.ts'

const activePools: IntelligentUiPool[] = []

afterEach(async () => {
  for (const pool of activePools.splice(0)) await pool.dispose()
})

function trackedPool(): IntelligentUiPool {
  const pool = createIntelligentUiPool()
  activePools.push(pool)
  return pool
}

function findNode(
  node: VelaUiNode | null | undefined,
  predicate: (n: VelaUiNode) => boolean,
): VelaUiNode | null {
  if (!node) return null
  if (predicate(node)) return node
  for (const child of node.children) {
    if (typeof child === 'string') continue
    const hit = findNode(child, predicate)
    if (hit) return hit
  }
  return null
}

function mdxTree(...children: VelaUiNode[]): VelaUiTree {
  return {
    version: 1,
    root: {
      key: 'Stack[0]',
      type: 'Stack',
      props: { gap: 'md', __mdxRoot: true },
      children,
    },
    nodeCount: children.length + 1,
    maxDepth: 2,
  }
}

function h(
  key: string,
  type: VelaUiNode['type'],
  props: Record<string, VelaUiPropValue> = {},
  children: readonly (VelaUiNode | string)[] = [],
): VelaUiNode {
  return { key, type, props, children }
}

describe('IntelligentUiPool MDX mode & ptySoftWrap plumbing', () => {
  test('validates mode and ptySoftWrap in dispatchIntelligentUiRequest and streams MDX without whole-tree freeze', async () => {
    const pool = trackedPool()

    expect(() =>
      dispatchIntelligentUiRequest(pool, {
        method: 'render',
        input: {
          instanceId: 'bad-mode',
          scope: 's:1',
          source: 'Hi',
          streaming: false,
          mode: 'html',
        },
      }),
    ).toThrow(/Invalid Intelligent UI compile mode/)

    expect(() =>
      dispatchIntelligentUiRequest(pool, {
        method: 'render',
        input: {
          instanceId: 'bad-wrap',
          scope: 's:1',
          source: 'Hi',
          streaming: false,
          mode: 'mdx',
          ptySoftWrap: 'yes',
        },
      }),
    ).toThrow(/Invalid Intelligent UI ptySoftWrap/)

    // Frame 1: forward reference before <vela-js> arrives — __velaSafe renders `…` immediately (no freeze).
    const frame1 = `For **{qps} QPS**, SQLite WAL beats Redis.`
    const r1 = await pool.render({
      instanceId: 'mdx-stream-1',
      scope: 'session:mdx',
      source: frame1,
      streaming: true,
      mode: 'mdx',
    })
    expect(r1.status).toBe('ready')
    expect(r1.stale).toBe(false)
    expect(r1.tree?.root?.props.__mdxRoot).toBe(true)
    const md1 = findNode(r1.tree?.root, (n) => n.type === 'Markdown')
    expect(md1?.children.join('')).toBe(
      'For **… QPS**, SQLite WAL beats Redis.',
    )

    // Frame 2: <vela-js> closes + Slider arrives with PTY soft-wrapped prop string!
    const frame2 = [
      frame1,
      '',
      '<vela-js>',
      'const [qps, setQps] = useState(1000)',
      '</vela-js>',
      '',
      '<Slider label="Target\n  QPS" value={qps} min={100} max={5000} onChange={setQps} />',
    ].join('\n')
    const r2 = (await dispatchIntelligentUiRequest(pool, {
      method: 'render',
      input: {
        instanceId: 'mdx-stream-1',
        scope: 'session:mdx',
        source: frame2,
        streaming: true,
        mode: 'mdx',
        ptySoftWrap: true,
      },
    })) as Awaited<ReturnType<IntelligentUiPool['render']>>
    expect(r2.status).toBe('ready')
    expect(r2.stale).toBe(false)
    const slider = findNode(r2.tree?.root, (n) => n.type === 'Slider')!
    expect(slider.props.label).toBe('Target QPS')
    expect(slider.props.value).toBe(1000)
    expect(
      findNode(r2.tree?.root, (n) => n.type === 'Markdown')?.children.join(''),
    ).toBe('For **1000 QPS**, SQLite WAL beats Redis.')

    // User drags slider mid-stream from 1000 -> 3500.
    const onChange = slider.props.onChange
    expect(isVelaUiHandlerRef(onChange)).toBe(true)
    if (!isVelaUiHandlerRef(onChange)) return
    const dragged = await pool.dispatch({
      instanceId: 'mdx-stream-1',
      handlerId: onChange.__velaHandler,
      args: [3500],
    })
    expect(dragged.status).toBe('ready')
    expect(
      findNode(dragged.tree?.root, (n) => n.type === 'Markdown')?.children.join(
        '',
      ),
    ).toBe('For **3500 QPS**, SQLite WAL beats Redis.')

    // Frame 3: transient broken block (`missingCost` undefined yet) + new healthy Badge below it!
    // __velaSafe isolates only the broken block so the rest of the tree STILL updates and slider stays at 3500!
    const frame3 = [
      frame2,
      '',
      '<Metric label="Broken" value={missingCost} />',
      '<Badge tone="positive">Still Live</Badge>',
    ].join('\n')
    const r3 = await pool.render({
      instanceId: 'mdx-stream-1',
      scope: 'session:mdx',
      source: frame3,
      streaming: true,
      mode: 'mdx',
      ptySoftWrap: true,
    })
    expect(r3.status).toBe('ready')
    expect(r3.stale).toBe(false)
    expect(
      findNode(r3.tree?.root, (n) => n.type === 'Slider')?.props.value,
    ).toBe(3500)
    expect(
      findNode(r3.tree?.root, (n) => n.type === 'Badge')?.children,
    ).toEqual(['Still Live'])
    expect(findNode(r3.tree?.root, (n) => n.type === 'Metric')).toBeNull()

    // Frame 4: second <vela-js> defines missingCost + Choice string shorthand -> settles cleanly with slider at 3500!
    const frame4 = [
      frame3,
      '',
      '<vela-js>',
      'const missingCost = Math.round(qps * 0.02)',
      'const [pick, setPick] = useState("SQLite WAL")',
      '</vela-js>',
      '',
      '<Choice title="Backend" value={pick} onChange={setPick} options={["SQLite WAL", "Redis"]} />',
    ].join('\n')
    const r4 = await pool.render({
      instanceId: 'mdx-stream-1',
      scope: 'session:mdx',
      source: frame4,
      streaming: false,
      mode: 'mdx',
      ptySoftWrap: true,
    })
    expect(r4.status).toBe('ready')
    expect(
      findNode(r4.tree?.root, (n) => n.type === 'Slider')?.props.value,
    ).toBe(3500)
    expect(
      findNode(r4.tree?.root, (n) => n.type === 'Metric')?.props.value,
    ).toBe(70)
    expect(
      findNode(r4.tree?.root, (n) => n.type === 'Choice')?.props.options,
    ).toEqual(['SQLite WAL', 'Redis'])
  })
})

describe('MDX instanceId handoff across HerdrLivePreviewTurn -> MessageView and LiveStreamTurn -> MessageView', () => {
  test('preserves instanceId when PTY strips Markdown formatting (**bold**, headings, link URLs)', () => {
    const scope = 'herdr:local/claude-mdx-handoff'
    const ptyPreviewSource = [
      'Architecture Comparison',
      '',
      'For {qps} QPS see our docs before tuning.',
      '',
      '<vela-js>',
      'const [qps, setQps] = useState(1000)',
      '</vela-js>',
      '<Slider label="QPS" value={qps} min={100} max={5000} onChange={setQps} />',
    ].join('\n')
    const committedSource = [
      '## Architecture Comparison',
      '',
      'For **{qps} QPS** see [our docs](https://example.com/guide) before tuning.',
      '',
      '<vela-js>',
      'const [qps, setQps] = useState(1000)',
      '</vela-js>',
      '<Slider label="QPS" value={qps} min={100} max={5000} onChange={setQps} />',
    ].join('\n')

    const previewScope = {
      sessionId: 'local/claude-mdx-handoff',
      runId: 'herdr:local/claude-mdx-handoff:turn:4',
      live: true,
      blockKey: 'herdr-live-preview',
    }
    const liveId = resolveIntelligentUiInstanceId(
      previewScope,
      0,
      scope,
      ':r1:',
      ptyPreviewSource,
    )
    registerHerdrPreviewHandoff(
      scope,
      previewScope,
      0,
      liveId,
      ptyPreviewSource,
    )

    // Historical message with different content must NOT steal the live preview ID.
    const histId = resolveIntelligentUiInstanceId(
      {
        sessionId: 'bound-uuid-99',
        messageId: 'hist-old-1',
        live: false,
        blockKey: '["",0]',
      },
      0,
      scope,
      ':r0:',
      'Completely different earlier MDX reply\n<Card title="Old" />',
    )
    expect(histId).not.toBe(liveId)

    // Committed MessageView adopts the exact liveId despite PTY-stripped bold/heading/link URLs.
    const committedId = resolveIntelligentUiInstanceId(
      {
        sessionId: 'bound-uuid-99',
        messageId: 'committed-new-2',
        live: false,
        blockKey: '["",0]',
      },
      0,
      scope,
      ':r2:',
      committedSource,
    )
    expect(committedId).toBe(liveId)

    // Codex PTY printing bare URLs verbatim beside link labels in the first 64 chars also preserves liveId.
    const codexScope = 'herdr:local/codex-mdx-urls'
    const codexPreviewSource = [
      'See our docs https://example.com/guide before tuning QPS.',
      '',
      '<vela-js>',
      'const [qps, setQps] = useState(1000)',
      '</vela-js>',
      '<Slider label="QPS" value={qps} min={100} max={5000} onChange={setQps} />',
    ].join('\n')
    const codexCommittedSource = [
      'See [our docs](https://example.com/guide) before tuning QPS.',
      '',
      '<vela-js>',
      'const [qps, setQps] = useState(1000)',
      '</vela-js>',
      '<Slider label="QPS" value={qps} min={100} max={5000} onChange={setQps} />',
    ].join('\n')
    const codexPreviewScope = {
      sessionId: 'local/codex-mdx-urls',
      runId: 'herdr:local/codex-mdx-urls:turn:1',
      live: true,
      blockKey: 'herdr-live-preview',
    }
    const codexLiveId = resolveIntelligentUiInstanceId(
      codexPreviewScope,
      0,
      codexScope,
      ':rc1:',
      codexPreviewSource,
    )
    registerHerdrPreviewHandoff(
      codexScope,
      codexPreviewScope,
      0,
      codexLiveId,
      codexPreviewSource,
    )
    const codexCommittedId = resolveIntelligentUiInstanceId(
      {
        sessionId: 'bound-codex-uuid-1',
        messageId: 'codex-committed-1',
        live: false,
        blockKey: '["",0]',
      },
      0,
      codexScope,
      ':rc2:',
      codexCommittedSource,
    )
    expect(codexCommittedId).toBe(codexLiveId)
  })

  test('preserves instanceId across LiveStreamTurn -> MessageView with offset 0', () => {
    const scope = 'session:native-mdx-1'
    const liveId = resolveIntelligentUiInstanceId(
      {
        sessionId: 'native-mdx-1',
        runId: 'run-77',
        live: true,
        blockKey: '["",0]',
      },
      0,
      scope,
      ':r1:',
    )
    const committedId = resolveIntelligentUiInstanceId(
      {
        sessionId: 'native-mdx-1',
        runId: 'run-77',
        messageId: 'msg-77',
        live: false,
        blockKey: '["",0]',
      },
      0,
      scope,
      ':r2:',
    )
    expect(committedId).toBe(liveId)
  })
})

describe('Choice & Tabs string-array shorthand, MDX Markdown code/Mermaid, and nested streaming reveal', () => {
  test('Choice and Tabs support string-array shorthand, defaultValue, and skip blank streaming strings', () => {
    const html = renderToStaticMarkup(
      createElement(VelaUiTreeRenderer, {
        tree: mdxTree(
          h('Stack[0]/Choice[0]', 'Choice', {
            title: 'Database',
            value: 'Redis',
            options: ['SQLite WAL', 'Redis', '', '   '],
          }),
          h('Stack[0]/Choice[1]', 'Choice', {
            defaultValue: 'PostgreSQL',
            items: ['SQLite', 'PostgreSQL'],
          }),
          h('Stack[0]/Tabs[2]', 'Tabs', {
            value: 'SQLite WAL',
            options: ['SQLite WAL', 'Redis', ''],
          }),
        ),
        live: false,
        onDispatch: () => {},
      }),
    )

    expect(html).toContain('SQLite WAL')
    expect(html).toContain('Redis')
    expect(html).toContain('PostgreSQL')
    // Blank strings are skipped: 2 options in first Choice + 2 in second = 4 radios, 2 tabs.
    expect(html.match(/type="radio"/g)).toHaveLength(4)
    expect(html.match(/role="tab"/g)).toHaveLength(2)
    expect(html).toContain('data-choice-checked="true"')
    expect(html).toContain('aria-selected="true"')
  })

  test('MDX Markdown nodes render syntax-highlighted code blocks and read-only Mermaid while blocking recursive vela-ui & raw HTML', () => {
    const md = [
      '```ts',
      'const qps: number = 1000',
      '```',
      '',
      '```mermaid',
      'graph LR; Client-->SQLite',
      '```',
      '',
      '```vela-ui',
      'return (<Stack><Button label="Nested" /></Stack>)',
      '```',
      '',
      '```html',
      '<div onclick="alert(1)">raw</div>',
      '```',
      '',
      'Safe <script>alert(1)</script> prose.',
    ].join('\n')

    const html = renderToStaticMarkup(
      createElement(VelaUiTreeRenderer, {
        tree: mdxTree(h('Stack[0]/Markdown[k:mdx_0]', 'Markdown', {}, [md])),
        mode: 'mdx',
        live: false,
        onDispatch: () => {},
      }),
    )

    // Standard TS fence gets full syntax highlighting + Wrap/Copy header.
    expect(html).toContain('data-language="ts"')
    expect(html).toContain('data-token="kw"')
    // Mermaid fence renders read-only inline MermaidFigure (no artifact Open button).
    expect(html).toContain('data-mermaid-figure="true"')
    expect(html).not.toContain('Open in panel')
    // Nested vela-ui stays inert code — NEVER recursively renders a surface or Button primitive.
    expect(html).toContain('data-language="vela-ui"')
    expect(html).not.toContain('data-vela-ui-surface')
    expect(html).not.toContain('data-vela-ui="Button"')
    // HTML fence stays inert highlighted code and raw <script> is stripped.
    expect(html).toContain('data-language="html"')
    expect(html).not.toContain('<script')
    expect(html).not.toContain('<div onclick=')
    expect(html).toContain('Safe')
    expect(html).toContain('prose.')
  })

  test('nested streaming reveal attribute is strictly gated by LiveMotionContext (0ms on history) and reduced-motion CSS', () => {
    const sampleTree = mdxTree(
      h('Stack[0]/Card[0]', 'Card', { title: 'Stats' }, [
        h('Stack[0]/Card[0]/Metric[0]', 'Metric', {
          label: 'QPS',
          value: 1000,
        }),
      ]),
    )
    const activeMotion: LiveMotionScopeValue = {
      allowLiveMotion: true,
      claimToolEnter: () => true,
    }
    const staticMotion: LiveMotionScopeValue = {
      allowLiveMotion: false,
      claimToolEnter: () => false,
    }

    // Live + allowLiveMotion === true -> sets data-vela-ui-streaming="true".
    const liveHtml = renderToStaticMarkup(
      createElement(
        LiveMotionContext.Provider,
        { value: activeMotion },
        createElement(VelaUiTreeRenderer, {
          tree: sampleTree,
          instanceId: 'reveal-live',
          live: true,
          mode: 'mdx',
          onDispatch: () => {},
        }),
      ),
    )
    expect(liveHtml).toContain('data-vela-ui-streaming="true"')

    // History (`live: false`) -> MUST NOT set data-vela-ui-streaming (0ms instant render).
    const historyHtml = renderToStaticMarkup(
      createElement(
        LiveMotionContext.Provider,
        { value: activeMotion },
        createElement(VelaUiTreeRenderer, {
          tree: sampleTree,
          instanceId: 'reveal-history',
          live: false,
          mode: 'mdx',
          onDispatch: () => {},
        }),
      ),
    )
    expect(historyHtml).not.toContain('data-vela-ui-streaming')

    // Scrolled up / reduced-motion / suppressed (`allowLiveMotion: false`) -> MUST NOT set data-vela-ui-streaming.
    const suppressedHtml = renderToStaticMarkup(
      createElement(
        LiveMotionContext.Provider,
        { value: staticMotion },
        createElement(VelaUiTreeRenderer, {
          tree: sampleTree,
          instanceId: 'reveal-suppressed',
          live: true,
          mode: 'mdx',
          onDispatch: () => {},
        }),
      ),
    )
    expect(suppressedHtml).not.toContain('data-vela-ui-streaming')

    // Empty __mdxRoot Stack during live streaming shows VelaUiPreparing instead of blank space.
    const emptyLiveHtml = renderToStaticMarkup(
      createElement(VelaUiSurface, {
        tree: mdxTree(),
        status: 'ready',
        source: '<Slider value={x} />',
        mode: 'mdx',
        live: true,
        onDispatch: () => {},
      }),
    )
    expect(emptyLiveHtml).toContain('data-vela-ui-mode="mdx"')
    expect(emptyLiveHtml).toContain('data-vela-ui-preparing="true"')

    // Pending MDX with leading prose keeps the opening paragraph visible above VelaUiPreparing (zero blink, zero raw JS leak).
    const pendingProseHtml = renderToStaticMarkup(
      createElement(VelaUiSurface, {
        tree: null,
        status: 'pending',
        source:
          'For **{qps} QPS**, SQLite WAL wins.\n\n<vela-js>\nconst [qps, setQps] = useState(1000)',
        mode: 'mdx',
        live: true,
        onDispatch: () => {},
      }),
    )
    expect(pendingProseHtml).toContain('<strong>… QPS</strong>')
    expect(pendingProseHtml).toContain('data-vela-ui-preparing="true"')
    expect(pendingProseHtml).not.toContain('useState(1000)')
    expect(pendingProseHtml).not.toContain('vela-js')

    // Verify motion.css guards nested streaming reveal under prefers-reduced-motion: no-preference.
    const motionCss = readFileSync(
      resolve(import.meta.dir, '../src/styles/motion.css'),
      'utf8',
    )
    expect(motionCss).toContain('[data-vela-ui-streaming="true"]')
    expect(motionCss).toContain('200ms var(--vela-ease-out)')
    expect(motionCss).toContain('translateY(4px)')
    expect(motionCss).toContain('@starting-style')
  })

  test('ReplyText keeps plain Markdown and legacy fenced vela-ui on 0ms path and falls back cleanly for MDX without bridge', () => {
    const plain = renderToStaticMarkup(
      createElement(ReplyText, {
        text: 'Use `Array<T>` and `<div>` in **plain** Markdown.',
        live: false,
      }),
    )
    expect(plain).toContain('<strong>plain</strong>')
    expect(plain).not.toContain('data-vela-ui-surface')

    // MDX without Electron preload bridge gracefully renders fallback prose instead of crashing.
    const mdxFallback = renderToStaticMarkup(
      createElement(ReplyText, {
        text: 'Hello **world**\n\n<Metric label="Latency" value="2ms" />',
        live: false,
      }),
    )
    expect(mdxFallback).toContain('<strong>world</strong>')
    expect(mdxFallback).toContain('data-reading-text="true"')
  })
})
