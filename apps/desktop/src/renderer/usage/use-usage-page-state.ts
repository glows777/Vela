import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SupportedLocale } from '../../shared/i18n/index.ts'
import type {
  UsageEngine,
  UsagePeriod,
  UsageQuotasResponse,
  UsageStatsResponse,
  UsageTrackedEngine,
} from '../../shared/usage.ts'
import { errorMessage } from '../errors.ts'
import { hasUnmanagedOpenDialog, overlayStack } from '../ui/overlay-stack.ts'
import { vela } from '../vela.ts'
import {
  buildChartSeries,
  computePreviousPeriodDelta,
  USAGE_PERIODS,
  type UsageChartMetric,
} from './usage-format.ts'
import {
  publishUsageTodayTokens,
  refreshUsageTodayTokens,
} from './usage-today-store.ts'

export const ALL_USAGE_FILTER = '__all__'

const isMac =
  typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac')

type RefreshSlotState = 'idle' | 'spinning' | 'done'

/**
 * State, async RPC orchestration, day-drill loading, plan-pricing persistence,
 * and scoped `⌘⇧1–5` / `Esc` shortcuts for `UsagePage`.
 */
export function useUsagePageState(locale: SupportedLocale) {
  const [period, setPeriod] = useState<UsagePeriod>('month')
  const [engineFilter, setEngineFilter] = useState<string>(ALL_USAGE_FILTER)
  const [hostFilter, setHostFilter] = useState<string>(ALL_USAGE_FILTER)
  const [modelFilter, setModelFilter] = useState<string>(ALL_USAGE_FILTER)
  const [metric, setMetric] = useState<UsageChartMetric>('tokens')

  const [selectedDate, setSelectedDate] = useState<string | null>(null)
  const [lastDrillDate, setLastDrillDate] = useState<string | null>(null)
  const [lockedEngine, setLockedEngine] = useState<UsageEngine | null>(null)
  const [hoveredEngine, setHoveredEngine] = useState<UsageEngine | null>(null)

  const [periodStats, setPeriodStats] = useState<UsageStatsResponse | null>(
    null,
  )
  const [dayStats, setDayStats] = useState<UsageStatsResponse | null>(null)
  const [quotas, setQuotas] = useState<UsageQuotasResponse | null>(null)
  const [includedEngines, setIncludedEngines] = useState<
    Record<string, boolean>
  >({})

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [planOpen, setPlanOpen] = useState(false)
  const [savingPlan, setSavingPlan] = useState(false)
  const [refreshState, setRefreshState] = useState<RefreshSlotState>('idle')
  const [nowMs, setNowMs] = useState(() => Date.now())

  const statsReqRef = useRef(0)
  const dayReqRef = useRef(0)
  const refreshDoneTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const buildQuery = useCallback(
    (override?: { period?: UsagePeriod; date?: string }) => ({
      period: override?.period ?? period,
      ...(override?.date ? { date: override.date } : {}),
      ...(engineFilter !== ALL_USAGE_FILTER
        ? { engine: engineFilter as UsageEngine }
        : {}),
      ...(hostFilter !== ALL_USAGE_FILTER ? { host: hostFilter } : {}),
      ...(modelFilter !== ALL_USAGE_FILTER ? { model: modelFilter } : {}),
    }),
    [period, engineFilter, hostFilter, modelFilter],
  )

  const fetchPeriodStats = useCallback(async () => {
    const bridge = vela?.usage
    if (!bridge) {
      setLoading(false)
      return
    }
    const reqId = ++statsReqRef.current
    setError('')
    try {
      const next = await bridge.getStats(buildQuery())
      if (reqId !== statsReqRef.current) return
      setPeriodStats(next)
      setNowMs(Date.now())
      if (
        period === 'day' &&
        engineFilter === ALL_USAGE_FILTER &&
        hostFilter === ALL_USAGE_FILTER &&
        modelFilter === ALL_USAGE_FILTER
      ) {
        publishUsageTodayTokens(next.summary.totalTokens)
      }
    } catch (cause) {
      if (reqId !== statsReqRef.current) return
      setError(errorMessage(cause))
    } finally {
      if (reqId === statsReqRef.current) setLoading(false)
    }
  }, [buildQuery, period, engineFilter, hostFilter, modelFilter])

  const fetchDayStats = useCallback(
    async (date: string) => {
      const bridge = vela?.usage
      if (!bridge) return
      const reqId = ++dayReqRef.current
      try {
        const next = await bridge.getStats(buildQuery({ period: 'day', date }))
        if (reqId !== dayReqRef.current) return
        setDayStats(next)
      } catch (cause) {
        if (reqId !== dayReqRef.current) return
        setError(errorMessage(cause))
      }
    },
    [buildQuery],
  )

  useEffect(() => {
    void fetchPeriodStats()
  }, [fetchPeriodStats])

  useEffect(() => {
    if (!selectedDate) return
    setLastDrillDate(selectedDate)
    void fetchDayStats(selectedDate)
  }, [selectedDate, fetchDayStats])

  useEffect(() => {
    const bridge = vela?.usage
    if (!bridge) return
    let active = true
    void bridge
      .getPreferences()
      .then((prefs) => {
        if (active) setIncludedEngines(prefs.includedEngines)
      })
      .catch(() => {})
    void bridge
      .getQuotas()
      .then((next) => {
        if (active) {
          setQuotas(next)
          setNowMs(Date.now())
        }
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    return () => {
      if (refreshDoneTimerRef.current !== null) {
        clearTimeout(refreshDoneTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.key === 'Process'
      ) {
        return
      }
      if (overlayStack.isBlocked() || hasUnmanagedOpenDialog()) return
      const target = event.target
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return
      }
      if (event.key === 'Escape' && selectedDate && !planOpen) {
        event.preventDefault()
        setSelectedDate(null)
        return
      }
      const modMatch = isMac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey
      if (!modMatch || !event.shiftKey || event.altKey) return

      let digitIndex = -1
      if (/^Digit[1-5]$/.test(event.code)) {
        digitIndex = Number(event.code.slice(5)) - 1
      } else if (event.key >= '1' && event.key <= '5') {
        digitIndex = Number(event.key) - 1
      }
      const nextPeriod = USAGE_PERIODS[digitIndex]
      if (!nextPeriod) return
      event.preventDefault()
      setPeriod(nextPeriod)
      setSelectedDate(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selectedDate, planOpen])

  const handleRefresh = useCallback(async () => {
    const bridge = vela?.usage
    if (!bridge || refreshState === 'spinning') return
    if (refreshDoneTimerRef.current !== null) {
      clearTimeout(refreshDoneTimerRef.current)
      refreshDoneTimerRef.current = null
    }
    setRefreshState('spinning')
    setError('')
    try {
      const [, nextQuotas] = await Promise.all([
        bridge.refresh({ includeRemote: true, forceRemote: true }),
        bridge.getQuotas({ force: true }).catch(() => null),
      ])
      if (nextQuotas) setQuotas(nextQuotas)
      await fetchPeriodStats()
      if (selectedDate) await fetchDayStats(selectedDate)
      void refreshUsageTodayTokens()
      setNowMs(Date.now())
      setRefreshState('done')
      refreshDoneTimerRef.current = setTimeout(() => {
        refreshDoneTimerRef.current = null
        setRefreshState('idle')
      }, 1400)
    } catch (cause) {
      setError(errorMessage(cause))
      setRefreshState('idle')
    }
  }, [refreshState, fetchPeriodStats, fetchDayStats, selectedDate])

  const handleTogglePlanEngine = useCallback(
    async (engine: UsageTrackedEngine, included: boolean) => {
      const bridge = vela?.usage
      if (!bridge) return
      const nextMap = { ...includedEngines, [engine]: included }
      setIncludedEngines(nextMap)
      setSavingPlan(true)
      setError('')
      try {
        const saved = await bridge.setIncludedEngines(nextMap)
        setIncludedEngines(saved.includedEngines)
        await fetchPeriodStats()
        if (selectedDate) await fetchDayStats(selectedDate)
      } catch (cause) {
        setIncludedEngines(includedEngines)
        setError(errorMessage(cause))
      } finally {
        setSavingPlan(false)
      }
    },
    [includedEngines, fetchPeriodStats, fetchDayStats, selectedDate],
  )

  const handleSelectDate = useCallback((date: string) => {
    setSelectedDate((cur) => (cur === date ? null : date))
  }, [])

  const resetFilters = useCallback(() => {
    setEngineFilter(ALL_USAGE_FILTER)
    setHostFilter(ALL_USAGE_FILTER)
    setModelFilter(ALL_USAGE_FILTER)
    setSelectedDate(null)
  }, [])

  const retryLoad = useCallback(() => {
    setLoading(true)
    void fetchPeriodStats()
  }, [fetchPeriodStats])

  const activeStats =
    selectedDate && dayStats && dayStats.selectedDate === selectedDate
      ? dayStats
      : periodStats

  const chartSeries = useMemo(
    () =>
      periodStats
        ? buildChartSeries(periodStats.byDate, periodStats.period, locale)
        : [],
    [periodStats, locale],
  )

  const tokenDelta = useMemo(() => {
    if (!periodStats || selectedDate) return null
    return computePreviousPeriodDelta(
      periodStats.period,
      periodStats.startDate,
      periodStats.summary.totalTokens,
      periodStats.activityData,
    )
  }, [periodStats, selectedDate])

  const includedModelCount = useMemo(
    () =>
      activeStats
        ? activeStats.byModel.filter((row) => row.costStatus === 'included')
            .length
        : 0,
    [activeStats],
  )

  const drillSummary = useMemo(() => {
    const targetDate = selectedDate ?? lastDrillDate
    if (!targetDate) return null
    if (dayStats && dayStats.selectedDate === targetDate) {
      return dayStats.summary
    }
    const bucket = periodStats?.byDate.find((b) => b.date === targetDate)
    if (!bucket) return null
    return {
      ...bucket,
      unpricedModelCount: 0,
      activeDays: bucket.turns > 0 ? 1 : 0,
      engineCount: Object.keys(bucket.byEngine).length,
      hostCount: 0,
    }
  }, [selectedDate, lastDrillDate, dayStats, periodStats])

  const offlineHosts = useMemo(
    () =>
      (periodStats?.syncMeta.remoteHosts ?? []).filter(
        (h) => h.status !== 'ok',
      ),
    [periodStats?.syncMeta.remoteHosts],
  )

  return {
    period,
    setPeriod: (next: UsagePeriod) => {
      setPeriod(next)
      setSelectedDate(null)
    },
    engineFilter,
    setEngineFilter: (next: string) => {
      setEngineFilter(next)
      setModelFilter(ALL_USAGE_FILTER)
    },
    hostFilter,
    setHostFilter,
    modelFilter,
    setModelFilter,
    metric,
    setMetric,
    selectedDate,
    drillDate: selectedDate ?? lastDrillDate,
    drillSummary,
    handleSelectDate,
    clearDate: () => setSelectedDate(null),
    highlightEngine: hoveredEngine ?? lockedEngine,
    toggleLockEngine: (eng: UsageEngine) => {
      setLockedEngine((cur) => {
        if (cur === eng) {
          setHoveredEngine(null)
          return null
        }
        return eng
      })
    },
    setHoveredEngine,
    periodStats,
    activeStats,
    chartSeries,
    tokenDelta,
    includedModelCount,
    quotas,
    includedEngines,
    planOpen,
    setPlanOpen,
    savingPlan,
    handleTogglePlanEngine,
    refreshState,
    handleRefresh,
    retryLoad,
    resetFilters,
    hasActiveFilters:
      engineFilter !== ALL_USAGE_FILTER ||
      hostFilter !== ALL_USAGE_FILTER ||
      modelFilter !== ALL_USAGE_FILTER ||
      selectedDate !== null,
    offlineHosts,
    totalHosts: Math.max(
      1,
      1 + (periodStats?.syncMeta.remoteHosts.length ?? 0),
    ),
    isColdLoading: loading && !periodStats,
    isEmpty: Boolean(
      periodStats &&
        !(loading && !periodStats) &&
        periodStats.summary.turns === 0,
    ),
    error,
    nowMs,
  }
}
