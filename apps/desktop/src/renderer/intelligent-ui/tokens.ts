/**
 * Canonical semantic token maps and defensive prop readers for Vela Intelligent UI.
 *
 * Strictly maps semantic tone/gap/SVG-color names to canonical `--vela-*` tokens from
 * `design/tokens.json`. Never forwards arbitrary CSS, `className`, `style`, hex, or URLs.
 */

import {
  isVelaUiHandlerRef,
  isVelaUiSvgColor,
  isVelaUiTone,
  type VelaUiGap,
  type VelaUiHandlerRef,
  type VelaUiPropValue,
  type VelaUiSvgColor,
  type VelaUiTone,
} from '../../shared/intelligent-ui/types.ts'

export type VelaUiProps = Readonly<Record<string, VelaUiPropValue>>

export type VelaUiDispatch = (
  handlerId: string,
  args: readonly unknown[],
) => void

export const GAP_CLASS: Readonly<Record<VelaUiGap, string>> = {
  sm: 'gap-[var(--vela-space-2)]',
  md: 'gap-[var(--vela-space-3)]',
  lg: 'gap-[var(--vela-space-4)]',
}

export const CARD_PADDING_CLASS: Readonly<Record<VelaUiGap, string>> = {
  sm: 'px-3 py-2.5',
  md: 'px-[15px] py-[13px]',
  lg: 'px-[18px] py-4',
}

export const CARD_TONE_CLASS: Readonly<Record<VelaUiTone, string>> = {
  neutral: 'bg-paper border-paper-edge shadow-paper',
  muted: 'bg-surface-subtle border-hairline shadow-none',
  accent: 'bg-selected/65 border-border-strong shadow-none dark:bg-selected/80',
  positive:
    'bg-live-soft border-[color-mix(in_oklab,var(--vela-done)_28%,transparent)] shadow-none',
  warning:
    'bg-[color-mix(in_oklab,var(--vela-running)_11%,transparent)] border-[color-mix(in_oklab,var(--vela-running)_32%,transparent)] shadow-none',
  danger: 'bg-need-soft border-need-ring shadow-none',
}

export const TEXT_TONE_CLASS: Readonly<Record<VelaUiTone, string>> = {
  neutral: 'text-ink',
  muted: 'text-muted',
  accent: 'text-teal',
  positive: 'text-done',
  warning: 'text-[color-mix(in_oklab,var(--vela-running)_74%,var(--vela-ink))]',
  danger: 'text-accent-ink',
}

export const BADGE_TONE_CLASS: Readonly<Record<VelaUiTone, string>> = {
  neutral: 'bg-fill-quiet text-muted',
  muted: 'bg-fill-quiet text-subtle',
  accent: 'bg-selected text-on-selected',
  positive: 'bg-live-soft text-done',
  warning:
    'bg-[color-mix(in_oklab,var(--vela-running)_14%,transparent)] text-[color-mix(in_oklab,var(--vela-running)_74%,var(--vela-ink))]',
  danger: 'bg-accent-soft text-accent-ink',
}

export const DELTA_TONE_CLASS: Readonly<Record<VelaUiTone, string>> = {
  neutral: 'text-subtle',
  muted: 'text-subtle',
  accent: 'text-teal',
  positive: 'text-done',
  warning: 'text-[color-mix(in_oklab,var(--vela-running)_74%,var(--vela-ink))]',
  danger: 'text-accent-ink',
}

/**
 * Controlled `<Svg>` semantic color allowlist mapped strictly to canonical `--vela-*`
 * variables. Rejects raw hex, rgb(), hsl(), CSS expressions, and url() references.
 */
export const SVG_COLOR_VAR: Readonly<Record<VelaUiSvgColor, string>> = {
  none: 'none',
  ink: 'var(--vela-ink)',
  muted: 'var(--vela-muted)',
  subtle: 'var(--vela-subtle)',
  surface: 'var(--vela-surface-subtle)',
  paper: 'var(--vela-paper)',
  hairline: 'var(--vela-hairline)',
  accent: 'var(--vela-accent)',
  done: 'var(--vela-done)',
  positive: 'var(--vela-done)',
  warning: 'var(--vela-running)',
  danger: 'var(--vela-accent-ink)',
  chart1: 'var(--vela-ink)',
  chart2: 'var(--vela-done)',
  chart3: 'var(--vela-accent)',
  chart4: 'var(--vela-teal)',
}

export const CHART_SERIES_COLORS: readonly VelaUiSvgColor[] = [
  'chart1',
  'chart2',
  'chart3',
  'chart4',
]

export function toneToSvgColor(tone: VelaUiTone): VelaUiSvgColor {
  switch (tone) {
    case 'positive':
      return 'done'
    case 'warning':
      return 'warning'
    case 'danger':
      return 'danger'
    case 'accent':
      return 'accent'
    case 'muted':
      return 'muted'
    default:
      return 'ink'
  }
}

export function resolveSvgColor(
  value: unknown,
  fallback?: string,
): string | undefined {
  if (isVelaUiSvgColor(value)) return SVG_COLOR_VAR[value]
  return fallback
}

export function readGap(value: unknown, fallback: VelaUiGap = 'md'): VelaUiGap {
  return value === 'sm' || value === 'md' || value === 'lg' ? value : fallback
}

export function readTone(
  value: unknown,
  fallback: VelaUiTone = 'neutral',
): VelaUiTone {
  return isVelaUiTone(value) ? value : fallback
}

export function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function readDisplayString(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return String(value)
  return undefined
}

export function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function readBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback
}

export function readHandler(value: unknown): VelaUiHandlerRef | undefined {
  return isVelaUiHandlerRef(value) ? value : undefined
}

export function readRecord(
  value: unknown,
): Readonly<Record<string, VelaUiPropValue>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined
  }
  if (isVelaUiHandlerRef(value)) return undefined
  return value as Readonly<Record<string, VelaUiPropValue>>
}

export function readArray(value: unknown): readonly VelaUiPropValue[] {
  return Array.isArray(value) ? value : []
}
