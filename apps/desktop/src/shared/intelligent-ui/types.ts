/**
 * Shared serializable contract for Vela Intelligent UI (`vela-ui` fenced JSX).
 *
 * Pure TypeScript with zero Node, Electron, or React imports so main, preload,
 * renderer, worker, and Mobile Bridge share one canonical type boundary.
 */

export const INTELLIGENT_UI_REQUEST = 'vela:intelligent-ui:request'
export const INTELLIGENT_UI_EVENT = 'vela:intelligent-ui:event'

/** Hard sandbox and wire-protocol limits shared by Desktop and Mobile hosts. */
export const VELA_UI_LIMITS = {
  memoryBytes: 16 * 1024 * 1024,
  stackBytes: 512 * 1024,
  evalTimeoutMs: 30,
  maxTimers: 4,
  minTimerDelayMs: 100,
  maxNodes: 400,
  maxDepth: 16,
  maxInstances: 24,
  maxSourceBytes: 128 * 1024,
  maxActionTextBytes: 4 * 1024,
  /** UTF-8 byte ceiling for one `<Markdown>` node (`content` prop + string children). */
  maxMarkdownBytes: 8 * 1024,
} as const

/** Semantic color tones mapped strictly to canonical `--vela-*` tokens by host renderers. */
export const VELA_UI_TONES = [
  'neutral',
  'muted',
  'accent',
  'positive',
  'warning',
  'danger',
] as const

export type VelaUiTone = (typeof VELA_UI_TONES)[number]

/** Spacing scale mapped to canonical Vela spacing tokens (`sm=8px`, `md=12px`, `lg=16px`). */
export const VELA_UI_GAPS = ['sm', 'md', 'lg'] as const

export type VelaUiGap = (typeof VELA_UI_GAPS)[number]

/**
 * Controlled `<Svg>` semantic color allowlist.
 * Arbitrary hex, rgb(), hsl(), CSS strings, and url() references are rejected by renderers.
 */
export const VELA_UI_SVG_COLORS = [
  'none',
  'ink',
  'muted',
  'subtle',
  'surface',
  'paper',
  'hairline',
  'accent',
  'done',
  'positive',
  'warning',
  'danger',
  'chart1',
  'chart2',
  'chart3',
  'chart4',
] as const

export type VelaUiSvgColor = (typeof VELA_UI_SVG_COLORS)[number]

/** Core native Vela primitives (Layout 4 + Info 6 + Data 4 + Interaction 7). */
export const VELA_UI_PRIMITIVES = [
  // Layout (4)
  'Stack',
  'Row',
  'Grid',
  'Divider',
  // Information (6)
  'Card',
  'Heading',
  'Text',
  'Markdown',
  'Metric',
  'Badge',
  // Data & Visualization (4)
  'Table',
  'Chart',
  'Diff',
  'Steps',
  // Interaction & Decision (5 slots: Tabs, Slider, Toggle, Input/Select, Choice, Button)
  'Tabs',
  'Slider',
  'Toggle',
  'Input',
  'Select',
  'Choice',
  'Button',
] as const

export type VelaUiPrimitiveType = (typeof VELA_UI_PRIMITIVES)[number]

/** Controlled conceptual diagram SVG primitives. */
export const VELA_UI_SVG_ELEMENTS = [
  'Svg',
  'G',
  'Rect',
  'Circle',
  'Line',
  'Path',
  'SvgText',
] as const

export type VelaUiSvgElementType = (typeof VELA_UI_SVG_ELEMENTS)[number]

/** All node types permitted in a serialized `VelaUiTree`. */
export const VELA_UI_ALL_TYPES = [
  ...VELA_UI_PRIMITIVES,
  ...VELA_UI_SVG_ELEMENTS,
] as const

export type VelaUiNodeType = (typeof VELA_UI_ALL_TYPES)[number]

const ALL_TYPE_SET: ReadonlySet<string> = new Set(VELA_UI_ALL_TYPES)
const SVG_TYPE_SET: ReadonlySet<string> = new Set(VELA_UI_SVG_ELEMENTS)
const TONE_SET: ReadonlySet<string> = new Set(VELA_UI_TONES)
const SVG_COLOR_SET: ReadonlySet<string> = new Set(VELA_UI_SVG_COLORS)

/** Opaque reference to an event callback retained inside the isolated VM. */
export type VelaUiHandlerRef = {
  readonly __velaHandler: string
}

/** JSON-serializable prop values allowed across the sandbox/renderer boundary. */
export type VelaUiPropValue =
  | string
  | number
  | boolean
  | null
  | VelaUiHandlerRef
  | readonly VelaUiPropValue[]
  | { readonly [key: string]: VelaUiPropValue }

export type VelaUiChild = VelaUiNode | string

/** Single serialized virtual UI node with a stable structural reconciliation key. */
export type VelaUiNode = {
  readonly key: string
  readonly type: VelaUiNodeType
  readonly props: Readonly<Record<string, VelaUiPropValue>>
  readonly children: readonly VelaUiChild[]
}

/** Complete JSON UI tree emitted by the sandbox runtime for a render pass. */
export type VelaUiTree = {
  readonly version: 1
  readonly root: VelaUiNode | null
  readonly nodeCount: number
  readonly maxDepth: number
}

// Structured prop shapes shared by compiler/docs and native renderers.

export type VelaUiTableColumn = {
  readonly key: string
  readonly label: string
  readonly align?: 'left' | 'right' | 'center'
  readonly sortable?: boolean
  readonly mono?: boolean
}

