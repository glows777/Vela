import { X } from 'lucide-react'
import {
  type PointerEvent as ReactPointerEvent,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { UsageEngine, UsageSummary } from '../../shared/usage.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import {
  CHART_STACK_ORDER,
  engineColorVar,
  engineDisplayLabel,
  formatCompactTokens,
  formatCostUsd,
  formatCount,
  formatPercent,
  TRACKED_ENGINES,
  type UsageChartBucket,
  type UsageChartMetric,
} from './usage-format.ts'
import { styles } from './usage-styles.ts'
import {
  computeTooltipPoint,
  UsageChartTooltip,
  type UsageTooltipPoint,
} from './usage-tooltip.tsx'

const SVG_W = 820
const SVG_H = 200
const PAD_L = 56
const PAD_R = 10
const PAD_T = 12
const PAD_B = 26
const PLOT_W = SVG_W - PAD_L - PAD_R
const PLOT_H = SVG_H - PAD_T - PAD_B

function metricValueOf(
  bucket: UsageChartBucket,
  metric: UsageChartMetric,
): number {
  if (metric === 'cost') return bucket.costUsd
  if (metric === 'turns') return bucket.turns
  return bucket.totalTokens
}

function sliceValueOf(
  bucket: UsageChartBucket,
  engine: UsageEngine,
  metric: UsageChartMetric,
): number {
  const slice = bucket.byEngine[engine]
  if (!slice) return 0
  if (metric === 'cost') return slice.costUsd
  if (metric === 'turns') return slice.turns
  return slice.tokens
}

function formatMetricValue(value: number, metric: UsageChartMetric): string {
  if (metric === 'cost') return formatCostUsd(value)
  if (metric === 'turns') return formatCount(value)
  return formatCompactTokens(value)
}

/**
 * Pure React SVG stacked bar chart with persistent keyed engine rects morphing
 * in place (`220ms var(--vela-ease-out)`), pointer-following tooltip, clickable
 * legend filtering, and canonical `<Collapsible>` Day Inspector.
 */
