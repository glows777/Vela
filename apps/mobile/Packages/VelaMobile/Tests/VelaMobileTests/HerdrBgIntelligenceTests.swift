import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Wave 2 Slice 4: Background Intelligence (ReplyChips + Step-Group Summaries)")
struct HerdrBgIntelligenceTests {
    @Test("Codable round-trips ReplySuggestions, StepSummaryUpdate, StepSummariesResult, and CanonicalTurnStepGroup")
    func wireModelsRoundTrip() throws {
        let json = """
        {
          "id": "sg-1",
          "summaryLabel": "2 commands",
          "segmentKey": "herdr:0123456789abcdef",
          "localizedSummary": {
            "en": "Verified auth middleware tests",
            "zh": "验证了鉴权中间件测试"
          },
          "thoughtCount": 1,
          "commandCount": 2,
          "errorCount": 0,
          "runningCount": 0,
          "items": []
        }
        """
        let group = try JSONDecoder().decode(CanonicalTurnStepGroup.self, from: Data(json.utf8))
        #expect(group.segmentKey == "herdr:0123456789abcdef")
        #expect(group.localizedSummary?.en == "Verified auth middleware tests")
        #expect(group.localizedSummary?.zh == "验证了鉴权中间件测试")

        let replyJSON = """
        {"terminal":"t-1","turnHash":"abc123","chips":["Push branch","Open PR"],"pending":false}
        """
        let reply = try JSONDecoder().decode(HerdrReplySuggestionsState.self, from: Data(replyJSON.utf8))
        #expect(reply.terminal == "t-1")
        #expect(reply.chips == ["Push branch", "Open PR"])
        #expect(reply.pending == false)

        let batchJSON = """
        {"summaries":{"herdr:0123456789abcdef":{"en":"Ran tests","zh":"运行了测试"}},"pending":["herdr:fedcba9876543210"]}
        """
        let batch = try JSONDecoder().decode(HerdrStepSummariesResult.self, from: Data(batchJSON.utf8))
        #expect(batch.summaries["herdr:0123456789abcdef"]?.zh == "运行了测试")
        #expect(batch.pending == ["herdr:fedcba9876543210"])
    }

    @Test("BridgeWireParser decodes replySuggestions and stepSummary push events")
    func bridgePushEvents() throws {
        let replyEvent = try BridgeWireParser.parseServerText(
            #"{"type":"event","event":"replySuggestions","data":{"terminal":"t-codex","turnHash":"h1","chips":["Run lint","Open PR"],"pending":false}}"#
        )
        if case .event(.replySuggestions(let state)) = replyEvent {
            #expect(state.terminal == "t-codex")
            #expect(state.turnHash == "h1")
            #expect(state.chips == ["Run lint", "Open PR"])
            #expect(state.pending == false)
        } else {
            Issue.record("Expected .event(.replySuggestions)")
        }

        let summaryEvent = try BridgeWireParser.parseServerText(
            #"{"type":"event","event":"stepSummary","data":{"terminal":"t-codex","segmentKey":"herdr:a1b2c3d4e5f60718","summary":{"en":"Checked Swift tests","zh":"检查了 Swift 测试"}}}"#
        )
        if case .event(.stepSummary(let update)) = summaryEvent {
            #expect(update.terminal == "t-codex")
            #expect(update.segmentKey == "herdr:a1b2c3d4e5f60718")
            #expect(update.summary.en == "Checked Swift tests")
            #expect(update.summary.zh == "检查了 Swift 测试")
        } else {
            Issue.record("Expected .event(.stepSummary)")
        }

        let skillEvent = try BridgeWireParser.parseServerText(
            #"{"type":"event","event":"skillSuggestion","data":{"terminal":"t-codex","suggestion":{"id":"skill_1","sessionKey":"codex:s1","terminal":"t-codex","turnId":"m1","status":"pending","action":"created","skillName":"deploy-staging","skillDescription":"Deploy staging safely.","reasoning":"Reusable steps.","content":"---\nname: deploy-staging\ndescription: Deploy staging safely.\n---\n\n# Steps\n","createdAt":1700000000000,"updatedAt":1700000000000}}}"#
        )
        if case .event(.skillSuggestion(let update)) = skillEvent {
            #expect(update.terminal == "t-codex")
            #expect(update.suggestion.id == "skill_1")
            #expect(update.suggestion.skillName == "deploy-staging")
            #expect(update.suggestion.status == .pending)
            #expect(update.suggestion.action == .created)
        } else {
            Issue.record("Expected .event(.skillSuggestion)")
        }
    }