export type VelaUiChartSeries = {
  readonly key: string
  readonly label?: string
  readonly tone?: VelaUiTone
  readonly color?: VelaUiSvgColor
}

export type VelaUiChartReferenceLine = {
  readonly value: number
  readonly label?: string
  readonly tone?: VelaUiTone
}

export type VelaUiTabItem = {
  readonly id: string
  readonly label: string
  readonly disabled?: boolean
}

export type VelaUiSelectOption = {
  readonly value: string
  readonly label: string
  readonly disabled?: boolean
}

export type VelaUiChoiceOption = {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly badge?: string
  readonly badgeTone?: VelaUiTone
  readonly disabled?: boolean
}

export type VelaUiStepItem = {
  readonly title: string
  readonly description?: string
  readonly status?: 'pending' | 'active' | 'done' | 'error'
}

export type VelaUiErrorCode =
  | 'disabled'
  | 'compile_error'
  | 'security_error'
  | 'timeout'
  | 'memory_limit'
  | 'node_limit'
  | 'depth_limit'
  | 'runtime_error'
  | 'worker_crashed'
  | 'instance_not_found'

export type VelaUiError = {
  readonly code: VelaUiErrorCode
  readonly message: string
  readonly line?: number
  readonly column?: number
}

/** Explicit user-gesture host actions emitted by sandbox event handlers. */
export type VelaUiAction =
  | { readonly type: 'sendToAgent'; readonly text: string }
  | { readonly type: 'copyText'; readonly text: string }

export type VelaUiRenderStatus = 'pending' | 'ready' | 'error' | 'disabled'

/** Compiler input mode: historical fenced `vela-ui` JSX or full-message MDX. */
export type VelaUiCompileMode = 'fenced' | 'mdx'

/** Result of rendering or dispatching an event for a single Intelligent UI instance. */
export type VelaUiRenderResult = {
  readonly instanceId: string
  readonly status: VelaUiRenderStatus
  readonly tree: VelaUiTree | null
  /** True when the rendered tree is latched from the last valid frame during live streaming. */
  readonly stale?: boolean
  readonly error?: VelaUiError
  readonly actions?: readonly VelaUiAction[]
  readonly autoClosedCount?: number
  readonly compileMs?: number
  readonly evalMs?: number
}

/** Output of the host-side streaming JSX/TS compiler (also reused by Mobile Bridge `ui.compile`). */
export type VelaUiCompileResult =
  | {
      readonly status: 'pending'
      readonly autoClosedCount: number
      readonly compileMs: number
    }
  | {
      readonly status: 'ok'
      readonly code: string
      readonly autoClosedCount: number
      readonly compileMs: number
    }
  | {
      readonly status: 'error'
      readonly error: VelaUiError
      readonly autoClosedCount: number
      readonly compileMs: number
    }

export type VelaUiRenderInput = {
  readonly instanceId: string
  readonly scope: string
  readonly source: string
  readonly streaming: boolean
  readonly mode?: VelaUiCompileMode
  readonly ptySoftWrap?: boolean
}

export type VelaUiDispatchInput = {
  readonly instanceId: string
  readonly handlerId: string
  readonly args?: readonly unknown[]
}

/** Asynchronous updates pushed from sandbox timers or lifecycle teardown. */
export type VelaUiEvent =
  | {
      readonly type: 'update'
      readonly result: VelaUiRenderResult
    }
  | {
      readonly type: 'disposed'
      readonly instanceId: string
    }

export type IntelligentUiRequest =
  | { readonly method: 'render'; readonly input: VelaUiRenderInput }
  | { readonly method: 'dispatch'; readonly input: VelaUiDispatchInput }
  | { readonly method: 'dispose'; readonly instanceId: string }
  | { readonly method: 'disposeScope'; readonly scope: string }

export interface IntelligentUiBridge {
  render(input: VelaUiRenderInput): Promise<VelaUiRenderResult>
  dispatch(input: VelaUiDispatchInput): Promise<VelaUiRenderResult>
  dispose(instanceId: string): Promise<boolean>
  disposeScope(scope: string): Promise<number>
  onEvent(listener: (event: VelaUiEvent) => void): () => void
}

/** True when `value` is a serialized sandbox event handler reference. */
export function isVelaUiHandlerRef(value: unknown): value is VelaUiHandlerRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    '__velaHandler' in value &&
    typeof (value as { __velaHandler?: unknown }).__velaHandler === 'string' &&
    Object.keys(value).length === 1
  )
}

/** True when `value` is a supported Intelligent UI primitive or controlled SVG element type. */
export function isVelaUiNodeType(value: unknown): value is VelaUiNodeType {
  return typeof value === 'string' && ALL_TYPE_SET.has(value)
}

/** True when `value` is one of the controlled `<Svg>` elements. */
export function isVelaUiSvgElementType(
  value: unknown,
): value is VelaUiSvgElementType {
  return typeof value === 'string' && SVG_TYPE_SET.has(value)
}

/** True when `value` is a valid semantic UI tone. */
export function isVelaUiTone(value: unknown): value is VelaUiTone {
  return typeof value === 'string' && TONE_SET.has(value)
}

/** True when `value` is an allowlisted controlled `<Svg>` color token name. */
export function isVelaUiSvgColor(value: unknown): value is VelaUiSvgColor {
  return typeof value === 'string' && SVG_COLOR_SET.has(value)
}
