import Foundation
import Testing
@testable import VelaProtocol

@Suite("Herdr Canonical Turn Consumption, <hc> Reports, Slash Helpers & Slice 5 RPC Parity")
struct HerdrChatTransformsTests {
    @Test("Consumes host-canonical CanonicalTurn segments and step groups")
    func canonicalTurnDecodingAndHelpers() throws {
        let json = #"""
        {
          "terminal": "t1",
          "binding": { "kind": "file", "engine": "claude", "sessionId": "s1", "source": "pid" },
          "messages": [
            {
              "id": "u1",
              "sessionId": "s1",
              "role": "user",
              "text": "Check all engines",
              "createdAt": "2026-12-20T05:59:58.000Z"
            },
            {
              "id": "a1",
              "sessionId": "s1",
              "role": "assistant",
              "text": "All 5 engines are wired cleanly.",
              "createdAt": "2026-12-20T06:00:00.000Z"
            }
          ],
          "canonicalTurns": [
            {
              "id": "u1",
              "message": {
                "id": "u1",
                "sessionId": "s1",
                "role": "user",
                "text": "Check all engines",
                "createdAt": "2026-12-20T05:59:58.000Z"
              },
              "mergedMessageIds": ["u1"],
              "segments": []
            },
            {
              "id": "a1",
              "message": {
                "id": "a1",
                "sessionId": "s1",
                "role": "assistant",
                "text": "All 5 engines are wired cleanly.",
                "createdAt": "2026-12-20T06:00:00.000Z",
                "durationMs": 2000
              },
              "mergedMessageIds": ["a1", "a2"],
              "segments": [
                {
                  "kind": "steps",
                  "id": "a1:steps:0",
                  "group": {
                    "id": "a1:steps:0",
                    "items": [
                      { "kind": "thought", "id": "a1:th:0", "text": "Inspecting Package.swift" },
                      {
                        "kind": "tool",
                        "id": "tool:t1",
                        "tool": { "id": "t1", "name": "read_file", "output": "ok", "status": "done" }
                      }
                    ],
                    "thoughtCount": 1,
                    "commandCount": 1,
                    "runningCount": 0,
                    "errorCount": 0,
                    "summaryLabel": "1 thought · 1 command"
                  }
                },
                {
                  "kind": "markdown",
                  "id": "a1:md:1",
                  "text": "All 5 engines are wired cleanly."
                }
              ]
            }
          ],
          "hasEarlier": false,
          "totalLines": 2
        }
        """#

        let state = try JSONDecoder().decode(HerdrTranscriptState<ChatMessage>.self, from: Data(json.utf8))
        let turns = try #require(state.canonicalTurns)
        #expect(turns.count == 2)
        #expect(turns[1].mergedMessageIds == ["a1", "a2"])
        #expect(turns[1].segments.count == 2)
        if case .steps(_, let group) = turns[1].segments[0] {
            #expect(group.thoughtCount == 1)
            #expect(group.commandCount == 1)
            #expect(!group.isRunning)
            #expect(group.summaryLabel == "1 thought · 1 command")
        } else {
            Issue.record("Expected leading steps segment")
        }
        if case .markdown(_, let body) = turns[1].segments[1] {
            #expect(body.contains("All 5 engines"))
        } else {
            Issue.record("Expected trailing markdown segment")
        }
    }

    @Test("Extracts <hc from=\"...\"> XML and legacy quoted sub-agent reports cleanly")
    func extractHcReportsAndStripXml() {
        let xml = """
        <hc from="worker-bridge" reach="workstation/t-codex">
        Bridge tests passed 10/10.
        </hc>
        Please review this summary.
        """
        let reports = HerdrHcParser.extractReports(from: xml)
        #expect(reports.count == 1)
        #expect(reports[0].from == "worker-bridge")
        #expect(reports[0].reach == "workstation/t-codex")
        #expect(reports[0].body == "Bridge tests passed 10/10.")
        #expect(HerdrHcParser.strippingHcXml(from: xml) == "Please review this summary.")

        let legacy = "> **From `linux-box/t-pi`** (subagent)\n> All fixtures verified.\n> Ready for review."
        let legacyReports = HerdrHcParser.extractReports(from: legacy)
        #expect(legacyReports.count == 1)
        #expect(legacyReports[0].from == "linux-box/t-pi")
        #expect(legacyReports[0].reach == "subagent")
        #expect(legacyReports[0].body == "All fixtures verified.\nReady for review.")
        #expect(HerdrHcParser.strippingHcReports(from: legacy).isEmpty)

        let legacyWithProse = "\(legacy)\n\nProceed to merge."
        #expect(HerdrHcParser.strippingHcReports(from: legacyWithProse) == "Proceed to merge.")
    }

    @Test("Sanitizes put filenames and joins uploaded attachment paths without @ prefix")
    func attachmentFilenameAndMessageLineParity() {
        #expect(HerdrChatHelpers.sanitizePutFilename("../dir/sub\\img\u{0007}1.png") == "img_1.png")
        #expect(HerdrChatHelpers.sanitizePutFilename("..") == "attachment")
        #expect(HerdrChatHelpers.sanitizePutFilename("   ") == "attachment")
        #expect(
            HerdrChatHelpers.joinMessageLines(body: "Inspect this screenshot", extras: ["/tmp/photo-1.jpg", "/tmp/log.txt"])
                == "Inspect this screenshot\n/tmp/photo-1.jpg\n/tmp/log.txt"
        )
        #expect(HerdrChatHelpers.joinMessageLines(body: "", extras: ["/tmp/photo-1.jpg"]) == "/tmp/photo-1.jpg")
    }

    @Test("Matches in-chat Find queries across CanonicalTurn prose, thinking, and tool output")
    func inChatSearchMatching() {
        let turns = [
            HerdrChatHelpers.canonicalTurn(
                for: ChatMessage(id: "u1", sessionId: "s1", role: .user, text: "Check Tailscale bridge", createdAt: "")
            ),
            HerdrChatHelpers.canonicalTurn(
                for: ChatMessage(
                    id: "a1",
                    sessionId: "s1",
                    role: .assistant,
                    text: "Looks good",
                    createdAt: "",
                    thinking: "Examining binary PTY codec",
                    tools: [MessageToolCall(id: "t1", name: "rg", output: "CREDIT_ACK_OK", status: .done)]
                )
            ),
        ]
        #expect(HerdrChatSearchMatcher.matchingTurnIDs(in: turns, query: "tailscale") == ["u1"])
        #expect(HerdrChatSearchMatcher.matchingTurnIDs(in: turns, query: "pty codec") == ["a1"])
        #expect(HerdrChatSearchMatcher.matchingTurnIDs(in: turns, query: "credit_ack") == ["a1"])
        #expect(HerdrChatSearchMatcher.matchingTurnIDs(in: turns, query: "   ").isEmpty)
    }

    @Test("Matches Desktop slash command filtering, TUI-only routing, /btw parsing, and context ring thresholds")
    func slashCommandsSideChatAndContextRing() {
        #expect(HerdrSlashCommandHelper.isTuiCommand(text: "/model", engine: "vela", loaded: false, tuiCommandNames: []))
        #expect(!HerdrSlashCommandHelper.isTuiCommand(text: "/model sonnet", engine: "vela", loaded: false, tuiCommandNames: []))
        #expect(HerdrSlashCommandHelper.shouldSkipOptimisticBubble(text: "/compact", engine: "vela"))
        #expect(!HerdrSlashCommandHelper.shouldSkipOptimisticBubble(text: "/compact", engine: "claude"))
        #expect(HerdrSlashCommandHelper.isTuiCommand(text: "/mcp", engine: "claude", loaded: false, tuiCommandNames: []))

        let parsed = HerdrSlashCommandHelper.parseBtwQuestion("/side what port is bound?")
        #expect(parsed == ParsedBtwCommand(command: "/side", question: "what port is bound?"))
        #expect(HerdrSlashCommandHelper.parseBtwQuestion("normal prompt") == nil)

        let quoted = HerdrSlashCommandHelper.quoteSideExchanges([
            (question: "Port?", answer: "4747 over Tailscale")
        ])
        #expect(quoted.contains("> **Side question:** Port?"))
        #expect(quoted.contains("> 4747 over Tailscale"))

        let items = HerdrSlashCommandHelper.menuItems(
            from: [
                HerdrSlashCommand(name: "review", description: "Run review skill", source: .skill),
                HerdrSlashCommand(name: "mcp", description: "Manage MCP servers", source: .builtin, opensTerminal: true),
            ],
            supportsSideChat: true
        )
        #expect(HerdrSlashCommandHelper.activeSlashSuggestions(draft: "/rev", items: items)?.map(\.name) == ["review"])
        #expect(HerdrSlashCommandHelper.activeSlashSuggestions(draft: "/btw hello", items: items) == nil)

        #expect(!HerdrChatHelpers.isContextUsageHigh(HerdrContextUsage(usedTokens: 70_000, maxTokens: 200_000, percent: 35)))
        #expect(HerdrChatHelpers.isContextUsageHigh(HerdrContextUsage(usedTokens: 165_000, maxTokens: 200_000, percent: 82.5)))
        #expect(HerdrChatHelpers.formatTokenCount(165_000) == "165k")
        #expect(HerdrChatHelpers.assistantLabel(for: "agy") == "Antigravity")
    }

    @Test("Encodes Slice 5 HerdrScopeRequest RPCs and decodes approval/model responses cleanly")
    func slice5WireEncodingAndDecoding() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let resolveReq = HerdrScopeRequest.resolveApproval(
            input: HerdrResolveApprovalInput(
                terminal: "t-claude",
                expectedForegroundPid: 4105,
                expectedTurn: 4,
                action: .keys(["1", "Enter"])
            )
        )
        let resolveObj = try JSONSerialization.jsonObject(with: encoder.encode(resolveReq)) as? [String: Any]
        #expect(resolveObj?["method"] as? String == "resolveApproval")
        let resolveInput = resolveObj?["input"] as? [String: Any]
        #expect(resolveInput?["expectedForegroundPid"] as? Int == 4105)
        #expect(resolveInput?["expectedTurn"] as? Int == 4)

        let okApproval = try decoder.decode(
            HerdrResolveApprovalResult.self,
            from: Data(#"{"ok":true,"via":"keys"}"#.utf8)
        )
        #expect(okApproval == .ok(via: "keys"))

        let staleApproval = try decoder.decode(
            HerdrResolveApprovalResult.self,
            from: Data(#"{"ok":false,"stale":true,"reason":"Turn changed"}"#.utf8)
        )
        #expect(staleApproval == .rejected(stale: true, reason: "Turn changed"))

        let modelReq = HerdrScopeRequest.applyModelChange(
            input: HerdrModelChangeInput(
                terminal: "t-codex",
                binding: "bind-1",
                change: .effort("high")
            )
        )
        let modelObj = try JSONSerialization.jsonObject(with: encoder.encode(modelReq)) as? [String: Any]
        #expect(modelObj?["method"] as? String == "applyModelChange")
        let changeObj = (modelObj?["input"] as? [String: Any])?["change"] as? [String: Any]
        #expect(changeObj?["kind"] as? String == "effort")
        #expect(changeObj?["effort"] as? String == "high")

        let errModelRes = try decoder.decode(
            HerdrModelChangeResult.self,
            from: Data(#"{"ok":false,"code":"stale","message":"Session moved"}"#.utf8)
        )
        #expect(errModelRes == .error(code: .stale, message: "Session moved", state: nil))

        let putReq = HerdrScopeRequest.put(terminal: "t-claude", name: "shot.png", dataBase64: "AQID")
        let putObj = try JSONSerialization.jsonObject(with: encoder.encode(putReq)) as? [String: Any]
        #expect(putObj?["method"] as? String == "put")
        #expect(putObj?["name"] as? String == "shot.png")
        #expect(putObj?["dataBase64"] as? String == "AQID")
    }
}
