/**
 * Controlled conceptual diagram `<Svg>` primitives:
 * `Svg`, `G`, `Rect`, `Circle`, `Line`, `Path`, `SvgText`.
 *
 * Security invariants:
 * - Color props (`fill`, `stroke`) accept ONLY semantic names in `VELA_UI_SVG_COLORS`.
 *   Raw hex, rgb(), hsl(), CSS expressions, and url() references are strictly rejected.
 * - `d` path strings, `viewBox`, `transform`, and `strokeDasharray` are validated
 *   against strict numeric/SVG-command allowlists.
 * - `style`, `className`, `href`, `xlink:href`, `<script>`, `<foreignObject>`, and
 *   arbitrary attributes are never forwarded.
 */

import type { KeyboardEvent, ReactNode } from 'react'
import type {
  VelaUiChild,
  VelaUiNode,
} from '../../shared/intelligent-ui/types.ts'
import { isVelaUiSvgElementType } from '../../shared/intelligent-ui/types.ts'
import { useI18n } from '../i18n.tsx'
import {
  readBoolean,
  readFiniteNumber,
  readHandler,
  readString,
  resolveSvgColor,
  type VelaUiDispatch,
  type VelaUiProps,
} from './tokens.ts'

const MAX_PATH_LENGTH = 8192
const SAFE_PATH_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,+\-\s]+$/
const SAFE_DASH_RE = /^[0-9.,\s]+$/
const SAFE_TRANSFORM_RE =
  /^(?:(?:translate|scale|rotate|skewX|skewY)\(\s*[-+]?(?:\d+\.?\d*|\.\d+)(?:\s*[,\s]\s*[-+]?(?:\d+\.?\d*|\.\d+))*\s*\)\s*)+$/
const SAFE_ASPECT_RATIOS = new Set([
  'none',
  'xMinYMin meet',
  'xMidYMin meet',
  'xMaxYMin meet',
  'xMinYMid meet',
  'xMidYMid meet',
  'xMaxYMid meet',
  'xMinYMax meet',
  'xMidYMax meet',
  'xMaxYMax meet',
  'xMidYMid slice',
])
const SAFE_LINECAPS = new Set(['butt', 'round', 'square'])
const SAFE_LINEJOINS = new Set(['miter', 'round', 'bevel'])
const SAFE_ANCHORS = new Set(['start', 'middle', 'end'])
const SAFE_BASELINES = new Set([
  'auto',
  'middle',
  'central',
  'hanging',
  'text-before-edge',
  'text-after-edge',
])
const FONT_WEIGHT_MAP: Readonly<Record<string, number>> = {
  normal: 400,
  medium: 500,
  semibold: 600,
  bold: 700,
}

function readViewBox(value: unknown): string {
  const raw = readString(value)
  if (!raw) return '0 0 600 160'
  const parts = raw
    .trim()
    .split(/[\s,]+/)
    .map(Number)
  if (
    parts.length === 4 &&
    parts.every((n) => Number.isFinite(n)) &&
    parts[2]! > 0 &&
    parts[3]! > 0
  ) {
    return parts.join(' ')
  }
  return '0 0 600 160'
}

function readNonNegative(value: unknown, max?: number): number | undefined {
  const n = readFiniteNumber(value)
  if (n === undefined || n < 0) return undefined
  return max !== undefined ? Math.min(max, n) : n
}

function readPositiveBound(
  value: unknown,
  min: number,
  max: number,
): number | undefined {
  const n = readFiniteNumber(value)
  if (n === undefined || n < min) return undefined
  return Math.min(max, n)
}

function readUnitInterval(value: unknown): number | undefined {
  const n = readFiniteNumber(value)
  if (n === undefined) return undefined
  return Math.max(0, Math.min(1, n))
}

function readTransform(value: unknown): string | undefined {
  const raw = readString(value)?.trim()
  if (!raw || raw.length > 256) return undefined
  return SAFE_TRANSFORM_RE.test(raw) ? raw : undefined
}

