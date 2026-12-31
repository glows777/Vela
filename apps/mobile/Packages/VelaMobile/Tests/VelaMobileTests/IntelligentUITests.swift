import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Intelligent UI Protocol, Host Display Segments, Validators, Diff Engine & SVG Layout")
struct IntelligentUITests {
    /// Loads the live canonical `VELA_UI_RUNTIME_SOURCE` from `apps/desktop/src/shared/intelligent-ui/runtime-source.ts`
    /// and substitutes its 6 compile-time limit/allowlist constants so Swift tests execute the exact
    /// same runtime JS that Desktop QuickJS-NG and Mobile Bridge serve.
    static func loadCanonicalRuntimeSource() throws -> String {
        let testFile = URL(fileURLWithPath: #filePath)
        // .../apps/mobile/Packages/VelaMobile/Tests/VelaMobileTests/IntelligentUITests.swift
        let repoRoot = testFile
            .deletingLastPathComponent() // VelaMobileTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // VelaMobile
            .deletingLastPathComponent() // Packages
            .deletingLastPathComponent() // mobile
            .deletingLastPathComponent() // apps
            .deletingLastPathComponent() // repo root
        let runtimeFile = repoRoot.appendingPathComponent("apps/desktop/src/shared/intelligent-ui/runtime-source.ts")
        let tsSource = try String(contentsOf: runtimeFile, encoding: .utf8)

        let marker = "export const VELA_UI_RUNTIME_SOURCE = `"
        guard let startRange = tsSource.range(of: marker),
            let endRange = tsSource.range(of: "`", options: .backwards),
            endRange.lowerBound > startRange.upperBound
        else {
            throw NSError(domain: "IntelligentUITests", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Could not locate VELA_UI_RUNTIME_SOURCE template literal"
            ])
        }

        let allowedTypesData = try JSONEncoder().encode(VelaUiNodeType.allCases.map(\.rawValue))
        let allowedTypesJson = String(decoding: allowedTypesData, as: UTF8.self)

        var js = String(tsSource[startRange.upperBound..<endRange.lowerBound])
        js = js
            .replacingOccurrences(of: "${ALLOWED_TYPES_JSON}", with: allowedTypesJson)
            .replacingOccurrences(of: "${MAX_NODES}", with: String(VelaUiLimits.maxNodes))
            .replacingOccurrences(of: "${MAX_DEPTH}", with: String(VelaUiLimits.maxDepth))
            .replacingOccurrences(of: "${MAX_TIMERS}", with: String(VelaUiLimits.maxTimers))
            .replacingOccurrences(of: "${MIN_TIMER_DELAY_MS}", with: String(VelaUiLimits.minTimerDelayMs))
            .replacingOccurrences(of: "${MAX_ACTION_TEXT_BYTES}", with: String(VelaUiLimits.maxActionTextBytes))
            // Unescape TS template-literal backslashes (`\\\\` -> `\\`, `\\u` -> `\u`, `\\B` -> `\B`, `\\d` -> `\d`).
            .replacingOccurrences(of: "\\\\", with: "\\")

        #expect(js.hasPrefix("(function(__hostScheduleTimer, __hostClearTimer)"))
        #expect(!js.contains("${"))
        return js
    }

    // MARK: - Wire Encoding & Decoding

    @Test("Encodes scope=ui compile RPC and decodes VelaUiCompileResult with optional runtimeSource")
    func uiCompileWireRoundTrip() throws {
        let reqText = try BridgeWireParser.encodeRequest(
            id: "ui-1",
            scope: .ui,
            payload: UIScopeRequest.compile(source: "<Text>hi</Text>", streaming: true, includeRuntime: true)
        )
        let reqObj = try #require(
            try JSONSerialization.jsonObject(with: Data(reqText.utf8)) as? [String: Any]
        )
        #expect(reqObj["type"] as? String == "req")
        #expect(reqObj["scope"] as? String == "ui")
        let payload = try #require(reqObj["payload"] as? [String: Any])
        #expect(payload["method"] as? String == "compile")
        #expect(payload["source"] as? String == "<Text>hi</Text>")
        #expect(payload["streaming"] as? Bool == true)
        #expect(payload["includeRuntime"] as? Bool == true)
        // Backward-compatible defaults omit `mode` and `ptySoftWrap`.
        #expect(payload["mode"] == nil)
        #expect(payload["ptySoftWrap"] == nil)

