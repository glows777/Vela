import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Slice F3: Host Display Segments, Deleted Swift Lexers & Wave A/B/C Herdr Parity")
struct HerdrParityWaveTests {
    private static var mobileRootURL: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // VelaMobileTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // VelaMobile
            .deletingLastPathComponent() // Packages
            .deletingLastPathComponent() // apps/mobile
    }

    // MARK: - Hard Exit Gate: 0 Swift MDX Lexers & 0 WebKit/WKWebView Imports

    @Test("Deleted 1,144L Swift MDX byte-lexer files stay absent and apps/mobile has 0 WebKit/WKWebView imports")
    func deletedLexersAndZeroWebKitGuard() throws {
        let protocolDir = Self.mobileRootURL.appendingPathComponent("Packages/VelaMobile/Sources/VelaProtocol")
        let forbiddenFiles = [
            "IntelligentUIMdxDetector.swift",
            "IntelligentUIMdxExpr.swift",
            "IntelligentUIMdxStreamMask.swift",
        ]
        for name in forbiddenFiles {
            let path = protocolDir.appendingPathComponent(name).path
            #expect(!FileManager.default.fileExists(atPath: path), "Forbidden Swift MDX lexer file still exists: \(name)")
        }

        // Verify IntelligentUIValidation.swift no longer contains VelaUiFenceSplitter.
        let validationSrc = try String(
            contentsOf: protocolDir.appendingPathComponent("IntelligentUIValidation.swift"),
            encoding: .utf8
        )
        #expect(!validationSrc.contains("VelaUiFenceSplitter"))
        #expect(!validationSrc.contains("hasVelaMdxSignal"))
        #expect(!validationSrc.contains("maskStreamingPreMdxText"))

        // Verify strictly 0 WebKit / WKWebView imports across all mobile Swift sources.
        let sourceRoots = [
            Self.mobileRootURL.appendingPathComponent("Packages/VelaMobile/Sources"),
            Self.mobileRootURL.appendingPathComponent("Vela"),
        ]
        for root in sourceRoots {
            let enumerator = try #require(FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil))
            for case let fileURL as URL in enumerator where fileURL.pathExtension == "swift" {
                let src = try String(contentsOf: fileURL, encoding: .utf8)
                for line in src.components(separatedBy: .newlines) {
                    let trimmed = line.trimmingCharacters(in: .whitespaces)
                    if trimmed.hasPrefix("//") { continue }
                    #expect(!trimmed.hasPrefix("import WebKit"), "Forbidden WebKit import in \(fileURL.lastPathComponent)")
                    #expect(!trimmed.contains("WKWebView("), "Forbidden WKWebView usage in \(fileURL.lastPathComponent)")
                }
            }
        }
    }

    // MARK: - Wave A/B/C HerdrScopeRequest RPC Encoding

    @Test("Encodes all Wave A/B/C HerdrScopeRequest methods matching host Zod contracts")
    func waveRpcEncoding() throws {
        let encoder = JSONEncoder()

        func encodeDict(_ req: HerdrScopeRequest) throws -> [String: Any] {
            let data = try encoder.encode(req)
            return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }

        let rewindList = try encodeDict(.listRewindPoints(terminal: "t-1"))
        #expect(rewindList["method"] as? String == "listRewindPoints")
        #expect(rewindList["terminal"] as? String == "t-1")

        let rewindPrev = try encodeDict(.previewRewind(terminal: "t-1", messageId: "m-2"))
        #expect(rewindPrev["method"] as? String == "previewRewind")
        #expect(rewindPrev["messageId"] as? String == "m-2")

        let rewindExec = try encodeDict(.executeRewind(input: HerdrRewindInput(terminal: "t-1", messageId: "m-2", mode: .both)))
        #expect(rewindExec["method"] as? String == "executeRewind")
        let execInput = try #require(rewindExec["input"] as? [String: Any])
        #expect(execInput["mode"] as? String == "both")

        let branch = try encodeDict(.branchSession(input: HerdrBranchInput(terminal: "t-1", messageId: "m-2", mode: .after)))
        #expect(branch["method"] as? String == "branchSession")

        let sched = try encodeDict(.setScheduledSend(input: HerdrSetScheduledSendInput(terminal: "t-1", text: "Continue", sendAt: 1_766_300_000_000)))
        #expect(sched["method"] as? String == "setScheduledSend")
        let schedInput = try #require(sched["input"] as? [String: Any])
        #expect(schedInput["text"] as? String == "Continue")

        #expect(try encodeDict(.cancelScheduledSend(terminal: "t-1"))["method"] as? String == "cancelScheduledSend")
        #expect(try encodeDict(.sendScheduledNow(terminal: "t-1"))["method"] as? String == "sendScheduledNow")

        #expect(try encodeDict(.archiveTerminal(terminal: "t-1"))["method"] as? String == "archiveTerminal")
        #expect(try encodeDict(.listArchivedChats)["method"] as? String == "listArchivedChats")
        let archTranscript = try encodeDict(.getArchivedTranscript(archiveId: "arc-1"))
        #expect(archTranscript["method"] as? String == "getArchivedTranscript")
        #expect(archTranscript["archiveId"] as? String == "arc-1")
        #expect(try encodeDict(.loadEarlierArchivedTranscript(archiveId: "arc-1"))["method"] as? String == "loadEarlierArchivedTranscript")
        #expect(try encodeDict(.reopenArchivedChat(archiveId: "arc-1"))["method"] as? String == "reopenArchivedChat")
        #expect(try encodeDict(.forgetArchivedChat(archiveId: "arc-1"))["method"] as? String == "forgetArchivedChat")

        let search = try encodeDict(.searchTranscripts(input: HerdrTranscriptSearchInput(query: "tailscale", limit: 25, includeFinished: true)))
        #expect(search["method"] as? String == "searchTranscripts")
        let searchInput = try #require(search["input"] as? [String: Any])
        #expect(searchInput["query"] as? String == "tailscale")
        #expect(searchInput["limit"] as? Int == 25)

        #expect(try encodeDict(.sleepTerminal(terminal: "t-1"))["method"] as? String == "sleepTerminal")
        #expect(try encodeDict(.wakeTerminal(terminal: "t-1"))["method"] as? String == "wakeTerminal")
        #expect(try encodeDict(.resumeTerminal(terminal: "t-1"))["method"] as? String == "resumeTerminal")

        let readScreen = try encodeDict(.readScreen(terminal: "t-sub", styled: false))
        #expect(readScreen["method"] as? String == "readScreen")
        #expect(readScreen["terminal"] as? String == "t-sub")
        #expect(readScreen["styled"] as? Bool == false)
    }

    // MARK: - AlignPrompt Helpers

    @Test("HerdrApprovalHelpers merges scrolled numbered windows, folds long commands, and encodes promptKey")
    func alignPromptHelpers() {
        let prev = HerdrParsedApproval(
            kind: .question,
            mode: .numbered,
            title: "Select model",
            screen: "",
            options: [
                HerdrApprovalOption(label: "Sonnet", keys: ["1"], number: "1", selected: true),
                HerdrApprovalOption(label: "Opus", keys: ["2"], number: "2", selected: false),
            ],
            moreBelow: 2
        )
        let next = HerdrParsedApproval(
            kind: .question,
            mode: .numbered,
            title: "Select model",
            screen: "",
            options: [
                HerdrApprovalOption(label: "Opus", keys: ["2"], number: "2", selected: false),
                HerdrApprovalOption(label: "Haiku", keys: ["3"], number: "3", selected: true),
                HerdrApprovalOption(label: "Codex", keys: ["4"], number: "4", selected: false),
            ],
            moreAbove: 1
        )

        let merged = HerdrApprovalHelpers.mergeScrolledApproval(previous: prev, current: next)
        #expect(merged?.options?.count == 4)
        #expect(merged?.options?.map(\.label) == ["Sonnet", "Opus", "Haiku", "Codex"])
        #expect(merged?.moreAbove == nil)
        #expect(merged?.moreBelow == nil)
        #expect(merged?.cursor == 2)

        let longCmd = (0..<20).map { "echo step-\($0)" }.joined(separator: "\n")
        let ctx = HerdrApprovalContext(title: "Bash", detail: ["Run deploy"], command: longCmd, notes: [], clipped: true)
        let formatted = HerdrApprovalHelpers.formattedCommandText(for: ctx)
        #expect(formatted?.hasPrefix("⋯\n") == true)
        #expect(HerdrApprovalHelpers.countCommandDisplayRows(formatted ?? "") > HerdrApprovalHelpers.commandFoldLineThreshold)

        let key = HerdrApprovalHelpers.encodeApprovalPromptKey(merged!)
        #expect(key.contains("Select model"))
        #expect(key.contains("Codex"))
    }

    // MARK: - Subagents & Turn Changes Extraction

    @Test("HerdrSubagentExtractor discovers tool & child-terminal subagents and strips ANSI escapes")
    func subagentExtractionAndAnsiStrip() {
        let toolCall = MessageToolCall(
            id: "sub-1",
            name: "mcp__tools:invoke_subagent",
            input: .object([
                "description": .string("Audit Bridge RPCs"),
                "subagent_type": .string("reviewer"),
                "prompt": .string("Inspect all 92 Bridge RPCs"),
            ]),
            output: "All 92 verified.",
            durationMs: 4_200,
            status: .done
        )
        let turn = CanonicalTurn(
            id: "a-1",
            message: ChatMessage(
                id: "a-1",
                sessionId: "t-parent",
                role: .assistant,
                text: "Delegated.",
                createdAt: "2026-12-26T10:00:00.000Z",
                tools: [toolCall]
            ),
            mergedMessageIds: ["a-1"],
            segments: []
        )
        let childTerm = HerdrTerminal(
            address: "t-child",
            engine: "codex",
            title: "Subagent Worker",
            state: "live",
            parent: "t-parent",
            status: HerdrStatus(state: "working", app: "codex")
        )
        let snapshot = HerdrSnapshot(connection: .connected, terminals: [childTerm])

        let extracted = HerdrSubagentExtractor.extract(
            from: [turn],
            isWorking: true,
            snapshot: snapshot,
            parentAddress: "t-parent"
        )
        #expect(extracted.count == 2)
        #expect(extracted[0].title == "Audit Bridge RPCs")
        #expect(extracted[0].agentKind == "reviewer")
        #expect(extracted[0].status == .done)
        #expect(extracted[1].childTerminalAddress == "t-child")
        #expect(extracted[1].status == .running)

        let rawAnsi = "\u{001B}[32mPASS\u{001B}[0m \u{001B}]0;title\u{0007}ok"
        #expect(HerdrSubagentExtractor.stripAnsi(rawAnsi) == "PASS ok")
    }

    @Test("HerdrTurnChangesExtractor aggregates edit, write, and apply_patch hunks accurately")
    func turnChangesAggregation() {
        let editTool = MessageToolCall(
            id: "e-1",
            name: "edit_file",
            input: .object([
                "path": .string("/repo/src/app.swift"),
                "old_string": .string("let a = 1\nlet b = 2"),
                "new_string": .string("let a = 1\nlet b = 20\nlet c = 30"),
            ]),
            status: .done
        )
        let patchTool = MessageToolCall(
            id: "p-1",
            name: "apply_patch",
            input: .string("""
            *** Begin Patch
            *** Update File: /repo/src/util.swift
            @@
             let x = 1
            -let y = 2
            +let y = 3
            +let z = 4
            *** End Patch
            """),
            status: .done
        )
        let writeTool = MessageToolCall(
            id: "w-1",
            name: "write_file",
            input: .object([
                "file_path": .string("/repo/README.md"),
                "content": .string("# Title\nBody"),
            ]),
            status: .done
        )
        let turn = CanonicalTurn(
            id: "a-changes",
            message: ChatMessage(
                id: "a-changes",
                sessionId: "t-1",
                role: .assistant,
                text: "Updated files.",
                createdAt: "",
                tools: [editTool, patchTool, writeTool]
            ),
            mergedMessageIds: ["a-changes"],
            segments: []
        )

        let summary = HerdrTurnChangesExtractor.collect(from: turn)
        #expect(summary.files.count == 3)
        #expect(summary.totalAdded == 6) // 2 + 2 + 2
        #expect(summary.totalRemoved == 2) // 1 + 1 + 0

        let rel = HerdrTurnChangesExtractor.relativeDisplayPath("/repo/src/app.swift", workspaceRoot: "/repo")
        #expect(rel.rel == "src/app.swift")
        #expect(rel.dir == "src")
        #expect(rel.base == "app.swift")

        let diffLines = HerdrTurnChangesExtractor.previewLines(for: summary.files[0].hunks[0])
        #expect(diffLines.contains(where: { $0.kind == .remove && $0.text == "let b = 2" }))
        #expect(diffLines.contains(where: { $0.kind == .add && $0.text == "let c = 30" }))
    }

    // MARK: - ByWord Smooth Streaming Reveal & Cross-Machine Search Spans

    @Test("StreamingRevealPacer snaps on Latin words, standalone CJK, inline links, and Reduce Motion instant snap")
    func byWordStreamingRevealPacer() {
        var pacer = StreamingRevealPacer()
        let text = "Hello world 你好世界 see [Vela](https://vela.example) now"
        pacer.setTarget(text, snap: false, streaming: true, nowMs: 0)

        // Initial word paint reveals complete first word + trailing space.
        #expect(pacer.currentText == "Hello ")
        #expect(pacer.isAnimating)

        // Advance frame by frame; never split a Latin word or flash a half-open `](https://...` link.
        var steps = 0
        while pacer.isAnimating && steps < 200 {
            let res = pacer.step(dtMs: 16)
            #expect(!res.text.contains("](https://vela.ex") || res.text.contains("](https://vela.example)"))
            steps += 1
        }
        #expect(pacer.currentText == text)
        #expect(!pacer.isAnimating)

        // Reduce Motion / snap=true reveals 100% immediately in 0 ticks.
        var reducedPacer = StreamingRevealPacer()
        reducedPacer.setTarget(text, snap: true, streaming: true, nowMs: 0)
        #expect(reducedPacer.currentText == text)
        #expect(!reducedPacer.isAnimating)

        // Standalone CJK unit boundary test.
        let cjk = "你好世界"
        let firstUnitEnd = StreamingRevealPacer.snapWordRevealBoundary(in: cjk, targetIndex: 1)
        #expect(firstUnitEnd == 1)
    }

    @Test("HerdrTranscriptSearchHelpers triggers on 2+ Latin or 1+ CJK chars and splits case/diacritic-insensitive highlights")
    func crossMachineSearchHelpers() {
        #expect(!HerdrTranscriptSearchHelpers.shouldSearch(""))
        #expect(!HerdrTranscriptSearchHelpers.shouldSearch("a"))
        #expect(HerdrTranscriptSearchHelpers.shouldSearch("ab"))
        #expect(HerdrTranscriptSearchHelpers.shouldSearch("中"))

        let spans = HerdrTranscriptSearchHelpers.splitHighlightSpans(
            text: "Deploy Café Bridge over Tailscale",
            query: "cafe tailscale"
        )
        let matched = spans.filter(\.isMatch).map(\.text)
        #expect(matched == ["Café", "Tailscale"])
    }

    @Test("Host-projected user displayText and plainPreview integrate with HerdrChatSearchMatcher and SafeMarkdownGuard.prepareHostProse")
    func hostDisplayTextAndPlainPreviewSearch() {
        let userTurn = CanonicalTurn(
            id: "u-1",
            message: ChatMessage(
                id: "u-1",
                sessionId: "t-1",
                role: .user,
                text: "Run benchmark\n\n[For this turn only: use intelligent-ui]",
                createdAt: ""
            ),
            mergedMessageIds: ["u-1"],
            segments: [],
            displayText: "Run benchmark",
            plainPreview: "Run benchmark"
        )
        #expect(userTurn.resolvedDisplayText == "Run benchmark")
        #expect(HerdrChatSearchMatcher.matchingTurnIDs(in: [userTurn], query: "benchmark") == ["u-1"])

        // prepareHostProse keeps math enabled when host reports hasMath == true and protects unsafe schemes.
        let hostProse = SafeMarkdownGuard.prepareHostProse(
            "Area $A = \\pi r^2$ and ![bad](file:///etc/passwd)",
            hasMath: true,
            baseId: "h-prose"
        )
        #expect(hostProse.count == 1)
        if case .rich(let md, let enableMath) = hostProse[0] {
            #expect(enableMath == true)
            #expect(!md.contains("file:///etc/passwd"))
        } else {
            Issue.record("Expected sanitized .rich host prose chunk")
        }
    }

    @Test("SafeMarkdownGuard.prepareHostProse stays strictly O(N) on pathological angle-image tails and preserves inline code & container-nested fences")
    func hostProseSanitizerLinearTimeAndParity() {
        // 1. Pathological `![a](<` x 16,000 + `)>` must run in O(N) without quadratic freeze.
        let adversarial = String(repeating: "![a](<", count: 16_000) + ")>"
        let t0 = CFAbsoluteTimeGetCurrent()
        let sanitized = SafeMarkdownGuard.sanitizeUnsafeImageSchemes(adversarial)
        let elapsedMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000.0
        #expect(sanitized == adversarial)
        #expect(elapsedMs < 500.0, "Expected linear-time image sanitizer (<500ms), got \(elapsedMs)ms")

        // 2. Inline code spans are preserved byte-for-byte while real unsafe images outside code are neutralized.
        let inlineCode = "Run `![img](file:///etc/passwd)` in tests."
        let inlineSegs = SafeMarkdownGuard.prepareHostProse(inlineCode, hasMath: false)
        #expect(inlineSegs == [.rich(inlineCode, enableMath: false)])

        let mixed = "Keep ``![safe](file:///a)`` and drop ![bad](file:///b)."
        let mixedSanitized = SafeMarkdownGuard.sanitizeUnsafeImageSchemes(mixed)
        #expect(mixedSanitized == "Keep ``![safe](file:///a)`` and drop bad.")

        // 3. Container-nested blockquote & list code fences are preserved verbatim (matching H1 prose-guard).
        let quotedFence = "> ```md\n> ![img](file:///etc/passwd)\n> ```"
        #expect(SafeMarkdownGuard.prepareHostProse(quotedFence, hasMath: false) == [.rich(quotedFence, enableMath: false)])

        let listFence = "- ```md\n  ![img](file:///etc/passwd)\n  ```"
        #expect(SafeMarkdownGuard.prepareHostProse(listFence, hasMath: false) == [.rich(listFence, enableMath: false)])

        // 4. After closing the blockquote fence, subsequent unfenced unsafe images are still sanitized.
        let afterQuoteFence = "> ```md\n> ![inside](file:///keep)\n> ```\n\n![outside](file:///drop)"
        let afterSanitized = SafeMarkdownGuard.sanitizeUnsafeImageSchemes(afterQuoteFence)
        #expect(afterSanitized.contains("![inside](file:///keep)"))
        #expect(!afterSanitized.contains("file:///drop"))
        #expect(afterSanitized.hasSuffix("\n\noutside"))

        // 5. Angle-bracketed unsafe vs safe images still sanitize properly.
        #expect(SafeMarkdownGuard.sanitizeUnsafeImageSchemes("![x](<file:///etc/passwd>)") == "x")
        #expect(SafeMarkdownGuard.sanitizeUnsafeImageSchemes("![ok](<https://example.com/a.png>)") == "![ok](<https://example.com/a.png>)")
    }

    @Test("HerdrRewindGating honestly gates 5 engines, remote SSH, agy native both without Git snapshot, and vela code-only")
    func rewindAndBranchHonestEngineGating() {
        for engine in ["claude", "codex", "pi"] {
            #expect(HerdrRewindGating.isNativeRewindEngine(engine))
            #expect(HerdrRewindGating.isConversationResendEngine(engine))
            #expect(HerdrRewindGating.isBranchableEngine(engine))
        }
        #expect(HerdrRewindGating.isNativeRewindEngine("agy"))
        #expect(HerdrRewindGating.isNativeRewindEngine("Antigravity"))
        #expect(HerdrRewindGating.isConversationResendEngine("agy"))
        #expect(!HerdrRewindGating.isBranchableEngine("agy"))

        #expect(HerdrRewindGating.isNativeRewindEngine("vela"))
        #expect(!HerdrRewindGating.isConversationResendEngine("vela"))
        #expect(!HerdrRewindGating.isBranchableEngine("vela"))

        #expect(!HerdrRewindGating.isNativeRewindEngine("shell"))
        #expect(!HerdrRewindGating.isConversationResendEngine("shell"))
        #expect(!HerdrRewindGating.isBranchableEngine("shell"))

        // Remote SSH, working, blocked, and finished terminals never enable rewind/resend/branch.
        #expect(!HerdrRewindGating.canRewind(engine: "claude", isLocal: false, isLive: true, isWorking: false, isBlocked: false))
        #expect(!HerdrRewindGating.canBranch(engine: "claude", isLocal: false, isLive: true, isWorking: false, isBlocked: false))
        #expect(!HerdrRewindGating.canConversationResend(engine: "claude", isLocal: false, isLive: true, isWorking: false, isBlocked: false))
        #expect(!HerdrRewindGating.canRewind(engine: "agy", isLocal: true, isLive: true, isWorking: true, isBlocked: false))
        #expect(!HerdrRewindGating.canRewind(engine: "agy", isLocal: true, isLive: true, isWorking: false, isBlocked: true))
        #expect(HerdrRewindGating.canRewind(engine: "agy", isLocal: true, isLive: true, isWorking: false, isBlocked: false))
        #expect(!HerdrRewindGating.canBranch(engine: "agy", isLocal: true, isLive: true, isWorking: false, isBlocked: false))
        #expect(HerdrRewindGating.canRewind(engine: "vela", isLocal: true, isLive: true, isWorking: false, isBlocked: false))
        #expect(!HerdrRewindGating.canConversationResend(engine: "vela", isLocal: true, isLive: true, isWorking: false, isBlocked: false))
        #expect(!HerdrRewindGating.canBranch(engine: "vela", isLocal: true, isLive: true, isWorking: false, isBlocked: false))

        // agy non-git point (`modes: [.both]`, `canRestoreCode: false`) must NOT block on Git diff preview.
        let agyNonGitPoint = HerdrRewindPoint(
            id: "agy:s1:L3",
            text: "Edit app.ts",
            canRestoreCode: false,
            modes: [.both]
        )
        #expect(!HerdrRewindGating.expectsCodePreview(mode: .both, point: agyNonGitPoint))
        #expect(HerdrRewindGating.isNativeCodeRewindWithoutPreview(mode: .both, point: agyNonGitPoint))
        #expect(HerdrRewindGating.checkpointBadgeKind(for: agyNonGitPoint) == .codeAndChat)

        // Codex/Claude point with `canRestoreCode: true` still requires preview before enabling Submit.
        let codexCodePoint = HerdrRewindPoint(
            id: "codex:s1:L5",
            text: "Fix bug",
            canRestoreCode: true,
            modes: [.both, .conversation, .code]
        )
        #expect(HerdrRewindGating.expectsCodePreview(mode: .both, point: codexCodePoint))
        #expect(!HerdrRewindGating.isNativeCodeRewindWithoutPreview(mode: .both, point: codexCodePoint))

        // Single-core Vela code-only point shows `.codeOnly` badge.
        let velaCodeOnlyPoint = HerdrRewindPoint(
            id: "vu2",
            text: "Run tests",
            canRestoreCode: true,
            modes: [.code]
        )
        #expect(HerdrRewindGating.checkpointBadgeKind(for: velaCodeOnlyPoint) == .codeOnly)

        // Agy non-git conversation disabled subtitle explains Git repo requirement.
        let agyHint = VelaL10n.rewindModeSubtitle(.conversation, available: false, agent: "agy", locale: Locale(identifier: "en"))
        #expect(agyHint.contains("Git repository"))
    }

    @Test("Slice 1 (G1, G2, G10): ChatBusy arbitration, empty approval guard, Write-in placeholder detection, and [150,350,700,1500]ms follow-up identity")
    @MainActor
    func slice1ApprovalArbitrationWriteInAndFollowUp() {
        // G2: Write-in... / Write-in… / Write-in reply* recognized as free-text placeholders
        for label in ["Write-in...", "Write-in…", "Write-in reply", "Write-in reply..."] {
            #expect(HerdrApprovalHelpers.isAgyWriteInLabel(label))
            #expect(HerdrApprovalHelpers.isFreeTextPlaceholderLabel(label))
        }
        #expect(HerdrApprovalHelpers.isFreeTextPlaceholderLabel("Type something."))
        #expect(!HerdrApprovalHelpers.isFreeTextPlaceholderLabel("Custom answer"))

        // G10: Multi-question follow-up poll delays and same-ask identity
        #expect(HerdrApprovalHelpers.followUpPollDelaysMs == [150, 350, 700, 1500])
        let q1Shut = HerdrParsedApproval(
            kind: .question,
            mode: .numbered,
            title: "Question 1/2: Which colour?",
            screen: "",
            options: [
                HerdrApprovalOption(label: "Red", keys: ["1"], number: "1"),
                HerdrApprovalOption(label: "Write-in...", keys: ["2"], number: "2", freeText: true),
            ]
        )
        let q1Open = HerdrParsedApproval(
            kind: .question,
            mode: .numbered,
            title: "Question 1/2: Which colour?",
            screen: "",
            options: [
                HerdrApprovalOption(label: "Red", keys: ["1"], number: "1"),
                HerdrApprovalOption(label: "Write-in reply...", keys: ["2"], number: "2", freeText: true),
            ]
        )
        let q2 = HerdrParsedApproval(
            kind: .question,
            mode: .numbered,
            title: "Question 2/2: Which size?",
            screen: "",
            options: [
                HerdrApprovalOption(label: "Small", keys: ["1"], number: "1"),
                HerdrApprovalOption(label: "Large", keys: ["2"], number: "2"),
            ]
        )
        #expect(HerdrApprovalHelpers.isSameAskPrompt(q1Shut, q1Open))
        #expect(!HerdrApprovalHelpers.isSameAskPrompt(q1Shut, q2))

        // G1: Empty approval guard
        let emptyNumbered = HerdrParsedApproval(kind: .permission, mode: .numbered, title: "", screen: "  ", options: [])
        #expect(HerdrApprovalHelpers.isEmptyApproval(nil))
        #expect(HerdrApprovalHelpers.isEmptyApproval(emptyNumbered))
        #expect(!HerdrApprovalHelpers.isEmptyApproval(emptyNumbered, errorMessage: "Screen unreachable"))
        #expect(!HerdrApprovalHelpers.isEmptyApproval(q1Shut))

        // G1: ChatBusy transcript arbitration
        let now = Date(timeIntervalSince1970: 1_798_500_000)
        let fmt = ISO8601DateFormatter()
        let userRecent = ChatMessage(
            id: "u1",
            sessionId: "s1",
            role: .user,
            text: "Build project",
            createdAt: fmt.string(from: now.addingTimeInterval(-5))
        )
        let settledTool = ChatMessage(
            id: "a-settled",
            blocks: [
                .text(text: "Running check", index: 0, commentary: true),
                .tool(id: "t1", index: 1),
            ],
            sessionId: "s1",
            role: .assistant,
            text: "Running check",
            createdAt: fmt.string(from: now.addingTimeInterval(-2)),
            tools: [MessageToolCall(id: "t1", name: "Bash", status: .done)]
        )
        let pendingTool = ChatMessage(
            id: "a-pending",
            blocks: [.tool(id: "t2", index: 0)],
            sessionId: "s1",
            role: .assistant,
            text: "",
            createdAt: fmt.string(from: now.addingTimeInterval(-2)),
            tools: [MessageToolCall(id: "t2", name: "Bash", status: .pending)]
        )
        let finalAnswer = ChatMessage(
            id: "a-done",
            blocks: [.text(text: "1. Done\n2. Verified", index: 0, commentary: false)],
            sessionId: "s1",
            role: .assistant,
            text: "1. Done\n2. Verified",
            createdAt: fmt.string(from: now.addingTimeInterval(-1))
        )
        let slashEcho = ChatMessage(
            id: "herdr-slash-echo:cost",
            sessionId: "s1",
            role: .system,
            text: "/cost\n\n$0.01",
            createdAt: fmt.string(from: now)
        )
        let staleUser = ChatMessage(
            id: "u-old",
            sessionId: "s1",
            role: .user,
            text: "Old",
            createdAt: fmt.string(from: now.addingTimeInterval(-660))
        )

        #expect(HerdrApprovalHelpers.isChatBusy(messages: [userRecent], now: now))
        #expect(HerdrApprovalHelpers.isChatBusy(messages: [userRecent, settledTool], now: now))
        #expect(!HerdrApprovalHelpers.isChatBusy(messages: [userRecent, pendingTool], now: now))
        #expect(!HerdrApprovalHelpers.isChatBusy(messages: [userRecent, pendingTool, slashEcho], now: now))
        #expect(!HerdrApprovalHelpers.isChatBusy(messages: [userRecent, finalAnswer], now: now))
        #expect(!HerdrApprovalHelpers.isChatBusy(messages: [staleUser], now: now))

        // G1: boxShows + ChatBusy + screenAsk + sendRefusedBlocked arbitration
        let blockedAgy = HerdrTerminal(
            address: "t1md",
            engine: "agy",
            title: "cicd",
            state: "live",
            turn: 114,
            status: HerdrStatus(state: "blocked", app: "agy"),
            statusMs: 9_000
        )
        let checkedKey = HerdrApprovalHelpers.blockedObservationKey(for: blockedAgy)

        // When getApproval settled to nil (`boxShows == true`), effective blocked is false!
        #expect(
            !HerdrApprovalHelpers.isEffectivelyBlocked(
                terminal: blockedAgy,
                approvalSnapshot: nil,
                approvalCheckedKey: checkedKey,
                now: now
            )
        )
        #expect(
            !HerdrApprovalHelpers.isEffectivelyWorking(
                terminal: blockedAgy,
                approvalSnapshot: nil,
                approvalCheckedKey: checkedKey,
                now: now
            )
        )

        // When recent user message is <10m old (`ChatBusy == true`) and no screenAsk, effective working is true and blocked is false!
        #expect(
            !HerdrApprovalHelpers.isEffectivelyBlocked(
                terminal: blockedAgy,
                approvalSnapshot: nil,
                approvalCheckedKey: nil,
                messages: [userRecent],
                now: now
            )
        )
        #expect(
            HerdrApprovalHelpers.isEffectivelyWorking(
                terminal: blockedAgy,
                approvalSnapshot: nil,
                approvalCheckedKey: nil,
                messages: [userRecent],
                now: now
            )
        )

        // When screenAsk dialog is present, blocked wins immediately even over ChatBusy!
        let snap = HerdrApprovalSnapshot(
            address: "t1md",
            foregroundPid: 100,
            turn: 114,
            statusKind: .question,
            parsed: q1Shut,
            observedAtMs: 9_000
        )
        #expect(
            HerdrApprovalHelpers.isEffectivelyBlocked(
                terminal: blockedAgy,
                approvalSnapshot: snap,
                approvalCheckedKey: nil,
                messages: [userRecent],
                now: now
            )
        )
        #expect(
            !HerdrApprovalHelpers.isEffectivelyWorking(
                terminal: blockedAgy,
                approvalSnapshot: snap,
                approvalCheckedKey: nil,
                messages: [userRecent],
                now: now
            )
        )

        // Even an `.inlineTerminal` fallback snapshot (e.g. device-code auth screen) stays blocked during ChatBusy!
        let inlineFallbackSnap = HerdrApprovalSnapshot(
            address: "t1md",
            foregroundPid: 100,
            turn: 114,
            statusKind: .auth,
            parsed: HerdrParsedApproval(
                kind: .auth,
                mode: .inlineTerminal,
                title: "Authenticate device",
                screen: "Open https://example.com/device"
            ),
            observedAtMs: 9_000
        )
        #expect(
            HerdrApprovalHelpers.isEffectivelyBlocked(
                terminal: blockedAgy,
                approvalSnapshot: inlineFallbackSnap,
                approvalCheckedKey: nil,
                messages: [userRecent],
                now: now
            )
        )
        #expect(
            !HerdrApprovalHelpers.isEffectivelyWorking(
                terminal: blockedAgy,
                approvalSnapshot: inlineFallbackSnap,
                approvalCheckedKey: nil,
                messages: [userRecent],
                now: now
            )
        )

        // When send was refused with `is blocked`, blocked wins immediately even if snapshot is nil!
        #expect(HerdrApprovalHelpers.isBlockedSendRefusal("t1md is blocked (permission)"))
        #expect(
            HerdrApprovalHelpers.isEffectivelyBlocked(
                terminal: blockedAgy,
                approvalSnapshot: nil,
                approvalCheckedKey: checkedKey,
                sendRefusedBlocked: true,
                now: now
            )
        )

    // MARK: - Unified App + Native TUI Waiting Queue RPCs & Gating

    @Test("Encodes follow-up & native TUI queue RPCs and decodes native/editable/canSendNow summaries")
    func queueRpcAndHelpers() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        func encodeDict(_ req: HerdrScopeRequest) throws -> [String: Any] {
            let data = try encoder.encode(req)
            return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }

        let enqueue = try encodeDict(
            .enqueueMessage(input: HerdrEnqueueMessageInput(terminal: "t-1", text: "Run lint"))
        )
        #expect(enqueue["method"] as? String == "enqueueMessage")
        #expect((enqueue["input"] as? [String: Any])?["text"] as? String == "Run lint")

        let steer = try encodeDict(
            .steerMessage(input: HerdrSteerMessageInput(terminal: "t-1", text: "Stop and check"))
        )
        #expect(steer["method"] as? String == "steerMessage")

        let sendNow = try encodeDict(
            .sendQueuedNow(input: HerdrSendQueuedNowInput(terminal: "t-1", id: "native:0"))
        )
        #expect(sendNow["method"] as? String == "sendQueuedNow")
        #expect((sendNow["input"] as? [String: Any])?["id"] as? String == "native:0")

        let take = try encodeDict(
            .takeQueuedMessage(input: HerdrQueueItemInput(terminal: "t-1", id: "native:0"))
        )
        #expect(take["method"] as? String == "takeQueuedMessage")
        #expect((take["input"] as? [String: Any])?["id"] as? String == "native:0")

        let remove = try encodeDict(
            .removeQueuedMessage(input: HerdrQueueItemInput(terminal: "t-1", id: "hq-1"))
        )
        #expect(remove["method"] as? String == "removeQueuedMessage")

        let clear = try encodeDict(.clearQueue(terminal: "t-1"))
        #expect(clear["method"] as? String == "clearQueue")
        #expect(clear["terminal"] as? String == "t-1")

        let wireJson = """
        {
          "items": [
            {
              "id": "native:0",
              "text": "Fix flaky test",
              "createdAt": 1766300000000,
              "attachments": [{ "name": "screen.png", "isImage": true, "size": 512 }],
              "native": true,
              "editable": false,
              "canSendNow": false
            },
            {
              "id": "hq-1",
              "text": "App queued follow-up",
              "createdAt": 1766300001000,
              "attachments": []
            }
          ],
          "paused": false
        }
        """.data(using: .utf8)!
        let decoded = try decoder.decode(HerdrTerminalQueueState.self, from: wireJson)
        #expect(decoded.items.count == 2)
        #expect(decoded.items[0].native == true)
        #expect(decoded.items[0].editable == false)
        #expect(decoded.items[0].canSendNow == false)
        #expect(!HerdrQueueHelpers.canSendItemNow(decoded.items[0], isBlocked: false, isWorking: true, isBusy: false))
        #expect(!HerdrQueueHelpers.canEditItem(decoded.items[0], isBlocked: false, isBusy: false))
        #expect(HerdrQueueHelpers.canSendItemNow(decoded.items[1], isBlocked: false, isWorking: true, isBusy: false))
        #expect(HerdrQueueHelpers.canEditItem(decoded.items[1], isBlocked: true, isBusy: false))
        #expect(HerdrQueueHelpers.appItemCount(in: decoded) == 1)
        #expect(!HerdrQueueHelpers.shouldShowClear(in: decoded))

        // Draft + attachment prepend restoration keeps current composer draft below recalled item.
        #expect(HerdrQueueHelpers.restoreDraft(taken: "First prompt", current: "") == "First prompt")
        #expect(
            HerdrQueueHelpers.restoreDraft(taken: "First prompt", current: "Unfinished draft")
                == "First prompt\nUnfinished draft"
        )
        let sampleBytes = Data([0x89, 0x50, 0x4E, 0x47])
        let restoredAtts = HerdrQueueHelpers.decodeRestoredAttachments([
            HerdrQueueAttachmentInput(
                name: "../shot.png",
                mimeType: "image/png",
                isImage: true,
                size: sampleBytes.count,
                dataBase64: sampleBytes.base64EncodedString()
            )
        ])
        #expect(restoredAtts.count == 1)
        #expect(restoredAtts[0].name == "shot.png")
        #expect(restoredAtts[0].data == sampleBytes)
    }
}
