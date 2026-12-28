import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

private struct MockUsageError: Error, LocalizedError, Sendable, Equatable {
    let message: String
    var errorDescription: String? { message }
}

@MainActor
private final class MockUsageTransport: UsageRPCTransport {
    var isUsageTransportConnected = true

    var onGetStats: (
        (UsagePeriod?, String?, UsageEngine?, String?, String?) async throws -> UsageStatsResponse
    )?
    var onGetQuotas: ((Bool?) async throws -> UsageQuotasResponse)?
    var onRefresh: ((Bool?, Bool?) async throws -> UsageRefreshResult)?
    var onGetPreferences: (() async throws -> UsagePreferences)?
    var onSetIncludedEngines: (([String: Bool]) async throws -> UsagePreferences)?

    func usageGetStats(
        period: UsagePeriod?,
        date: String?,
        engine: UsageEngine?,
        host: String?,
        model: String?
    ) async throws -> UsageStatsResponse {
        if let onGetStats {
            return try await onGetStats(period, date, engine, host, model)
        }
        return Self.makeStats(period: period ?? .week, selectedDate: date)
    }

    func usageGetQuotas(force: Bool?) async throws -> UsageQuotasResponse {
        if let onGetQuotas {
            return try await onGetQuotas(force)
        }
        return UsageQuotasResponse(fetchedAtMs: 1_798_448_400_000, cards: [])
    }

    func usageRefresh(includeRemote: Bool?, forceRemote: Bool?) async throws -> UsageRefreshResult {
        if let onRefresh {
            return try await onRefresh(includeRemote, forceRemote)
        }
        return UsageRefreshResult(
            syncedAtMs: 1_798_448_450_000,
            scannedFiles: 10,
            addedEvents: 2,
            velaAddedEvents: 1,
            remoteHosts: [],
            durationMs: 25
        )
    }

    func usageGetPreferences() async throws -> UsagePreferences {
        if let onGetPreferences {
            return try await onGetPreferences()
        }
        return UsagePreferences(includedEngines: [:])
    }

    func usageSetIncludedEngines(_ includedEngines: [String: Bool]) async throws -> UsagePreferences {
        if let onSetIncludedEngines {
            return try await onSetIncludedEngines(includedEngines)
        }
        return UsagePreferences(includedEngines: includedEngines)
    }

    static func makeBucket(date: String, tokens: Int = 10_000) -> UsageDailyBucket {
        UsageDailyBucket(
            date: date,
            inputTokens: tokens / 10,
            outputTokens: tokens / 10,
            cacheReadTokens: (tokens * 8) / 10,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: tokens,
            cacheHitRate: 0.88,
            turns: 4,
            costUsd: 0.5,
            pricedTurns: 4,
            includedTurns: 0,
            unknownTurns: 0,
            costStatus: .priced,
            byEngine: [
                "claude": UsageDailyEngineSlice(
                    inputTokens: tokens / 10,
                    outputTokens: tokens / 10,
                    cacheReadTokens: (tokens * 8) / 10,
                    cacheWriteTokens: 0,
                    tokens: tokens,
                    turns: 4,
                    costUsd: 0.5
                ),
            ]
        )
    }

