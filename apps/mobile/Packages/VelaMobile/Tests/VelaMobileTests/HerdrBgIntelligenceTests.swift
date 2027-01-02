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
}
