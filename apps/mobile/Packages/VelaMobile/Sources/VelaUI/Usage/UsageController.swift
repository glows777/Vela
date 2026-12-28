import Foundation
import Observation
import VelaProtocol

/// Minimal async transport abstraction backing `UsageController` so both live
/// `BridgeSessionModel` on iOS and deterministic mock transports in SwiftPM tests
/// exercise the exact same controller state machine.
@MainActor
public protocol UsageRPCTransport: AnyObject, Sendable {
    var isUsageTransportConnected: Bool { get }

    func usageGetStats(
        period: UsagePeriod?,
        date: String?,
        engine: UsageEngine?,
        host: String?,
        model: String?
    ) async throws -> UsageStatsResponse

    func usageGetQuotas(force: Bool?) async throws -> UsageQuotasResponse

    func usageRefresh(
        includeRemote: Bool?,
        forceRemote: Bool?
    ) async throws -> UsageRefreshResult

    func usageGetPreferences() async throws -> UsagePreferences

    func usageSetIncludedEngines(
        _ includedEngines: [String: Bool]
    ) async throws -> UsagePreferences
}

/// Native `@MainActor @Observable` controller for Vela Usage stats, Live Quotas,
/// interactive day inspection, and flat-rate subscription pricing preferences.
@MainActor
@Observable
public final class UsageController {
    private let transport: any UsageRPCTransport
    private var statsGeneration: UInt64 = 0
    private var quotasGeneration: UInt64 = 0
    private var prefsGeneration: UInt64 = 0
    private var lastConfirmedPrefsGeneration: UInt64 = 0
    private var dayDrillGeneration: UInt64 = 0
    private var dayDrillTask: Task<Void, Never>?

    /// Last server-confirmed preferences (updated solely from server responses so rapid
    /// double-toggles roll back to authoritative state rather than another optimistic write).
    private var confirmedPreferences: UsagePreferences?

    public var filters = UsageFilterState(period: .week)
    public private(set) var periodStats: UsageStatsResponse?
    public private(set) var dayDrillStats: UsageStatsResponse?
    public private(set) var quotas: UsageQuotasResponse?
    public private(set) var preferences: UsagePreferences?

    public private(set) var isLoading = false
    public private(set) var isRefreshing = false
    public private(set) var isLoadingQuotas = false
    public private(set) var isLoadingPreferences = false
    public private(set) var isLoadingDayDrill = false
    public private(set) var isUpdatingPreferences = false
    public private(set) var errorMessage: String?
    public private(set) var quotasError: String?
    public private(set) var preferencesLoadError: String?
    public private(set) var preferencesError: String?

    public init(transport: any UsageRPCTransport) {
        self.transport = transport
    }

    #if os(iOS)
    public convenience init(session: BridgeSessionModel) {
        self.init(transport: session)
    }
    #endif

    // MARK: - Derived Projections

    public var isConnected: Bool {
        transport.isUsageTransportConnected
    }

    public var hasConfirmedPreferences: Bool {
        confirmedPreferences != nil
    }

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

