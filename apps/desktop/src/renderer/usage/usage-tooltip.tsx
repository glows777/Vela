import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { styles } from './usage-styles.ts'

const EDGE_PAD = 4
const CURSOR_GAP_X = 14
const CURSOR_GAP_Y = 12
const FALLBACK_WIDTH = 216
const FALLBACK_HEIGHT = 136

export interface UsageTooltipPoint {
  readonly relX: number
  readonly relY: number
  readonly visible: boolean
  readonly preferAbove?: boolean
}

export function computeTooltipPoint(
  event: ReactPointerEvent<Element>,
  container: HTMLElement | null,
  preferAbove = false,
): UsageTooltipPoint | null {
  if (!container) return null
  const rect = container.getBoundingClientRect()
  return {
    relX: event.clientX - rect.left,
    relY: event.clientY - rect.top,
    visible: true,
    preferAbove,
  }
}

function clampTooltipCoords(
  point: UsageTooltipPoint,
  containerW: number,
  containerH: number,
  tipW: number,
  tipH: number,
): { x: number; y: number } {
  const maxX = Math.max(EDGE_PAD, containerW - tipW - EDGE_PAD)
  const rightX = point.relX + CURSOR_GAP_X
  const leftX = point.relX - tipW - CURSOR_GAP_X
  const rawX = rightX + tipW <= containerW - EDGE_PAD ? rightX : leftX
  const x = Math.min(maxX, Math.max(EDGE_PAD, rawX))

  const maxY = Math.max(EDGE_PAD, containerH - tipH - EDGE_PAD)
  const belowY = point.relY + CURSOR_GAP_Y
  const aboveY = point.relY - tipH - CURSOR_GAP_Y
  const preferAbove =
    Boolean(point.preferAbove) || belowY + tipH > containerH - EDGE_PAD
  const rawY = preferAbove ? aboveY : belowY
  const y = Math.min(maxY, Math.max(EDGE_PAD, rawY))
  return { x, y }
}

/**
 * Shared smooth pointer-following tooltip shell that measures its live size
 * and flips/clamps strictly inside `containerRef` so `paperCard` never clips it.
 */
export function UsageChartTooltip({
  containerRef,
  point,
  heading,
  value,
  children,
}: {
  containerRef: RefObject<HTMLDivElement | null>
  point: UsageTooltipPoint | null
  heading?: string
  value?: string
  children?: ReactNode
}) {
  const tipRef = useRef<HTMLDivElement>(null)
  const wasVisibleRef = useRef(false)
  const [coords, setCoords] = useState<{ x: number; y: number }>({
    x: EDGE_PAD,
    y: EDGE_PAD,
  })
  const [snap, setSnap] = useState(true)

  useLayoutEffect(() => {
    const isVisible = Boolean(point?.visible && heading)
    if (!isVisible || !point) {
      wasVisibleRef.current = false
      return
    }
    const container = containerRef.current
    if (!container) return
    const cw = container.clientWidth || container.getBoundingClientRect().width
    const ch =
      container.clientHeight || container.getBoundingClientRect().height
    const tip = tipRef.current
    const tw = tip?.offsetWidth || FALLBACK_WIDTH
    const th = tip?.offsetHeight || FALLBACK_HEIGHT
    const next = clampTooltipCoords(point, cw, ch, tw, th)
    const shouldSnap = !wasVisibleRef.current
    wasVisibleRef.current = true
    setSnap(shouldSnap)
    setCoords((cur) =>
      Math.round(cur.x) === Math.round(next.x) &&
      Math.round(cur.y) === Math.round(next.y)
        ? cur
        : next,
    )
  }, [containerRef, point, heading])

  return (
    <div
      ref={tipRef}
      className="vela-usage-tooltip"
      data-usage-tooltip="true"
      data-visible={point?.visible ? 'true' : 'false'}
      data-snap={snap ? 'true' : undefined}
      style={
        point
          ? {
              transform: `translate3d(${Math.round(coords.x)}px, ${Math.round(coords.y)}px, 0)`,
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
