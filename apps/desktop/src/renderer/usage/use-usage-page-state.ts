import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SupportedLocale } from '../../shared/i18n/index.ts'
import type {
  UsageEngine,
  UsagePeriod,
  UsageStatsResponse,
} from '../../shared/usage.ts'
import { errorMessage } from '../errors.ts'
import { vela } from '../vela.ts'
import {
  ALL_USAGE_FILTER,
  buildChartSeries,
  buildUsageQuery,
  resolveDrillSummary,
  type UsageChartMetric,
  type UsageQuerySnapshot,
  usageFilterSig,
} from './usage-chart-model.ts'
import { computePreviousPeriodDelta } from './usage-format.ts'
import {
  publishUsageTodayTokens,
  refreshUsageTodayTokens,
} from './usage-today-store.ts'
import { useUsagePlanPricing } from './use-usage-plan-pricing.ts'
import { useUsageQuotas } from './use-usage-quotas.ts'
import { useUsageShortcuts } from './use-usage-shortcuts.ts'

export { ALL_USAGE_FILTER }

type RefreshSlotState = 'idle' | 'spinning' | 'done'

/**
 * State, race-safe async RPC orchestration, day-drill loading, serialized plan-pricing
 * persistence, and scoped shortcuts for `UsagePage`.
 */