        // MDX + ptySoftWrap wire round-trip encodes both optional fields explicitly.
        let mdxReqText = try BridgeWireParser.encodeRequest(
            id: "ui-2",
            scope: .ui,
            payload: UIScopeRequest.compile(
                source: "For **{qps} QPS**\n<vela-js>\nconst qps = 1000\n</vela-js>",
                streaming: true,
                includeRuntime: false,
                mode: .mdx,
                ptySoftWrap: true
            )
        )
        let mdxObj = try #require(
            try JSONSerialization.jsonObject(with: Data(mdxReqText.utf8)) as? [String: Any]
        )
        let mdxPayload = try #require(mdxObj["payload"] as? [String: Any])
        #expect(mdxPayload["method"] as? String == "compile")
        #expect(mdxPayload["streaming"] as? Bool == true)
        #expect(mdxPayload["includeRuntime"] == nil)
        #expect(mdxPayload["mode"] as? String == "mdx")
        #expect(mdxPayload["ptySoftWrap"] as? Bool == true)

        let wireRes = #"""
        {
          "status": "ok",
          "code": "function __VelaUI() { return __h(Text, null, 'hi'); } return __VelaUI;",
          "autoClosedCount": 1,
          "compileMs": 0.42,
          "cached": true,
          "hash": "abc123",
          "runtimeSource": "(function(){})"
        }
        """#
        let decoded = try JSONDecoder().decode(VelaUiCompileResult.self, from: Data(wireRes.utf8))
        #expect(decoded.status == .ok)
        #expect(decoded.autoClosedCount == 1)
        #expect(decoded.cached == true)
        #expect(decoded.hash == "abc123")
        #expect(decoded.runtimeSource == "(function(){})")
    }

    // MARK: - Host-Projected CanonicalDisplaySegment Routing & Legacy Fallback

    @Test("CanonicalTurn.renderSegments consumes all 5 host-projected displaySegments interleaved with steps and images without Swift lexers")
    func hostProjectedDisplaySegmentRouting() {
        let msg = ChatMessage(
            id: "m-h1",
            sessionId: "s1",
            role: .assistant,
            text: "Fallback raw text",
            createdAt: "2026-12-26T10:00:00Z"
        )
        let stepGroup = CanonicalTurnStepGroup(
            id: "m-h1:steps:0",
            items: [.thought(id: "m-h1:th:0", text: "Planning")],
            thoughtCount: 1,
            commandCount: 0,
            runningCount: 0,
            errorCount: 0,
            summaryLabel: "1 thought"
        )
        let outputImage = OutputImage(name: "chart.png", width: 800, height: 600)
        let turn = CanonicalTurn(
            id: msg.id,
            message: msg,
            mergedMessageIds: [msg.id],
            segments: [
                .steps(id: stepGroup.id, group: stepGroup),
                .markdown(id: "m-h1:md:1", text: "raw"),
                .image(id: "m-h1:img:0:2", image: outputImage),
            ],
            displaySegments: [
                .prose(id: "m-h1:md:1:prose:0", markdown: "Overview with $E = mc^2$.", hasMath: true),
                .code(id: "m-h1:md:1:code:0", lang: "swift", code: "let ok = true", isClosed: true),
                .mdx(id: "m-h1:md:1:mdx:0", source: "<Slider label=\"QPS\" value={10} />", mode: .mdx, isClosed: true),
                .artifactCard(
                    id: "m-h1:md:1:art:0",
                    card: CanonicalDisplayArtifactCard(
                        artifactId: "m-h1:md:1:art:0",
                        kind: .html,
                        title: "Board",
                        language: "html",
                        lineCount: 40,
                        byteLength: 1_200,
                        inlineSource: "<!doctype html><h1>Board</h1>"
                    )
                ),
                .projectInline(
                    id: "m-h1:md:1:proj:0",
                    inline: .threadPill(threadId: "th-1", label: "API Fix", status: "working", raw: "[[thread:th-1|API Fix]]")
                ),
                .artifactCard(
                    id: "ws:m-h1:reports/q4.pdf",
                    card: CanonicalDisplayArtifactCard(
                        artifactId: "ws:m-h1:reports/q4.pdf",
                        kind: .pdf,
                        title: "q4.pdf",
                        language: "pdf",
                        lineCount: 0,
                        byteLength: 0,
                        sourcePath: "reports/q4.pdf"
                    )
                ),
            ],
            plainPreview: "Overview with E = mc^2. API Fix"
        )

        let rendered = turn.renderSegments
        #expect(rendered.count == 8)
        if case .steps(let id, _) = rendered[0] { #expect(id == "m-h1:steps:0") } else { Issue.record("Expected steps at 0") }
        if case .prose(_, let md, let hasMath) = rendered[1] {
            #expect(md.contains("$E = mc^2$"))
            #expect(hasMath == true)
        } else { Issue.record("Expected prose at 1") }
        if case .code(_, let lang, let code, let closed) = rendered[2] {
            #expect(lang == "swift" && code == "let ok = true" && closed)
        } else { Issue.record("Expected code at 2") }
        if case .intelligentUi(_, let src, let closed, let mode) = rendered[3] {
            #expect(src.contains("<Slider") && closed && mode == .mdx)
        } else { Issue.record("Expected mdx intelligentUi at 3") }
        if case .artifactCard(_, let card) = rendered[4] {
            #expect(card.kind == .html && card.title == "Board")
        } else { Issue.record("Expected inline html artifactCard at 4") }
        if case .projectInline(_, let inline) = rendered[5] {
            #expect(inline == .threadPill(threadId: "th-1", label: "API Fix", status: "working", raw: "[[thread:th-1|API Fix]]"))
        } else { Issue.record("Expected projectInline at 5") }
        if case .image(_, let img) = rendered[6] {
            #expect(img.name == "chart.png")
        } else { Issue.record("Expected interleaved image at 6") }
        if case .artifactCard(_, let wsCard) = rendered[7] {
            #expect(wsCard.kind == .pdf && wsCard.workspacePath == "reports/q4.pdf")
        } else { Issue.record("Expected trailing tool artifactCard at 7") }

        // Legacy/offline turns without displaySegments fall back cleanly to plain prose (0 Swift MDX lexers).
        let legacyTurn = CanonicalTurn(
            id: "m-legacy",
            message: ChatMessage(id: "m-legacy", sessionId: "s1", role: .assistant, text: "Plain offline prose", createdAt: ""),
            mergedMessageIds: ["m-legacy"],
            segments: [.markdown(id: "m-legacy:md:0", text: "Plain offline prose")]
        )
        #expect(legacyTurn.renderSegments == [.prose(id: "m-legacy:md:0", markdown: "Plain offline prose", hasMath: nil)])

        // Streaming HerdrLivePreview consumes host displaySegments directly and falls back safely.
        let hostPreview = HerdrLivePreview(
            terminal: "t-live",
            engine: "pi",
            text: "raw",
            phase: .streaming,
            baseTotalLines: 1,
            turn: 1,
            updatedAt: 100,
            displaySegments: [
                .mdx(id: "live:t-live:1:mdx:0", source: "<Metric label=\"QPS\" value={1} />", mode: .fenced, isClosed: false)
            ],
            plainPreview: "QPS"
        )
        let previewSegs = hostPreview.renderSegments
        #expect(previewSegs.count == 1)
        if case .intelligentUi(let id, _, let isClosed, let mode) = previewSegs[0] {
            #expect(id == "live:t-live:1:mdx:0" && !isClosed && mode == .fenced)
        } else {
            Issue.record("Expected host-projected mdx in livePreview")
        }
    }

    // MARK: - Adversarial Tree & Action Validator Tests

    @Test("Rejects forbidden props, unknown node types, >400 nodes, >16 depth, non-gesture actions, and >4 KiB payloads")
    func adversarialTreeAndActionValidation() throws {
        // 1. Forbidden props
        for badProp in ["style", "className", "class", "dangerouslySetInnerHTML", "innerHTML", "href", "__proto__", "constructor", "prototype"] {
            let tree = VelaUiTree(
                version: 1,
                root: VelaUiNode(key: "Text[0]", type: "Text", props: [badProp: .string("evil")], children: [])
            )
            do {
                _ = try validateVelaUiTree(tree)
                Issue.record("Expected forbidden prop \(badProp) to throw")
            } catch let err as VelaUiValidationError {
                #expect(err.code == .securityError)
            }
        }

        // 2. Non-handler event prop
        let badEventTree = VelaUiTree(
            version: 1,
            root: VelaUiNode(key: "Button[0]", type: "Button", props: ["onClick": .string("alert(1)")], children: [])
        )
        #expect(throws: VelaUiValidationError.self) {
            _ = try validateVelaUiTree(badEventTree)
        }

        // 3. Unknown node types
        for badType in ["script", "iframe", "div", "WebView", "Custom"] {
            let tree = VelaUiTree(version: 1, root: VelaUiNode(key: "x[0]", type: badType))
            do {
                _ = try validateVelaUiTree(tree)
                Issue.record("Expected unknown node \(badType) to throw")
            } catch let err as VelaUiValidationError {
                #expect(err.code == .securityError)
            }
        }

        // 4. >400 nodes rejected even if tree claims nodeCount == 1
        let children401 = (0..<401).map { i in
            VelaUiChild.node(VelaUiNode(key: "Text[\(i)]", nodeType: .text, children: [.text("x")]))
        }
        let hugeTree = VelaUiTree(
            version: 1,
            root: VelaUiNode(key: "Stack[0]", nodeType: .stack, children: children401),
            nodeCount: 1,
            maxDepth: 1
        )
        do {
            _ = try validateVelaUiTree(hugeTree)
            Issue.record("Expected >400 nodes to fail with nodeLimit")
        } catch let err as VelaUiValidationError {
            #expect(err.code == .nodeLimit)
        }

        // 5. >16 nesting depth rejected with depthLimit
        var deepNode = VelaUiNode(key: "Text[leaf]", nodeType: .text, children: [.text("leaf")])
        for depth in 0..<16 {
            deepNode = VelaUiNode(key: "Stack[\(depth)]", nodeType: .stack, children: [.node(deepNode)])
        }
        do {
            _ = try validateVelaUiTree(VelaUiTree(version: 1, root: deepNode))
            Issue.record("Expected depth 17 to fail with depthLimit")
        } catch let err as VelaUiValidationError {
            #expect(err.code == .depthLimit)
        }

        // 6. Nested prototype key, prop depth > 8, invalid version/key, & non-finite number rejected
        let nestedProto = VelaUiTree(
            version: 1,
            root: VelaUiNode(key: "Card[0]", nodeType: .card, props: ["meta": .object(["__proto__": .string("x")])])
        )
        #expect(throws: VelaUiValidationError.self) {
            _ = try validateVelaUiTree(nestedProto)
        }
        let nanTree = VelaUiTree(
            version: 1,
            root: VelaUiNode(key: "Slider[0]", nodeType: .slider, props: ["value": .number(.nan)])
        )
        #expect(throws: VelaUiValidationError.self) {
            _ = try validateVelaUiTree(nanTree)
        }
        var deepProp: VelaUiPropValue = .string("leaf")
        for _ in 0..<10 {
            deepProp = .array([deepProp])
        }
        #expect(throws: VelaUiValidationError.self) {
            _ = try validateVelaUiTree(VelaUiTree(version: 1, root: VelaUiNode(key: "Card[0]", nodeType: .card, props: ["nested": deepProp])))
        }
        #expect(throws: VelaUiValidationError.self) {
            _ = try validateVelaUiTree(VelaUiTree(version: 2, root: nil))
        }
        #expect(throws: VelaUiValidationError.self) {
            _ = try validateVelaUiTree(VelaUiTree(version: 1, root: VelaUiNode(key: "", nodeType: .text)))
        }

        // 7. Actions validation: non-gesture, unknown action, >8 actions, and >4 KiB UTF-8 rejected
        do {
            _ = try validateVelaUiActions([VelaUiAction(actionType: .sendToAgent, text: "auto")], allowActions: false)
            Issue.record("Expected non-gesture action to fail")
        } catch let err as VelaUiValidationError {
            #expect(err.code == .securityError)
        }

        #expect(throws: VelaUiValidationError.self) {
            _ = try validateVelaUiActions([VelaUiAction(type: "evalJs", text: "1+1")], allowActions: true)
        }
        #expect(throws: VelaUiValidationError.self) {
            let nine = (0..<9).map { VelaUiAction(actionType: .copyText, text: "\($0)") }
            _ = try validateVelaUiActions(nine, allowActions: true)
        }

        let oversizedText = String(repeating: "中", count: 1400) // 4200 UTF-8 bytes > 4096
        do {
            _ = try validateVelaUiActions([VelaUiAction(actionType: .sendToAgent, text: oversizedText)], allowActions: true)
            Issue.record("Expected >4 KiB UTF-8 action to fail")
        } catch let err as VelaUiValidationError {
            #expect(err.code == .securityError)
        }

        let validActions = try validateVelaUiActions(
            [
                VelaUiAction(actionType: .sendToAgent, text: "Apply 8 workers"),
                VelaUiAction(actionType: .copyText, text: "1A 2A"),
            ],
            allowActions: true
        )
        #expect(validActions.count == 2)
    }

    // MARK: - Diff Engine & Zero Internal Jargon Presentation

    @Test("Computes word/line diffs accurately and strips internal jargon from user-facing error summaries")
    func diffEngineAndZeroInternalJargon() {
        let wordSegs = IntelligentUIDiffEngine.diffWords(
            before: "Render inside WebViews on iOS",
            after: "Render natively with SwiftUI on iOS"
        )
        #expect(wordSegs.contains(.delete("inside WebViews")))
        #expect(wordSegs.contains(.insert("natively with SwiftUI")))
        #expect(wordSegs.contains(.equal(" on iOS")))

        let lineSegs = IntelligentUIDiffEngine.diffLines(
            before: "a\nb\nc",
            after: "a\nb2\nc"
        )
        #expect(lineSegs == [.equal("a"), .delete("b"), .insert("b2"), .equal("c")])

        let rawErr = VelaUiError(
            code: .runtimeError,
            message: "JavaScriptCore failed after sucrase transform in QuickJS Sandbox trace"
        )
        let summary = VelaUiErrorPresentation.describe(rawErr)
        for forbidden in ["JavaScriptCore", "QuickJS", "sucrase", "Sandbox trace"] {
            #expect(!summary.title.localizedCaseInsensitiveContains(forbidden))
            #expect(!summary.detail.localizedCaseInsensitiveContains(forbidden))
            #expect(!summary.badge.localizedCaseInsensitiveContains(forbidden))
        }
    }

    // MARK: - Responsive SVG Layout & Proportional Font Scaling

    @Test("Preserves proportional SVG text scaling and scrolls wide diagrams on narrow iPhones")
    func svgResponsiveLayoutAndProportionalFonts() {
        // Wide 3-column desktop diagram on ~361pt iPhone activates horizontal scroll at 0.78x readable scale.
        let wide = VelaUiSvgLayout.compute(
            viewBoxMinX: 0,
            viewBoxMinY: 0,
            viewBoxWidth: 740,
            viewBoxHeight: 320,
            availableWidth: 361
        )
        #expect(wide.needsHorizontalScroll == true)
        #expect(abs(wide.scale - VelaUiSvgLayout.minReadableScale) < 0.001)
        #expect(abs(wide.canvasWidth - 740 * VelaUiSvgLayout.minReadableScale) < 0.5)
        #expect(abs(wide.canvasHeight - 320 * VelaUiSvgLayout.minReadableScale) < 0.5)

        // Font size scales strictly proportionally with boxes (no upward distortion above box scale).
        let subFont = VelaUiSvgLayout.proportionalFontSize(raw: 9.5, scale: wide.scale)
        #expect(abs(subFont - 9.5 * wide.scale) < 0.001)
        #expect(subFont < 8.5)

        // Narrow diagram fits full width without horizontal scroll.
        let narrow = VelaUiSvgLayout.compute(
            viewBoxMinX: 0,
            viewBoxMinY: 0,
            viewBoxWidth: 320,
            viewBoxHeight: 120,
            availableWidth: 361
        )
        #expect(narrow.needsHorizontalScroll == false)
        #expect(abs(narrow.canvasWidth - 361) < 0.001)
        #expect(abs(narrow.scale - (361.0 / 320.0)) < 0.001)

        // Explicit compact height centers content horizontally.
        let compact = VelaUiSvgLayout.compute(
            viewBoxMinX: 0,
            viewBoxMinY: 0,
            viewBoxWidth: 320,
            viewBoxHeight: 200,
            availableWidth: 361,
            explicitHeight: 100
        )
        #expect(compact.needsHorizontalScroll == false)
        #expect(abs(compact.canvasHeight - 100) < 0.001)
        #expect(abs(compact.scale - 0.5) < 0.001)
        #expect(abs(compact.originX - (361.0 - 160.0) * 0.5) < 0.001)

        // Pathological huge viewBox clamps scroll canvas width cleanly.
        let huge = VelaUiSvgLayout.compute(
            viewBoxMinX: 0,
            viewBoxMinY: 0,
            viewBoxWidth: 3000,
            viewBoxHeight: 1000,
            availableWidth: 361
        )
        #expect(huge.needsHorizontalScroll == true)
        #expect(huge.canvasWidth <= VelaUiSvgLayout.maxScrollCanvasWidth + 0.5)

        // Explicit height is honored consistently in the wide/scroll branch too.
        let wideCompact = VelaUiSvgLayout.compute(
            viewBoxMinX: 0,
            viewBoxMinY: 0,
            viewBoxWidth: 740,
            viewBoxHeight: 320,
            availableWidth: 361,
            explicitHeight: 100
        )
        #expect(abs(wideCompact.canvasHeight - 100) < 0.001)
        #expect(abs(wideCompact.scale - (100.0 / 320.0)) < 0.001)
        #expect(wideCompact.needsHorizontalScroll == false)

        // Non-finite inputs never produce NaN/Infinity geometry.
        let nonFinite = VelaUiSvgLayout.compute(
            viewBoxMinX: .nan,
            viewBoxMinY: -.infinity,
            viewBoxWidth: .infinity,
            viewBoxHeight: .nan,
            availableWidth: .nan,
            explicitHeight: .infinity
        )
        #expect(nonFinite.scale.isFinite && nonFinite.scale > 0)
        #expect(nonFinite.canvasWidth.isFinite && nonFinite.canvasWidth > 0)
        #expect(nonFinite.canvasHeight.isFinite && nonFinite.canvasHeight > 0)
        #expect(nonFinite.originX.isFinite && nonFinite.originY.isFinite)

        // Translate parser accumulates safe translate transforms and ignores garbage.
        let single = VelaUiSvgLayout.parseTranslateOffset("translate(12, -4.5)")
        #expect(abs(single.dx - 12.0) < 0.001 && abs(single.dy - (-4.5)) < 0.001)
        let chained = VelaUiSvgLayout.parseTranslateOffset("translate(10 5) translate(-2, 3)")
        #expect(abs(chained.dx - 8.0) < 0.001 && abs(chained.dy - 8.0) < 0.001)
        let xOnly = VelaUiSvgLayout.parseTranslateOffset("translate(15)")
        #expect(abs(xOnly.dx - 15.0) < 0.001 && abs(xOnly.dy) < 0.001)
        let invalid = VelaUiSvgLayout.parseTranslateOffset("rotate(45)")
        #expect(invalid.dx == 0 && invalid.dy == 0)
    }

    @Test("AnyJSON unified VelaUiPropValue round-trips handlers, scalars, containers, and validation boundaries")
    func anyJsonUnifiedPropValueRoundTrip() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let sample: [String: VelaUiPropValue] = [
            "label": .string("Approve"),
            "count": .int(42),
            "ratio": .number(3.5),
            "enabled": .bool(true),
            "empty": .null,
            "onClick": .handler("h_42"),
            "items": .array([.string("a"), .int(7), .object(["id": .string("opt-1")])]),
            "notAHandler": .object(["__velaHandler": .string("h_1"), "extra": .bool(true)]),
        ]

        let wire = try encoder.encode(sample)
        let decoded = try decoder.decode([String: AnyJSON].self, from: wire)

        #expect(decoded["label"]?.stringValue == "Approve")
        #expect(decoded["count"]?.intValue == 42)
        #expect(decoded["count"]?.doubleValue == 42.0)
        #expect(decoded["count"]?.displayString == "42")
        #expect(decoded["ratio"]?.doubleValue == 3.5)
        #expect(decoded["ratio"]?.intValue == 3)
        #expect(decoded["ratio"]?.displayString == "3.5")
        #expect(decoded["enabled"]?.boolValue == true)
        #expect(decoded["enabled"]?.displayString == "true")
        #expect(decoded["empty"] == .null)
        #expect(decoded["onClick"] == .handler("h_42"))
        #expect(decoded["onClick"]?.handlerId == "h_42")
        #expect(decoded["notAHandler"]?.handlerId == nil)
        #expect(decoded["items"]?.arrayValue?.count == 3)

        // Empty handler reference is rejected loudly by validator, and extra-key object cannot spoof an event handler.
        let emptyHandlerTree = VelaUiTree(
            version: 1,
            root: VelaUiNode(key: "Button[0]", nodeType: .button, props: ["meta": .handler("")])
        )
        #expect(throws: VelaUiValidationError.self) {
            _ = try validateVelaUiTree(emptyHandlerTree)
        }

        let spoofedEventTree = VelaUiTree(
            version: 1,
            root: VelaUiNode(
                key: "Button[0]",
                nodeType: .button,
                props: ["onClick": .object(["__velaHandler": .string("h_1"), "extra": .int(1)])]
            )
        )
        #expect(throws: VelaUiValidationError.self) {
            _ = try validateVelaUiTree(spoofedEventTree)
        }
    }
}