function readDashArray(value: unknown): string | undefined {
  const raw = readString(value)?.trim()
  if (!raw || raw.length > 64) return undefined
  return SAFE_DASH_RE.test(raw) ? raw : undefined
}

function readSafePath(value: unknown): string | undefined {
  const raw = readString(value)?.trim()
  if (!raw || raw.length > MAX_PATH_LENGTH) return undefined
  return SAFE_PATH_RE.test(raw) ? raw : undefined
}

function readFontWeight(value: unknown): number | undefined {
  const num = readFiniteNumber(value)
  if (num !== undefined && num >= 100 && num <= 900) return Math.round(num)
  const str = readString(value)
  return str ? FONT_WEIGHT_MAP[str] : undefined
}

function buildInteractiveProps(props: VelaUiProps, onDispatch: VelaUiDispatch) {
  const onClick = readHandler(props.onClick)
  if (!onClick) return {}
  return {
    role: 'button' as const,
    tabIndex: 0,
    onClick: () => onDispatch(onClick.__velaHandler, []),
    onKeyDown: (event: KeyboardEvent<SVGElement>) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        onDispatch(onClick.__velaHandler, [])
      }
    },
  }
}

function renderSvgChildren(
  children: readonly VelaUiChild[],
  onDispatch: VelaUiDispatch,
  depth: number,
  maxDepth: number,
): ReactNode[] {
  if (depth >= maxDepth) return []
  const out: ReactNode[] = []
  for (const child of children) {
    if (typeof child === 'string') continue
    if (!isVelaUiSvgElementType(child.type) || child.type === 'Svg') continue
    out.push(renderSvgElement(child, onDispatch, depth + 1, maxDepth))
  }
  return out
}

function extractTextContent(
  props: VelaUiProps,
  children: readonly VelaUiChild[],
): string {
  const parts: string[] = []
  for (const child of children) {
    if (typeof child === 'string') parts.push(child)
  }
  if (parts.length > 0) return parts.join('')
  return readString(props.text) ?? ''
}

