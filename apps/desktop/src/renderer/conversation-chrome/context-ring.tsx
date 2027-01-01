/**
 * Compact 14px circular SVG context usage indicator for the Herdr Composer toolbar.
 * Shows `113k` on narrow containers (`800x600`) and `113k · 56%` when wide, with a
 * full-precision tooltip and `--vela-accent` emphasis at >= 80% usage.
 * When the active engine supports `/compact`, renders as an accessible button that
 * triggers `/compact` on click.
 */

import type { HerdrContextUsage } from '../../shared/herdr.ts'
import {
  createFormatters,
  createTranslator,
  type SupportedLocale,
} from '../../shared/i18n/index.ts'
import { getLocaleState, useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'

const RING_SIZE = 14
const RING_RADIUS = 5.5
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS
const HIGH_USAGE_PERCENT = 80

/** Formats token counts concisely (`850`, `4.2k`, `113k`, `1.2M`). */
export function formatContextTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens >= 999_500) {
    return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  }
  if (tokens >= 10_000) {
    return `${Math.round(tokens / 1_000)}k`
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  }
  return String(Math.round(tokens))
}

/** Builds a localized detailed tooltip string (`Context: 113,420 / 200,000 (56%)`). */
export function formatContextTooltip(
  usage: HerdrContextUsage,
  locale: SupportedLocale = getLocaleState().locale,
  canCompact = false,
): string {
  const fmt = createFormatters(locale)
  const t = createTranslator(locale)
  const used = fmt.number(Math.round(usage.usedTokens))
  const summary =
    usage.maxTokens !== null && usage.percent !== null
      ? t('herdr.context.tooltipWithMax', {
          used,
          max: fmt.number(Math.round(usage.maxTokens)),
          percent: Math.max(0, Math.min(100, Math.round(usage.percent))),
        })
      : t('herdr.context.tooltipUsedOnly', { used })
  if (!canCompact) return summary
  return `${summary}\n${t('herdr.context.clickToCompact')}`
}

export function HerdrContextRing({
  usage,
  onCompact,
  compactDisabled = false,
}: {
  usage?: HerdrContextUsage | null
  onCompact?: () => void
  compactDisabled?: boolean
}) {
  const { locale, t } = useI18n()
  if (!usage || !Number.isFinite(usage.usedTokens) || usage.usedTokens <= 0) {
    return null
  }

  const percent =
    usage.percent !== null && Number.isFinite(usage.percent)
      ? Math.max(0, Math.min(100, Math.round(usage.percent)))
      : null
  const isHigh = percent !== null && percent >= HIGH_USAGE_PERCENT
  const fraction =
    percent !== null ? (percent > 0 ? percent / 100 : 0.02) : null
  const dashOffset =
    fraction !== null ? RING_CIRCUMFERENCE * (1 - fraction) : RING_CIRCUMFERENCE
  const clickable = Boolean(onCompact)
  const summaryTooltip = formatContextTooltip(usage, locale, false)
  const tooltip = formatContextTooltip(usage, locale, clickable)
  const tokenText = formatContextTokens(usage.usedTokens)

  const content = (
    <>
      <svg
        width={RING_SIZE}
        height={RING_SIZE}
        viewBox="0 0 16 16"
        aria-hidden="true"
        className="flex-none"
      >
        <circle
          cx={8}
          cy={8}
          r={RING_RADIUS}
          fill="none"
          stroke="var(--vela-progress-track)"
          strokeWidth={1.75}
        />
        {percent !== null ? (
          <circle
            cx={8}
            cy={8}
            r={RING_RADIUS}
            fill="none"
            stroke={isHigh ? 'var(--vela-accent)' : 'var(--vela-teal)'}
            strokeWidth={1.75}
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={dashOffset}
            transform="rotate(-90 8 8)"
            className="transition-[stroke-dashoffset,stroke] duration-fast ease-standard motion-reduce:transition-none"
          />
        ) : (
          <circle
            cx={8}
            cy={8}
            r={RING_RADIUS}
            fill="none"
            stroke="var(--vela-border-strong)"
            strokeOpacity={0.55}
            strokeWidth={1.5}
            strokeDasharray="2.5 2.5"
          />
        )}
      </svg>
      <span>
        {tokenText}
        {percent !== null ? (
          <span
            className="hidden @[620px]:inline"
            data-context-percent-text="true"
          >
            {' '}
            · {percent}%
          </span>
        ) : null}
      </span>
    </>
  )

  const baseClass = cn(
    'inline-flex flex-none items-center gap-1.5 h-6 px-1.5 font-mono text-[11px] tabular-nums leading-none whitespace-nowrap select-none cursor-default transition-colors duration-micro',
    isHigh ? 'text-accent-ink' : 'text-subtle',
  )

  if (onCompact) {
    return (
      <button
        type="button"
        disabled={compactDisabled}
        className={cn(
          baseClass,
          'border-0 rounded-[var(--vela-radius-pill)] bg-transparent hover:not-disabled:bg-fill-quiet hover:not-disabled:text-ink active:not-disabled:bg-surface-active disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring',
        )}
        title={tooltip}
        aria-label={t('herdr.context.compactAria', { summary: summaryTooltip })}
        data-herdr-context-ring="true"
        data-context-compact="true"
        data-context-tone={isHigh ? 'high' : 'normal'}
        data-context-percent={percent ?? undefined}
        onClick={onCompact}
      >
        {content}
      </button>
    )
  }

  return (
    <span
      role="img"
      className={baseClass}
      title={tooltip}
      aria-label={tooltip}
      data-herdr-context-ring="true"
      data-context-tone={isHigh ? 'high' : 'normal'}
      data-context-percent={percent ?? undefined}
    >
      {content}
    </span>
  )
}
