import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { $ } from 'bun'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import tokensJson from '../design/tokens.json'
import {
  LiveMotionContext,
  type LiveMotionScopeValue,
} from '../src/renderer/components/live-motion-context.ts'
import {
  FluidSlot,
  type FluidSlotProps,
  SVG_COLOR_VAR,
  type VelaUiDispatch,
  VelaUiErrorCard,
  type VelaUiErrorCardProps,
  VelaUiPreparing,
  VelaUiSurface,
  type VelaUiSurfaceProps,
  VelaUiTreeRenderer,
  type VelaUiTreeRendererProps,
} from '../src/renderer/intelligent-ui/index.ts'
import {
  VELA_UI_LIMITS,
  VELA_UI_SVG_COLORS,
  VELA_UI_TONES,
  type VelaUiErrorCode,
  type VelaUiNode,
  type VelaUiPropValue,
  type VelaUiTree,
} from '../src/shared/intelligent-ui/types.ts'

const noopDispatch: VelaUiDispatch = () => {}

const INTERNAL_JARGON_DENYLIST = [
  'quickjs',
  'sucrase',
  'sandbox trace',
  'autoclosed',
  'wasm',
  'worker_threads',
  'vnode',
  'hookstates',
  'emscripten',
  'javascriptcore',
] as const

const h = (
  key: string,
  type: VelaUiNode['type'],
  props: Record<string, VelaUiPropValue> = {},
  children: readonly (VelaUiNode | string)[] = [],
): VelaUiNode => ({ key, type, props, children })

const wrapTree = (root: VelaUiNode | null): VelaUiTree => ({
  version: 1,
  root,
  nodeCount: 1,
  maxDepth: 4,
})