    @Test("HerdrScopeRequest encodes getReplySuggestions and getStepSummaries matching host contract")
    func scopeRequestEncoding() throws {
        let encoder = JSONEncoder()
        func encodeDict(_ req: HerdrScopeRequest) throws -> [String: Any] {
            let data = try encoder.encode(req)
            return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }

        let replyReq = try encodeDict(.getReplySuggestions(terminal: "t-codex"))
        #expect(replyReq["method"] as? String == "getReplySuggestions")
        #expect(replyReq["terminal"] as? String == "t-codex")

        let sumReq = try encodeDict(.getStepSummaries(terminal: "t-codex", keys: ["herdr:1111222233334444"]))
        #expect(sumReq["method"] as? String == "getStepSummaries")
        #expect(sumReq["terminal"] as? String == "t-codex")
        #expect(sumReq["keys"] as? [String] == ["herdr:1111222233334444"])

        let skillGetReq = try encodeDict(.getSkillSuggestions(terminal: "t-codex"))
        #expect(skillGetReq["method"] as? String == "getSkillSuggestions")
        #expect(skillGetReq["terminal"] as? String == "t-codex")

        let skillAcceptReq = try encodeDict(.acceptSkillSuggestion(terminal: "t-codex", id: "skill_1"))
        #expect(skillAcceptReq["method"] as? String == "acceptSkillSuggestion")
        #expect(skillAcceptReq["terminal"] as? String == "t-codex")
        #expect(skillAcceptReq["id"] as? String == "skill_1")

        let skillDismissReq = try encodeDict(.dismissSkillSuggestion(terminal: "t-codex", id: "skill_1"))
        #expect(skillDismissReq["method"] as? String == "dismissSkillSuggestion")
        #expect(skillDismissReq["terminal"] as? String == "t-codex")
        #expect(skillDismissReq["id"] as? String == "skill_1")
    }

