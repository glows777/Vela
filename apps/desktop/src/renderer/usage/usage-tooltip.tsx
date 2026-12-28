import type { ReactNode, PointerEvent as ReactPointerEvent } from 'react'
import { styles } from './usage-styles.ts'

export interface UsageTooltipPoint {
  readonly x: number
  readonly y: number
  readonly visible: boolean
}

export function computeTooltipPoint(
  event: ReactPointerEvent<Element>,
  container: HTMLElement | null,
  yOffset: number,
): UsageTooltipPoint | null {
  if (!container) return null
  const rect = container.getBoundingClientRect()
  const x = Math.min(
    Math.max(8, rect.width - 216),
    Math.max(8, event.clientX - rect.left + 14),
  )
  const y = Math.max(4, event.clientY - rect.top + yOffset)
  return { x, y, visible: true }
}

/** Shared smooth pointer-following tooltip shell for Usage chart & heatmap. */
export function UsageChartTooltip({
  point,
  heading,
  value,
  children,
}: {
  point: UsageTooltipPoint | null
  heading?: string
  value?: string
  children?: ReactNode
}) {
  return (
    <div
      className="vela-usage-tooltip"
      data-visible={point?.visible ? 'true' : 'false'}
      style={
        point
          ? {
              transform: `translate3d(${Math.round(point.x)}px, ${Math.round(point.y)}px, 0)`,
            }
          : undefined
      }
    >
      {point && heading ? (
        <>
          <div className={styles.ttHead}>
            <span className="font-mono">{heading}</span>
            <span className="tabular-nums">{value}</span>
          </div>
          {children}
        </>
      ) : null}
    </div>
  )
}
