import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Usage Protocol RPC Framing, Wire Round-Trips, Formatting & Bilingual Localization")
struct UsageFeatureTests {
    // MARK: - 1. Wire Models Decode/Encode Round-Trip

    @Test("Round-trips UsageStatsResponse with Int64 timestamps, null optionals, 3 cost statuses, and aux models")
    func roundTripUsageStatsResponse() throws {
        let json = #"""
        {
          "period": "month",
          "startDate": null,
          "endDate": "2026-12-28",
          "selectedDate": null,
          "summary": {
            "inputTokens": 450000,
            "outputTokens": 120000,
            "cacheReadTokens": 4200000,
            "cacheWriteTokens": 85000,
            "reasoningTokens": 14000,
            "totalTokens": 4855000,
            "cacheHitRate": 0.887,
            "turns": 142,
            "costUsd": 18.425,
            "pricedTurns": 90,
            "includedTurns": 45,
            "unknownTurns": 7,
            "costStatus": "priced",
            "unpricedModelCount": 1,
            "activeDays": 18,
            "engineCount": 5,
            "hostCount": 2
          },
          "byDate": [
            {
              "date": "2026-12-27",
              "inputTokens": 120000,
              "outputTokens": 30000,
              "cacheReadTokens": 1100000,
              "cacheWriteTokens": 20000,
              "reasoningTokens": 4000,
              "totalTokens": 1270000,
              "cacheHitRate": 0.8871,
              "turns": 42,
              "costUsd": 5.12,
              "pricedTurns": 30,
              "includedTurns": 12,
              "unknownTurns": 0,
              "costStatus": "priced",
              "byEngine": {
                "claude": {
                  "inputTokens": 80000,
                  "outputTokens": 20000,
                  "cacheReadTokens": 700000,
                  "cacheWriteTokens": 20000,
                  "tokens": 820000,
                  "turns": 30,
                  "costUsd": 5.12
                },
                "codex": {
                  "inputTokens": 40000,
                  "outputTokens": 10000,
                  "cacheReadTokens": 400000,
                  "cacheWriteTokens": 0,
                  "tokens": 450000,
                  "turns": 12,
                  "costUsd": 0
                }
              }
            }
          ],
          "activityData": [
            { "date": "2026-12-27", "totalTokens": 1270000, "turns": 42, "costUsd": 5.12, "level": 3 },
            { "date": "2026-12-28", "totalTokens": 1580000, "turns": 50, "costUsd": 6.4, "level": 4 }
          ],
          "byEngine": [
            {
              "engine": "claude",
              "included": false,
              "share": 0.62,
              "inputTokens": 300000,
              "outputTokens": 80000,
              "cacheReadTokens": 2600000,
              "cacheWriteTokens": 85000,
              "reasoningTokens": 10000,
              "totalTokens": 3065000,
              "cacheHitRate": 0.871,
              "turns": 90,
              "costUsd": 18.425,
              "pricedTurns": 90,
              "includedTurns": 0,
              "unknownTurns": 0,
              "costStatus": "priced"
            },
            {
              "engine": "codex",
              "included": true,
              "share": 0.34,
              "inputTokens": 130000,
              "outputTokens": 35000,
              "cacheReadTokens": 1500000,
              "cacheWriteTokens": 0,
              "reasoningTokens": 4000,
              "totalTokens": 1665000,
              "cacheHitRate": 0.9202,
              "turns": 45,
              "costUsd": 0,
              "pricedTurns": 0,
              "includedTurns": 45,
              "unknownTurns": 0,
              "costStatus": "included"
            },
            {
              "engine": "aux",
              "included": false,
              "share": 0.04,
              "inputTokens": 20000,
              "outputTokens": 5000,
              "cacheReadTokens": 100000,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0,
              "totalTokens": 125000,
              "cacheHitRate": 0.8333,
              "turns": 7,
              "costUsd": 0,
              "pricedTurns": 0,
              "includedTurns": 0,
              "unknownTurns": 7,
              "costStatus": "unknown"
            }
          ],
          "byProject": [
            {
              "projectSlug": "vela-desktop",
              "share": 0.78,
              "inputTokens": 350000,
              "outputTokens": 90000,
              "cacheReadTokens": 3300000,
              "cacheWriteTokens": 65000,
              "reasoningTokens": 10000,
              "totalTokens": 3805000,
              "cacheHitRate": 0.8883,
              "turns": 110,
              "costUsd": 14.5,
              "pricedTurns": 75,
              "includedTurns": 35,
              "unknownTurns": 0,
              "costStatus": "priced"
            }
          ],
          "byMachine": [
            {
              "host": "local",
              "share": 0.72,
              "inputTokens": 320000,
              "outputTokens": 85000,
              "cacheReadTokens": 3000000,
              "cacheWriteTokens": 60000,
              "reasoningTokens": 10000,
              "totalTokens": 3465000,
              "cacheHitRate": 0.8876,
              "turns": 102,
              "costUsd": 12.1,
              "pricedTurns": 62,
              "includedTurns": 40,
              "unknownTurns": 0,
              "costStatus": "priced"
            },
            {
              "host": "dev-linux",
              "share": 0.28,
              "remoteStatus": "no_python",
              "inputTokens": 130000,
              "outputTokens": 35000,
              "cacheReadTokens": 1200000,
              "cacheWriteTokens": 25000,
              "reasoningTokens": 4000,
              "totalTokens": 1390000,
              "cacheHitRate": 0.8856,
              "turns": 40,
              "costUsd": 6.325,
              "pricedTurns": 28,
              "includedTurns": 5,
              "unknownTurns": 7,
              "costStatus": "priced"
            }
          ],
          "byModel": [
            {
              "model": "claude-opus-4-6",
              "engine": "claude",
              "provider": "anthropic",
              "share": 0.62,
              "inputTokens": 300000,
              "outputTokens": 80000,
              "cacheReadTokens": 2600000,
              "cacheWriteTokens": 85000,
              "reasoningTokens": 10000,
              "totalTokens": 3065000,
              "cacheHitRate": 0.871,
              "turns": 90,
              "costUsd": 18.425,
              "pricedTurns": 90,
              "includedTurns": 0,
              "unknownTurns": 0,
              "costStatus": "priced"
            },
            {
              "model": "gpt-5.4",
              "engine": "codex",
              "provider": "openai",
              "share": 0.34,
              "inputTokens": 130000,
              "outputTokens": 35000,
              "cacheReadTokens": 1500000,
              "cacheWriteTokens": 0,
              "reasoningTokens": 4000,
              "totalTokens": 1665000,
              "cacheHitRate": 0.9202,
              "turns": 45,
              "costUsd": 0,
              "pricedTurns": 0,
              "includedTurns": 45,
              "unknownTurns": 0,
              "costStatus": "included"
            },
            {
              "model": "deepseek-flash",
              "engine": "aux",
              "provider": "deepseek",
              "share": 0.04,
              "inputTokens": 20000,
              "outputTokens": 5000,
              "cacheReadTokens": 100000,
              "cacheWriteTokens": 0,
              "reasoningTokens": 0,
              "totalTokens": 125000,
              "cacheHitRate": 0.8333,
              "turns": 7,
              "costUsd": 0,
              "pricedTurns": 0,
              "includedTurns": 0,
              "unknownTurns": 7,
              "costStatus": "unknown"
            }
          ],
          "filters": {
            "engines": ["claude", "codex", "aux"],
            "hosts": ["local", "dev-linux"],
            "models": ["claude-opus-4-6", "deepseek-flash", "gpt-5.4"]
          },
          "syncMeta": {
            "lastSyncMs": 1798448400000,
            "scanning": false,
            "scannedFiles": 799,
            "totalEvents": 27074,
            "remoteHosts": [
              {
                "host": "dev-linux",
                "status": "no_python",
                "syncedAtMs": null,
                "error": "python3 not found"
              }
            ]
          }
        }
        """#

        let decoded = try JSONDecoder().decode(UsageStatsResponse.self, from: Data(json.utf8))
        #expect(decoded.period == .month)
        #expect(decoded.startDate == nil)
        #expect(decoded.selectedDate == nil)
        #expect(decoded.syncMeta.lastSyncMs == 1_798_448_400_000)
        #expect(decoded.syncMeta.remoteHosts.first?.status == .noPython)
        #expect(decoded.syncMeta.remoteHosts.first?.syncedAtMs == nil)
        #expect(decoded.byMachine[1].remoteStatus == .noPython)

        // Verify all 3 cost statuses and aux detection
        #expect(decoded.byModel[0].costStatus == .priced)
        #expect(!decoded.byModel[0].isAux)
        #expect(decoded.byModel[1].costStatus == .included)
        #expect(!decoded.byModel[1].isAux)
        #expect(decoded.byModel[2].costStatus == .unknown)
        #expect(decoded.byModel[2].isAux)
        #expect(UsageFormatters.inPlanModelCount(in: decoded) == 1)

        let reencoded = try JSONEncoder().encode(decoded)
        let roundTripped = try JSONDecoder().decode(UsageStatsResponse.self, from: reencoded)
        #expect(roundTripped == decoded)
    }

    @Test("Round-trips UsageQuotasResponse, UsageRefreshResult, and UsagePreferences")
    func roundTripQuotasRefreshAndPreferences() throws {
        let quotasJSON = #"""
        {
          "fetchedAtMs": 1798448400123,
          "cards": [
            {
              "engine": "agy",
              "label": "Antigravity",
              "source": "cli",
              "fetchedAtMs": 1798448400100,
              "windows": [
                {
                  "id": "gemini:5h",
                  "label": "Gemini · 5h",
                  "remainingPercent": 85,
                  "usedPercent": 15,
                  "windowMinutes": 300,
                  "resetsAt": "2026-12-28T18:30:00.000Z"
                }
              ]
            },
            {
              "engine": "codex",
              "label": "Codex",
              "planLabel": "ChatGPT Plus",
              "source": "transcript",
              "fetchedAtMs": 1798448300000,
              "windows": [
                {
                  "id": "primary",
                  "label": "5h",
                  "remainingPercent": 3,
                  "usedPercent": 97,
                  "windowMinutes": 300,
                  "resetsAt": "2026-12-28T16:15:00Z"
                }
              ]
            }
          ]
        }
        """#
        let quotas = try JSONDecoder().decode(UsageQuotasResponse.self, from: Data(quotasJSON.utf8))
        #expect(quotas.fetchedAtMs == 1_798_448_400_123)
        #expect(quotas.cards.count == 2)
        #expect(quotas.cards[0].source == .cli)
        #expect(quotas.cards[1].planLabel == "ChatGPT Plus")
        #expect(quotas.cards[1].windows[0].remainingPercent == 3)
        let quotasRoundTrip = try JSONDecoder().decode(
            UsageQuotasResponse.self,
            from: try JSONEncoder().encode(quotas)
        )
        #expect(quotasRoundTrip == quotas)

        let refreshJSON = #"""
        {
          "syncedAtMs": 1798448450000,
          "scannedFiles": 799,
          "addedEvents": 124,
          "velaAddedEvents": 18,
          "remoteHosts": [
            { "host": "gpu-box", "status": "ok", "syncedAtMs": 1798448449000 },
            { "host": "dev-linux", "status": "offline", "syncedAtMs": null, "error": "SSH timeout" },
            { "host": "mac-studio", "status": "syncing", "syncedAtMs": 1798448449500 },
            { "host": "slow-host", "status": "timeout", "syncedAtMs": null, "error": "Timed out after 15s" }
          ],
          "durationMs": 412
        }
        """#
        let refresh = try JSONDecoder().decode(UsageRefreshResult.self, from: Data(refreshJSON.utf8))
        #expect(refresh.syncedAtMs == 1_798_448_450_000)
        #expect(refresh.addedEvents == 124)
        #expect(refresh.remoteHosts[0].status == .ok)
        #expect(refresh.remoteHosts[1].status == .offline)
        #expect(refresh.remoteHosts[1].syncedAtMs == nil)
        #expect(refresh.remoteHosts[2].status == .syncing)
        #expect(refresh.remoteHosts[3].status == .timeout)
        let refreshRoundTrip = try JSONDecoder().decode(
            UsageRefreshResult.self,
            from: try JSONEncoder().encode(refresh)
        )
        #expect(refreshRoundTrip == refresh)

        let prefsJSON = #"{"includedEngines":{"codex":true,"agy":true,"claude":false}}"#
        let prefs = try JSONDecoder().decode(UsagePreferences.self, from: Data(prefsJSON.utf8))
        #expect(prefs.includedEngines["codex"] == true)
        #expect(prefs.includedEngines["claude"] == false)
        let prefsRoundTrip = try JSONDecoder().decode(
            UsagePreferences.self,
            from: try JSONEncoder().encode(prefs)
        )
        #expect(prefsRoundTrip == prefs)
    }

    // MARK: - 2. BridgeClient & Wire Request Framing Tests

    @Test("Frames all 5 UsageScopeRequest RPCs on scope='usage' matching usage-contract.ts")
    func usageScopeRequestFraming() throws {
        #expect(BridgeRequestScope.usage.rawValue == "usage")
        #expect(
            Set(UsageRpcMethod.allCases.map(\.rawValue))
                == Set(["getStats", "getQuotas", "refresh", "getPreferences", "setIncludedEngines"])
        )

        func encodeEnvelope(_ payload: UsageScopeRequest, id: String) throws -> [String: Any] {
            let wire = try BridgeWireParser.encodeRequest(id: id, scope: .usage, payload: payload)
            let obj = try #require(try JSONSerialization.jsonObject(with: Data(wire.utf8)) as? [String: Any])
            #expect(obj["type"] as? String == "req")
            #expect(obj["id"] as? String == id)
            #expect(obj["scope"] as? String == "usage")
            return try #require(obj["payload"] as? [String: Any])
        }

        let statsFull = try encodeEnvelope(
            .getStats(
                period: .day,
                date: "2026-12-28",
                engine: .claude,
                host: "local",
                model: "claude-opus-4-6"
            ),
            id: "u1"
        )
        #expect(statsFull["method"] as? String == "getStats")
        #expect(statsFull["period"] as? String == "day")
        #expect(statsFull["date"] as? String == "2026-12-28")
        #expect(statsFull["engine"] as? String == "claude")
        #expect(statsFull["host"] as? String == "local")
        #expect(statsFull["model"] as? String == "claude-opus-4-6")

        // Whitespace-only optional string filters must be omitted so server Zod validation never rejects them.
        let statsMinimal = try encodeEnvelope(
            .getStats(period: .week, date: "  ", engine: nil, host: "", model: "\n"),
            id: "u2"
        )
        #expect(statsMinimal["method"] as? String == "getStats")
        #expect(statsMinimal["period"] as? String == "week")
        #expect(statsMinimal["date"] == nil)
        #expect(statsMinimal["engine"] == nil)
        #expect(statsMinimal["host"] == nil)
        #expect(statsMinimal["model"] == nil)

        let quotas = try encodeEnvelope(.getQuotas(force: true), id: "u3")
        #expect(quotas["method"] as? String == "getQuotas")
        #expect(quotas["force"] as? Bool == true)

        let refresh = try encodeEnvelope(.refresh(includeRemote: true, forceRemote: false), id: "u4")
        #expect(refresh["method"] as? String == "refresh")
        #expect(refresh["includeRemote"] as? Bool == true)
        #expect(refresh["forceRemote"] as? Bool == false)

        let prefs = try encodeEnvelope(.getPreferences, id: "u5")
        #expect(prefs["method"] as? String == "getPreferences")
        #expect(prefs.count == 1)

        let setIncluded = try encodeEnvelope(
            .setIncludedEngines(includedEngines: ["codex": true, "agy": false]),
            id: "u6"
        )
        #expect(setIncluded["method"] as? String == "setIncludedEngines")
        let map = try #require(setIncluded["includedEngines"] as? [String: Bool])
        #expect(map == ["codex": true, "agy": false])
    }

    @Test("BridgeClient usage RPCs fail loudly with .notConnected when socket is disconnected")
    func bridgeClientUsageMethodsDisconnected() async {
        let client = BridgeClient()
        await #expect(throws: BridgeClientError.notConnected) {
            _ = try await client.usageGetStats(period: .week)
        }
        await #expect(throws: BridgeClientError.notConnected) {
            _ = try await client.usageGetQuotas(force: true)
        }
        await #expect(throws: BridgeClientError.notConnected) {
            _ = try await client.usageRefresh(includeRemote: true, forceRemote: true)
        }
        await #expect(throws: BridgeClientError.notConnected) {
            _ = try await client.usageGetPreferences()
        }
        await #expect(throws: BridgeClientError.notConnected) {
            _ = try await client.usageSetIncludedEngines(["codex": true])
        }
    }

    // MARK: - 3. Formatting, Thresholds, Chart Rollup & Filter State Tests

    @Test("Formats tokens, counts, 3-state costs, cache health, quota health, and period deltas accurately")
    func formattingAndThresholds() {
        #expect(UsageFormatters.formatTokens(0) == "0")
        #expect(UsageFormatters.formatTokens(842) == "842")
        #expect(UsageFormatters.formatTokens(1_460) == "1.5K")
        #expect(UsageFormatters.formatTokens(125_400) == "125K")
        #expect(UsageFormatters.formatTokens(4_855_000) == "4.86M")
        #expect(UsageFormatters.formatTokens(145_200_000) == "145.2M")
        #expect(UsageFormatters.formatTokens(1_280_000_000) == "1.28B")

        #expect(UsageFormatters.formatCount(0) == "0")
        #expect(UsageFormatters.formatCount(12_345) == "12,345")

        #expect(UsageFormatters.formatCostUsd(0) == "$0.00")
        #expect(UsageFormatters.formatCostUsd(-1) == "$0.00")
        #expect(UsageFormatters.formatCostUsd(0.0042) == "$0.0042")
        #expect(UsageFormatters.formatCostUsd(0.345) == "$0.345")
        #expect(UsageFormatters.formatCostUsd(18.42) == "$18.42")
        #expect(UsageFormatters.formatCostUsd(1477.19) == "$1,477.19")

        #expect(UsageFormatters.costDisplay(costUsd: 12.5, status: .priced) == .priced("$12.50"))
        #expect(UsageFormatters.costDisplay(costUsd: 0, status: .included) == .included)
        #expect(UsageFormatters.costDisplay(costUsd: 0, status: .unknown) == .unknown)

        #expect(UsageFormatters.cacheHealth(rate: 0.90, totalTokens: 0) == .empty)
        #expect(UsageFormatters.cacheHealth(rate: 0.84, totalTokens: 1_000) == .healthy)
        #expect(UsageFormatters.cacheHealth(rate: 0.78, totalTokens: 1_000) == .mid)
        #expect(UsageFormatters.cacheHealth(rate: 0.699, totalTokens: 1_000) == .low)

        #expect(UsageFormatters.quotaHealth(remainingPercent: 0) == .critical)
        #expect(UsageFormatters.quotaHealth(remainingPercent: 15) == .critical)
        #expect(UsageFormatters.quotaHealth(remainingPercent: 16) == .warning)
        #expect(UsageFormatters.quotaHealth(remainingPercent: 35) == .warning)
        #expect(UsageFormatters.quotaHealth(remainingPercent: 36) == .healthy)

        // Period token delta from activityData: previous 7 days = 700, current 7 days = 1050 => +50%
        let days = (0..<14).map { idx in
            UsageActivityDay(
                date: String(format: "2026-12-%02d", idx + 1),
                totalTokens: idx < 7 ? 100 : 150,
                turns: 2,
                costUsd: 0.1,
                level: 2
            )
        }
        let weekDelta = UsageFormatters.periodTokenDelta(
            period: .week,
            activityData: days,
            selectedDate: nil
        )
        #expect(weekDelta != nil)
        #expect(abs((weekDelta ?? 0) - 0.5) < 0.0001)
        #expect(UsageFormatters.formatSignedPercentDelta(weekDelta ?? 0) == "+50%")
        #expect(
            UsageFormatters.periodTokenDelta(period: .week, activityData: days, selectedDate: "2026-12-14")
                == nil
        )
        #expect(UsageFormatters.periodTokenDelta(period: .year, activityData: days, selectedDate: nil) == nil)
    }

    @Test("Projects daily vs monthly chart columns and reduces UsageFilterState cleanly")
    func chartRollupAndFilterState() {
        let makeBucket: (String, Int, Double) -> UsageDailyBucket = { date, tokens, cost in
            UsageDailyBucket(
                date: date,
                inputTokens: tokens / 10,
                outputTokens: tokens / 10,
                cacheReadTokens: (tokens * 8) / 10,
                cacheWriteTokens: 0,
                reasoningTokens: 0,
                totalTokens: tokens,
                cacheHitRate: 0.88,
                turns: 5,
                costUsd: cost,
                pricedTurns: 5,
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
                        turns: 5,
                        costUsd: cost
                    ),
                ]
            )
        }

        // 7-day period stays daily
        let weekBuckets = (1...7).map { makeBucket(String(format: "2026-12-%02d", $0), 10_000 * $0, 0.5) }
        let weekCols = UsageFormatters.chartColumns(from: weekBuckets, period: .week)
        #expect(weekCols.count == 7)
        #expect(weekCols.allSatisfy { !$0.isMonthBucket })
        #expect(weekCols[0].shortLabel == "12/1")

        let costSegments = UsageFormatters.chartSegments(from: weekCols, metric: .cost)
        #expect(costSegments.count == 7)
        #expect(costSegments[0].engine == .claude)
        #expect(costSegments[0].value == 0.5)

        // > 45 buckets on .year rolls up cleanly into monthly columns
        var yearBuckets: [UsageDailyBucket] = []
        for month in 1...12 {
            for day in 1...5 {
                yearBuckets.append(makeBucket(String(format: "2026-%02d-%02d", month, day), 1_000, 0.1))
            }
        }
        let yearCols = UsageFormatters.chartColumns(from: yearBuckets, period: .year)
        #expect(yearCols.count == 12)
        #expect(yearCols.allSatisfy { $0.isMonthBucket })
        #expect(yearCols[0].date == "2026-01")
        #expect(yearCols[0].shortLabel == "Jan")
        #expect(yearCols[0].totalTokens == 5_000)

        // Filter state transitions
        var state = UsageFilterState(period: .month)
        state.selectedDate = "2026-12-28"
        #expect(state.selectedDate == "2026-12-28")
        state.clearSelectedDay()
        #expect(state.selectedDate == nil)

        state.selectedDate = "2026-12-27"
        state.selectEngine(.claude)
        #expect(state.selectedEngine == .claude)
        #expect(state.selectedDate == nil)
        #expect(state.hasActiveFilters)

        state.selectedModel = "claude-opus-4-6"
        state.selectEngine(.codex)
        #expect(state.selectedModel == nil)

        state.selectHost("dev-linux")
        state.selectedDate = "2026-12-26"
        state.selectPeriod(.week)
        #expect(state.period == .week)
        #expect(state.selectedDate == nil)

        state.resetFilters()
        #expect(!state.hasActiveFilters)
    }

    @Test("Resolves Usage bilingual labels, plurals, percent strings, and reset countdowns in en & zh-Hans")
    func usageBilingualLocalizationResolution() throws {
        let en = Locale(identifier: "en")
        let zh = Locale(identifier: "zh-Hans")
        let now = try #require(UsageFormatters.parseISO8601Date("2026-12-28T14:00:00Z"))

        let bundle = try compileVelaUIBundle()
        defer {
            if bundle != VelaL10n.resourceBundle {
                try? FileManager.default.removeItem(at: bundle.bundleURL)
            }
        }

        #expect(VelaL10n.tr("Usage", locale: en, bundle: bundle) == "Usage")
        #expect(VelaL10n.tr("Usage", locale: zh, bundle: bundle) == "用量统计")
        #expect(VelaL10n.usagePeriodLabel(.week, locale: en, bundle: bundle) == "7D")
        #expect(VelaL10n.usagePeriodLabel(.week, locale: zh, bundle: bundle) == "近 7 天")
        #expect(VelaL10n.usageMetricLabel(.turns, locale: zh, bundle: bundle) == "轮次")
        #expect(VelaL10n.usageCostLabel(.included, locale: en, bundle: bundle) == "Included")
        #expect(VelaL10n.usageCostLabel(.included, locale: zh, bundle: bundle) == "订阅包含")
        #expect(VelaL10n.usageCostLabel(.unknown, locale: zh, bundle: bundle) == "—")
        #expect(VelaL10n.usageHostLabel("local", locale: zh, bundle: bundle) == "本机")
        #expect(VelaL10n.usageProjectLabel("standalone", locale: zh, bundle: bundle) == "独立代理")
        #expect(VelaL10n.usageRemoteStatusLabel(.noPython, locale: zh, bundle: bundle) == "无 Python")

        // Verify escaped percent interpolation keys resolve at runtime
        #expect(VelaL10n.tr("\(85)% left", locale: en, bundle: bundle) == "85% left")
        #expect(VelaL10n.tr("\(85)% left", locale: zh, bundle: bundle) == "剩余 85%")
        #expect(VelaL10n.tr("\(89)% cache", locale: en, bundle: bundle) == "89% cache")
        #expect(VelaL10n.tr("\(89)% cache", locale: zh, bundle: bundle) == "89% 缓存")
        #expect(VelaL10n.tr("Read \("4.20M") · ≥84%", locale: en, bundle: bundle) == "Read 4.20M · ≥84%")
        #expect(VelaL10n.tr("Read \("4.20M") · ≥84%", locale: zh, bundle: bundle) == "读取 4.20M · ≥84%")

        // Verify plural and interpolated keys resolve in en (1 vs N) and zh-Hans
        #expect(VelaL10n.tr("\(1) active days", locale: en, bundle: bundle) == "1 active day")
        #expect(VelaL10n.tr("\(5) active days", locale: en, bundle: bundle) == "5 active days")
        #expect(VelaL10n.tr("\(5) active days", locale: zh, bundle: bundle) == "5 个活跃日")
        #expect(VelaL10n.tr("\(1) turns", locale: en, bundle: bundle) == "1 turn")
        #expect(VelaL10n.tr("\(12) turns", locale: zh, bundle: bundle) == "12 轮")
        #expect(VelaL10n.tr("\(2) in plan", locale: en, bundle: bundle) == "2 in plan")
        #expect(VelaL10n.tr("\(2) in plan", locale: zh, bundle: bundle) == "2 项订阅包含")
        #expect(VelaL10n.tr("\(1) unpriced", locale: en, bundle: bundle) == "1 unpriced")
        #expect(VelaL10n.tr("\(1) unpriced", locale: zh, bundle: bundle) == "1 项未定价")
        #expect(VelaL10n.tr("In \("450K") · Out \("120K")", locale: zh, bundle: bundle) == "输入 450K · 输出 120K")
        #expect(VelaL10n.tr("Plan pricing (\(2))", locale: zh, bundle: bundle) == "订阅计价 (2)")
        #expect(VelaL10n.tr("Inspecting \("2026-12-28")", locale: zh, bundle: bundle) == "正在查看 2026-12-28")
        #expect(VelaL10n.tr("Synced \("刚刚")", locale: zh, bundle: bundle) == "刚刚已同步")
        #expect(VelaL10n.tr("Show all \(12) models", locale: en, bundle: bundle) == "Show all 12 models")
        #expect(VelaL10n.tr("Show all \(12) models", locale: zh, bundle: bundle) == "展开全部 12 个模型")

        // Verify reset countdown formatting
        #expect(
            VelaL10n.usageResetCountdown(
                isoString: "2026-12-28T14:41:00.000Z",
                now: now,
                locale: en,
                bundle: bundle
            ) == "in 41m"
        )
        #expect(
            VelaL10n.usageResetCountdown(
                isoString: "2026-12-28T14:41:00.000Z",
                now: now,
                locale: zh,
                bundle: bundle
            ) == "41分钟后"
        )
        #expect(
            VelaL10n.usageResetCountdown(
                isoString: "2026-12-28T16:14:00Z",
                now: now,
                locale: en,
                bundle: bundle
            ) == "in 2h 14m"
        )
        #expect(
            VelaL10n.usageResetCountdown(
                isoString: "2026-12-28T16:14:00Z",
                now: now,
                locale: zh,
                bundle: bundle
            ) == "2小时14分后"
        )
        #expect(
            VelaL10n.usageResetCountdown(
                isoString: "2026-12-28T13:59:00Z",
                now: now,
                locale: zh,
                bundle: bundle
            ) == "即将重置"
        )
        // Stale rollout reset timestamp (>5 min in the past) returns nil instead of "Soon"
        #expect(
            VelaL10n.usageResetCountdown(
                isoString: "2026-12-28T13:50:00Z",
                now: now,
                locale: en,
                bundle: bundle
            ) == nil
        )
        // >24h reset label includes localized time-of-day (with AM/PM in en_US)
        let farReset = VelaL10n.usageResetCountdown(
            isoString: "2026-12-31T15:18:00Z",
            now: now,
            locale: Locale(identifier: "en_US"),
            bundle: bundle
        )
        #expect(farReset != nil && !(farReset ?? "").isEmpty)
        #expect(VelaL10n.tr("Clear", locale: en, bundle: bundle) == "Clear")
        #expect(VelaL10n.tr("Clear", locale: zh, bundle: bundle) == "清除")
    }

    private func compileVelaUIBundle() throws -> Bundle {
        let resolvedModule = VelaL10n.resourceBundle
        if resolvedModule.localizations.contains("zh-Hans") {
            return resolvedModule
        }
        let embeddedCatalog = try #require(
            resolvedModule.url(forResource: "Localizable", withExtension: "xcstrings")
        )
        let tempBundleURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("VelaUIUsageL10nTest-\(UUID().uuidString).bundle", isDirectory: true)
        try FileManager.default.createDirectory(at: tempBundleURL, withIntermediateDirectories: true)

        #if os(macOS)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
        process.arguments = [
            "xcstringstool", "compile",
            embeddedCatalog.path,
            "--output-directory", tempBundleURL.path,
        ]
        try process.run()
        process.waitUntilExit()
        #expect(process.terminationStatus == 0)
        #endif

        return try #require(Bundle(url: tempBundleURL))
    }
}
