import { X } from 'lucide-react'
import type { UsageSummary } from '../../shared/usage.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import {
  formatCompactTokens,
  formatCostByStatus,
  formatCount,
  formatPercent,
} from './usage-format.ts'
import { styles } from './usage-styles.ts'

/** Shared collapsible Day Inspector strip used below the daily chart or standalone on empty periods. */
export function UsageDayInspector({
  open,
  drillDate,
  drillSummary,
  onClearDate,
  className,
}: {
  open: boolean
  drillDate: string | null
  drillSummary: UsageSummary | null
  onClearDate: () => void
  className?: string
}) {
  const { t } = useI18n()
  return (
    <Collapsible open={open} animateOnMount>
      {drillDate && drillSummary ? (
        <div
          className={cn(styles.drillBanner, className)}
          data-usage-day-inspector="true"
        >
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
                  {formatCostByStatus(
                    drillSummary.costUsd,
                    drillSummary.costStatus,
                    drillSummary.turns,
                    t,
                  )}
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
  )
}