    @Test("VelaL10n.stepGroupSummary picks locale for settled groups, ignores running groups, and falls back gracefully")
    func localizedStepGroupSummarySelection() {
        let summary = HerdrLocalizedSummary(
            en: "Audited protocol bindings",
            zh: "核对了协议绑定"
        )
        let settled = CanonicalTurnStepGroup(
            id: "sg-settled",
            items: [],
            thoughtCount: 0,
            commandCount: 2,
            runningCount: 0,
            errorCount: 0,
            summaryLabel: "2 commands",
            segmentKey: "herdr:0123456789abcdef",
            localizedSummary: summary
        )
        #expect(
            VelaL10n.stepGroupSummary(settled, locale: Locale(identifier: "en"))
                == "Audited protocol bindings"
        )
        #expect(
            VelaL10n.stepGroupSummary(settled, locale: Locale(identifier: "zh-Hans"))
                == "核对了协议绑定"
        )

        // Running (unsettled) step group must ignore LLM summary and keep deterministic count.
        let running = CanonicalTurnStepGroup(
            id: "sg-running",
            items: [],
            thoughtCount: 0,
            commandCount: 2,
            runningCount: 1,
            errorCount: 0,
            summaryLabel: "2 commands",
            segmentKey: "herdr:0123456789abcdef",
            localizedSummary: summary
        )
        let runningLabel = VelaL10n.stepGroupSummary(running, locale: Locale(identifier: "en"))
        #expect(runningLabel != "Audited protocol bindings")

        // Live override map beats nil embedded summary for settled group.
        let bareSettled = CanonicalTurnStepGroup(
            id: "sg-bare",
            items: [],
            thoughtCount: 0,
            commandCount: 1,
            runningCount: 0,
            errorCount: 0,
            summaryLabel: "1 command",
            segmentKey: "herdr:0123456789abcdef",
            localizedSummary: nil
        )
        #expect(
            VelaL10n.stepGroupSummary(
                bareSettled,
                localizedSummary: summary,
                locale: Locale(identifier: "zh-Hans")
            ) == "核对了协议绑定"
        )
        // Missing summary falls back cleanly with zero error.
        let fallbackLabel = VelaL10n.stepGroupSummary(bareSettled, locale: Locale(identifier: "en"))
        #expect(!fallbackLabel.isEmpty)
    }

    @Test("SkillSuggestionStore handles snapshot merge, live push upserts, stale-load guards, hideAccepted, and reset")
    func skillSuggestionStoreLifecycle() {
        var store = SkillSuggestionStore()
        let t1 = "t-codex"
        let t2 = "bridge:mac-studio:t-claude"

        let pending = SkillSuggestionRecord(
            id: "skill_1",
            sessionKey: "codex:s1",
            terminal: t1,
            turnId: "m1",
            status: .pending,
            action: .created,
            skillName: "deploy-staging",
            skillDescription: "Safely deploy staging builds.",
            reasoning: "Repeated 6-step deploy verification.",
            content: "---\nname: deploy-staging\ndescription: Safely deploy staging builds.\n---\n\n# Steps\n",
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000
        )

        // Start a load for t1, then switch/invalidate before snapshot resolves -> stale response must be discarded.
        let staleToken = store.beginLoad(for: t1)
        store.invalidateLoad(for: t1)
        let staleSnapshot = SkillExtractionSnapshot(
            terminal: t1,
            sessionKey: "codex:s1",
            silenced: false,
            quietUntilMs: 0,
            suggestions: [pending]
        )
        let appliedStale = store.applySnapshot(staleSnapshot, expectedTerminal: t1, loadToken: staleToken)
        #expect(appliedStale == false)
        #expect(store.visibleSuggestions(for: t1).isEmpty)

        // Live push event arrives while a fresh load is in flight; snapshot merge preserves the fresher live status.
        let freshToken = store.beginLoad(for: t1)
        let accepted = SkillSuggestionRecord(
            id: "skill_1",
            sessionKey: "codex:s1",
            terminal: t1,
            turnId: "m1",
            status: .accepted,
            action: .created,
            skillName: "deploy-staging",
            skillDescription: "Safely deploy staging builds.",
            reasoning: "Repeated 6-step deploy verification.",
            content: pending.content,
            existingPath: "/Users/test/.agents/skills/deploy-staging",
            syncedEngines: ["claude", "agy", "pi", "vela", "codex"],
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_010_000
        )
        store.applyUpdate(SkillSuggestionUpdate(terminal: t1, suggestion: accepted))
        let appliedFresh = store.applySnapshot(staleSnapshot, expectedTerminal: t1, loadToken: freshToken)
        #expect(appliedFresh == true)
        #expect(store.visibleSuggestions(for: t1).count == 1)
        #expect(store.visibleSuggestions(for: t1).first?.status == .accepted)
        #expect(store.visibleSuggestions(for: t1).first?.syncedEngines == ["claude", "agy", "pi", "vela", "codex"])

        // Hiding an accepted confirmation removes it from visibleSuggestions without wiping other terminals.
        store.hideAccepted(id: "skill_1")
        #expect(store.visibleSuggestions(for: t1).isEmpty)

        // Multi-host terminal address preserved verbatim; dismissed cards are hidden from visibleSuggestions.
        let remotePending = SkillSuggestionRecord(
            id: "skill_2",
            sessionKey: "claude:s2",
            terminal: t2,
            turnId: "m2",
            status: .pending,
            action: .updated,
            skillName: "xcode-sim-debug",
            skillDescription: "Debug iOS simulator issues.",
            reasoning: "Multi-step diagnostic sequence.",
            content: "---\nname: xcode-sim-debug\ndescription: Debug iOS simulator issues.\n---\n\n# Steps\n",
            createdAt: 1_700_000_020_000,
            updatedAt: 1_700_000_020_000
        )
        store.applyUpdate(SkillSuggestionUpdate(terminal: t2, suggestion: remotePending))
        #expect(store.visibleSuggestions(for: t2).map(\.id) == ["skill_2"])

        var dismissedRemote = remotePending
        dismissedRemote.status = .dismissed
        dismissedRemote.updatedAt = 1_700_000_030_000
        store.applyUpdate(SkillSuggestionUpdate(terminal: t2, suggestion: dismissedRemote))
        #expect(store.visibleSuggestions(for: t2).isEmpty)

        // Monotonic updatedAt guard: late out-of-order push older than stored record is ignored.
        var olderRemote = remotePending
        olderRemote.status = .pending
        olderRemote.updatedAt = 1_700_000_015_000
        #expect(store.applyUpdate(SkillSuggestionUpdate(terminal: t2, suggestion: olderRemote)) == false)
        #expect(store.visibleSuggestions(for: t2).isEmpty)

        // Stale load error is discarded; active load error surfaces and clears on snapshot/update/reset.
        var errToken = store.beginLoad(for: t1)
        store.invalidateLoad(for: t1)
        #expect(store.setLoadError("Stale disconnect", for: t1, loadToken: errToken) == false)
        #expect(store.loadError(for: t1) == nil)

        let epochBeforeReset = store.storeEpoch
        errToken = store.beginLoad(for: t1)
        #expect(store.setLoadError("SSH host disconnected", for: t1, loadToken: errToken, epoch: epochBeforeReset) == true)
        #expect(store.loadError(for: t1) == "SSH host disconnected")

        // Global reset increments storeEpoch, preventing cross-host token collision after reset().
        store.reset()
        #expect(store.storeEpoch == epochBeforeReset &+ 1)
        #expect(store.byTerminal.isEmpty)
        #expect(store.loadErrorByTerminal.isEmpty)
        #expect(store.hiddenAcceptedIds.isEmpty)

        let newHostToken = store.beginLoad(for: t1)
        #expect(
            store.applySnapshot(
                staleSnapshot,
                expectedTerminal: t1,
                loadToken: newHostToken,
                epoch: epochBeforeReset
            ) == false
        )
        #expect(
            store.applyUpdate(
                SkillSuggestionUpdate(terminal: t1, suggestion: pending),
                epoch: epochBeforeReset
            ) == false
        )
        #expect(store.visibleSuggestions(for: t1).isEmpty)
    }

    @Test("SkillSuggestion bilingual en and zh-Hans localization resolves through VelaL10n")
    func skillSuggestionLocalization() throws {
        try LocalizationTests.withCompiledVelaUIBundle { bundle in
            let en = Locale(identifier: "en")
            let zh = Locale(identifier: "zh-Hans")

            #expect(VelaL10n.skillSuggestionActionBadge(.created, locale: en, bundle: bundle) == "New Skill")
            #expect(VelaL10n.skillSuggestionActionBadge(.created, locale: zh, bundle: bundle) == "新建技能")
            #expect(VelaL10n.skillSuggestionActionBadge(.updated, locale: en, bundle: bundle) == "Update Skill")
            #expect(VelaL10n.skillSuggestionActionBadge(.updated, locale: zh, bundle: bundle) == "更新技能")

            #expect(VelaL10n.skillSuggestionPrimaryAction(.created, locale: en, bundle: bundle) == "Save Skill")
            #expect(VelaL10n.skillSuggestionPrimaryAction(.created, locale: zh, bundle: bundle) == "保存技能")
            #expect(VelaL10n.skillSuggestionPrimaryAction(.updated, locale: en, bundle: bundle) == "Update Skill")
            #expect(VelaL10n.skillSuggestionPrimaryAction(.updated, locale: zh, bundle: bundle) == "更新技能")

            #expect(VelaL10n.skillSuggestionAcceptedTitle(.created, locale: en, bundle: bundle) == "Saved skill")
            #expect(VelaL10n.skillSuggestionAcceptedTitle(.created, locale: zh, bundle: bundle) == "已保存技能")
            #expect(VelaL10n.skillSuggestionAcceptedTitle(.updated, locale: en, bundle: bundle) == "Updated skill")
            #expect(VelaL10n.skillSuggestionAcceptedTitle(.updated, locale: zh, bundle: bundle) == "已更新技能")

            #expect(
                VelaL10n.skillSuggestionSavedPath("~/.agents/skills/deploy-staging", locale: en, bundle: bundle)
                    == "Saved to ~/.agents/skills/deploy-staging"
            )
            #expect(
                VelaL10n.skillSuggestionSavedPath("~/.agents/skills/deploy-staging", locale: zh, bundle: bundle)
                    == "已保存到 ~/.agents/skills/deploy-staging"
            )
            #expect(VelaL10n.tr("Preview SKILL.md", locale: zh, bundle: bundle) == "预览 SKILL.md")
            #expect(
                VelaL10n.tr("Dismissing silences skill suggestions for this session.", locale: zh, bundle: bundle)
                    == "忽略后本会话将不再提示技能建议。"
            )
            #expect(
                VelaL10n.tr("Could not load skill suggestions: \("timeout")", locale: zh, bundle: bundle)
                    == "无法加载技能建议：timeout"
            )
        }
    }
}

