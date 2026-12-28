import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Wave 2 · Slice 5: Snoozed Auto-Resume & Ongoing Goal/Loop (Protocol, Queries, Localization)")
struct HerdrSnoozeOngoingTests {
    private static func withCompiledVelaUIBundle(_ body: (Bundle) throws -> Void) throws {
        let resolvedModule = VelaL10n.resourceBundle
        if resolvedModule.localizations.contains("zh-Hans") {
            try body(resolvedModule)
            return
        }
        let embeddedCatalog = try #require(
            resolvedModule.url(forResource: "Localizable", withExtension: "xcstrings")
        )
        let tempBundleURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("VelaUISnoozeL10n-\(UUID().uuidString).bundle", isDirectory: true)
        try FileManager.default.createDirectory(at: tempBundleURL, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempBundleURL) }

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

        let compiledBundle = try #require(Bundle(url: tempBundleURL))
        try body(compiledBundle)
    }

    @Test("Decodes HerdrSnapshot with snoozed and ongoing payloads cleanly")
    func decodesSnapshotSnoozedAndOngoing() throws {
        let json = """
        {
          "connection": "connected",
          "socketPath": "/tmp/herdr.sock",
          "version": "0.1.24",
          "coreName": "herdr",
          "features": [],
          "terminals": [],
          "machines": [],
          "docs": {},
          "templates": [],
          "herdrAppAvailable": false,
          "sessionTitles": {},
          "snoozed": {
            "t-1": {
              "terminal": "t-1",
              "resumeAtMs": 1767000030000,
              "snoozedAtMs": 1766996400000,
              "reason": "usage_limit",
              "auto": true,
              "prompt": "continue",
              "detail": "You've hit your limit · resets 5pm (Asia/Shanghai)",
              "windowKind": "five_hour",
              "attempt": 1,
              "maxAttempts": 3
            }
          },
          "ongoing": {
            "t-2": {
              "goal": {
                "objective": "Keep CI green",
                "status": "active",
                "sinceMs": 1766995000000,
                "updatedAtMs": 1766996000000,
                "checks": 3,
                "tokenBudget": 100000,
                "tokensUsed": 24000
              },
              "loop": {
                "prompt": "Check build status",
                "cron": "*/15 * * * *",
                "nextAtMs": 1766997000000,
                "runs": 2,
                "sinceMs": 1766994000000
              },
              "blocksAutoSleep": true
            }
          }
        }
        """

        let snapshot = try JSONDecoder().decode(HerdrSnapshot.self, from: Data(json.utf8))
        let snooze = try #require(HerdrSidebarQueries.snoozeState(for: "t-1", in: snapshot))
        #expect(snooze.terminal == "t-1")
        #expect(snooze.resumeAtMs == 1_767_000_030_000)
        #expect(snooze.reason == .usageLimit)
        #expect(snooze.windowKind == .fiveHour)
        #expect(snooze.attempt == 1)
        #expect(snooze.maxAttempts == 3)

        let ongoing = try #require(HerdrSidebarQueries.ongoingState(for: "t-2", in: snapshot))
        #expect(ongoing.blocksAutoSleep == true)
        #expect(ongoing.goal?.objective == "Keep CI green")
        #expect(ongoing.goal?.status == .active)
        #expect(ongoing.loop?.cron == "*/15 * * * *")
        #expect(ongoing.loop?.runs == 2)
    }

    @Test("Encodes snoozeTerminal, resumeSnoozedNow, and cancelSnooze HerdrScopeRequest payloads")
    func encodesSnoozeRpcRequests() throws {
        let encoder = JSONEncoder()
        func encodeDict(_ req: HerdrScopeRequest) throws -> [String: Any] {
            let data = try encoder.encode(req)
            return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }

        let snooze = try encodeDict(
            .snoozeTerminal(input: HerdrSnoozeTerminalInput(terminal: "t-1", untilMs: 1_767_000_000_000, prompt: "continue"))
        )
        #expect(snooze["method"] as? String == "snoozeTerminal")
        let input = try #require(snooze["input"] as? [String: Any])
        #expect(input["terminal"] as? String == "t-1")
        #expect(input["untilMs"] as? Int64 == 1_767_000_000_000 || (input["untilMs"] as? NSNumber)?.int64Value == 1_767_000_000_000)

        let resume = try encodeDict(.resumeSnoozedNow(terminal: "t-1"))
        #expect(resume["method"] as? String == "resumeSnoozedNow")
        #expect(resume["terminal"] as? String == "t-1")

        let cancel = try encodeDict(.cancelSnooze(terminal: "t-1"))
        #expect(cancel["method"] as? String == "cancelSnooze")
        #expect(cancel["terminal"] as? String == "t-1")
    }

    @Test("HerdrSidebarQueries sorts snoozed entries soonest-first and excludes snoozed items from needsYou")
    func sidebarQueriesSortSnoozedAndFilterNeedsYou() throws {
        let t1 = HerdrTerminal(
            address: "t-1",
            machine: nil,
            engine: "claude",
            name: nil,
            title: "Later Wake",
            labels: [:],
            argv: ["claude"],
            cwd: "/repo",
            state: "live",
            createdMs: 1000,
            finishedMs: nil,
            pid: 1,
            parent: nil,
            cols: 80,
            rows: 24,
            keep: true,
            reason: nil,
            exitCode: nil,
            signal: nil,
            turn: 1,
            reported: true,
            status: HerdrStatus(state: "error", app: "claude", msg: "Rate limit"),
            statusMs: 2000,
            records: [:],
            foreground: nil,
            firstMessage: nil,
            template: nil,
            identity: "id-1"
        )
        let t2 = HerdrTerminal(
            address: "t-2",
            machine: nil,
            engine: "codex",
            name: nil,
            title: "Sooner Wake",
            labels: [:],
            argv: ["codex"],
            cwd: "/repo",
            state: "live",
            createdMs: 1000,
            finishedMs: nil,
            pid: 2,
            parent: nil,
            cols: 80,
            rows: 24,
            keep: true,
            reason: nil,
            exitCode: nil,
            signal: nil,
            turn: 1,
            reported: true,
            status: HerdrStatus(state: "blocked", app: "codex", msg: "Approve command?"),
            statusMs: 3000,
            records: [:],
            foreground: nil,
            firstMessage: nil,
            template: nil,
            identity: "id-2"
        )

        let item1 = HerdrSidebarTreeItem(
            terminal: t1,
            kind: .agent,
            title: "Later Wake",
            engineTag: "claude",
            tone: .waiting,
            statusMark: .blocked,
            pinned: false,
            depth: 0,
            paneDepth: 0,
            activityMs: 2000,
            attentionRank: 0
        )
        let item2 = HerdrSidebarTreeItem(
            terminal: t2,
            kind: .agent,
            title: "Sooner Wake",
            engineTag: "codex",
            tone: .waiting,
            statusMark: .blocked,
            pinned: false,
            depth: 0,
            paneDepth: 0,
            activityMs: 3000,
            attentionRank: 0
        )

        let snap = HerdrSnapshot(
            connection: .connected,
            socketPath: "/tmp/s.sock",
            version: "0.1.24",
            coreName: "herdr",
            features: [],
            terminals: [t1, t2],
            machines: [],
            docs: [:],
            templates: [],
            herdrAppAvailable: false,
            sessionTitles: [:],
            sidebarTree: HerdrSidebarTree(
                machines: [],
                other: [item1, item2],
                totalLive: 2,
                attentionAddresses: ["t-1", "t-2"],
                tabPanesByAddress: [:]
            ),
            snoozed: [
                "t-1": HerdrSnoozeState(
                    terminal: "t-1",
                    resumeAtMs: 20_000,
                    snoozedAtMs: 1_000,
                    reason: .usageLimit,
                    auto: true
                ),
                "t-3": HerdrSnoozeState(
                    terminal: "t-3",
                    resumeAtMs: 10_000,
                    snoozedAtMs: 1_000,
                    reason: .usageLimit,
                    auto: true
                ),
            ]
        )

        let sorted = HerdrSidebarQueries.snoozedEntries(in: snap)
        #expect(sorted.map { $0.terminal } == ["t-3", "t-1"])

        let needs = HerdrSidebarQueries.needsYou(from: snap)
        #expect(needs.map { $0.terminal.address } == ["t-2"])
    }

    @Test("Formats Snooze countdowns and Ongoing labels in both en and zh-Hans")
    func localizesSnoozeAndOngoingStrings() throws {
        try Self.withCompiledVelaUIBundle { bundle in
            let now = Date(timeIntervalSince1970: 1_767_000_000)
            let resumeAtMs = Int64(1_767_000_000_000 + (2 * 60 + 15) * 60_000)
            let en = Locale(identifier: "en")
            let zh = Locale(identifier: "zh-Hans")

            #expect(
                VelaL10n.formatSnoozeResumesIn(resumeAtMs: resumeAtMs, now: now, locale: en, bundle: bundle)
                    == "resumes in 2h 15m"
            )
            #expect(
                VelaL10n.formatSnoozeResumesIn(resumeAtMs: resumeAtMs, now: now, locale: zh, bundle: bundle)
                    == "2 小时 15 分后恢复"
            )
            #expect(
                VelaL10n.formatSnoozeBannerTitle(resumeAtMs: resumeAtMs, now: now, locale: en, bundle: bundle)
                    == "Snoozed · resumes in 2h 15m"
            )
            #expect(
                VelaL10n.formatSnoozeBannerTitle(resumeAtMs: resumeAtMs, now: now, locale: zh, bundle: bundle)
                    == "已休眠等待 · 2 小时 15 分后恢复"
            )
            let pastResumeAtMs = Int64(1_767_000_000_000 - 5_000)
            #expect(
                VelaL10n.formatSnoozeResumesIn(
                    resumeAtMs: pastResumeAtMs,
                    lastError: "PTY wake timed out",
                    now: now,
                    locale: en,
                    bundle: bundle
                ) == "Auto-resume failed"
            )
            #expect(
                VelaL10n.formatSnoozeResumesIn(
                    resumeAtMs: pastResumeAtMs,
                    lastError: "PTY wake timed out",
                    now: now,
                    locale: zh,
                    bundle: bundle
                ) == "自动恢复失败"
            )
            #expect(
                VelaL10n.formatSnoozeBannerTitle(
                    resumeAtMs: pastResumeAtMs,
                    lastError: "PTY wake timed out",
                    now: now,
                    locale: en,
                    bundle: bundle
                ) == "Snoozed · auto-resume failed"
            )
            #expect(
                VelaL10n.formatSnoozeBannerTitle(
                    resumeAtMs: pastResumeAtMs,
                    lastError: "PTY wake timed out",
                    now: now,
                    locale: zh,
                    bundle: bundle
                ) == "已休眠等待 · 自动恢复失败"
            )
            #expect(
                VelaL10n.ongoingGoalStatusLabel(.usageLimited, locale: en, bundle: bundle) == "Rate limited"
            )
            #expect(
                VelaL10n.ongoingGoalStatusLabel(.usageLimited, locale: zh, bundle: bundle) == "限流等待"
            )
        }
    }
}
