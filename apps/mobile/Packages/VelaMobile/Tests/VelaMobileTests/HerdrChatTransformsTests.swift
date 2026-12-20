import Foundation
import Testing
@testable import VelaProtocol

@Suite("Herdr Chat Turn Merging, Step Folding, <hc> Reports, Slash & Slice 5 RPC Parity")
struct HerdrChatTransformsTests {
    @Test("Merges consecutive assistant steps across 5 engines and folds flat Thought + Commands")
    func mergeAssistantTurnsAndFoldSteps() {
        let step1 = ChatMessage(
            id: "a1",
            sessionId: "s1",
            role: .assistant,
            text: "Checking the SwiftPM package layout...",
            createdAt: "2026-12-20T06:00:00.000Z",
            thinking: "Let me inspect Package.swift first.",
            tools: [
                MessageToolCall(id: "t1", name: "read_file", input: .object(["path": .string("Package.swift")]), status: .running),
            ],
            durationMs: 1200
        )
        let step2 = ChatMessage(
            id: "a2",
            sessionId: "s1",
            role: .assistant,
            text: "All 5 engines (`claude`, `codex`, `pi`, `agy`, `vela`) are wired cleanly.",
            createdAt: "2026-12-20T06:00:02.000Z",
            thinking: "Everything compiled with zero errors.",
            tools: [
                MessageToolCall(id: "t1", name: "read_file", output: "ok", status: .done),
                MessageToolCall(id: "t2", name: "swift_test", output: "27/27 passed", status: .done),
            ],
            durationMs: 800
        )
        let user = ChatMessage(id: "u1", sessionId: "s1", role: .user, text: "Check all engines", createdAt: "2026-12-20T05:59:58.000Z")

        let merged = HerdrTurnMerger.mergeAssistantTurns([user, step1, step2])
        #expect(merged.count == 2)
        #expect(merged[0].id == "u1")
        #expect(merged[1].id == "a1")
        #expect(merged[1].mergedMessageIds == ["a1", "a2"])
        #expect(merged[1].message.durationMs == 2000)
        // Tool t1 status upgraded from running -> done while preserving original input.
        let t1 = merged[1].message.tools?.first(where: { $0.id == "t1" })
        #expect(t1?.status == .done)
        let expectedInput: AnyJSON = .object(["path": .string("Package.swift")])
        #expect(t1?.input == expectedInput)

        // Segments fold intermediate thoughts, commentary, and tools into one flat step group before final markdown.
        let segs = HerdrTurnMerger.segments(for: merged[1])
        #expect(segs.count == 2)
        if case .steps(let group) = segs[0] {
            #expect(group.thoughtCount == 3) // 2 thinking + 1 intermediate commentary
            #expect(group.commandCount == 2) // t1 + t2
            #expect(group.isRunning == false)
            #expect(group.summaryLabel == "3 thoughts · 2 commands")
        } else {
            Issue.record("Expected leading flat Thought + Commands step group")
        }
        if case .markdown(_, let body) = segs[1] {
            #expect(body.contains("All 5 engines"))
        } else {
            Issue.record("Expected trailing final markdown reply")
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

    @Test("Deduplicates duplicate tool IDs in single-step assistant turns without crashing")
    func singleStepDuplicateToolIdsSafe() {
        let single = ChatMessage(
            id: "a-dup",
            sessionId: "s1",
            role: .assistant,
            text: "Done.",
            createdAt: "2026-12-20T06:00:00.000Z",
            tools: [
                MessageToolCall(id: "t1", name: "bash", input: .object(["cmd": .string("swift test")]), status: .running),
                MessageToolCall(id: "t1", name: "bash", output: "32 passed", status: .done),
            ]
        )
        let merged = HerdrTurnMerger.mergeAssistantTurns([single])
        #expect(merged.count == 1)
        let segs = HerdrTurnMerger.segments(for: merged[0])
        #expect(segs.count == 2)
        if case .steps(let group) = segs[0] {
            #expect(group.commandCount == 1)
            if case .tool(let call) = group.items.first {
                #expect(call.status == .done)
                #expect(call.input == .object(["cmd": .string("swift test")]))
                #expect(call.output == "32 passed")
            } else {
                Issue.record("Expected deduplicated tool item")
            }
        } else {
            Issue.record("Expected leading steps segment")
        }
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

    @Test("Matches in-chat Find queries across user text, assistant prose, thinking, and tool output")
    func inChatSearchMatching() {
        let turns = HerdrTurnMerger.mergeAssistantTurns([
            ChatMessage(id: "u1", sessionId: "s1", role: .user, text: "Check Tailscale bridge", createdAt: ""),
            ChatMessage(
                id: "a1",
                sessionId: "s1",
                role: .assistant,
                text: "Looks good",
                createdAt: "",
                thinking: "Examining binary PTY codec",
                tools: [MessageToolCall(id: "t1", name: "rg", output: "CREDIT_ACK_OK", status: .done)]
            ),
        ])
        #expect(HerdrChatSearchMatcher.matchingTurnIDs(in: turns, query: "tailscale") == ["u1"])
        #expect(HerdrChatSearchMatcher.matchingTurnIDs(in: turns, query: "pty codec") == ["a1"])
        #expect(HerdrChatSearchMatcher.matchingTurnIDs(in: turns, query: "credit_ack") == ["a1"])
        #expect(HerdrChatSearchMatcher.matchingTurnIDs(in: turns, query: "   ").isEmpty)
    }

    @Test("Matches Desktop slash command filtering, TUI-only routing, /btw parsing, and context ring thresholds")
    func slashCommandsSideChatAndContextRing() {
        // Vela bare `/model` opens TUI; `/model sonnet` runs inline without optimistic bubble.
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

    @Test("Encodes Slice 5 HerdrScopeRequest RPCs and decodes approval/model responses with exact Desktop parity")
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