    static func makeStats(
        period: UsagePeriod,
        dates: [String] = ["2026-12-26", "2026-12-27", "2026-12-28"],
        selectedDate: String? = nil,
        activityData: [UsageActivityDay] = []
    ) -> UsageStatsResponse {
        let buckets = dates.map { makeBucket(date: $0) }
        let total = buckets.reduce(0) { $0 + $1.totalTokens }
        return UsageStatsResponse(
            period: period,
            startDate: dates.first,
            endDate: dates.last,
            selectedDate: selectedDate,
            summary: UsageSummary(
                inputTokens: total / 10,
                outputTokens: total / 10,
                cacheReadTokens: (total * 8) / 10,
                cacheWriteTokens: 0,
                reasoningTokens: 0,
                totalTokens: total,
                cacheHitRate: 0.88,
                turns: buckets.count * 4,
                costUsd: Double(buckets.count) * 0.5,
                pricedTurns: buckets.count * 4,
                includedTurns: 0,
                unknownTurns: 0,
                costStatus: .priced,
                unpricedModelCount: 0,
                activeDays: buckets.count,
                engineCount: 1,
                hostCount: 1
            ),
            byDate: buckets,
            activityData: activityData,
            byEngine: [],
            byProject: [],
            byMachine: [],
            byModel: [],
            filters: UsageFilterOptions(engines: [.claude, .codex], hosts: ["local"], models: []),
            syncMeta: UsageSyncMeta(
                lastSyncMs: 1_798_448_400_000,
                scanning: false,
                scannedFiles: 10,
                totalEvents: 100,
                remoteHosts: []
            )
        )
    }
}

@Suite("UsageController Concurrency, Error Preservation & State-Sync Regressions (B1–B4)")
@MainActor
struct UsageControllerTests {
    // MARK: - B1: refreshAll preserves refresh error when reloadStats succeeds

    @Test("B1: refreshAll preserves usage.refresh error banner even when reloadStats and dayDrill succeed")
    func refreshAllPreservesRefreshError() async {
        let transport = MockUsageTransport()
        transport.onRefresh = { _, _ in
            throw MockUsageError(message: "SSH host dev-linux timed out")
        }
        let controller = UsageController(transport: transport)
        await controller.loadInitial()
        await controller.selectChartDate("2026-12-27")
        #expect(controller.errorMessage == nil)

        await controller.refreshAll()
        #expect(!controller.isRefreshing)
        #expect(controller.periodStats != nil)
        #expect(controller.dayDrillStats?.selectedDate == "2026-12-27")
        #expect(controller.errorMessage == "SSH host dev-linux timed out")
    }

    // MARK: - B2: chartColumns & tokenDelta project against periodStats.period

    @Test("B2: chartColumns stays monthly-rolled-up and tokenDelta stays nil while switching Year -> Week fails or is in flight")
    func chartColumnsAndDeltaTrackPeriodStatsNotPendingFilter() async {
        let transport = MockUsageTransport()
        var hundredDates: [String] = []
        for month in 1...10 {
            for day in 1...10 {
                hundredDates.append(String(format: "2026-%02d-%02d", month, day))
            }
        }
        let activity = (1...14).map { idx in
            UsageActivityDay(
                date: String(format: "2026-12-%02d", idx),
                totalTokens: idx <= 7 ? 1_000 : 2_000,
                turns: 2,
                costUsd: 0.2,
                level: 2
            )
        }
        let yearStats = MockUsageTransport.makeStats(
            period: .year,
            dates: hundredDates,
            activityData: activity
        )
        let weekStats = MockUsageTransport.makeStats(
            period: .week,
            dates: ["2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28"],
            activityData: activity
        )

        var pendingWeekCont: CheckedContinuation<UsageStatsResponse, Error>?
        var pendingWeekStarted: CheckedContinuation<Void, Never>?
        var shouldFailWeek = true

        transport.onGetStats = { period, _, _, _, _ in
            if period == .year {
                return yearStats
            }
            return try await withCheckedThrowingContinuation { cont in
                pendingWeekCont = cont
                pendingWeekStarted?.resume()
                pendingWeekStarted = nil
            }
        }

        let controller = UsageController(transport: transport)
        controller.filters.period = .year
        await controller.loadInitial()
        #expect(controller.periodStats?.period == .year)
        #expect(controller.chartColumns.count == 10)
        #expect(controller.chartColumns.allSatisfy { $0.isMonthBucket })
        #expect(controller.tokenDelta == nil)

        // Start Year -> Week switch and inspect state mid-flight
        let switchTask = Task { @MainActor in
            await controller.selectPeriod(.week)
        }
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            if pendingWeekCont != nil {
                cont.resume()
            } else {
                pendingWeekStarted = cont
            }
        }