function buildAllPrimitivesTree(): VelaUiTree {
  return wrapTree(
    h('Stack[0]', 'Stack', { gap: 'md' }, [
      h('Stack[0]/Heading[0]', 'Heading', { level: 1 }, ['Capacity Overview']),
      h('Stack[0]/Text[1]', 'Text', { tone: 'muted', mono: true }, [
        'Steady baseline · 4 pods',
      ]),
      h('Stack[0]/Divider[2]', 'Divider', { label: 'Metrics' }),
      h('Stack[0]/Grid[3]', 'Grid', { cols: 3, gap: 'sm' }, [
        h('Stack[0]/Grid[3]/Metric[0]', 'Metric', {
          label: 'Throughput',
          value: '1,920',
          delta: '+12%',
          tone: 'positive',
        }),
        h('Stack[0]/Grid[3]/Metric[1]', 'Metric', {
          label: 'P95 Latency',
          value: '68 ms',
          delta: 'Healthy',
          tone: 'accent',
        }),
        h('Stack[0]/Grid[3]/Metric[2]', 'Metric', {
          label: 'Error Budget',
          value: '99.9%',
          delta: '0.1% left',
          tone: 'warning',
        }),
      ]),
      h(
        'Stack[0]/Row[4]',
        'Row',
        { gap: 'sm', wrap: true, justify: 'between' },
        [
          h('Stack[0]/Row[4]/Badge[0]', 'Badge', { tone: 'positive' }, [
            'Ready',
          ]),
          h('Stack[0]/Row[4]/Badge[1]', 'Badge', {
            tone: 'danger',
            label: 'Alert',
          }),
        ],
      ),
      h(
        'Stack[0]/Card[5]',
        'Card',
        { title: 'Callout', subtitle: 'Warning tone', tone: 'warning' },
        [
          h('Stack[0]/Card[5]/Text[0]', 'Text', {}, [
            'Review spike headroom before release.',
          ]),
        ],
      ),
      h('Stack[0]/Table[6]', 'Table', {
        title: 'Benchmarks',
        sortable: true,
        searchable: true,
        columns: [
          { key: 'name', label: 'Option', sortable: true },
          { key: 'score', label: 'Pass %', align: 'right', sortable: true },
          { key: 'bundle', label: 'Size', mono: true },
        ],
        rows: [
          { name: 'Alpha', score: 94, bundle: '675 KB' },
          { name: 'Beta', score: 74, bundle: '1.8 MB' },
          { name: 'Gamma', score: 88, bundle: '420 KB' },
        ],
      }),
      h('Stack[0]/Chart[7]', 'Chart', {
        type: 'bar',
        xKey: 'slot',
        series: [{ key: 'load', label: 'Load', color: 'chart1' }],
        referenceLine: { value: 1600, label: 'Ceiling', tone: 'positive' },
        data: [
          { slot: '+10m', load: 900 },
          { slot: '+20m', load: 1450 },
          { slot: '+30m', load: 1750, tone: 'danger' },
        ],
      }),
      h('Stack[0]/Diff[8]', 'Diff', {
        title: 'Spec edit',
        before: 'Render inside inline WebViews across Desktop.',
        after: 'Render native primitives across Desktop and iOS.',
        onModeChange: { __velaHandler: 'h_diff_mode' },
      }),
      h('Stack[0]/Steps[9]', 'Steps', {
        activeIndex: 1,
        onSelect: { __velaHandler: 'h_step' },
        items: [
          { title: 'System Prefix', status: 'done' },
          { title: 'Skill Index', description: 'On demand' },
          { title: 'Live Turn', status: 'pending' },
        ],
      }),
      h('Stack[0]/Tabs[10]', 'Tabs', {
        variant: 'segmented',
        value: 'steady',
        onChange: { __velaHandler: 'h_tab' },
        items: [
          { id: 'steady', label: 'Steady' },
          { id: 'spike', label: 'Release spike' },
        ],
      }),
      h('Stack[0]/Slider[11]', 'Slider', {
        label: 'Parallel Workers',
        value: 4,
        min: 1,
        max: 12,
        step: 1,
        unit: ' pods',
        onChange: { __velaHandler: 'h_slider' },
      }),
      h('Stack[0]/Toggle[12]', 'Toggle', {
        label: 'Keep prefix locked',
        checked: true,
        onChange: { __velaHandler: 'h_toggle' },
      }),
      h('Stack[0]/Card[13]', 'Card', { title: 'Decision Inputs' }, [
        h('Stack[0]/Card[13]/Stack[0]', 'Stack', { gap: 'sm' }, [
          h('Stack[0]/Card[13]/Stack[0]/Input[0]', 'Input', {
            label: 'Release tag',
            value: 'v0.14.18',
            placeholder: 'Tag name',
            onChange: { __velaHandler: 'h_input' },
            onSubmit: { __velaHandler: 'h_input_submit' },
          }),
          h('Stack[0]/Card[13]/Stack[0]/Select[1]', 'Select', {
            label: 'Region',
            value: 'us-west',
            options: [
              { value: 'us-west', label: 'US West' },
              { value: 'eu-central', label: 'EU Central' },
              { value: 'legacy', label: 'Legacy', disabled: true },
            ],
            onChange: { __velaHandler: 'h_select' },
          }),
          h('Stack[0]/Card[13]/Stack[0]/Choice[2]', 'Choice', {
            title: 'Architecture',
            value: '1A',
            options: [
              {
                id: '1A',
                label: '1A · Native Primitives',
                badge: 'Recommended',
              },
              {
                id: '1B',
                label: '1B · External DSL',
                description: 'Positional',
              },
            ],
            onChange: { __velaHandler: 'h_choice_single' },
          }),
          h('Stack[0]/Card[13]/Stack[0]/Choice[3]', 'Choice', {
            title: 'Targets',
            multiple: true,
            value: ['desktop'],
            options: [
              { id: 'desktop', label: 'Desktop' },
              { id: 'ios', label: 'iOS 26' },
            ],
            onChange: { __velaHandler: 'h_choice_multi' },
          }),
          h('Stack[0]/Card[13]/Stack[0]/Row[4]', 'Row', { gap: 'sm' }, [
            h(
              'Stack[0]/Card[13]/Stack[0]/Row[4]/Button[0]',
              'Button',
              { variant: 'primary', onClick: { __velaHandler: 'h_primary' } },
              ['Apply'],
            ),
            h('Stack[0]/Card[13]/Stack[0]/Row[4]/Button[1]', 'Button', {
              variant: 'secondary',
              label: 'Reset',
            }),
            h('Stack[0]/Card[13]/Stack[0]/Row[4]/Button[2]', 'Button', {
              variant: 'ghost',
              label: 'Cancel',
            }),
          ]),
        ]),
      ]),
      h(
        'Stack[0]/Svg[14]',
        'Svg',
        { viewBox: '0 0 400 100', label: 'Cache flow' },
        [
          h(
            'Stack[0]/Svg[14]/G[0]',
            'G',
            { transform: 'translate(8, 8)', opacity: 0.95 },
            [
              h('Stack[0]/Svg[14]/G[0]/Rect[0]', 'Rect', {
                x: 0,
                y: 0,
                width: 120,
                height: 44,
                rx: 8,
                fill: 'surface',
                stroke: 'done',
                strokeWidth: 1.5,
                onClick: { __velaHandler: 'h_svg_rect' },
              }),
              h('Stack[0]/Svg[14]/G[0]/Circle[1]', 'Circle', {
                cx: 160,
                cy: 22,
                r: 12,
                fill: 'accent',
                fillOpacity: 0.25,
                stroke: 'accent',
              }),
              h('Stack[0]/Svg[14]/G[0]/Line[2]', 'Line', {
                x1: 120,
                y1: 22,
                x2: 148,
                y2: 22,
                stroke: 'muted',
                strokeDasharray: '4 3',
              }),
              h('Stack[0]/Svg[14]/G[0]/Path[3]', 'Path', {
                d: 'M 176 22 L 220 22 L 214 17',
                stroke: 'chart2',
                strokeWidth: 2,
              }),
              h(
                'Stack[0]/Svg[14]/G[0]/SvgText[4]',
                'SvgText',
                { x: 60, y: 26, textAnchor: 'middle', fill: 'ink', mono: true },
                ['Prefix HIT'],
              ),
            ],
          ),
        ],
      ),
    ]),
  )
}

