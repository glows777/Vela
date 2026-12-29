import {
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { UsageActivityDay } from '../../shared/usage.ts'
import { useI18n } from '../i18n.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import {
  formatCompactTokens,
  formatCostUsd,
  formatCount,
} from './usage-format.ts'
import { styles } from './usage-styles.ts'
import {
  computeTooltipPoint,
  UsageChartTooltip,
  type UsageTooltipPoint,
} from './usage-tooltip.tsx'

const CELL_STEP = 15
const CELL_SIZE = 11.5
const TOP_PAD = 18

type HeatCell = UsageActivityDay & { month: number }

function parseIsoDayParts(iso: string): {
  year: number
  month: number
  dayOfWeek: number
} {
  const parts = iso.split('-').map(Number)
  const y = parts[0] || 2026
  const m = (parts[1] || 1) - 1
  const d = parts[2] || 1
  return {
    year: y,
    month: m,
    dayOfWeek: new Date(Date.UTC(y, m, d)).getUTCDay(),
  }
}

/**
 * Pure React SVG 52-week local calendar heatmap scrolled to today on mount,
 * with smooth pointer-following tooltip and click-to-inspect sync.
 */
export function UsageHeatmap({
  activityData,
  selectedDate,
  onSelectDate,
}: {
  activityData: readonly UsageActivityDay[]
  selectedDate: string | null
  onSelectDate: (date: string) => void
}) {
  const { locale, t } = useI18n()
  const wrapRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const scrolledInitRef = useRef(false)
  const [tooltip, setTooltip] = useState<{
    cell: HeatCell
    point: UsageTooltipPoint
  } | null>(null)

  const { weeks, monthMarkers, totalTokens, svgW, svgH } = useMemo(() => {
    if (activityData.length === 0) {
      return {
        weeks: [] as Array<Array<HeatCell | null>>,
        monthMarkers: [] as Array<{ x: number; label: string }>,
        totalTokens: 0,
        svgW: 120,
        svgH: TOP_PAD + 7 * CELL_STEP + 2,
      }
    }

    const firstInfo = parseIsoDayParts(activityData[0]!.date)
    const cells: Array<HeatCell | null> = []
    for (let i = 0; i < firstInfo.dayOfWeek; i++) cells.push(null)
    let sum = 0
    for (const day of activityData) {
      sum += day.totalTokens
      const info = parseIsoDayParts(day.date)
      cells.push({ ...day, month: info.month })
    }

    const grouped: Array<Array<HeatCell | null>> = []
    for (let i = 0; i < cells.length; i += 7) {
      grouped.push(cells.slice(i, i + 7))
    }

    const monthFmt = new Intl.DateTimeFormat(
      locale === 'zh-Hans' ? 'zh-CN' : 'en-US',
      { month: 'short' },
    )
    const markers: Array<{ x: number; label: string }> = []
    let lastMonth = -1
    let lastX = -40
    const firstWeek = grouped[0]?.find(Boolean)
    const secondWeek = grouped[1]?.find(Boolean)
    const skipLeadingStubMonth = Boolean(
      firstWeek && secondWeek && firstWeek.month !== secondWeek.month,
    )
    grouped.forEach((week, wi) => {
      const first = week.find(Boolean)
      if (!first) return
      if (wi === 0 && skipLeadingStubMonth) {
        lastMonth = first.month
        return
      }
      if (first.month !== lastMonth) {
        const x = wi * CELL_STEP
        if (x - lastX >= 34 && wi < grouped.length - 2) {
          markers.push({
            x,
            label: monthFmt.format(new Date(Date.UTC(2026, first.month, 15))),
          })
          lastX = x
        }
        lastMonth = first.month
      }
    })

    return {
      weeks: grouped,
      monthMarkers: markers,
      totalTokens: sum,
      svgW: Math.max(120, grouped.length * CELL_STEP + 4),
      svgH: TOP_PAD + 7 * CELL_STEP + 2,
    }
  }, [activityData, locale])

  useEffect(() => {
    if (scrolledInitRef.current || weeks.length === 0) return
    const el = scrollRef.current
    if (!el) return
    scrolledInitRef.current = true
    el.scrollLeft = el.scrollWidth
  }, [weeks.length])

  const handleCellPointerMove = (
    event: ReactPointerEvent<SVGRectElement>,
    cell: HeatCell,
  ) => {
    const point = computeTooltipPoint(event, wrapRef.current, true)
    if (point) setTooltip({ cell, point })
  }

  return (
    <section className={styles.paperCard} data-usage-heatmap="true">
      <div className={styles.cardHead}>
        <div className={styles.cardTitleBlock}>
          <h2 className={styles.cardTitle}>
            <TurningText text={t('nav.usage.heatmapTitle')} delayMs={65} />
          </h2>
          <p className={styles.cardSubtitle}>{t('nav.usage.heatmapDesc')}</p>
        </div>
      </div>

      <div className={styles.cardBody}>
        <div
          ref={wrapRef}
          className={styles.heatmapWrap}
          onPointerLeave={() =>
            setTooltip((cur) =>
              cur ? { ...cur, point: { ...cur.point, visible: false } } : null,
            )
          }
        >
          <div ref={scrollRef} className={styles.heatmapScroll}>
            <svg
              width={svgW}
              height={svgH}
              viewBox={`0 0 ${svgW} ${svgH}`}
              className="block"
              role="img"
              aria-label={t('nav.usage.heatmapTitle')}
            >
              {monthMarkers.map((m) => (
                <text
                  key={`${m.x}:${m.label}`}
                  x={m.x}
                  y={11}
                  fill="var(--vela-subtle)"
                  fontFamily="var(--vela-family-mono)"
                  fontSize={10}
                >
                  {m.label}
                </text>
              ))}
              {weeks.map((week, wi) =>
                week.map((cell, di) => {
                  if (!cell) return null
                  const level = Math.max(0, Math.min(4, Math.round(cell.level)))
                  const isSelected = selectedDate === cell.date
                  return (
                    // biome-ignore lint/a11y/useSemanticElements: SVG rect cannot be replaced by HTML <button> inside <svg>.
                    <rect
                      key={cell.date}
                      className="vela-usage-heat-cell"
                      data-heat-date={cell.date}
                      data-selected={isSelected ? 'true' : undefined}
                      x={wi * CELL_STEP + 1}
                      y={TOP_PAD + di * CELL_STEP + 1}
                      width={CELL_SIZE}
                      height={CELL_SIZE}
                      rx={2.5}
                      ry={2.5}
                      fill={`var(--vela-usage-heat-${level})`}
                      role="button"
                      tabIndex={0}
                      aria-label={cell.date}
                      aria-pressed={isSelected}
                      onPointerMove={(event) =>
                        handleCellPointerMove(event, cell)
                      }
                      onClick={() => onSelectDate(cell.date)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          onSelectDate(cell.date)
                        }
                      }}
                    />
                  )
                }),
              )}
            </svg>
          </div>

          <UsageChartTooltip
            containerRef={wrapRef}
            point={tooltip?.point ?? null}
            heading={tooltip?.cell.date}
            value={
              tooltip
                ? formatCompactTokens(tooltip.cell.totalTokens)
                : undefined
            }
          >
            {tooltip ? (
              <>
                <div className={styles.ttRow}>
                  <span>{t('nav.usage.kpiCost')}</span>
                  <span className={styles.ttRowVal}>
                    {formatCostUsd(tooltip.cell.costUsd)}
                  </span>
                </div>
                <div className={styles.ttRow}>
                  <span>{t('nav.usage.colTurns')}</span>
                  <span className={styles.ttRowVal}>
                    {formatCount(tooltip.cell.turns)}
                  </span>
                </div>
              </>
            ) : null}
          </UsageChartTooltip>
        </div>

        <div className={styles.heatmapFooter}>
          <span>
            {t('nav.usage.heatmapTotal', {
              tokens: formatCompactTokens(totalTokens),
            })}
          </span>
          <div className={styles.heatmapLegend}>
            <span>{t('nav.usage.less')}</span>
            {[0, 1, 2, 3, 4].map((lvl) => (
              <span
                key={lvl}
                className={styles.heatSwatch}
                style={{ backgroundColor: `var(--vela-usage-heat-${lvl})` }}
              />
            ))}
            <span>{t('nav.usage.more')}</span>
          </div>
        </div>
      </div>
    </section>
  )
}
