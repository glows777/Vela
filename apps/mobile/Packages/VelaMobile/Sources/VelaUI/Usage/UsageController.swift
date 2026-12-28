#if os(iOS)
import Foundation
import SwiftUI
import VelaProtocol

/// Native `@MainActor @Observable` controller for Vela Usage stats, Live Quotas,
/// interactive day inspection, and flat-rate subscription pricing preferences.
@MainActor
@Observable
public final class UsageController {
    private let session: BridgeSessionModel
    private var statsGeneration: UInt64 = 0
    private var dayDrillGeneration: UInt64 = 0
    private var prefsGeneration: UInt64 = 0

    public var filters = UsageFilterState(period: .week)
    public private(set) var periodStats: UsageStatsResponse?
    public private(set) var dayDrillStats: UsageStatsResponse?
    public private(set) var quotas: UsageQuotasResponse?
    public private(set) var preferences: UsagePreferences?

    public private(set) var isLoading = false
    public private(set) var isRefreshing = false
    public private(set) var isLoadingDayDrill = false
    public private(set) var isUpdatingPreferences = false
    public private(set) var errorMessage: String?
    public private(set) var preferencesError: String?

    public init(session: BridgeSessionModel) {
        self.session = session
    }

    // MARK: - Derived Projections

    /// Active stats for KPI cards, breakdowns, and top models: reflects single-day drill-down
    /// when a specific ISO day is inspected, otherwise the full period stats.
    public var activeStats: UsageStatsResponse? {
        if let selectedDate = filters.selectedDate,
            let dayDrillStats,
            dayDrillStats.selectedDate == selectedDate
        {
            return dayDrillStats
        }
        return periodStats
    }

    public var chartColumns: [UsageChartColumn] {
        guard let periodStats else { return [] }
        return UsageFormatters.chartColumns(from: periodStats.byDate, period: filters.period)
    }

    public var selectedColumn: UsageChartColumn? {
        guard let selected = filters.selectedDate else { return nil }
        return chartColumns.first(where: { $0.date == selected })
    }

    public var availableEngines: [UsageEngine] {
        let reported = periodStats?.filters.engines ?? []
        return reported.isEmpty ? UsageEngine.trackedEngines : reported
    }

    public var availableHosts: [String] {
        periodStats?.filters.hosts ?? []
    }

    public var effectiveIncludedEngines: [String: Bool] {
        if let preferences {
            return preferences.includedEngines
        }
        var derived: [String: Bool] = [:]
        for item in periodStats?.byEngine ?? [] where item.included {
            derived[item.engine.rawValue] = true
        }
        return derived
    }

    public var includedEngineCount: Int {
        effectiveIncludedEngines.values.filter { $0 }.count
    }

    public var tokenDelta: Double? {
        guard let periodStats else { return nil }
        return UsageFormatters.periodTokenDelta(
            period: filters.period,
            activityData: periodStats.activityData,
            selectedDate: filters.selectedDate
        )
    }

    // MARK: - Lifecycle & Queries

    public func loadInitial() async {
        guard session.connectionStatus.isConnected else { return }
        statsGeneration &+= 1
        let gen = statsGeneration
        isLoading = periodStats == nil
        errorMessage = nil

        let period = filters.period
        let engine = filters.selectedEngine
        let host = filters.selectedHost
        let model = filters.selectedModel

        async let statsTask: Result<UsageStatsResponse, Error> = capture {
            try await self.session.usageGetStats(
                period: period,
                engine: engine,
                host: host,
                model: model
            )
        }
        async let quotasTask: UsageQuotasResponse? = try? self.session.usageGetQuotas(force: false)
        async let prefsTask: UsagePreferences? = try? self.session.usageGetPreferences()

        let (statsResult, fetchedQuotas, fetchedPrefs) = await (statsTask, quotasTask, prefsTask)
        guard !Task.isCancelled, gen == statsGeneration else { return }

        isLoading = false
        if let fetchedQuotas { quotas = fetchedQuotas }
        if let fetchedPrefs { preferences = fetchedPrefs }

        switch statsResult {
        case .success(let loaded):
            periodStats = loaded
            errorMessage = nil
        case .failure(let error):
            errorMessage = error.localizedDescription
        }
    }

    public func reloadStats() async {
        guard session.connectionStatus.isConnected else { return }
        statsGeneration &+= 1
        dayDrillGeneration &+= 1
        let gen = statsGeneration
        dayDrillStats = nil
        isLoadingDayDrill = false
        if periodStats == nil { isLoading = true }
        errorMessage = nil

        do {
            let loaded = try await session.usageGetStats(
                period: filters.period,
                engine: filters.selectedEngine,
                host: filters.selectedHost,
                model: filters.selectedModel
            )
            guard !Task.isCancelled, gen == statsGeneration else { return }
            periodStats = loaded
            errorMessage = nil
        } catch is CancellationError {
            return
        } catch {
            guard gen == statsGeneration else { return }
            errorMessage = error.localizedDescription
        }
        if gen == statsGeneration {
            isLoading = false
        }
    }

