import { Check, RefreshCw } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { useMemo } from 'react'
import type { UsagePeriod } from '../../shared/usage.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { velaMotion } from '../ui/motion.ts'
import { Select, type SelectOption } from '../ui/select.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import { UsageBreakdowns } from './usage-breakdowns.tsx'
import { UsageDailyChart } from './usage-daily-chart.tsx'
import { UsageDayInspector } from './usage-day-inspector.tsx'
import { engineDisplayLabel, formatMachineLabel } from './usage-format.ts'
import { UsageHeatmap } from './usage-heatmap.tsx'
import { UsageHostsStatus } from './usage-hosts-popover.tsx'
import { UsageKpiRibbon } from './usage-kpi-ribbon.tsx'
import { UsageModelTable } from './usage-model-table.tsx'
import { UsagePlanPopover } from './usage-plan-popover.tsx'
import { UsageQuotasStrip } from './usage-quotas-strip.tsx'
import { styles } from './usage-styles.ts'
import { ALL_USAGE_FILTER, useUsagePageState } from './use-usage-page-state.ts'

/** Direction A · Ledger Usage dashboard across all local & remote engines. */
export function UsagePage() {
  const { locale, t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const state = useUsagePageState(locale)

  const engineOptions = useMemo<SelectOption<string>[]>(() => {
    const raw = state.periodStats?.filters.engines ?? []
    return [
      { value: ALL_USAGE_FILTER, label: t('nav.usage.allEngines') },
      ...raw.map((eng) => ({
        value: eng,
        label: engineDisplayLabel(eng, t),
      })),
    ]
  }, [state.periodStats?.filters.engines, t])

  const machineOptions = useMemo<SelectOption<string>[]>(() => {
    const raw = state.periodStats?.filters.hosts ?? []
    return [
      { value: ALL_USAGE_FILTER, label: t('nav.usage.allMachines') },
      ...raw.map((host) => ({
        value: host,
        label: formatMachineLabel(host, t),
      })),
    ]
  }, [state.periodStats?.filters.hosts, t])

  const modelOptions = useMemo<SelectOption<string>[]>(() => {
    const raw = state.periodStats?.filters.models ?? []
    return [
      { value: ALL_USAGE_FILTER, label: t('nav.usage.allModels') },
      ...raw.map((model) => ({ value: model, label: model })),
    ]
  }, [state.periodStats?.filters.models, t])

  return (
    <div className={styles.canvas} data-usage-page="true">
      <div className={styles.column}>
        <header className={styles.header}>
          <div className={styles.headerTop}>
            <div className={styles.titleGroup}>
              <h1 className={styles.title}>
                <TurningText text={t('nav.usage.title')} delayMs={15} />
              </h1>
              <UsageHostsStatus
                lastSyncMs={state.periodStats?.syncMeta.lastSyncMs ?? null}
                nowMs={state.nowMs}
                scanning={Boolean(state.periodStats?.syncMeta.scanning)}
                remoteHosts={state.remoteHosts}
                totalHosts={state.totalHosts}
                onRetrySync={() => void state.handleRefresh()}
              />
            </div>

            <div className={styles.cluster}>
              <UsagePlanPopover
                open={state.planOpen}
                onOpenChange={state.setPlanOpen}
                includedEngines={state.includedEngines}
                preferencesStatus={state.preferencesStatus}
                preferencesError={state.preferencesError}
                saving={state.savingPlan}
                onToggleEngine={(eng, inc) =>
                  void state.handleTogglePlanEngine(eng, inc)
                }
                onRetryPreferences={state.retryPreferences}
              />
              <button
                type="button"
                className={cn(styles.quietBtn, 'vela-tactile')}
                disabled={state.refreshState === 'spinning'}
                data-usage-refresh="true"
                onClick={() => void state.handleRefresh()}
              >
                <span
                  className="vela-usage-refresh-slot"
                  data-state={state.refreshState}
                  aria-hidden="true"
                >
                  <span className="vela-usage-refresh-icon">
                    <RefreshCw size={12} />
                  </span>
                  <span className="vela-usage-refresh-done">
                    <Check size={12} />
                  </span>
                </span>
                <span>
                  {state.refreshState === 'done'
                    ? t('nav.usage.synced')
                    : t('common.action.refresh')}
                </span>
              </button>
            </div>
          </div>

          <div className={styles.controlsRow}>
            <MacSegmented<UsagePeriod>
              label={t('nav.usage.periodAria')}
              value={state.period}
              options={[
                { value: 'day', label: t('nav.usage.periodDay') },
                { value: 'week', label: t('nav.usage.periodWeek') },
                { value: 'month', label: t('nav.usage.periodMonth') },
                { value: 'year', label: t('nav.usage.periodYear') },
                { value: 'all', label: t('nav.usage.periodAll') },
              ]}
              onChange={state.setPeriod}
            />

            <div className={styles.cluster}>
              <Select
                label={t('nav.usage.filterEngineAria')}
                value={state.engineFilter}
                options={engineOptions}
                className={styles.filterSelect}
                onChange={state.setEngineFilter}
              />
              <Select
                label={t('nav.usage.filterMachineAria')}
                value={state.hostFilter}
                options={machineOptions}
                className={styles.filterSelect}
                onChange={state.setHostFilter}
              />
              <Select
                label={t('nav.usage.filterModelAria')}
                value={state.modelFilter}
                options={modelOptions}
                className={styles.filterSelect}
                onChange={state.setModelFilter}
              />
            </div>
          </div>
        </header>

        {state.error ? (
          <div className={styles.errorBanner} role="alert">
            <span>{state.error}</span>
            <Button type="button" size="sm" onClick={state.retryLoad}>
              {t('common.action.retry')}
            </Button>
          </div>
        ) : null}

        <UsageQuotasStrip
          cards={state.quotas?.cards ?? []}
          nowMs={state.nowMs}
          error={state.quotasError}
          onRetry={state.retryQuotas}
        />

        {state.isColdLoading ? (
          <div
            className={cn(styles.paperCard, styles.stateCard)}
            role="status"
            aria-busy="true"
            data-usage-loading="true"
          >
            <StatusMark state="loading" size={18} />
            <p className={styles.stateDesc}>{t('nav.usage.loading')}</p>
          </div>
        ) : state.isEmpty && !state.selectedDate ? (
          <motion.div
            key="usage-empty"
            className="flex flex-col gap-[18px] min-w-0"
            initial={reduced ? false : { opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={
              reduced
                ? velaMotion.instant
                : { duration: 0.16, ease: [...velaMotion.ease.out] }
            }
          >
            <div
              className={cn(styles.paperCard, styles.stateCard)}
              data-usage-empty="true"
            >
              <h2 className={styles.stateTitle}>
                {state.hasAnnualHistory
                  ? t('nav.usage.emptyPeriodTitle')
                  : t('nav.usage.emptyTitle')}
              </h2>
              <p className={styles.stateDesc}>
                {state.hasActiveFilters
                  ? t('nav.usage.emptyFiltered')
                  : state.hasAnnualHistory
                    ? t('nav.usage.emptyPeriodDesc')
                    : t('nav.usage.emptyUnfiltered')}
              </p>
              {state.hasActiveFilters ? (
                <Button type="button" size="sm" onClick={state.resetFilters}>
                  {t('nav.usage.resetFilters')}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void state.handleRefresh()}
                >
                  {t('common.action.refresh')}
                </Button>
              )}
            </div>
            {state.hasAnnualHistory && state.periodStats ? (
              <UsageHeatmap
                activityData={state.periodStats.activityData}
                selectedDate={state.selectedDate}
                onSelectDate={state.handleSelectDate}
              />
            ) : null}
          </motion.div>
        ) : state.activeStats && state.periodStats ? (
          <div className="flex flex-col gap-[18px] min-w-0">
            {state.isEmpty && state.selectedDate ? (
              <UsageDayInspector
                open
                drillDate={state.drillDate}
                drillSummary={state.drillSummary}
                onClearDate={state.clearDate}
                className="mt-0"
              />
            ) : null}

            <UsageKpiRibbon
              summary={state.activeStats.summary}
              tokenDelta={state.tokenDelta}
              includedModelCount={state.includedModelCount}
              onOpenPlanPricing={() => state.setPlanOpen((cur) => !cur)}
            />

            {!state.isEmpty ? (
              <UsageDailyChart
                series={state.chartSeries}
                metric={state.metric}
                onMetricChange={state.setMetric}
                highlightEngine={state.highlightEngine}
                onToggleLockEngine={state.toggleLockEngine}
                onHoverEngine={state.setHoveredEngine}
                selectedDate={state.selectedDate}
                drillDate={state.drillDate}
                drillSummary={state.drillSummary}
                onSelectDate={state.handleSelectDate}
                onClearDate={state.clearDate}
              />
            ) : null}

            <UsageHeatmap
              activityData={state.periodStats.activityData}
              selectedDate={state.selectedDate}
              onSelectDate={state.handleSelectDate}
            />

            <UsageBreakdowns
              byEngine={state.activeStats.byEngine}
              byProject={state.activeStats.byProject}
              byMachine={state.activeStats.byMachine}
              onHoverEngine={state.setHoveredEngine}
            />

            <UsageModelTable rows={state.activeStats.byModel} />
          </div>
        ) : null}
      </div>
    </div>
  )
}