function makeStreamingFrame(workers: number, withChart: boolean): VelaUiTree {
  const children: VelaUiNode[] = [
    h('Stack[0]/Metric[0]', 'Metric', {
      label: 'Workers',
      value: String(workers),
    }),
    h('Stack[0]/Card[1]', 'Card', { title: 'Controls' }, [
      h('Stack[0]/Card[1]/Stack[0]', 'Stack', { gap: 'sm' }, [
        h('Stack[0]/Card[1]/Stack[0]/Slider[0]', 'Slider', {
          label: 'Parallel Workers',
          value: workers,
          min: 1,
          max: 12,
          unit: ' pods',
          onChange: { __velaHandler: 'h_slider' },
        }),
        h('Stack[0]/Card[1]/Stack[0]/Input[1]', 'Input', {
          label: 'Note',
          value: 'draft',
          onChange: { __velaHandler: 'h_input' },
        }),
      ]),
    ]),
  ]
  if (withChart) {
    children.push(
      h('Stack[0]/Card[2]', 'Card', { title: 'Load Chart' }, [
        h('Stack[0]/Card[2]/Chart[0]', 'Chart', {
          type: 'bar',
          xKey: 'slot',
          series: [{ key: 'load', label: 'Load' }],
          data: [
            { slot: '+10m', load: 900 },
            { slot: '+20m', load: 1400 },
          ],
        }),
      ]),
    )
  }
  return wrapTree(h('Stack[0]', 'Stack', { gap: 'md' }, children))
}

