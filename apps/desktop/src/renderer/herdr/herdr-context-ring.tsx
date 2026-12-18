/**
 * Compact 14px circular SVG context usage indicator for the Herdr Composer toolbar.
 * Shows `113k` on narrow containers (`800x600`) and `113k · 56%` when wide, with a
 * full-precision tooltip and `--vela-accent` emphasis at >= 80% usage.
 */

import type { HerdrContextUsage } from '../../shared/herdr.ts'
import { cn } from '../ui/cn.ts'

const RING_SIZE = 14
const RING_RADIUS = 5.5
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS
const HIGH_USAGE_PERCENT = 80

/** Formats token counts concisely (`850`, `4.2k`, `113k`, `1.2M`). */
export function formatContextTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens >= 1_000_000) {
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

/** Builds a detailed tooltip string (`Context: 113,420 / 200,000 (56%)`). */
export function formatContextTooltip(usage: HerdrContextUsage): string {
  const used = Math.round(usage.usedTokens).toLocaleString('en-US')
  if (usage.maxTokens !== null && usage.percent !== null) {
    const max = Math.round(usage.maxTokens).toLocaleString('en-US')
    const pct = Math.max(0, Math.min(100, Math.round(usage.percent)))
    return `Context: ${used} / ${max} (${pct}%)`
  }
  return `Context: ${used} tokens`
}

export function HerdrContextRing({
  usage,
}: {
  usage?: HerdrContextUsage | null
}) {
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
  const tooltip = formatContextTooltip(usage)
  const tokenText = formatContextTokens(usage.usedTokens)

  return (
    <span
      role="img"
      className={cn(
        'inline-flex flex-none items-center gap-1.5 h-6 px-1.5 rounded-[var(--vela-radius-pill)] font-mono text-[11px] tabular-nums leading-none whitespace-nowrap select-none cursor-default hover:bg-fill-quiet transition-colors duration-micro',
        isHigh ? 'text-accent-ink' : 'text-subtle',
      )}
      title={tooltip}
      aria-label={tooltip}
      data-herdr-context-ring="true"
      data-context-tone={isHigh ? 'high' : 'normal'}
      data-context-percent={percent ?? undefined}
    >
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
    </span>
  )
}