function renderSvgElement(
  node: VelaUiNode,
  onDispatch: VelaUiDispatch,
  depth: number,
  maxDepth: number,
): ReactNode {
  const { props } = node
  const opacity = readUnitInterval(props.opacity)
  const fillOpacity = readUnitInterval(props.fillOpacity)
  const strokeOpacity = readUnitInterval(props.strokeOpacity)
  const transform = readTransform(props.transform)
  const strokeWidth = readNonNegative(props.strokeWidth, 32)
  const strokeDasharray = readDashArray(props.strokeDasharray)
  const linecapRaw = readString(props.strokeLinecap)
  const strokeLinecap =
    linecapRaw && SAFE_LINECAPS.has(linecapRaw)
      ? (linecapRaw as 'butt' | 'round' | 'square')
      : undefined
  const linejoinRaw = readString(props.strokeLinejoin)
  const strokeLinejoin =
    linejoinRaw && SAFE_LINEJOINS.has(linejoinRaw)
      ? (linejoinRaw as 'miter' | 'round' | 'bevel')
      : undefined
  const interactive = buildInteractiveProps(props, onDispatch)
  const shapePaintProps = {
    fill: resolveSvgColor(props.fill, 'none'),
    stroke: resolveSvgColor(props.stroke),
    strokeWidth,
    strokeDasharray,
    opacity,
    fillOpacity,
    strokeOpacity,
    transform,
    ...interactive,
  }

  switch (node.type) {
    case 'G':
      return (
        <g
          key={node.key}
          opacity={opacity}
          transform={transform}
          {...interactive}
        >
          {renderSvgChildren(node.children, onDispatch, depth, maxDepth)}
        </g>
      )

    case 'Rect':
      return (
        <rect
          key={node.key}
          x={readFiniteNumber(props.x)}
          y={readFiniteNumber(props.y)}
          width={readNonNegative(props.width)}
          height={readNonNegative(props.height)}
          rx={readNonNegative(props.rx)}
          ry={readNonNegative(props.ry)}
          {...shapePaintProps}
        />
      )

    case 'Circle':
      return (
        <circle
          key={node.key}
          cx={readFiniteNumber(props.cx)}
          cy={readFiniteNumber(props.cy)}
          r={readNonNegative(props.r)}
          {...shapePaintProps}
        />
      )

    case 'Line':
      return (
        <line
          key={node.key}
          x1={readFiniteNumber(props.x1)}
          y1={readFiniteNumber(props.y1)}
          x2={readFiniteNumber(props.x2)}
          y2={readFiniteNumber(props.y2)}
          stroke={resolveSvgColor(props.stroke, 'var(--vela-hairline)')}
          strokeWidth={strokeWidth}
          strokeDasharray={strokeDasharray}
          strokeLinecap={strokeLinecap}
          opacity={opacity}
          strokeOpacity={strokeOpacity}
          transform={transform}
          {...interactive}
        />
      )

    case 'Path': {
      const d = readSafePath(props.d)
      if (!d) return null
      return (
        <path
          key={node.key}
          d={d}
          strokeLinecap={strokeLinecap}
          strokeLinejoin={strokeLinejoin}
          {...shapePaintProps}
        />
      )
    }

    case 'SvgText': {
      const anchorRaw = readString(props.textAnchor)
      const textAnchor =
        anchorRaw && SAFE_ANCHORS.has(anchorRaw)
          ? (anchorRaw as 'start' | 'middle' | 'end')
          : undefined
      const baseRaw = readString(props.dominantBaseline)
      const dominantBaseline =
        baseRaw && SAFE_BASELINES.has(baseRaw)
          ? (baseRaw as
              | 'auto'
              | 'middle'
              | 'central'
              | 'hanging'
              | 'text-before-edge'
              | 'text-after-edge')
          : undefined
      const rawFontSize = readFiniteNumber(props.fontSize)
      const fontSize =
        rawFontSize !== undefined
          ? Math.max(8, Math.min(36, rawFontSize))
          : 11.5
      const mono = readBoolean(props.mono, false)
      const isInteractive = 'onClick' in interactive
      return (
        <text
          key={node.key}
          x={readFiniteNumber(props.x)}
          y={readFiniteNumber(props.y)}
          dx={readFiniteNumber(props.dx)}
          dy={readFiniteNumber(props.dy)}
          fill={resolveSvgColor(props.fill, 'var(--vela-ink)')}
          fontSize={fontSize}
          fontWeight={readFontWeight(props.fontWeight)}
          fontFamily={
            mono ? 'var(--vela-family-mono)' : 'var(--vela-family-sans)'
          }
          textAnchor={textAnchor}
          dominantBaseline={dominantBaseline}
          opacity={opacity}
          transform={transform}
          pointerEvents={isInteractive ? undefined : 'none'}
          {...interactive}
        >
          {extractTextContent(props, node.children)}
        </text>
      )
    }

    default:
      return null
  }
}

export function VelaSvg({
  node,
  onDispatch,
  depth,
  maxDepth,
}: {
  node: VelaUiNode
  onDispatch: VelaUiDispatch
  depth: number
  maxDepth: number
}) {
  const { t } = useI18n()
  const { props } = node
  const viewBox = readViewBox(props.viewBox)
  const width = readPositiveBound(props.width, 1, 4096)
  const height = readPositiveBound(props.height, 1, 4096)
  const ariaLabel =
    readString(props.label) ??
    readString(props.ariaLabel) ??
    t('artifacts.diagram.label')
  const aspectRaw = readString(props.preserveAspectRatio)
  const preserveAspectRatio =
    aspectRaw && SAFE_ASPECT_RATIOS.has(aspectRaw) ? aspectRaw : 'xMidYMid meet'

  return (
    <svg
      data-vela-ui="Svg"
      viewBox={viewBox}
      width={width}
      height={height}
      preserveAspectRatio={preserveAspectRatio}
      role="img"
      aria-label={ariaLabel}
      className="block h-auto w-full max-w-full overflow-visible select-none"
    >
      {renderSvgChildren(node.children, onDispatch, depth, maxDepth)}
    </svg>
  )
}