export function UsageDailyChart({
  series,
  metric,
  onMetricChange,
  highlightEngine,
  onToggleLockEngine,
  onHoverEngine,
  selectedDate,
  drillDate,
  drillSummary,
  onSelectDate,
  onClearDate,
}: {
  series: readonly UsageChartBucket[]
  metric: UsageChartMetric
  onMetricChange: (next: UsageChartMetric) => void
  highlightEngine: UsageEngine | null
  onToggleLockEngine: (engine: UsageEngine) => void
  onHoverEngine: (engine: UsageEngine | null) => void
  selectedDate: string | null
  drillDate: string | null
  drillSummary: UsageSummary | null
  onSelectDate: (date: string) => void
  onClearDate: () => void
}) {
  const { t } = useI18n()
  const stageRef = useRef<HTMLDivElement>(null)
  const [tooltip, setTooltip] = useState<{
    bucket: UsageChartBucket
    point: UsageTooltipPoint
  } | null>(null)

  const hasAux = useMemo(
    () => series.some((b) => (b.byEngine.aux?.tokens ?? 0) > 0),
    [series],
  )
  const legendEngines: readonly UsageEngine[] = hasAux
    ? CHART_STACK_ORDER
    : TRACKED_ENGINES

  const maxVal = useMemo(() => {
    const floor = metric === 'cost' ? 0.5 : 1
    let max = floor
    for (const b of series) {
      const val = metricValueOf(b, metric)
      if (val > max) max = val
    }
    return max
  }, [series, metric])

  const step = PLOT_W / Math.max(1, series.length)
  const barW = Math.max(8, Math.min(28, step * 0.62))
  const labelEvery = series.length > 20 ? 5 : series.length > 12 ? 2 : 1

  const updateTooltipPosition = (
    event: ReactPointerEvent<SVGRectElement>,
    bucket: UsageChartBucket,
  ) => {
    const point = computeTooltipPoint(event, stageRef.current, -16)
    if (point) setTooltip({ bucket, point })
  }

  return (
    <section className={styles.paperCard} data-usage-daily-chart="true">
      <div className={styles.cardHead}>
        <div className={styles.cardTitleBlock}>
          <h2 className={styles.cardTitle}>
            <TurningText text={t('nav.usage.dailyTrend')} delayMs={45} />
          </h2>
          <p className={styles.cardSubtitle}>{t('nav.usage.dailyTrendDesc')}</p>
        </div>
        <MacSegmented<UsageChartMetric>
          label={t('nav.usage.chartMetricAria')}
          value={metric}
          options={[
            { value: 'tokens', label: t('nav.usage.metricTokens') },
            { value: 'cost', label: t('nav.usage.metricCost') },
            { value: 'turns', label: t('nav.usage.metricTurns') },
          ]}
          onChange={onMetricChange}
        />
      </div>

      <div className={styles.cardBody}>
        <div className={styles.chartLegend}>
          {legendEngines.map((engine) => {
            const active = highlightEngine === engine
            const dim = Boolean(highlightEngine && highlightEngine !== engine)
            return (
              <button
                key={engine}
                type="button"
                className={styles.legendChip}
                data-active={active ? 'true' : undefined}
                data-dim={dim ? 'true' : undefined}
                data-legend-engine={engine}
                onClick={() => onToggleLockEngine(engine)}
                onPointerEnter={() => onHoverEngine(engine)}
                onPointerLeave={() => onHoverEngine(null)}
              >
                <span
                  className={styles.legendSwatch}
                  style={{ backgroundColor: `var(${engineColorVar(engine)})` }}
                />
                <span>{engineDisplayLabel(engine, t)}</span>
              </button>
            )
          })}
        </div>

        <div
          ref={stageRef}
          className={styles.chartStage}
          onPointerLeave={() =>
            setTooltip((cur) =>
              cur ? { ...cur, point: { ...cur.point, visible: false } } : null,
            )
          }
        >
          <svg
            className={styles.dailySvg}
            viewBox={`0 0 ${SVG_W} ${SVG_H}`}
            role="img"
            aria-label={t('nav.usage.dailyTrend')}
          >
            {[0, 1, 2, 3].map((idx) => {
              const y = PAD_T + PLOT_H * (1 - idx / 3)
              const tickVal = maxVal * (idx / 3)
              return (
                <g key={idx}>
                  <line
                    x1={PAD_L}
                    y1={y}
                    x2={SVG_W - PAD_R}
                    y2={y}
                    stroke="var(--vela-hairline)"
                    strokeWidth={1}
                    shapeRendering="crispEdges"
                  />
                  {idx > 0 ? (
                    <text
                      x={PAD_L - 8}
                      y={y + 3.5}
                      textAnchor="end"
                      fill="var(--vela-subtle)"
                      fontFamily="var(--vela-family-mono)"
                      fontSize={10}
                    >
                      {formatMetricValue(tickVal, metric)}
                    </text>
                  ) : null}
                </g>
              )
            })}

            {series.map((bucket, idx) => {
              const colX = PAD_L + idx * step
              const cx = colX + step / 2
              const bx = cx - barW / 2
              const isSelected = !bucket.isMonth && selectedDate === bucket.key
              const showLabel =
                idx % labelEvery === 0 || idx === series.length - 1

              const activeEngines = CHART_STACK_ORDER.filter(
                (eng) => sliceValueOf(bucket, eng, metric) > 0,
              )
              const topEngine = activeEngines[activeEngines.length - 1]

              let accH = 0
              const segments = CHART_STACK_ORDER.map((engine) => {
                const value = sliceValueOf(bucket, engine, metric)
                const segH =
                  value > 0 ? Math.max(2, (value / maxVal) * PLOT_H) : 0
                const y = PAD_T + PLOT_H - accH - segH
                if (segH > 0) accH += segH
                const height = Math.max(0, segH > 0 ? segH - 0.8 : 0)
                return {
                  engine,
                  y,
                  height,
                  rx: engine === topEngine ? 3 : 0.5,
                  dim: Boolean(highlightEngine && highlightEngine !== engine),
                }
              })

              return (
                <g key={bucket.key}>
                  {bucket.isMonth ? (
                    <rect
                      className="vela-usage-bar-hit"
                      data-usage-day-bar={bucket.key}
                      x={colX}
                      y={PAD_T}
                      width={step}
                      height={PLOT_H}
                      rx={4}
                      onPointerMove={(event) =>
                        updateTooltipPosition(event, bucket)
                      }
                    />
                  ) : (
                    // biome-ignore lint/a11y/useSemanticElements: SVG rect cannot be replaced by HTML <button> inside <svg>.
                    <rect
                      className="vela-usage-bar-hit"
                      data-usage-day-bar={bucket.key}
                      data-selected={isSelected ? 'true' : undefined}
                      x={colX}
                      y={PAD_T}
                      width={step}
                      height={PLOT_H}
                      rx={4}
                      role="button"
                      tabIndex={0}
                      aria-label={bucket.key}
                      aria-pressed={isSelected}
                      onPointerMove={(event) =>
                        updateTooltipPosition(event, bucket)
                      }
                      onClick={() => onSelectDate(bucket.key)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          onSelectDate(bucket.key)
                        }
                      }}
                    />
                  )}
                  {segments.map((seg) => (
                    <rect
                      key={`${bucket.key}:${seg.engine}`}
                      className="vela-iui-chart-bar vela-usage-bar-seg"
                      data-bar-engine={seg.engine}
                      data-dim={seg.dim ? 'true' : undefined}
                      x={bx}
                      y={seg.y}
                      width={barW}
                      height={seg.height}
                      rx={seg.rx}
                      fill={`var(${engineColorVar(seg.engine)})`}
                    />
                  ))}
                  {showLabel ? (
                    <text
                      x={cx}
                      y={SVG_H - 6}
                      textAnchor="middle"
                      fill="var(--vela-subtle)"
                      fontFamily="var(--vela-family-mono)"
                      fontSize={10}
                    >
                      {bucket.label}
                    </text>
                  ) : null}
                </g>
              )
            })}
          </svg>

          <UsageChartTooltip
            point={tooltip?.point ?? null}
            heading={tooltip?.bucket.key}
            value={
              tooltip
                ? formatMetricValue(
                    metricValueOf(tooltip.bucket, metric),
                    metric,
                  )
                : undefined
            }
          >
            {tooltip ? (
              <>
                {CHART_STACK_ORDER.some(
                  (eng) => (tooltip.bucket.byEngine[eng]?.tokens ?? 0) > 0,
                ) ? (
                  CHART_STACK_ORDER.map((eng) => {
                    const slice = tooltip.bucket.byEngine[eng]
                    if (!slice || slice.tokens <= 0) return null
                    return (
                      <div key={eng} className={styles.ttRow}>
                        <span className={styles.ttRowLeft}>
                          <span
                            className={styles.legendSwatch}
                            style={{
                              backgroundColor: `var(${engineColorVar(eng)})`,
                            }}
                          />
                          <span>{engineDisplayLabel(eng, t)}</span>
                        </span>
                        <span className={styles.ttRowVal}>
                          {formatMetricValue(
                            sliceValueOf(tooltip.bucket, eng, metric),
                            metric,
                          )}
                        </span>
                      </div>
                    )
                  })
                ) : (
                  <div className={styles.ttRow}>
                    <span>{t('nav.usage.noActivity')}</span>
                  </div>
                )}
                {!tooltip.bucket.isMonth ? (
                  <div className={styles.ttHint}>
                    {t('nav.usage.clickToInspect')}
                  </div>
                ) : null}
              </>
            ) : null}
          </UsageChartTooltip>
        </div>

        <Collapsible open={Boolean(selectedDate)} animateOnMount>
          {drillDate && drillSummary ? (
            <div className={styles.drillBanner} data-usage-day-inspector="true">
              <div className={styles.drillLeft}>
                <span className={styles.drillDate}>
                  {t('nav.usage.inspectingDay', { date: drillDate })}
                </span>
                <div className={styles.drillStats}>
                  <span>
                    <strong className="font-semibold text-ink">
                      {formatCompactTokens(drillSummary.totalTokens)}
                    </strong>{' '}
                    {t('nav.usage.metricTokens')}
                  </span>
                  <span>
                    <strong className="font-semibold text-ink">
                      {formatPercent(drillSummary.cacheHitRate)}
                    </strong>{' '}
                    {t('nav.usage.colCachePct')}
                  </span>
                  <span>
                    <strong className="font-semibold text-ink">
                      {formatCostUsd(drillSummary.costUsd)}
                    </strong>
                  </span>
                  <span>
                    {t('nav.usage.tooltipTurns', {
                      count: formatCount(drillSummary.turns),
                    })}
                  </span>
                </div>
              </div>
              <button
                type="button"
                className={cn(styles.quietBtn, 'vela-tactile')}
                data-usage-clear-day="true"
                onClick={onClearDate}
              >
                <X size={12} aria-hidden="true" />
                <span>{t('nav.usage.clearDay')}</span>
              </button>
            </div>
          ) : null}
        </Collapsible>
      </div>
    </section>
  )
}