        #expect(controller.filters.period == .week)
        #expect(controller.chartColumns.count == 10)
        #expect(controller.chartColumns.allSatisfy { $0.isMonthBucket })
        #expect(controller.tokenDelta == nil)

        // Fail the Week RPC -> chart MUST remain rolled up into 10 months (never 100 bars)
        if shouldFailWeek {
            pendingWeekCont?.resume(throwing: MockUsageError(message: "Temporary timeout"))
            pendingWeekCont = nil
        }
        await switchTask.value
        #expect(controller.errorMessage == "Temporary timeout")
        #expect(controller.chartColumns.count == 10)
        #expect(controller.chartColumns.allSatisfy { $0.isMonthBucket })
        #expect(controller.tokenDelta == nil)

        // Succeed on retry -> now projects 7 daily bars and computes +100% 7D delta
        shouldFailWeek = false
        transport.onGetStats = { _, _, _, _, _ in weekStats }
        await controller.reloadStats()
        #expect(controller.periodStats?.period == .week)
        #expect(controller.chartColumns.count == 7)
        #expect(controller.chartColumns.allSatisfy { !$0.isMonthBucket })
        #expect(controller.tokenDelta != nil)
        #expect(abs((controller.tokenDelta ?? 0) - 1.0) < 0.0001)
    }

    // MARK: - B3: Decoupled generations, confirmedPreferences rollback & refresh sync

    @Test("B3a: Early filter change during slow loadInitial quotas still populates quotas, and slower refresh prefs never clobber newer toggle")
    func decoupledGenerationsDuringLoadInitial() async {
        let transport = MockUsageTransport()
        var quotasCont: CheckedContinuation<UsageQuotasResponse, Error>?
        var quotasStarted: CheckedContinuation<Void, Never>?
        var prefsCont: CheckedContinuation<UsagePreferences, Error>?
        var prefsStarted: CheckedContinuation<Void, Never>?
        var suspendPrefs = false

        transport.onGetQuotas = { _ in
            try await withCheckedThrowingContinuation { cont in
                quotasCont = cont
                quotasStarted?.resume()
                quotasStarted = nil
            }
        }
        transport.onGetPreferences = {
            if !suspendPrefs {
                return UsagePreferences(includedEngines: ["codex": false])
            }
            return try await withCheckedThrowingContinuation { cont in
                prefsCont = cont
                prefsStarted?.resume()
                prefsStarted = nil
            }
        }
        transport.onSetIncludedEngines = { map in
            UsagePreferences(includedEngines: map)
        }

        let controller = UsageController(transport: transport)
        let initialTask = Task { @MainActor in
            await controller.loadInitial()
        }

        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            if quotasCont != nil { cont.resume() } else { quotasStarted = cont }
        }

        // Switch engine filter (bumps statsGeneration) while loadInitial quotas is still running
        await controller.selectEngine(.claude)

        // Resolve loadInitial's slow quotas -> must still populate despite statsGeneration bump
        let expectedCard = UsageQuotaCard(
            engine: .codex,
            label: "Codex",
            source: .transcript,
            fetchedAtMs: 1_798_448_400_000,
            windows: [UsageQuotaWindow(id: "primary", label: "5h", remainingPercent: 72, usedPercent: 28)]
        )
        quotasCont?.resume(returning: UsageQuotasResponse(fetchedAtMs: 1_798_448_400_000, cards: [expectedCard]))
        await initialTask.value

        #expect(controller.quotas?.cards.count == 1)
        #expect(controller.quotas?.cards.first?.engine == .codex)
        #expect(controller.hasConfirmedPreferences)

        // Start a slower retryPreferences while user toggles codex=true -> stale prefs must NOT overwrite toggle
        suspendPrefs = true
        let slowPrefsTask = Task { @MainActor in
            await controller.retryPreferences()
        }
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            if prefsCont != nil { cont.resume() } else { prefsStarted = cont }
        }

        await controller.setIncluded(true, for: .codex)
        #expect(controller.effectiveIncludedEngines["codex"] == true)

        prefsCont?.resume(returning: UsagePreferences(includedEngines: ["codex": false]))
        await slowPrefsTask.value
        #expect(controller.effectiveIncludedEngines["codex"] == true)
    }

    @Test("B3b: Rapid double-toggle rolls back cleanly to server-confirmed preferences when both RPCs fail")
    func rapidDoubleToggleRollbackToConfirmedPreferences() async {
        let transport = MockUsageTransport()
        transport.onGetPreferences = {
            UsagePreferences(includedEngines: ["codex": false, "agy": false])
        }

        var continuations: [CheckedContinuation<UsagePreferences, Error>] = []
        var waiters: [CheckedContinuation<Void, Never>] = []
        transport.onSetIncludedEngines = { _ in
            try await withCheckedThrowingContinuation { cont in
                continuations.append(cont)
                if !waiters.isEmpty {
                    waiters.removeFirst().resume()
                }
            }
        }

        let controller = UsageController(transport: transport)
        await controller.loadInitial()
        #expect(controller.effectiveIncludedEngines["codex"] == false)
        #expect(controller.effectiveIncludedEngines["agy"] == false)

        let toggle1 = Task { @MainActor in
            await controller.setIncluded(true, for: .codex)
        }
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            if continuations.count >= 1 { cont.resume() } else { waiters.append(cont) }
        }

        let toggle2 = Task { @MainActor in
            await controller.setIncluded(true, for: .agy)
        }
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            if continuations.count >= 2 { cont.resume() } else { waiters.append(cont) }
        }

        #expect(controller.effectiveIncludedEngines["codex"] == true)
        #expect(controller.effectiveIncludedEngines["agy"] == true)

        // Fail both RPCs -> MUST roll back BOTH toggles to server-confirmed {false, false}
        continuations[0].resume(throwing: MockUsageError(message: "Write 1 failed"))
        continuations[1].resume(throwing: MockUsageError(message: "Write 2 failed"))
        await toggle1.value
        await toggle2.value

        #expect(controller.effectiveIncludedEngines["codex"] == false)
        #expect(controller.effectiveIncludedEngines["agy"] == false)
        #expect(controller.preferencesError == "Write 2 failed")
        #expect(!controller.isUpdatingPreferences)
    }

    @Test("B3c: refreshAll syncs Desktop preference updates and prunes disappeared inspectedDay")
    func refreshAllSyncsPreferencesAndPrunesStaleSelectedDay() async {
        let transport = MockUsageTransport()
        var serverPrefs = UsagePreferences(includedEngines: ["codex": false])
        var serverDates = ["2026-12-26", "2026-12-27", "2026-12-28"]

        transport.onGetPreferences = { serverPrefs }
        transport.onGetStats = { period, date, _, _, _ in
            MockUsageTransport.makeStats(
                period: period ?? .week,
                dates: date.map { [$0] } ?? serverDates,
                selectedDate: date
            )
        }

        let controller = UsageController(transport: transport)
        await controller.loadInitial()
        await controller.selectChartDate("2026-12-26")
        #expect(controller.filters.selectedDate == "2026-12-26")
        #expect(controller.dayDrillStats?.selectedDate == "2026-12-26")

        // Simulate Desktop changing preferences + midnight rollover dropping 2026-12-26
        serverPrefs = UsagePreferences(includedEngines: ["codex": true, "agy": true])
        serverDates = ["2026-12-27", "2026-12-28", "2026-12-29"]

        await controller.refreshAll()
        #expect(controller.effectiveIncludedEngines["codex"] == true)
        #expect(controller.effectiveIncludedEngines["agy"] == true)
        #expect(controller.filters.selectedDate == nil)
        #expect(controller.dayDrillStats == nil)
    }

    // MARK: - B4: Day-drill error clearing and task cancellation

    @Test("B4: Clearing or succeeding after failed day-drill clears stale errorMessage and cancels in-flight drill")
    func dayDrillErrorClearingAndCancellation() async {
        @MainActor
        final class SlowDrillBox {
            var cont: CheckedContinuation<UsageStatsResponse, Error>?
            var started: CheckedContinuation<Void, Never>?
        }
        let slowBox = SlowDrillBox()
        let transport = MockUsageTransport()
        var failDates: Set<String> = ["2026-12-27"]

        transport.onGetStats = { period, date, _, _, _ in
            if let date, failDates.contains(date) {
                throw MockUsageError(message: "Day drill failed for \(date)")
            }
            if date == "2026-12-26" {
                return try await withTaskCancellationHandler {
                    try await withCheckedThrowingContinuation { cont in
                        slowBox.cont = cont
                        slowBox.started?.resume()
                        slowBox.started = nil
                    }
                } onCancel: {
                    Task { @MainActor in
                        slowBox.cont?.resume(throwing: CancellationError())
                        slowBox.cont = nil
                    }
                }
            }
            return MockUsageTransport.makeStats(
                period: period ?? .week,
                dates: date.map { [$0] } ?? ["2026-12-26", "2026-12-27", "2026-12-28"],
                selectedDate: date
            )
        }

        let controller = UsageController(transport: transport)
        await controller.loadInitial()

        // 1. Failed day-drill sets errorMessage; clearing day MUST clear errorMessage
        await controller.selectChartDate("2026-12-27")
        #expect(controller.errorMessage == "Day drill failed for 2026-12-27")
        #expect(!controller.isLoadingDayDrill)

        await controller.selectChartDate(nil)
        #expect(controller.errorMessage == nil)
        #expect(controller.filters.selectedDate == nil)
        #expect(controller.dayDrillStats == nil)

        // 2. Failed day-drill followed by succeeding day-drill clears errorMessage
        await controller.selectChartDate("2026-12-27")
        #expect(controller.errorMessage != nil)
        await controller.selectChartDate("2026-12-28")
        #expect(controller.errorMessage == nil)
        #expect(controller.dayDrillStats?.selectedDate == "2026-12-28")

        // 3. Clearing while an in-flight day-drill is suspended cancels it cleanly
        failDates.removeAll()
        let slowDrillTask = Task { @MainActor in
            await controller.selectChartDate("2026-12-26")
        }
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            if slowBox.cont != nil { cont.resume() } else { slowBox.started = cont }
        }
        #expect(controller.isLoadingDayDrill)

        await controller.selectChartDate(nil)
        await slowDrillTask.value
        #expect(!controller.isLoadingDayDrill)
        #expect(controller.filters.selectedDate == nil)
        #expect(controller.dayDrillStats == nil)
        #expect(controller.errorMessage == nil)
    }

    // MARK: - Codex PR #1298 Findings (P1: Quota Error Surfacing, P2: Authoritative Prefs Guard)

    @Test("P1: usageGetQuotas failures surface quotasError on loadInitial & refreshAll, preserve stale quotas, and clear on retryQuotas")
    func quotasFailureSurfacesErrorPreservesStaleCardsAndRecoversOnRetry() async {
        let transport = MockUsageTransport()
        let codexCard = UsageQuotaCard(
            engine: .codex,
            label: "Codex",
            source: .transcript,
            fetchedAtMs: 1_798_448_400_000,
            windows: [UsageQuotaWindow(id: "primary", label: "5h", remainingPercent: 80, usedPercent: 20)]
        )
        var quotaOutcome: Result<UsageQuotasResponse, Error> = .failure(
            MockUsageError(message: "agy CLI timed out")
        )
        transport.onGetQuotas = { _ in
            try quotaOutcome.get()
        }

        let controller = UsageController(transport: transport)

        // 1. Initial load failure surfaces quotasError instead of hiding it silently
        await controller.loadInitial()
        #expect(controller.quotas == nil)
        #expect(controller.quotasError == "agy CLI timed out")
        #expect(!controller.isLoadingQuotas)

        // 2. retryQuotas() recovers and clears quotasError
        quotaOutcome = .success(UsageQuotasResponse(fetchedAtMs: 1_798_448_410_000, cards: [codexCard]))
        await controller.retryQuotas()
        #expect(controller.quotasError == nil)
        #expect(controller.quotas?.cards.count == 1)
        #expect(controller.quotas?.cards.first?.engine == .codex)

        // 3. Subsequent refreshAll() quota failure keeps stale cards visible AND surfaces quotasError
        quotaOutcome = .failure(MockUsageError(message: "Bridge quota probe failed"))
        await controller.refreshAll()
        #expect(controller.quotas?.cards.count == 1)
        #expect(controller.quotasError == "Bridge quota probe failed")

        // 4. Retry clears quotasError again
        quotaOutcome = .success(UsageQuotasResponse(fetchedAtMs: 1_798_448_420_000, cards: [codexCard]))
        await controller.retryQuotas()
        #expect(controller.quotasError == nil)
    }

    @Test("P2: setIncluded refuses partial-map overwrite when getPreferences failed or is pending, and unlocks after retryPreferences")
    func setIncludedRequiresConfirmedPreferencesBeforeMutatingServerMap() async {
        let transport = MockUsageTransport()
        var setIncludedCalls = 0
        var lastWrittenMap: [String: Bool]?
        var prefsShouldFail = true

        // Stats contain only `claude`, while server preferences actually include inactive `agy: true`
        transport.onGetStats = { period, date, _, _, _ in
            var stats = MockUsageTransport.makeStats(period: period ?? .week, selectedDate: date)
            stats.byEngine = [
                UsageEngineBreakdown(
                    engine: .claude,
                    included: false,
                    share: 1.0,
                    inputTokens: 1000,
                    outputTokens: 500,
                    cacheReadTokens: 8000,
                    cacheWriteTokens: 0,
                    reasoningTokens: 0,
                    totalTokens: 9500,
                    cacheHitRate: 0.88,
                    turns: 4,
                    costUsd: 0.5,
                    pricedTurns: 4,
                    includedTurns: 0,
                    unknownTurns: 0,
                    costStatus: .priced
                ),
            ]
            return stats
        }
        transport.onGetPreferences = {
            if prefsShouldFail {
                throw MockUsageError(message: "Preferences store unavailable")
            }
            return UsagePreferences(includedEngines: ["agy": true, "codex": false])
        }
        transport.onSetIncludedEngines = { map in
            setIncludedCalls += 1
            lastWrittenMap = map
            return UsagePreferences(includedEngines: map)
        }

        let controller = UsageController(transport: transport)
        await controller.loadInitial()

        #expect(!controller.hasConfirmedPreferences)
        #expect(controller.preferencesLoadError == "Preferences store unavailable")
        #expect(!controller.isLoadingPreferences)

        // Attempting to toggle MUST NOT send a partial map that would wipe inactive `agy: true`
        await controller.setIncluded(true, for: .codex)
        #expect(setIncludedCalls == 0)
        #expect(controller.preferencesError != nil)
        #expect(controller.preferences == nil)

        // retryPreferences loads the authoritative map and unlocks edits preserving `agy: true`
        prefsShouldFail = false
        await controller.retryPreferences()
        #expect(controller.hasConfirmedPreferences)
        #expect(controller.preferencesLoadError == nil)
        #expect(controller.preferencesError == nil)
        #expect(controller.effectiveIncludedEngines["agy"] == true)

        await controller.setIncluded(true, for: .codex)
        #expect(setIncludedCalls == 1)
        #expect(lastWrittenMap == ["agy": true, "codex": true])
        #expect(controller.effectiveIncludedEngines["agy"] == true)
        #expect(controller.effectiveIncludedEngines["codex"] == true)
    }
}