    /// Always projects against `periodStats.period` (never pending `filters.period`) so switching
    /// from Year/All to 7D never unrolls hundreds of daily bars mid-flight or on RPC failure.
    public var chartColumns: [UsageChartColumn] {
        guard let periodStats else { return [] }
        return UsageFormatters.chartColumns(from: periodStats.byDate, period: periodStats.period)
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
            period: periodStats.period,
            activityData: periodStats.activityData,
            selectedDate: filters.selectedDate
        )
    }

    // MARK: - Lifecycle & Queries

    public func loadInitial() async {
        guard transport.isUsageTransportConnected else { return }
        statsGeneration &+= 1
        let sGen = statsGeneration
        quotasGeneration &+= 1
        let qGen = quotasGeneration
        prefsGeneration &+= 1
        let pGen = prefsGeneration

        isLoading = periodStats == nil
        errorMessage = nil

        let period = filters.period
        let engine = filters.selectedEngine
        let host = filters.selectedHost
        let model = filters.selectedModel

        async let statsDone: Void = fetchInitialStats(
            period: period,
            engine: engine,
            host: host,
            model: model,
            generation: sGen
        )
        async let quotasDone: Void = fetchQuotas(force: false, generation: qGen)
        async let prefsDone: Void = fetchPreferences(generation: pGen)
        _ = await (statsDone, quotasDone, prefsDone)
    }

    private func fetchInitialStats(
        period: UsagePeriod,
        engine: UsageEngine?,
        host: String?,
        model: String?,
        generation: UInt64
    ) async {
        do {
            let loaded = try await transport.usageGetStats(
                period: period,
                date: nil,
                engine: engine,
                host: host,
                model: model
            )
            guard !Task.isCancelled, generation == statsGeneration else { return }
            isLoading = false
            periodStats = loaded
            errorMessage = nil
            pruneInvalidSelectedDate()
        } catch is CancellationError {
            if generation == statsGeneration { isLoading = false }
        } catch {
            guard generation == statsGeneration else { return }
            isLoading = false
            errorMessage = error.localizedDescription
        }
    }

    private func fetchQuotas(force: Bool, generation: UInt64) async {
        isLoadingQuotas = true
        quotasError = nil
        do {
            let fetched = try await transport.usageGetQuotas(force: force)
            guard !Task.isCancelled, generation == quotasGeneration else { return }
            quotas = fetched
            quotasError = nil
            isLoadingQuotas = false
        } catch is CancellationError {
            if generation == quotasGeneration {
                isLoadingQuotas = false
            }
        } catch {
            guard generation == quotasGeneration else { return }
            quotasError = error.localizedDescription
            isLoadingQuotas = false
        }
    }

    private func fetchPreferences(generation: UInt64) async {
        isLoadingPreferences = true
        preferencesLoadError = nil
        do {
            let fetched = try await transport.usageGetPreferences()
            guard !Task.isCancelled, generation == prefsGeneration else { return }
            recordConfirmedPreferences(fetched, generation: generation)
            preferences = fetched
            preferencesLoadError = nil
            preferencesError = nil
            isLoadingPreferences = false
        } catch is CancellationError {
            if generation == prefsGeneration {
                isLoadingPreferences = false
            }
        } catch {
            guard generation == prefsGeneration else { return }
            preferencesLoadError = error.localizedDescription
            isLoadingPreferences = false
        }
    }

    public func retryQuotas() async {
        guard transport.isUsageTransportConnected else {
            quotasError = VelaL10n.tr("Host Bridge Offline")
            return
        }
        quotasGeneration &+= 1
        let qGen = quotasGeneration
        await fetchQuotas(force: true, generation: qGen)
    }

    public func retryPreferences() async {
        guard transport.isUsageTransportConnected else {
            preferencesLoadError = VelaL10n.tr("Host Bridge Offline")
            return
        }
        prefsGeneration &+= 1
        let pGen = prefsGeneration
        await fetchPreferences(generation: pGen)
    }

    public func reloadStats() async {
        guard transport.isUsageTransportConnected else { return }
        statsGeneration &+= 1
        let gen = statsGeneration
        cancelDayDrill()
        dayDrillStats = nil
        if periodStats == nil { isLoading = true }
        errorMessage = nil

        let period = filters.period
        let engine = filters.selectedEngine
        let host = filters.selectedHost
        let model = filters.selectedModel

        do {
            let loaded = try await transport.usageGetStats(
                period: period,
                date: nil,
                engine: engine,
                host: host,
                model: model
            )
            guard !Task.isCancelled, gen == statsGeneration else { return }
            periodStats = loaded
            errorMessage = nil
            pruneInvalidSelectedDate()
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
            cancelDayDrill()
            filters.clearSelectedDay()
            dayDrillStats = nil
            errorMessage = nil
            return
        }
        guard let column = chartColumns.first(where: { $0.date == date }) else { return }
        filters.selectedDate = date
        if column.isMonthBucket {
            cancelDayDrill()
            dayDrillStats = nil
            errorMessage = nil
            return
        }
        if periodStats?.period == .day, periodStats?.startDate == date {
            cancelDayDrill()
            dayDrillStats = periodStats
            errorMessage = nil
            return
        }
        await loadDayDrill(isoDay: date)
    }

    private func loadDayDrill(isoDay: String) async {
        guard transport.isUsageTransportConnected else { return }
        cancelDayDrill()
        let gen = dayDrillGeneration
        isLoadingDayDrill = true
        errorMessage = nil

        let engine = filters.selectedEngine
        let host = filters.selectedHost
        let model = filters.selectedModel

        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.dayDrillGeneration == gen {
                    self.isLoadingDayDrill = false
                    self.dayDrillTask = nil
                }
            }
            do {
                let loaded = try await self.transport.usageGetStats(
                    period: .day,
                    date: isoDay,
                    engine: engine,
                    host: host,
                    model: model
                )
                guard !Task.isCancelled, gen == self.dayDrillGeneration, self.filters.selectedDate == isoDay else {
                    return
                }
                self.dayDrillStats = loaded
                self.errorMessage = nil
            } catch is CancellationError {
                return
            } catch {
                if gen == self.dayDrillGeneration {
                    self.errorMessage = error.localizedDescription
                }
            }
        }
        dayDrillTask = task
        await task.value
    }

    private func cancelDayDrill() {
        dayDrillGeneration &+= 1
        dayDrillTask?.cancel()
        dayDrillTask = nil
        isLoadingDayDrill = false
    }

    private func pruneInvalidSelectedDate() {
        guard let selected = filters.selectedDate else { return }
        if !chartColumns.contains(where: { $0.date == selected }) {
            cancelDayDrill()
            filters.clearSelectedDay()
            dayDrillStats = nil
        }
    }

    public func refreshAll() async {
        guard transport.isUsageTransportConnected, !isRefreshing else { return }
        isRefreshing = true
        errorMessage = nil
        defer { isRefreshing = false }

        quotasGeneration &+= 1
        let qGen = quotasGeneration
        prefsGeneration &+= 1
        let pGen = prefsGeneration

        async let refreshTask: Result<UsageRefreshResult, Error> = capture {
            try await self.transport.usageRefresh(includeRemote: true, forceRemote: true)
        }
        async let quotasDone: Void = fetchQuotas(force: true, generation: qGen)
        async let prefsDone: Void = fetchPreferences(generation: pGen)

        let (refreshResult, _, _) = await (refreshTask, quotasDone, prefsDone)

        let refreshError: String?
        if case .failure(let err) = refreshResult {
            refreshError = err.localizedDescription
        } else {
            refreshError = nil
        }

        let inspectedDay = filters.selectedDate
        await reloadStats()

        if let inspectedDay, filters.selectedDate == inspectedDay {
            if let col = chartColumns.first(where: { $0.date == inspectedDay }) {
                if !col.isMonthBucket {
                    await loadDayDrill(isoDay: inspectedDay)
                }
            } else {
                cancelDayDrill()
                filters.clearSelectedDay()
                dayDrillStats = nil
            }
        }

        if errorMessage == nil, let refreshError {
            errorMessage = refreshError
        }
    }

    public func setIncluded(_ included: Bool, for engine: UsageEngine) async {
        guard transport.isUsageTransportConnected else {
            preferencesError = VelaL10n.tr("Host Bridge Offline")
            return
        }
        guard let authoritative = confirmedPreferences else {
            preferencesError = VelaL10n.tr(
                "Plan pricing preferences have not finished loading. Retry before changing subscription settings."
            )
            return
        }
        prefsGeneration &+= 1
        let gen = prefsGeneration
        var updated = preferences?.includedEngines ?? authoritative.includedEngines
        updated[engine.rawValue] = included
        preferences = UsagePreferences(includedEngines: updated)
        preferencesError = nil
        isUpdatingPreferences = true

        do {
            let saved = try await transport.usageSetIncludedEngines(updated)
            recordConfirmedPreferences(saved, generation: gen)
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
            if gen == prefsGeneration {
                preferences = confirmedPreferences
                isUpdatingPreferences = false
            }
            return
        } catch {
            guard gen == prefsGeneration else { return }
            preferences = confirmedPreferences
            preferencesError = error.localizedDescription
            isUpdatingPreferences = false
        }
    }

    private func recordConfirmedPreferences(_ prefs: UsagePreferences, generation: UInt64) {
        if generation >= lastConfirmedPrefsGeneration {
            lastConfirmedPrefsGeneration = generation
            confirmedPreferences = prefs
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