#if os(iOS)
import VelaTestSupport

@Suite("BridgeSessionModel Skill Suggestion Push & Disconnect Reset (iOS)")
struct BridgeSessionSkillSuggestionTests {
    @MainActor
    @Test("BridgeSessionModel applies .skillSuggestion push updates when paired and clears on disconnect")
    func bridgeSessionAppliesPushAndResetsOnDisconnect() throws {
        let store = InMemoryCredentialStore()
        try store.save(
            BridgeCredentials(
                baseURL: URL(string: "https://bridge.example.test:8443")!,
                token: "test-token",
                name: "Test Mac",
                pairedAt: Date(timeIntervalSince1970: 1_766_200_000)
            )
        )
        let suiteName = "vela.test.skill-suggestions.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let model = BridgeSessionModel(credentialStore: store, defaults: defaults)
        let rec = SkillSuggestionRecord(
            id: "skill_ios_1",
            sessionKey: "codex:s1",
            terminal: "t-codex",
            turnId: "m1",
            status: .pending,
            action: .created,
            skillName: "deploy-staging",
            skillDescription: "Deploy staging safely.",
            reasoning: "Reusable workflow.",
            content: "---\nname: deploy-staging\ndescription: Deploy staging safely.\n---\n\n# Steps\n",
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000
        )

        model.apply(.skillSuggestion(SkillSuggestionUpdate(terminal: "t-codex", suggestion: rec)))
        #expect(model.visibleSkillSuggestions(for: "t-codex").map(\.id) == ["skill_ios_1"])

        model.apply(.connectionChanged(.disconnected))
        #expect(model.visibleSkillSuggestions(for: "t-codex").isEmpty)
    }
}
#endif
