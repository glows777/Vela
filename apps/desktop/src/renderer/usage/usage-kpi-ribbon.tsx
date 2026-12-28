import { useReducedMotion } from 'motion/react'
import { useEffect, useRef, useState } from 'react'
import type { UsageSummary } from '../../shared/usage.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import {
  formatCompactTokens,
  formatCostByStatus,
  formatCount,
  formatPercent,
} from './usage-format.ts'
import { styles } from './usage-styles.ts'

const KPI_ROLL_MS = 220

type KpiValues = {
  totalTokens: number
  cacheHitRate: number
  costUsd: number
  turns: number
}

function useAnimatedKpiValues(target: KpiValues): KpiValues {
  const { totalTokens, cacheHitRate, costUsd, turns } = target
  const reduced = useReducedMotion() ?? false
  const [displayed, setDisplayed] = useState<KpiValues>(target)
  const currentRef = useRef<KpiValues>(target)
  const mountedRef = useRef(false)

  useEffect(() => {
    const goal: KpiValues = { totalTokens, cacheHitRate, costUsd, turns }
    if (
      !mountedRef.current ||
      reduced ||
      typeof requestAnimationFrame !== 'function'
    ) {
      mountedRef.current = true
      currentRef.current = goal
      setDisplayed(goal)
      return
    }
    const from = currentRef.current
    if (
      from.totalTokens === totalTokens &&
      from.cacheHitRate === cacheHitRate &&
      from.costUsd === costUsd &&
      from.turns === turns
    ) {
      return
    }
    let rafId = 0
    const start = performance.now()
    const step = (now: number) => {
      const p = Math.min(1, (now - start) / KPI_ROLL_MS)
      const k = 1 - (1 - p) ** 3
      const next: KpiValues = {
        totalTokens: from.totalTokens + (totalTokens - from.totalTokens) * k,
        cacheHitRate:
          from.cacheHitRate + (cacheHitRate - from.cacheHitRate) * k,
        costUsd: from.costUsd + (costUsd - from.costUsd) * k,
        turns: from.turns + (turns - from.turns) * k,
      }
      currentRef.current = next
      setDisplayed(next)
      if (p < 1) {
        rafId = requestAnimationFrame(step)
      }
    }
    rafId = requestAnimationFrame(step)
    return () => cancelAnimationFrame(rafId)
  }, [totalTokens, cacheHitRate, costUsd, turns, reduced])

  return displayed
}

/** 4-cell paper KPI ribbon with 220ms ease-out numeric interpolation. */
export function UsageKpiRibbon({
  summary,
  tokenDelta,
  includedModelCount,
  onOpenPlanPricing,
}: {
  summary: UsageSummary
  tokenDelta: number | null
  includedModelCount: number
  onOpenPlanPricing: () => void
}) {
  const { t } = useI18n()
  const anim = useAnimatedKpiValues({
    totalTokens: summary.totalTokens,
    cacheHitRate: summary.cacheHitRate,
    costUsd: summary.costUsd,
    turns: summary.turns,
  })

  const cacheGood = summary.turns > 0 && summary.cacheHitRate >= 0.84
  const cacheLow = summary.turns > 0 && summary.cacheHitRate < 0.7
  const cacheBadge =
    summary.turns === 0
      ? null
      : cacheGood
        ? { cls: styles.kpiPillGood, label: t('nav.usage.cacheGood') }
        : cacheLow
          ? { cls: styles.kpiPillWarn, label: t('nav.usage.cacheLow') }
          : { cls: styles.kpiPillNeutral, label: t('nav.usage.cacheMid') }

  const costParts: string[] = []
  if (includedModelCount > 0) {
    costParts.push(t('nav.usage.inPlan', { count: includedModelCount }))
  }
  if (summary.unpricedModelCount > 0) {
    costParts.push(
      t('nav.usage.unpriced', { count: summary.unpricedModelCount }),
    )
  }
  if (costParts.length === 0) {
    costParts.push(t('nav.usage.apiEst'))
  }

  return (
    <section
      className={cn(styles.paperCard, 'vela-usage-kpi-grid')}
      data-usage-kpi-ribbon="true"
    >
      <div className={styles.kpiCell}>
        <div className={styles.kpiLabel}>
          <span>{t('nav.usage.kpiTokens')}</span>
          {tokenDelta !== null ? (
            <span
              className={
                tokenDelta >= 0 ? styles.kpiPillGood : styles.kpiPillNeutral
              }
              data-kpi-delta="true"
            >
              {tokenDelta >= 0 ? '+' : ''}
              {Math.round(tokenDelta * 100)}%
            </span>
          ) : null}
        </div>
        <div className={styles.kpiValue} data-kpi-value="tokens">
          {formatCompactTokens(anim.totalTokens)}
        </div>
        <div className={styles.kpiFoot}>
          {t('nav.usage.kpiTokensFoot', {
            input: formatCompactTokens(summary.inputTokens),
            output: formatCompactTokens(summary.outputTokens),
          })}
        </div>
      </div>

      <div className={styles.kpiCell}>
        <div className={styles.kpiLabel}>
          <span>{t('nav.usage.kpiCache')}</span>
          {cacheBadge ? (
            <span className={cacheBadge.cls} data-kpi-cache-badge="true">
              {cacheBadge.label}
            </span>
          ) : null}
        </div>
        <div className={styles.kpiValue} data-kpi-value="cache">
          {formatPercent(anim.cacheHitRate)}
        </div>
        <div className={styles.kpiFoot}>
          {t('nav.usage.kpiCacheFoot', {
            read: formatCompactTokens(summary.cacheReadTokens),
          })}
        </div>
      </div>

      <div className={styles.kpiCell}>
        <div className={styles.kpiLabel}>
          <span>{t('nav.usage.kpiCost')}</span>
        </div>
        <div
          className={styles.kpiValue}
          data-kpi-value="cost"
          data-cost-status={summary.costStatus}
          title={
            summary.turns > 0 && summary.costStatus === 'included'
              ? t('nav.usage.includedTip')
              : summary.turns > 0 && summary.costStatus === 'unknown'
                ? t('nav.usage.unknownTip')
                : undefined
          }
        >
          {formatCostByStatus(
            anim.costUsd,
            summary.costStatus,
            summary.turns,
            t,
          )}
        </div>
        <div className={styles.kpiFoot}>
          <span>{costParts.join(' · ')}</span>
          <button
            type="button"
            className={styles.kpiLink}
            data-usage-plan-opener="true"
            onClick={onOpenPlanPricing}
          >
            {t('nav.usage.planPricing')}
          </button>
        </div>
      </div>

      <div className={styles.kpiCell}>
        <div className={styles.kpiLabel}>
          <span>{t('nav.usage.kpiTurns')}</span>
        </div>
        <div className={styles.kpiValue} data-kpi-value="turns">
          {formatCount(anim.turns)}
        </div>
        <div className={styles.kpiFoot}>
          {t('nav.usage.kpiTurnsFoot', {
            write: formatCompactTokens(summary.cacheWriteTokens),
          })}
        </div>
      </div>
    </section>
  )
}
