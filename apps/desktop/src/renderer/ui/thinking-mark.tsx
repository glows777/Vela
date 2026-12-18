import type { CSSProperties } from 'react'
import { cn } from './cn.ts'

export type ThinkingMarkTone = 'live' | 'teal' | 'subtle'

const toneClass: Readonly<Record<ThinkingMarkTone, string>> = {
  live: 'text-live-dot',
  teal: 'text-teal',
  subtle: 'text-subtle',
}

/**
 * 3x3 halftone ink-matrix thinking indicator echoing Vela's print halftone language.
 * Pure GPU-composited opacity/scale diagonal wave while `active`, calm settled grid
 * once complete, and static under `prefers-reduced-motion`.
 */
export function ThinkingMark({
  active = true,
  size = 14,
  tone = active ? 'live' : 'subtle',
  className,
}: {
  active?: boolean
  size?: number
  tone?: ThinkingMarkTone
  className?: string
}) {
  const style = { '--vela-thinking-size': `${size}px` } as CSSProperties
  return (
    <span
      className={cn('vela-thinking-mark', toneClass[tone], className)}
      style={style}
      data-thinking-mark={active ? 'active' : 'settled'}
      aria-hidden="true"
    >
      <i />
      <i />
      <i />
      <i />
      <i />
      <i />
      <i />
      <i />
      <i />
    </span>
  )
}