describe('Intelligent UI primitives (unit & security invariants)', () => {
  test('renders all 18 approved native primitives plus controlled Svg', () => {
    const rendererProps: VelaUiTreeRendererProps = {
      tree: buildAllPrimitivesTree(),
      instanceId: 'test-all',
      live: false,
      onDispatch: noopDispatch,
    }
    const html = renderToStaticMarkup(
      createElement(VelaUiTreeRenderer, rendererProps),
    )
    for (const primitive of [
      'Stack',
      'Row',
      'Grid',
      'Divider',
      'Card',
      'Heading',
      'Text',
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
      'Svg',
    ]) {
      expect(html).toContain(`data-vela-ui="${primitive}"`)
    }
    expect(html).toContain('Capacity Overview')
    expect(html).toContain('Prefix HIT')
    expect(html).toContain('var(--vela-ink)')
    expect(html).toContain('var(--vela-done)')
  })

  test('renders all 4 Chart variants, tones, line Diff, underline Tabs, and tuple Table rows', () => {
    const data = [
      { x: 'Mon', a: 10, b: 20 },
      { x: 'Tue', a: 25, b: 15 },
    ]
    for (const chartType of ['bar', 'line', 'area', 'sparkline'] as const) {
      const html = renderToStaticMarkup(
        createElement(VelaUiTreeRenderer, {
          tree: wrapTree(
            h('Chart[0]', 'Chart', {
              type: chartType,
              xKey: 'x',
              series: [
                { key: 'a', label: 'A' },
                { key: 'b', label: 'B' },
              ],
              data,
            }),
          ),
          onDispatch: noopDispatch,
        }),
      )
      expect(html).toContain(`data-chart-type="${chartType}"`)
      expect(html).not.toContain('NaN')
    }

    expect(
      renderToStaticMarkup(
        createElement(VelaUiTreeRenderer, {
          tree: wrapTree(h('Chart[0]', 'Chart', { type: 'line', data: [] })),
          onDispatch: noopDispatch,
        }),
      ),
    ).toContain('No data to display')

    for (const tone of VELA_UI_TONES) {
      const html = renderToStaticMarkup(
        createElement(VelaUiTreeRenderer, {
          tree: wrapTree(
            h(`Card[${tone}]`, 'Card', { title: tone, tone }, [
              h('Text[0]', 'Text', { tone }, [tone]),
            ]),
          ),
          onDispatch: noopDispatch,
        }),
      )
      expect(html).toContain(`data-tone="${tone}"`)
    }

    const extrasHtml = renderToStaticMarkup(
      createElement(VelaUiTreeRenderer, {
        tree: wrapTree(
          h('Stack[0]', 'Stack', {}, [
            h('Stack[0]/Diff[0]', 'Diff', {
              before: 'line one\nline two',
              after: 'line one\nline revised',
            }),
            h('Stack[0]/Tabs[1]', 'Tabs', {
              variant: 'tabs',
              items: [
                { id: 'disabled-first', label: 'Locked', disabled: true },
                { id: 'b', label: 'Active' },
              ],
            }),
            h('Stack[0]/Tabs[2]', 'Tabs', {
              variant: 'segmented',
              value: 'disabled-target',
              items: [
                { id: 'disabled-target', label: 'Off', disabled: true },
                { id: 'fallback', label: 'Enabled' },
              ],
            }),
            h('Stack[0]/Table[3]', 'Table', {
              columns: ['Name', 'Count'],
              rows: [
                ['Docs', 12],
                ['Tests', 42],
              ],
            }),
          ]),
        ),
        onDispatch: noopDispatch,
      }),
    )
    expect(extrasHtml).toContain('data-granularity="line"')
    expect(extrasHtml).toContain('data-variant="tabs"')
    expect(extrasHtml).toMatch(
      /aria-selected="false" disabled="" tabindex="-1"[^>]*>Locked/,
    )
    expect(extrasHtml).toMatch(/aria-selected="true" tabindex="0"[^>]*>Active/)
    expect(extrasHtml).toMatch(
      /aria-selected="false" tabindex="0"[^>]*>Enabled/,
    )
    expect(extrasHtml).toContain('Tests')
  })

  test('maps every SVG color to canonical tokens.json vars and rejects hostile CSS/hex/URLs/dimensions', () => {
    const canonicalTokens = new Set(Object.keys(tokensJson.tokens))
    for (const colorName of VELA_UI_SVG_COLORS) {
      const resolved = SVG_COLOR_VAR[colorName]
      if (resolved === 'none') continue
      const match = /^var\(--([a-z0-9-]+)\)$/.exec(resolved)
      expect(match).not.toBeNull()
      expect(canonicalTokens.has(match![1]!)).toBe(true)
    }

    const hostileHtml = renderToStaticMarkup(
      createElement(VelaUiTreeRenderer, {
        tree: wrapTree(
          h(
            'Stack[0]',
            'Stack',
            {
              style: 'background: red',
              className: 'evil-injected-class',
              dangerouslySetInnerHTML: { __html: '<img onerror=alert(1)>' },
            },
            [
              h('Stack[0]/Input[0]', 'Input', {
                type: 'file',
                value: 'safe',
              }),
              h(
                'Stack[0]/Svg[1]',
                'Svg',
                { viewBox: '0 0 100 100', width: 999999, height: -5 },
                [
                  h('Stack[0]/Svg[1]/Rect[0]', 'Rect', {
                    x: 0,
                    y: 0,
                    width: -20,
                    height: 50,
                    fill: '#ff0000',
                    stroke: 'url(https://evil.test/x)',
                    transform: 'expression(alert(1))',
                    href: 'javascript:alert(1)',
                  }),
                  h('Stack[0]/Svg[1]/Path[1]', 'Path', {
                    d: 'M 0 0; alert(1)',
                    stroke: 'rgb(255, 0, 0)',
                  }),
                ],
              ),
            ],
          ),
        ),
        onDispatch: noopDispatch,
      }),
    )

    for (const bad of [
      'evil-injected-class',
      '#ff0000',
      'rgb(255',
      'evil.test',
      'javascript:',
      'onerror',
      'expression(',
      'type="file"',
      'width="999999"',
      'width="-20"',
      '<path',
    ]) {
      expect(hostileHtml).not.toContain(bad)
    }
    expect(hostileHtml).toContain('width="4096"')
    expect(hostileHtml).toContain('type="text"')
  })

  test('guards max depth, unknown nodes, jargon-free ErrorCard/Preparing, Style A default, and 0ms history FluidSlot', () => {
    let deep: VelaUiNode = h('leaf', 'Text', {}, ['Too deep'])
    for (let i = VELA_UI_LIMITS.maxDepth + 3; i >= 0; i--) {
      deep = h(`s-${i}`, 'Stack', {}, [deep])
    }
    expect(
      renderToStaticMarkup(
        createElement(VelaUiTreeRenderer, {
          tree: wrapTree(deep),
          onDispatch: noopDispatch,
        }),
      ),
    ).not.toContain('Too deep')

    const unknownNode = {
      key: 'u[0]',
      type: 'ScriptTag' as VelaUiNode['type'],
      props: {},
      children: [],
    }
    expect(
      renderToStaticMarkup(
        createElement(VelaUiTreeRenderer, {
          tree: wrapTree(unknownNode),
          onDispatch: noopDispatch,
        }),
      ),
    ).not.toContain('ScriptTag')

    const preparingHtml = renderToStaticMarkup(createElement(VelaUiPreparing))
    expect(preparingHtml).toContain('Composing interactive view')

    const codes: VelaUiErrorCode[] = [
      'disabled',
      'compile_error',
      'security_error',
      'timeout',
      'memory_limit',
      'node_limit',
      'depth_limit',
      'runtime_error',
      'worker_crashed',
      'instance_not_found',
    ]
    const allOutputs = [preparingHtml]
    for (const code of codes) {
      const errProps: VelaUiErrorCardProps = {
        error: {
          code,
          message:
            'QuickJS-NG WASM sucrase autoClosed Sandbox trace worker_threads emscripten JavaScriptCore',
        },
        onInspectCode: () => {},
        onFixInChat: () => {},
      }
      const html = renderToStaticMarkup(
        createElement(VelaUiErrorCard, errProps),
      )
      expect(html).toContain(`data-error-code="${code}"`)
      allOutputs.push(html)
    }
    for (const out of allOutputs) {
      const lower = out.toLowerCase()
      for (const forbidden of INTERNAL_JARGON_DENYLIST) {
        expect(lower).not.toContain(forbidden)
      }
    }

    const surfaceProps: VelaUiSurfaceProps = {
      tree: buildAllPrimitivesTree(),
      status: 'ready',
      source: 'return (<Stack />)',
      instanceId: 'surf-1',
      live: false,
      onDispatch: noopDispatch,
    }
    const surfaceHtml = renderToStaticMarkup(
      createElement(VelaUiSurface, surfaceProps),
    )
    expect(surfaceHtml).toContain('data-shell="frameless"')
    expect(surfaceHtml).toContain('data-live-enter="false"')
    expect(surfaceHtml).toContain('data-settled="true"')

    const liveScope: LiveMotionScopeValue = {
      allowLiveMotion: true,
      claimToolEnter: () => true,
    }
    const slotProps: FluidSlotProps = {
      slotKey: 'hist:0',
      live: false,
      children: createElement('div', null, 'History item'),
    }
    const histHtml = renderToStaticMarkup(
      createElement(
        LiveMotionContext.Provider,
        { value: liveScope },
        createElement(FluidSlot, slotProps),
      ),
    )
    expect(histHtml).toContain('data-live-enter="false"')
    expect(histHtml).toContain('data-settled="true"')
  })
})

