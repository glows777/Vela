import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Host Display Segments, Deleted Swift Lexers & Herdr Operations Parity")
struct HerdrTranscriptAndOpsParityTests {
    private static var mobileRootURL: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // VelaMobileTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // VelaMobile
            .deletingLastPathComponent() // Packages
            .deletingLastPathComponent() // apps/mobile
    }

    // MARK: - Hard Exit Gate: 0 Swift MDX Lexers & 0 WebKit/WKWebView Imports

    @Test("Deleted Swift MDX lexers and ArtifactSessionExtractor stay absent and apps/mobile has 0 WebKit/WKWebView imports")
    func deletedLexersAndZeroWebKitGuard() throws {
        let protocolDir = Self.mobileRootURL.appendingPathComponent("Packages/VelaMobile/Sources/VelaProtocol")
        let forbiddenFiles = [
            "IntelligentUIMdxDetector.swift",
            "IntelligentUIMdxExpr.swift",
            "IntelligentUIMdxStreamMask.swift",
            "ArtifactSessionExtractor.swift",
            "SafeMarkdownImageSanitizer.swift",
            "HerdrParityTranscriptModels.swift",
            "HerdrTurnChangesModels.swift",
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

    // MARK: - Host-Projected Approval Helpers, Subagents & Turn Changes

    @Test("HerdrApprovalHelpers reads host-projected formattedCommand/commandDisplayRows and falls back gracefully on legacy frames")
    func alignPromptHelpers() {
        let longCmd = (0..<20).map { "echo step-\($0)" }.joined(separator: "\n")
        let hostCtx = HerdrApprovalContext(
            title: "Bash",
            detail: ["Run deploy"],
            command: longCmd,
            formattedCommand: "⋯\n" + longCmd,
            commandDisplayRows: 21,
            notes: [],
            clipped: true
        )
        let projected = HerdrApprovalHelpers.formattedCommand(for: hostCtx)
        #expect(projected?.text.hasPrefix("⋯\n") == true)
        #expect(projected?.rows == 21)

        // Legacy frame without precomputed formattedCommand/commandDisplayRows degrades cleanly.
        let legacyCtx = HerdrApprovalContext(title: "Bash", detail: ["Run deploy"], command: longCmd, notes: [], clipped: true)
        let fallback = HerdrApprovalHelpers.formattedCommand(for: legacyCtx)
        #expect(fallback?.text.hasPrefix("⋯\n") == true)
        #expect((fallback?.rows ?? 0) > HerdrApprovalHelpers.commandFoldLineThreshold)
    }

    @Test("HerdrSubagentProjection overlays child terminals onto host-projected subagents and HerdrReadResult exposes plainText")
    func subagentOverlayAndPlainText() throws {
        let hostSubagent = HerdrSubagentItem(
            id: "tool:sub-1",
            toolUseId: "sub-1",
            title: "Audit Bridge RPCs",
            agentKind: "reviewer",
            status: .done,
            prompt: "Inspect all Bridge RPCs",
            output: "All verified.",
            durationMs: 4_200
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

        let resolved = HerdrSubagentProjection.resolveLiveSubagents(
            transcriptSubagents: [hostSubagent],
            isWorking: true,
            snapshot: snapshot,
            parentAddress: "t-parent"
        )
        #expect(resolved.count == 2)
        #expect(resolved[0].title == "Audit Bridge RPCs")
        #expect(resolved[0].agentKind == "reviewer")
        #expect(resolved[0].status == .done)
        #expect(resolved[1].childTerminalAddress == "t-child")
        #expect(resolved[1].status == .running)

        let readRes = try JSONDecoder().decode(
            HerdrReadResult.self,
            from: Data(#"{"text":"\u001b[32mPASS\u001b[0m ok","plainText":"PASS ok","complete":true,"how":"screen","why":null}"#.utf8)
        )
        #expect(readRes.plainText == "PASS ok")
    }

    @Test("CanonicalTurn decodes host-projected turnChanges summary with relative display paths and diff preview lines")
    func turnChangesWireParity() throws {
        let summary = CanonicalTurnChangesSummary(
            files: [
                CanonicalTurnChangedFile(
                    path: "/repo/src/app.swift",
                    displayRel: "src/app.swift",
                    displayDir: "src",
                    displayBase: "app.swift",
                    added: 2,
                    removed: 1,
                    hunks: [
                        CanonicalTurnEditHunk(
                            id: "e-1:single",
                            filePath: "/repo/src/app.swift",
                            previewLines: [
                                CanonicalTurnDiffLine(kind: .context, text: "let a = 1"),
                                CanonicalTurnDiffLine(kind: .remove, text: "let b = 2"),
                                CanonicalTurnDiffLine(kind: .add, text: "let b = 20"),
                                CanonicalTurnDiffLine(kind: .add, text: "let c = 30"),
                            ]
                        )
                    ]
                )
            ],
            totalAdded: 2,
            totalRemoved: 1
        )
        let encoded = try JSONEncoder().encode(summary)
        let decoded = try JSONDecoder().decode(CanonicalTurnChangesSummary.self, from: encoded)
        #expect(decoded == summary)
        #expect(decoded.files[0].displayRel == "src/app.swift")
        #expect(decoded.files[0].hunks[0].previewLines.contains(where: { $0.kind == .remove && $0.text == "let b = 2" }))
        #expect(decoded.files[0].hunks[0].previewLines.contains(where: { $0.kind == .add && $0.text == "let c = 30" }))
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

    @Test("HerdrRewindGating honestly gates 5 engines across local & remote SSH, agy native both without Git snapshot, and vela local code-only")
    func rewindAndBranchHonestEngineGating() {
        for engine in ["claude", "codex", "pi"] {
            #expect(HerdrRewindGating.isNativeRewindEngine(engine))
            #expect(HerdrRewindGating.isNativeRewindEngine(engine, isLocal: false))
            #expect(HerdrRewindGating.isBranchableEngine(engine))
            #expect(HerdrRewindGating.canOpenRewindSheet(engine: engine, isLocal: false, isLive: true))
            #expect(HerdrRewindGating.canRewind(engine: engine, isLocal: false, isLive: true, isWorking: false, isBlocked: false))
            #expect(HerdrRewindGating.canBranch(engine: engine, isLocal: false, isLive: true, isWorking: false, isBlocked: false))
        }
        #expect(HerdrRewindGating.isNativeRewindEngine("agy"))
        #expect(HerdrRewindGating.isNativeRewindEngine("agy", isLocal: false))
        #expect(HerdrRewindGating.isNativeRewindEngine("Antigravity"))
        #expect(HerdrRewindGating.isNativeRewindEngine("Antigravity", isLocal: false))
        #expect(!HerdrRewindGating.isBranchableEngine("agy"))
        #expect(HerdrRewindGating.canOpenRewindSheet(engine: "agy", isLocal: false, isLive: true))
        #expect(HerdrRewindGating.canRewind(engine: "agy", isLocal: false, isLive: true, isWorking: false, isBlocked: false))
        #expect(!HerdrRewindGating.canBranch(engine: "agy", isLocal: false, isLive: true, isWorking: false, isBlocked: false))

        // Vela stays local-only code rewind; remote SSH vela and unsupported shells stay omitted.
        #expect(HerdrRewindGating.isNativeRewindEngine("vela"))
        #expect(!HerdrRewindGating.isNativeRewindEngine("vela", isLocal: false))
        #expect(!HerdrRewindGating.isBranchableEngine("vela"))
        #expect(HerdrRewindGating.canOpenRewindSheet(engine: "vela", isLocal: true, isLive: true))
        #expect(!HerdrRewindGating.canOpenRewindSheet(engine: "vela", isLocal: false, isLive: true))
        #expect(HerdrRewindGating.canRewind(engine: "vela", isLocal: true, isLive: true, isWorking: false, isBlocked: false))
        #expect(!HerdrRewindGating.canRewind(engine: "vela", isLocal: false, isLive: true, isWorking: false, isBlocked: false))
        #expect(!HerdrRewindGating.canBranch(engine: "vela", isLocal: true, isLive: true, isWorking: false, isBlocked: false))
        #expect(!HerdrRewindGating.canBranch(engine: "vela", isLocal: false, isLive: true, isWorking: false, isBlocked: false))

        #expect(!HerdrRewindGating.isNativeRewindEngine("shell"))
        #expect(!HerdrRewindGating.isNativeRewindEngine("shell", isLocal: false))
        #expect(!HerdrRewindGating.isBranchableEngine("shell"))
        #expect(!HerdrRewindGating.canOpenRewindSheet(engine: "shell", isLocal: false, isLive: true))
        #expect(!HerdrRewindGating.canRewind(engine: "shell", isLocal: false, isLive: true, isWorking: false, isBlocked: false))

        // Working, blocked, and finished terminals never enable destructive rewind/branch (local or remote).
        #expect(!HerdrRewindGating.canRewind(engine: "claude", isLocal: false, isLive: true, isWorking: true, isBlocked: false))
        #expect(!HerdrRewindGating.canRewind(engine: "claude", isLocal: false, isLive: true, isWorking: false, isBlocked: true))
        #expect(!HerdrRewindGating.canRewind(engine: "claude", isLocal: false, isLive: false, isWorking: false, isBlocked: false))
        #expect(!HerdrRewindGating.canBranch(engine: "claude", isLocal: false, isLive: true, isWorking: true, isBlocked: false))
        #expect(!HerdrRewindGating.canOpenRewindSheet(engine: "claude", isLocal: false, isLive: false))
        #expect(!HerdrRewindGating.canRewind(engine: "agy", isLocal: true, isLive: true, isWorking: true, isBlocked: false))
        #expect(!HerdrRewindGating.canRewind(engine: "agy", isLocal: true, isLive: true, isWorking: false, isBlocked: true))
        #expect(HerdrRewindGating.canRewind(engine: "agy", isLocal: true, isLive: true, isWorking: false, isBlocked: false))
        #expect(!HerdrRewindGating.canBranch(engine: "agy", isLocal: true, isLive: true, isWorking: false, isBlocked: false))

        // agy non-git point (`modes: [.both, .conversation]`, `canRestoreCode: false`) must NOT block on Git diff preview.
        let agyNonGitPoint = HerdrRewindPoint(
            id: "agy:s1:L3",
            text: "Edit app.ts",
            canRestoreCode: false,
            modes: [.both, .conversation]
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

        // Agy non-git point exposes both native `.both` and chat-only `.conversation` modes without Git;
        // unavailable conversation subtitle stays generic rather than claiming a Git repo requirement.
        let agyHint = VelaL10n.rewindModeSubtitle(.conversation, available: false, agent: "agy", locale: Locale(identifier: "en"))
        #expect(agyHint.contains("Conversation rewind is unavailable"))
        #expect(!agyHint.contains("Git repository"))
    }

    @Test("Host-pushed HerdrInteractionState arbitration, Write-in placeholder, askIdentityKey, and legacy-Host graceful fallback")
    @MainActor
    func hostInteractionPushArbitrationWriteInAndFallback() throws {
        // G2: Host-projected isFreeTextPlaceholder + legacy Write-in fallback
        for label in ["Write-in...", "Write-in…", "Write-in reply", "Write-in reply..."] {
            let projected = HerdrApprovalOption(label: label, keys: ["2"], number: "2", freeText: true, isFreeTextPlaceholder: true)
            let legacy = HerdrApprovalOption(label: label, keys: ["2"], number: "2", freeText: true)
            #expect(HerdrApprovalHelpers.isFreeTextPlaceholder(projected))
            #expect(HerdrApprovalHelpers.isFreeTextPlaceholder(legacy))
        }
        #expect(HerdrApprovalHelpers.isFreeTextPlaceholder(HerdrApprovalOption(label: "Type something.", keys: ["2"], freeText: true)))
        #expect(!HerdrApprovalHelpers.isFreeTextPlaceholder(HerdrApprovalOption(label: "Custom answer", keys: ["2"], freeText: true, isFreeTextPlaceholder: false)))

        // G10: Host-projected askIdentityKey comparison
        let q1Shut = HerdrParsedApproval(
            kind: .question,
            mode: .numbered,
            title: "Question 1/2: Which colour?",
            screen: "",
            options: [
                HerdrApprovalOption(label: "Red", keys: ["1"], number: "1"),
                HerdrApprovalOption(label: "Write-in...", keys: ["2"], number: "2", freeText: true, isFreeTextPlaceholder: true),
            ]
        )
        let q1Open = HerdrParsedApproval(
            kind: .question,
            mode: .numbered,
            title: "Question 1/2: Which colour?",
            screen: "",
            options: [
                HerdrApprovalOption(label: "Red", keys: ["1"], number: "1"),
                HerdrApprovalOption(label: "Write-in reply...", keys: ["2"], number: "2", freeText: true, isFreeTextPlaceholder: true),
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
        let snap1Shut = HerdrApprovalSnapshot(address: "t1md", foregroundPid: 100, turn: 114, statusKind: .question, parsed: q1Shut, observedAtMs: 9_000, askIdentityKey: "q1-key")
        let snap1Open = HerdrApprovalSnapshot(address: "t1md", foregroundPid: 100, turn: 114, statusKind: .question, parsed: q1Open, observedAtMs: 9_100, askIdentityKey: "q1-key")
        let snap2 = HerdrApprovalSnapshot(address: "t1md", foregroundPid: 100, turn: 114, statusKind: .question, parsed: q2, observedAtMs: 9_200, askIdentityKey: "q2-key")
        #expect(HerdrApprovalHelpers.isSameAskPrompt(snap1Shut, snap1Open))
        #expect(!HerdrApprovalHelpers.isSameAskPrompt(snap1Shut, snap2))

        // G1: Empty approval guard
        let emptyNumbered = HerdrParsedApproval(kind: .permission, mode: .numbered, title: "", screen: "  ", options: [])
        #expect(HerdrApprovalHelpers.isEmptyApproval(nil))
        #expect(HerdrApprovalHelpers.isEmptyApproval(emptyNumbered))
        #expect(!HerdrApprovalHelpers.isEmptyApproval(emptyNumbered, errorMessage: "Screen unreachable"))
        #expect(!HerdrApprovalHelpers.isEmptyApproval(q1Shut))

        // Host-pushed HerdrInteractionState arbitration (done / working / blocked / unreported / sendRefusedBlocked)
        let now = Date(timeIntervalSince1970: 1_798_500_000)
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        let activeDeadline = nowMs + 300_000
        let expiredDeadline = nowMs - 1_000
        let optimistic = [ChatMessage(id: "opt-1", sessionId: "s1", role: .user, text: "Build", createdAt: "")]

        #expect(HerdrApprovalHelpers.isChatBusy(chatBusyUntilMs: activeDeadline, now: now))
        #expect(!HerdrApprovalHelpers.isChatBusy(chatBusyUntilMs: expiredDeadline, now: now))
        #expect(!HerdrApprovalHelpers.isChatBusy(chatBusyUntilMs: nil, now: now))
        #expect(HerdrApprovalHelpers.isChatBusy(chatBusyUntilMs: nil, optimisticMessages: optimistic, now: now))

        let blockedAgy = HerdrTerminal(
            address: "t1md",
            engine: "agy",
            title: "cicd",
            state: "live",
            turn: 114,
            status: HerdrStatus(state: "blocked", app: "agy"),
            statusMs: 9_000
        )
        let doneState = HerdrInteractionState(
            terminal: "t1md",
            arbitratedState: .done,
            approvalChecked: true,
            approvalSnapshot: nil,
            approvalLoading: false,
            approvalError: nil,
            unreportedSnapshot: nil,
            updatedAtMs: nowMs
        )
        #expect(!HerdrApprovalHelpers.isEffectivelyBlocked(terminal: blockedAgy, interaction: doneState))
        #expect(!HerdrApprovalHelpers.isEffectivelyWorking(terminal: blockedAgy, interaction: doneState))

        let workingState = HerdrInteractionState(
            terminal: "t1md",
            arbitratedState: .working,
            approvalChecked: false,
            approvalSnapshot: nil,
            approvalLoading: true,
            approvalError: nil,
            unreportedSnapshot: nil,
            updatedAtMs: nowMs
        )
        #expect(!HerdrApprovalHelpers.isEffectivelyBlocked(terminal: blockedAgy, interaction: workingState))
        #expect(HerdrApprovalHelpers.isEffectivelyWorking(terminal: blockedAgy, interaction: workingState))

        let blockedWithAsk = HerdrInteractionState(
            terminal: "t1md",
            arbitratedState: .blocked,
            approvalChecked: true,
            approvalSnapshot: snap1Shut,
            approvalLoading: false,
            approvalError: nil,
            unreportedSnapshot: nil,
            updatedAtMs: nowMs
        )
        #expect(HerdrApprovalHelpers.isEffectivelyBlocked(terminal: blockedAgy, interaction: blockedWithAsk))
        #expect(!HerdrApprovalHelpers.isEffectivelyWorking(terminal: blockedAgy, interaction: blockedWithAsk))
        #expect(HerdrApprovalHelpers.activeApprovalSnapshot(terminal: blockedAgy, interaction: blockedWithAsk) == snap1Shut)

        // Unreported dialog on a raw-done terminal surfaces card and marks effectively blocked.
        let doneClaude = HerdrTerminal(
            address: "t1md",
            engine: "claude",
            title: "claude",
            state: "live",
            turn: 114,
            status: HerdrStatus(state: "done", app: "claude-code"),
            statusMs: 9_000
        )
        let unreportedState = HerdrInteractionState(
            terminal: "t1md",
            arbitratedState: nil,
            approvalChecked: false,
            approvalSnapshot: nil,
            approvalLoading: false,
            approvalError: nil,
            unreportedSnapshot: snap1Shut,
            updatedAtMs: nowMs
        )
        #expect(HerdrApprovalHelpers.isEffectivelyBlocked(terminal: doneClaude, interaction: unreportedState))
        #expect(HerdrApprovalHelpers.activeApprovalSnapshot(terminal: doneClaude, interaction: unreportedState) == snap1Shut)

        // Send refusal overrides false-blocked suppression immediately.
        #expect(HerdrApprovalHelpers.isBlockedSendRefusal("t1md is blocked (permission)"))
        #expect(HerdrApprovalHelpers.isEffectivelyBlocked(terminal: blockedAgy, interaction: doneState, sendRefusedBlocked: true))
        #expect(!HerdrApprovalHelpers.isEffectivelyWorking(terminal: blockedAgy, interaction: workingState, sendRefusedBlocked: true))

        // Graceful fallback when older Host frames omit HerdrInteractionState.
        #expect(HerdrApprovalHelpers.isEffectivelyWorking(terminal: blockedAgy, interaction: nil, legacyChatBusyUntilMs: activeDeadline, now: now))
        #expect(HerdrApprovalHelpers.activeApprovalSnapshot(terminal: blockedAgy, interaction: nil, legacySnapshot: snap1Shut) == snap1Shut)

        // BridgeWireParser decodes Host-pushed `interaction` event cleanly (including subagentDetails).
        let wireJSON = #"""
        {
          "type": "event",
          "event": "interaction",
          "data": {
            "terminal": "t1md",
            "arbitratedState": "working",
            "approvalChecked": true,
            "approvalSnapshot": null,
            "approvalLoading": false,
            "approvalError": null,
            "unreportedSnapshot": null,
            "subagentDetails": {
              "term:t-child": {
                "terminal": "t1md",
                "subagentId": "term:t-child",
                "childTerminal": "t-child",
                "loading": false,
                "childScreenText": "Running cargo test...",
                "error": null,
                "updatedAtMs": 1798500001000
              }
            },
            "updatedAtMs": 1798500001000
          }
        }
        """#
        let parsedEvent = try BridgeWireParser.parseServerText(wireJSON)
        if case .event(.interaction(let decoded)) = parsedEvent {
            #expect(decoded.terminal == "t1md")
            #expect(decoded.arbitratedState == .working)
            #expect(decoded.subagentDetails?["term:t-child"]?.childScreenText == "Running cargo test...")
        } else {
            Issue.record("Expected .event(.interaction) from BridgeWireParser")
        }

        // Interaction & subagent watch RPC request encoding round-trips cleanly.
        let watchData = try JSONEncoder().encode(HerdrScopeRequest.watchInteraction(terminal: "t1md", probeUnreported: true))
        let watchDict = try #require(JSONSerialization.jsonObject(with: watchData) as? [String: Any])
        #expect(watchDict["method"] as? String == "watchInteraction")
        #expect(watchDict["terminal"] as? String == "t1md")
        #expect(watchDict["probeUnreported"] as? Bool == true)

        let subData = try JSONEncoder().encode(
            HerdrScopeRequest.watchSubagent(
                input: HerdrWatchSubagentInput(terminal: "t1md", subagentId: "tool:tu-1", toolUseId: "tu-1")
            )
        )
        let subDict = try #require(JSONSerialization.jsonObject(with: subData) as? [String: Any])
        #expect(subDict["method"] as? String == "watchSubagent")
    }
}