export function useUsagePageState(locale: SupportedLocale) {
  const [period, setPeriodRaw] = useState<UsagePeriod>('month')
  const [filters, setFilters] = useState({
    engine: ALL_USAGE_FILTER,
    host: ALL_USAGE_FILTER,
    model: ALL_USAGE_FILTER,
  })
  const engineFilter = filters.engine
  const hostFilter = filters.host
  const modelFilter = filters.model
  const [metric, setMetric] = useState<UsageChartMetric>('tokens')
  const [selectedDate, setSelectedDateRaw] = useState<string | null>(null)
  const [lastDrillDate, setLastDrillDate] = useState<string | null>(null)
  const [lockedEngine, setLockedEngine] = useState<UsageEngine | null>(null)
  const [hoveredEngine, setHoveredEngine] = useState<UsageEngine | null>(null)
  const [periodStats, setPeriodStats] = useState<UsageStatsResponse | null>(
    null,
  )
  const [dayStatsState, setDayStatsState] = useState<{
    filterSig: string
    response: UsageStatsResponse
  } | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [planOpen, setPlanOpen] = useState(false)
  const [refreshState, setRefreshState] = useState<RefreshSlotState>('idle')
  const [nowMs, setNowMs] = useState(() => Date.now())

  const mountedRef = useRef(true)
  const statsReqRef = useRef(0)
  const dayReqRef = useRef(0)
  const refreshInFlightRef = useRef(false)
  const refreshDoneTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const selectedDateRef = useRef<string | null>(selectedDate)
  selectedDateRef.current = selectedDate

  const latestQueryRef = useRef<UsageQuerySnapshot>({
    period,
    engineFilter,
    hostFilter,
    modelFilter,
    selectedDate,
  })
  latestQueryRef.current = {
    period,
    engineFilter,
    hostFilter,
    modelFilter,
    selectedDate,
  }

  const fetchPeriodStats = useCallback(async (): Promise<boolean> => {
    const bridge = vela?.usage
    if (!bridge) {
      setLoading(false)
      return true
    }
    const snap = latestQueryRef.current
    const reqId = ++statsReqRef.current
    setError('')
    try {
      const next = await bridge.getStats(buildUsageQuery(snap))
      if (!mountedRef.current || reqId !== statsReqRef.current) return false
      setPeriodStats(next)
      setNowMs(Date.now())
      if (
        snap.engineFilter === ALL_USAGE_FILTER &&
        snap.hostFilter === ALL_USAGE_FILTER &&
        snap.modelFilter === ALL_USAGE_FILTER
      ) {
        if (snap.period === 'day') {
          publishUsageTodayTokens(next.summary.totalTokens)
        } else if (next.activityData.length > 0) {
          publishUsageTodayTokens(
            next.activityData[next.activityData.length - 1]!.totalTokens,
          )
        }
      }
      return true
    } catch (cause) {
      if (!mountedRef.current || reqId !== statsReqRef.current) return false
      setError(errorMessage(cause))
      return false
    } finally {
      if (mountedRef.current && reqId === statsReqRef.current) setLoading(false)
    }
  }, [])

  const fetchDayStats = useCallback(async (date: string): Promise<boolean> => {
    const bridge = vela?.usage
    if (!bridge) return true
    const snap = latestQueryRef.current
    const filterSig = usageFilterSig(snap)
    const reqId = ++dayReqRef.current
    setError('')
    try {
      const next = await bridge.getStats(
        buildUsageQuery(snap, { period: 'day', date }),
      )
      if (!mountedRef.current || reqId !== dayReqRef.current) return false
      setDayStatsState({ filterSig, response: next })
      return true
    } catch (cause) {
      if (!mountedRef.current || reqId !== dayReqRef.current) return false
      setError(errorMessage(cause))
      return false
    }
  }, [])

  const quotasState = useUsageQuotas(() => setNowMs(Date.now()))

  const refetchActiveViews = useCallback(async () => {
    await fetchPeriodStats()
    const activeDay = latestQueryRef.current.selectedDate
    if (mountedRef.current && activeDay) await fetchDayStats(activeDay)
  }, [fetchPeriodStats, fetchDayStats])

  const plan = useUsagePlanPricing({
    onSyncedChange: refetchActiveViews,
    onError: setError,
  })
  const preferencesStatusRef = useRef(plan.preferencesStatus)
  preferencesStatusRef.current = plan.preferencesStatus

  const currentFilterSig = usageFilterSig({
    engineFilter,
    hostFilter,
    modelFilter,
  })

  // biome-ignore lint/correctness/useExhaustiveDependencies: fetchPeriodStats reads latest filters from ref.
  useEffect(() => {
    void fetchPeriodStats()
  }, [period, engineFilter, hostFilter, modelFilter, fetchPeriodStats])

  // biome-ignore lint/correctness/useExhaustiveDependencies: fetchDayStats reads latest filters from ref.
  useEffect(() => {
    if (!selectedDate) return
    setLastDrillDate(selectedDate)
    void fetchDayStats(selectedDate)
  }, [selectedDate, engineFilter, hostFilter, modelFilter, fetchDayStats])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      statsReqRef.current += 1
      dayReqRef.current += 1
      if (refreshDoneTimerRef.current !== null) {
        clearTimeout(refreshDoneTimerRef.current)
        refreshDoneTimerRef.current = null
      }
    }
  }, [])

  const invalidateDayDrill = useCallback((clearErr = false) => {
    dayReqRef.current += 1
    setDayStatsState(null)
    if (clearErr) setError('')
  }, [])

  const setPeriod = useCallback(
    (next: UsagePeriod) => {
      invalidateDayDrill(true)
      setPeriodRaw(next)
      setSelectedDateRaw(null)
    },
    [invalidateDayDrill],
  )

  const setEngineFilter = useCallback(
    (engine: string) => {
      invalidateDayDrill(false)
      setFilters((cur) => ({ ...cur, engine, model: ALL_USAGE_FILTER }))
    },
    [invalidateDayDrill],
  )
  const setHostFilter = useCallback(
    (host: string) => {
      invalidateDayDrill(false)
      setFilters((cur) => ({ ...cur, host }))
    },
    [invalidateDayDrill],
  )
  const setModelFilter = useCallback(
    (model: string) => {
      invalidateDayDrill(false)
      setFilters((cur) => ({ ...cur, model }))
    },
    [invalidateDayDrill],
  )
  const clearDate = useCallback(() => {
    invalidateDayDrill(true)
    setSelectedDateRaw(null)
  }, [invalidateDayDrill])
  const handleSelectDate = useCallback(
    (date: string) => {
      if (latestQueryRef.current.selectedDate === date) clearDate()
      else setSelectedDateRaw(date)
    },
    [clearDate],
  )
  const resetFilters = useCallback(() => {
    invalidateDayDrill(true)
    setFilters({
      engine: ALL_USAGE_FILTER,
      host: ALL_USAGE_FILTER,
      model: ALL_USAGE_FILTER,
    })
    setSelectedDateRaw(null)
  }, [invalidateDayDrill])

  useUsageShortcuts({
    selectedDateRef,
    onSelectPeriod: setPeriod,
    onClearDate: clearDate,
  })

  const handleRefresh = useCallback(async () => {
    const bridge = vela?.usage
    if (!bridge || refreshInFlightRef.current) return
    refreshInFlightRef.current = true
    if (refreshDoneTimerRef.current !== null) {
      clearTimeout(refreshDoneTimerRef.current)
      refreshDoneTimerRef.current = null
    }
    setRefreshState('spinning')
    setError('')
    try {
      const [, quotasOk, prefsOk] = await Promise.all([
        bridge.refresh({ includeRemote: true, forceRemote: true }),
        quotasState.fetchQuotas({ force: true }),
        plan.loadPreferences(),
      ])
      if (!mountedRef.current) return
      const periodOk = await fetchPeriodStats()
      if (!mountedRef.current) return
      const activeDay = latestQueryRef.current.selectedDate
      const dayOk = activeDay ? await fetchDayStats(activeDay) : true
      if (!mountedRef.current) return
      if (!periodOk || !dayOk || !quotasOk || !prefsOk) {
        setRefreshState('idle')
        return
      }
      const q = latestQueryRef.current
      if (
        q.engineFilter !== ALL_USAGE_FILTER ||
        q.hostFilter !== ALL_USAGE_FILTER ||
        q.modelFilter !== ALL_USAGE_FILTER
      ) {
        void refreshUsageTodayTokens()
      }
      setNowMs(Date.now())
      setRefreshState('done')
      refreshDoneTimerRef.current = setTimeout(() => {
        refreshDoneTimerRef.current = null
        if (mountedRef.current) setRefreshState('idle')
      }, 1400)
    } catch (cause) {
      if (!mountedRef.current) return
      setError(errorMessage(cause))
      setRefreshState('idle')
    } finally {
      refreshInFlightRef.current = false
    }
  }, [
    fetchPeriodStats,
    fetchDayStats,
    quotasState.fetchQuotas,
    plan.loadPreferences,
  ])

  const retryLoad = useCallback(() => {
    if (!periodStats) setLoading(true)
    setError('')
    void fetchPeriodStats()
    const activeDay = latestQueryRef.current.selectedDate
    if (activeDay) void fetchDayStats(activeDay)
    if (preferencesStatusRef.current !== 'ready') void plan.loadPreferences()
    if (quotasState.hasQuotasError())
      void quotasState.fetchQuotas({ force: true })
  }, [
    periodStats,
    fetchPeriodStats,
    fetchDayStats,
    quotasState.fetchQuotas,
    quotasState.hasQuotasError,
    plan.loadPreferences,
  ])

  const matchedDayStats =
    selectedDate &&
    dayStatsState &&
    dayStatsState.filterSig === currentFilterSig &&
    dayStatsState.response.selectedDate === selectedDate
      ? dayStatsState.response
      : null
  const activeStats = matchedDayStats ?? periodStats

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
  const drillSummary = useMemo(
    () =>
      resolveDrillSummary(
        selectedDate ?? lastDrillDate,
        currentFilterSig,
        dayStatsState,
        periodStats,
      ),
    [selectedDate, lastDrillDate, dayStatsState, currentFilterSig, periodStats],
  )

  const toggleLockEngine = useCallback((eng: UsageEngine) => {
    setLockedEngine((cur) => {
      if (cur === eng) {
        setHoveredEngine(null)
        return null
      }
      return eng
    })
  }, [])

  const isColdLoading = loading && !periodStats
  const hasAnnualHistory = useMemo(
    () =>
      Boolean(
        periodStats?.activityData.some((d) => d.totalTokens > 0 || d.turns > 0),
      ),
    [periodStats],
  )
  const isPeriodEmpty = Boolean(
    periodStats &&
      !isColdLoading &&
      periodStats.summary.turns === 0 &&
      periodStats.summary.totalTokens === 0,
  )
  const remoteHosts = periodStats?.syncMeta.remoteHosts ?? []

  return {
    period,
    setPeriod,
    engineFilter,
    setEngineFilter,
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
    clearDate,
    highlightEngine: hoveredEngine ?? lockedEngine,
    toggleLockEngine,
    setHoveredEngine,
    periodStats,
    activeStats,
    chartSeries,
    tokenDelta,
    includedModelCount,
    quotas: quotasState.quotas,
    quotasError: quotasState.quotasError,
    retryQuotas: quotasState.retryQuotas,
    includedEngines: plan.includedEngines,
    preferencesStatus: plan.preferencesStatus,
    preferencesError: plan.preferencesError,
    retryPreferences: plan.retryPreferences,
    planOpen,
    setPlanOpen,
    savingPlan: plan.savingPlan,
    handleTogglePlanEngine: plan.toggleEngine,
    refreshState,
    handleRefresh,
    retryLoad,
    resetFilters,
    hasActiveFilters:
      engineFilter !== ALL_USAGE_FILTER ||
      hostFilter !== ALL_USAGE_FILTER ||
      modelFilter !== ALL_USAGE_FILTER ||
      selectedDate !== null,
    offlineHosts: remoteHosts.filter((h) => h.status !== 'ok'),
    totalHosts: Math.max(1, 1 + remoteHosts.length),
    isColdLoading,
    hasAnnualHistory,
    isEmpty: isPeriodEmpty,
    error,
    nowMs,
  }
}