interface HarnessState {
  tree: VelaUiTree | null
  status: 'pending' | 'ready' | 'error' | 'disabled'
  error?: { code: VelaUiErrorCode; message: string }
  source?: string
  instanceId?: string
  live: boolean
  allowLiveMotion: boolean
  shell?: 'frameless' | 'card'
  resetSeen?: boolean
}

interface DispatchCall {
  handlerId: string
  args: unknown[]
}

declare global {
  interface Window {
    __iuiRender?: (state: HarnessState) => void
    __iuiDispatches?: DispatchCall[]
    __iuiFixCount?: number
    __iuiClearDispatches?: () => void
    __iuiSavedSlider?: HTMLInputElement | null
    __iuiSavedInput?: HTMLInputElement | null
  }
}

describe('Intelligent UI real Electron DOM behavior', () => {
  let scratch = ''
  let app: ElectronApplication | undefined
  let page: Page | undefined
  const pageErrors: string[] = []

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'vela-iui-primitives-'))
    const desktopRoot = resolve(import.meta.dir, '..')
    const iuiDir = join(desktopRoot, 'src/renderer/intelligent-ui')
    const motionCtxPath = join(
      desktopRoot,
      'src/renderer/components/live-motion-context.ts',
    )
    const baseCssPath = join(desktopRoot, 'src/styles/base.css')
    const entryTsx = join(scratch, 'harness.tsx')

    await Bun.write(
      entryTsx,
      `
import ${JSON.stringify(baseCssPath)}
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { LiveMotionContext } from ${JSON.stringify(motionCtxPath)}
import { VelaUiSurface } from ${JSON.stringify(join(iuiDir, 'index.ts'))}

const root = createRoot(document.getElementById('root')!)
const seen = new Set<string>()
window.__iuiDispatches = []
window.__iuiFixCount = 0
window.__iuiClearDispatches = () => {
  window.__iuiDispatches = []
  window.__iuiFixCount = 0
}
window.__iuiRender = (state) => {
  if (state.resetSeen) seen.clear()
  const scope = {
    allowLiveMotion: state.allowLiveMotion,
    claimToolEnter: (id: string) => {
      if (!state.allowLiveMotion) {
        seen.add(id)
        return false
      }
      if (seen.has(id)) return false
      seen.add(id)
      return true
    },
  }
  flushSync(() => {
    root.render(
      <LiveMotionContext.Provider value={scope}>
        <div style={{ height: '100vh', overflowY: 'auto', padding: 20 }}>
          <div style={{ maxWidth: 760 }}>
            <VelaUiSurface
              tree={state.tree}
              status={state.status}
              error={state.error}
              source={state.source}
              instanceId={state.instanceId ?? 'inst-1'}
              live={state.live}
              shell={state.shell ?? 'frameless'}
              onDispatch={(handlerId, args) => {
                window.__iuiDispatches!.push({ handlerId, args: [...args] })
              }}
              onFixInChat={() => {
                window.__iuiFixCount = (window.__iuiFixCount ?? 0) + 1
              }}
            />
          </div>
        </div>
      </LiveMotionContext.Provider>,
    )
  })
}
`,
    )

    await symlink(
      join(desktopRoot, 'node_modules'),
      join(scratch, 'node_modules'),
    )
    await $`bunx --no-install vite build --config vite.test-renderer.config.mjs --outDir ${scratch} --mode development --logLevel error`
      .cwd(desktopRoot)
      .env({
        ...process.env,
        VELA_TEST_ENTRY: entryTsx,
        VELA_TEST_NAME: 'harness',
      })
      .quiet()

    await Bun.write(
      join(scratch, 'index.html'),
      `<!doctype html><html data-theme="light"><head><meta charset="utf-8"><link rel="stylesheet" href="./harness.css"></head><body><div id="root"></div><script defer src="./harness.js"></script></body></html>`,
    )
    const electronMain = join(scratch, 'electron.cjs')
    await Bun.write(
      electronMain,
      `const { app, BrowserWindow } = require('electron')
app.whenReady().then(() => {
  const win = new BrowserWindow({
    show: process.platform === 'linux',
    width: 1280,
    height: 800,
    useContentSize: true,
    webPreferences: { backgroundThrottling: false, nodeIntegration: false, contextIsolation: false },
  })
  return win.loadURL('about:blank')
})`,
    )

    app = await _electron.launch({
      executablePath: createRequire(import.meta.url)('electron'),
      env: {
        HOME: scratch,
        TMPDIR: scratch,
        VELA_OFFLINE: '1',
        PATH: process.env.PATH,
      },
      args: [
        ...(process.platform === 'linux' ? ['--ozone-platform=headless'] : []),
        `--user-data-dir=${join(scratch, 'profile')}`,
        electronMain,
      ],
    })
    page = await app.firstWindow()
    await page.setViewportSize({ width: 1280, height: 800 })
    page.setDefaultTimeout(process.env.CI ? 15_000 : 8_000)
    page.on('pageerror', (err) => pageErrors.push(err.stack ?? err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error')
        pageErrors.push(`console.error: ${msg.text()}`)
    })
    await page.goto(pathToFileURL(join(scratch, 'index.html')).href)
    await page.waitForFunction(() => typeof window.__iuiRender === 'function')
  }, 60_000)

  afterAll(async () => {
    try {
      await app?.close()
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true })
    }
  }, 15_000)

  test('patches live updates in-place with zero slider remount, zero focus loss, and smooth FluidSlot reveal', async () => {
    if (!page) throw new Error('Electron page not ready')

    await page.evaluate(
      (tree) => {
        window.__iuiClearDispatches?.()
        window.__iuiRender?.({
          tree,
          status: 'ready',
          live: true,
          allowLiveMotion: true,
          instanceId: 'stream-live',
          resetSeen: true,
        })
      },
      makeStreamingFrame(4, false),
    )

    await page.locator('[data-vela-ui="Slider"] input[type="range"]').waitFor()
    const initialEnters = await page
      .locator('[data-vela-iui-slot="true"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-live-enter')))
    expect(initialEnters).toEqual(['true', 'true'])

    await page.evaluate(() => {
      window.__iuiSavedSlider = document.querySelector(
        '[data-vela-ui="Slider"] input[type="range"]',
      )
      window.__iuiSavedInput = document.querySelector(
        '[data-vela-ui="Input"] input[type="text"]',
      )
    })

    await page.locator('[data-vela-ui="Slider"] input[type="range"]').fill('9')
    await page.locator('[data-vela-ui="Input"] input[type="text"]').focus()

    // Mid-stream frame 2 appends Chart slot while Slider & Input stay mounted in-place
    await page.evaluate(
      (tree) => {
        window.__iuiRender?.({
          tree,
          status: 'ready',
          live: true,
          allowLiveMotion: true,
          instanceId: 'stream-live',
        })
      },
      makeStreamingFrame(9, true),
    )

    await page.locator('[data-vela-ui="Chart"]').waitFor()
    const midCheck = await page.evaluate(() => {
      const slider = document.querySelector<HTMLInputElement>(
        '[data-vela-ui="Slider"] input[type="range"]',
      )
      const input = document.querySelector<HTMLInputElement>(
        '[data-vela-ui="Input"] input[type="text"]',
      )
      const slots = document.querySelectorAll('[data-vela-iui-slot="true"]')
      return {
        sameSlider: slider === window.__iuiSavedSlider,
        sameInput: input === window.__iuiSavedInput,
        focused: document.activeElement === input,
        val: slider?.value,
        count: slots.length,
        chartEnter: slots[2]?.getAttribute('data-live-enter'),
      }
    })
    expect(midCheck).toEqual({
      sameSlider: true,
      sameInput: true,
      focused: true,
      val: '9',
      count: 3,
      chartEnter: 'true',
    })

    await page.waitForFunction(() => {
      const slots = Array.from(
        document.querySelectorAll('[data-vela-iui-slot="true"]'),
      )
      return (
        slots.length === 3 &&
        slots.every((s) => s.getAttribute('data-settled') === 'true')
      )
    })
    expect(
      await page
        .locator('[data-vela-iui-slot="true"] > .vela-iui-slot-inner')
        .first()
        .evaluate((el) => getComputedStyle(el).overflow),
    ).toBe('visible')

    // Stream settles (`live: true -> false`) without remounting controls
    await page.evaluate(
      (tree) => {
        window.__iuiRender?.({
          tree,
          status: 'ready',
          live: false,
          allowLiveMotion: true,
          instanceId: 'stream-live',
        })
      },
      makeStreamingFrame(9, true),
    )

    const settledCheck = await page.evaluate(() => ({
      sameSlider:
        document.querySelector(
          '[data-vela-ui="Slider"] input[type="range"]',
        ) === window.__iuiSavedSlider,
      sameInput:
        document.querySelector('[data-vela-ui="Input"] input[type="text"]') ===
        window.__iuiSavedInput,
      focused:
        document.activeElement ===
        document.querySelector('[data-vela-ui="Input"] input[type="text"]'),
    }))
    expect(settledCheck).toEqual({
      sameSlider: true,
      sameInput: true,
      focused: true,
    })
    expect(
      await page.evaluate(() => window.__iuiDispatches ?? []),
    ).toContainEqual({ handlerId: 'h_slider', args: [9] })
  })

  test('renders in 0ms for history, session switches, and prefers-reduced-motion', async () => {
    if (!page) throw new Error('Electron page not ready')

    const simpleTree = wrapTree(
      h('Stack[0]', 'Stack', { gap: 'sm' }, [
        h('Stack[0]/Metric[0]', 'Metric', { label: 'Hit Rate', value: '91%' }),
      ]),
    )

    await page.evaluate((tree) => {
      window.__iuiRender?.({
        tree,
        status: 'ready',
        live: true,
        allowLiveMotion: false,
        instanceId: 'hist-switch',
        resetSeen: true,
      })
    }, simpleTree)
    await page.locator('[data-vela-iui-slot="true"]').waitFor()
    expect(
      await page
        .locator('[data-vela-iui-slot="true"]')
        .first()
        .evaluate((el) => ({
          enter: el.getAttribute('data-live-enter'),
          settled: el.getAttribute('data-settled'),
          duration: getComputedStyle(el).transitionDuration,
        })),
    ).toEqual({ enter: 'false', settled: 'true', duration: '0s' })

    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.evaluate((tree) => {
      window.__iuiRender?.({
        tree,
        status: 'ready',
        live: true,
        allowLiveMotion: true,
        instanceId: 'reduced-live',
        resetSeen: true,
      })
    }, simpleTree)
    expect(
      await page
        .locator('[data-vela-iui-slot="true"]')
        .first()
        .evaluate((el) => ({
          enter: el.getAttribute('data-live-enter'),
          settled: el.getAttribute('data-settled'),
          duration: getComputedStyle(el).transitionDuration,
        })),
    ).toEqual({ enter: 'false', settled: 'true', duration: '0s' })
    await page.emulateMedia({ reducedMotion: 'no-preference' })
  })

  test('exercises all interactive primitives, keyboard Tabs, Chart hover, Diff, Table sort/search, and UI/Code/Error flows', async () => {
    if (!page) throw new Error('Electron page not ready')

    await page.evaluate((tree) => {
      window.__iuiClearDispatches?.()
      window.__iuiRender?.({
        tree,
        status: 'ready',
        source: 'const x = 1\nreturn (<Stack />)',
        live: false,
        allowLiveMotion: false,
        instanceId: 'interactive-all',
        resetSeen: true,
      })
    }, buildAllPrimitivesTree())

    const table = page.locator('[data-vela-ui="Table"]')
    await table.getByRole('button', { name: 'Pass %' }).click()
    expect(await table.locator('tbody tr').first().textContent()).toContain(
      'Beta',
    )
    await table.getByRole('button', { name: 'Pass %' }).click()
    expect(await table.locator('tbody tr').first().textContent()).toContain(
      'Alpha',
    )
    await table
      .getByRole('searchbox', { name: 'Filter table rows' })
      .fill('Gamma')
    expect(await table.locator('tbody tr').count()).toBe(1)

    const chart = page.locator('[data-vela-ui="Chart"]')
    const chartSvgBox = await chart.locator('svg').boundingBox()
    const chartHitBtn = chart.getByRole('button', { name: /\+20m/ })
    const chartHitBox = await chartHitBtn.boundingBox()
    expect(chartSvgBox).not.toBeNull()
    expect(chartHitBox).not.toBeNull()
    expect(chartHitBox!.height / chartSvgBox!.height).toBeGreaterThan(0.65)
    await chartHitBtn.hover()
    await chart.locator('[data-chart-readout="true"]').waitFor()
    expect(
      await chart.locator('[data-chart-readout="true"]').textContent(),
    ).toContain('1,450')

    const diff = page.locator('[data-vela-ui="Diff"]')
    await diff.getByRole('tab', { name: 'Original' }).click()
    expect(await diff.getAttribute('data-diff-mode')).toBe('original')
    await diff.getByRole('tab', { name: 'Revised' }).click()
    expect(await diff.getAttribute('data-diff-mode')).toBe('revised')

    await page.locator('[data-vela-ui="Steps"]').getByText('Live Turn').click()

    const tabs = page.locator('[data-vela-ui="Tabs"]')
    const steadyTab = tabs.getByRole('tab', { name: 'Steady' })
    await steadyTab.focus()
    await steadyTab.press('ArrowRight')

    await page.locator('[data-vela-ui="Toggle"] button[role="switch"]').click()

    const textInput = page.locator('[data-vela-ui="Input"] input[type="text"]')
    await textInput.fill('v0.14.19')
    await textInput.press('Enter')

    const selectWrap = page.locator('[data-vela-ui="Select"]')
    await selectWrap.getByRole('combobox').click()
    await selectWrap.getByRole('option', { name: 'EU Central' }).click()

    const choices = page.locator('[data-vela-ui="Choice"]')
    await choices.nth(0).getByText('1B · External DSL').click()
    await choices.nth(1).getByText('iOS 26').click()

    await page.locator('[data-vela-ui="Button"]').getByText('Apply').click()
    await page.locator('[data-vela-ui="Svg"] rect[role="button"]').click()

    const dispatches = await page.evaluate(() => window.__iuiDispatches ?? [])
    for (const expected of [
      { handlerId: 'h_diff_mode', args: ['original'] },
      { handlerId: 'h_diff_mode', args: ['revised'] },
      { handlerId: 'h_step', args: [2] },
      { handlerId: 'h_tab', args: ['spike'] },
      { handlerId: 'h_toggle', args: [false] },
      { handlerId: 'h_input', args: ['v0.14.19'] },
      { handlerId: 'h_input_submit', args: ['v0.14.19'] },
      { handlerId: 'h_select', args: ['eu-central'] },
      { handlerId: 'h_choice_single', args: ['1B'] },
      { handlerId: 'h_choice_multi', args: [['desktop', 'ios']] },
      { handlerId: 'h_primary', args: [] },
      { handlerId: 'h_svg_rect', args: [] },
    ]) {
      expect(dispatches).toContainEqual(expected)
    }

    const surface = page.locator('[data-vela-ui-surface="true"]')
    await surface.getByRole('button', { name: 'Code', exact: true }).click()
    expect(await surface.getAttribute('data-view')).toBe('code')
    expect(await surface.textContent()).toContain('const x = 1')
    await surface.getByRole('button', { name: 'UI', exact: true }).click()
    expect(await surface.getAttribute('data-view')).toBe('ui')

    await page.evaluate(() => {
      window.__iuiRender?.({
        tree: null,
        status: 'error',
        error: { code: 'timeout', message: 'QuickJS-NG interrupt' },
        source: 'while(true){}',
        live: false,
        allowLiveMotion: false,
        instanceId: 'err-1',
      })
    })
    const errCard = page.locator('[data-vela-ui-error="true"]')
    await errCard.waitFor()
    const errText = (await errCard.textContent()) ?? ''
    expect(errText).toContain('Interactive view paused')
    expect(errText.toLowerCase()).not.toContain('quickjs')
    await errCard.getByRole('button', { name: 'Fix in chat' }).click()
    expect(await page.evaluate(() => window.__iuiFixCount)).toBe(1)

    // Optimistic controlled Input & Slider: local edit stays live until external reset overrides it
    const makeControlTree = (sliderVal: number, inputVal: string) =>
      wrapTree(
        h('Stack[0]', 'Stack', { gap: 'sm' }, [
          h('Stack[0]/Slider[0]', 'Slider', {
            label: 'Workers',
            value: sliderVal,
            min: 1,
            max: 12,
            onChange: { __velaHandler: 'h_opt_slider' },
          }),
          h('Stack[0]/Input[1]', 'Input', {
            label: 'Tag',
            value: inputVal,
            onChange: { __velaHandler: 'h_opt_input' },
            onSubmit: { __velaHandler: 'h_opt_submit' },
          }),
        ]),
      )

    await page.evaluate(
      (tree) => {
        window.__iuiClearDispatches?.()
        window.__iuiRender?.({
          tree,
          status: 'ready',
          live: false,
          allowLiveMotion: false,
          instanceId: 'opt-ctrl',
        })
      },
      makeControlTree(4, 'v1'),
    )

    const optSlider = page.locator(
      '[data-vela-ui="Slider"] input[type="range"]',
    )
    const optInput = page.locator('[data-vela-ui="Input"] input[type="text"]')
    await optSlider.fill('7')
    await optSlider.fill('10')
    await optInput.fill('v2')
    await optInput.fill('v2-draft')
    await optInput.press('Enter')
    expect(await optSlider.inputValue()).toBe('10')
    expect(await optInput.inputValue()).toBe('v2-draft')
    expect(
      await page.evaluate(() => window.__iuiDispatches ?? []),
    ).toContainEqual({ handlerId: 'h_opt_submit', args: ['v2-draft'] })

    // Delayed in-flight echo ('7' / 'v2') must NOT snap back ahead-of-IPC draft ('10' / 'v2-draft')
    await page.evaluate(
      (tree) => {
        window.__iuiRender?.({
          tree,
          status: 'ready',
          live: false,
          allowLiveMotion: false,
          instanceId: 'opt-ctrl',
        })
      },
      makeControlTree(7, 'v2'),
    )
    expect(await optSlider.inputValue()).toBe('10')
    expect(await optInput.inputValue()).toBe('v2-draft')

    // External prop update (e.g. Reset button) immediately overrides the optimistic draft
    await page.evaluate(
      (tree) => {
        window.__iuiRender?.({
          tree,
          status: 'ready',
          live: false,
          allowLiveMotion: false,
          instanceId: 'opt-ctrl',
        })
      },
      makeControlTree(2, 'v0-reset'),
    )
    expect(await optSlider.inputValue()).toBe('2')
    expect(await optInput.inputValue()).toBe('v0-reset')

    expect(pageErrors).toEqual([])
  }, 30_000)
})