    public func selectPeriod(_ period: UsagePeriod) async {
        guard filters.period != period else { return }
        filters.selectPeriod(period)
        await reloadStats()
    }

    public func selectEngine(_ engine: UsageEngine?) async {
        guard filters.selectedEngine != engine else { return }
        filters.selectEngine(engine)
        await reloadStats()
    }

    public func selectHost(_ host: String?) async {
        guard filters.selectedHost != host else { return }
        filters.selectHost(host)
        await reloadStats()
    }

    public func resetFilters() async {
        guard filters.hasActiveFilters || filters.selectedDate != nil else { return }
        filters.resetFilters()
        await reloadStats()
    }

    /// Selects or clears a specific chart bucket. Daily ISO buckets (`YYYY-MM-DD`) fetch exact
    /// single-day breakdowns/models from the host while keeping the period chart intact.
    public func selectChartDate(_ date: String?) async {
        guard let date else {
            dayDrillGeneration &+= 1
            filters.clearSelectedDay()
            dayDrillStats = nil
            isLoadingDayDrill = false
            return
        }
        guard let column = chartColumns.first(where: { $0.date == date }) else { return }
        filters.selectedDate = date
        if column.isMonthBucket {
            dayDrillGeneration &+= 1
            dayDrillStats = nil
            isLoadingDayDrill = false
            return
        }
        if filters.period == .day, periodStats?.startDate == date {
            dayDrillStats = periodStats
            isLoadingDayDrill = false
            return
        }
        await loadDayDrill(isoDay: date)
    }

    private func loadDayDrill(isoDay: String) async {
        guard session.connectionStatus.isConnected else { return }
        dayDrillGeneration &+= 1
        let gen = dayDrillGeneration
        isLoadingDayDrill = true

        do {
            let loaded = try await session.usageGetStats(
                period: .day,
                date: isoDay,
                engine: filters.selectedEngine,
                host: filters.selectedHost,
                model: filters.selectedModel
            )
            guard !Task.isCancelled, gen == dayDrillGeneration, filters.selectedDate == isoDay else { return }
            dayDrillStats = loaded
        } catch is CancellationError {
            return
        } catch {
            // Keep period stats visible and surface inline error cleanly.
            if gen == dayDrillGeneration {
                errorMessage = error.localizedDescription
            }
        }
        if gen == dayDrillGeneration {
            isLoadingDayDrill = false
        }
    }

    public func refreshAll() async {
        guard session.connectionStatus.isConnected, !isRefreshing else { return }
        isRefreshing = true
        errorMessage = nil
        defer { isRefreshing = false }

        async let refreshTask: Result<UsageRefreshResult, Error> = capture {
            try await self.session.usageRefresh(includeRemote: true, forceRemote: true)
        }
        async let quotasTask: UsageQuotasResponse? = try? self.session.usageGetQuotas(force: true)

        let (refreshResult, refreshedQuotas) = await (refreshTask, quotasTask)
        if let refreshedQuotas {
            quotas = refreshedQuotas
        }
        if case .failure(let err) = refreshResult {
            errorMessage = err.localizedDescription
        }

        let inspectedDay = filters.selectedDate
        await reloadStats()
        if let inspectedDay,
            filters.selectedDate == inspectedDay,
            let col = chartColumns.first(where: { $0.date == inspectedDay })
        {
            if !col.isMonthBucket {
                await loadDayDrill(isoDay: inspectedDay)
            }
        }
    }

    public func setIncluded(_ included: Bool, for engine: UsageEngine) async {
        guard session.connectionStatus.isConnected else { return }
        prefsGeneration &+= 1
        let gen = prefsGeneration
        let previous = preferences
        var updated = effectiveIncludedEngines
        updated[engine.rawValue] = included
        preferences = UsagePreferences(includedEngines: updated)
        preferencesError = nil
        isUpdatingPreferences = true

        do {
            let saved = try await session.usageSetIncludedEngines(updated)
            guard !Task.isCancelled, gen == prefsGeneration else { return }
            preferences = saved
            isUpdatingPreferences = false
            let inspectedDay = filters.selectedDate
            await reloadStats()
            if let inspectedDay,
                filters.selectedDate == inspectedDay,
                let col = chartColumns.first(where: { $0.date == inspectedDay }),
                !col.isMonthBucket
            {
                await loadDayDrill(isoDay: inspectedDay)
            }
        } catch is CancellationError {
            return
        } catch {
            guard gen == prefsGeneration else { return }
            preferences = previous
            preferencesError = error.localizedDescription
            isUpdatingPreferences = false
        }
    }

    private func capture<T: Sendable>(
        _ op: @MainActor @Sendable () async throws -> T
    ) async -> Result<T, Error> {
        do {
            return .success(try await op())
        } catch {
            return .failure(error)
        }
    }
}
#endif
