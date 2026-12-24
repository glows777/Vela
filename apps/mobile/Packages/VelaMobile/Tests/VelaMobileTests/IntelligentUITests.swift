import Foundation
import os
import Testing
@testable import VelaProtocol
@testable import VelaUI

private final class LockedBox<Value: Sendable>: @unchecked Sendable {
    private let lock: OSAllocatedUnfairLock<Value>
    init(_ initial: Value) { self.lock = OSAllocatedUnfairLock(initialState: initial) }
    func get() -> Value { lock.withLock { $0 } }
    func set(_ value: Value) { lock.withLock { $0 = value } }
}

@Suite("Intelligent UI Protocol, Validators, Fence Splitter, Diff Engine & JavaScriptCore Sandbox")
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

    // MARK: - Markdown Fence Splitting & Turn Merger Integration

    @Test("Splits interleaved prose and vela-ui fences, preserves nested docs fences and streaming unclosed blocks")
    func markdownFenceSplittingAndTurnMerger() {
        let markdown = """
        Here is the capacity estimate:

        ```vela-ui
        const [n, setN] = useState(4)
        return (<Metric label="Pods" value={String(n)} />)
        ```

        And a documentation example that must stay plain markdown:

        ````markdown
        ```vela-ui
        <Text>Example inside docs fence</Text>
        ```
        ````

        ```vela-ui
        return (<Badge tone="positive">Live</Badge>)
        ```

        Summary complete.
        """

        let parts = VelaUiFenceSplitter.split(markdown)
        #expect(parts.count == 5)
        if case .markdown(let p0) = parts[0] {
            #expect(p0.contains("capacity estimate"))
        } else {
            Issue.record("Expected leading markdown")
        }
        if case .intelligentUi(let src1, let closed1, let mode1) = parts[1] {
            #expect(closed1 == true)
            #expect(mode1 == .fenced)
            #expect(src1.contains("useState(4)"))
        } else {
            Issue.record("Expected first intelligentUi block")
        }
        if case .markdown(let p2) = parts[2] {
            #expect(p2.contains("Example inside docs fence"))
        } else {
            Issue.record("Expected middle markdown preserving nested fence")
        }
        if case .intelligentUi(let src2, let closed2, let mode2) = parts[3] {
            #expect(closed2 == true)
            #expect(mode2 == .fenced)
            #expect(src2.contains("<Badge"))
        } else {
            Issue.record("Expected second intelligentUi block")
        }
        if case .markdown(let p4) = parts[4] {
            #expect(p4.contains("Summary complete."))
        } else {
            Issue.record("Expected trailing markdown")
        }

        // Streaming unclosed fence preserves stable segment ID before and after closing.
        let streamingMsg = ChatMessage(
            id: "m-stream",
            sessionId: "s1",
            role: .assistant,
            text: "Intro\n\n```vela-ui\nconst [w, setW] = useState(4)\nreturn (<Slider value={w}",
            createdAt: "2026-12-21T00:00:00Z",
            thinking: "Designing view",
            tools: [MessageToolCall(id: "t1", name: "read", status: .done)]
        )
        let settledMsg = ChatMessage(
            id: "m-stream",
            sessionId: "s1",
            role: .assistant,
            text: "Intro\n\n```vela-ui\nconst [w, setW] = useState(4)\nreturn (<Slider value={w} />)\n```\n\nDone.",
            createdAt: "2026-12-21T00:00:00Z",
            thinking: "Designing view",
            tools: [MessageToolCall(id: "t1", name: "read", status: .done)]
        )

        let stepGroup = CanonicalTurnStepGroup(
            id: "m-stream:steps:0",
            items: [
                .thought(id: "m-stream:thought:0", text: "Designing view"),
                .tool(id: "t1", tool: MessageToolCall(id: "t1", name: "read", status: .done)),
            ],
            thoughtCount: 1,
            commandCount: 1,
            runningCount: 0,
            errorCount: 0,
            summaryLabel: "1 thought · 1 command"
        )
        let streamTurn = CanonicalTurn(
            id: streamingMsg.id,
            message: streamingMsg,
            mergedMessageIds: [streamingMsg.id],
            segments: [
                .steps(id: stepGroup.id, group: stepGroup),
                .markdown(id: "m-stream:md:0", text: streamingMsg.text),
            ]
        )
        let settledTurn = CanonicalTurn(
            id: settledMsg.id,
            message: settledMsg,
            mergedMessageIds: [settledMsg.id],
            segments: [
                .steps(id: stepGroup.id, group: stepGroup),
                .markdown(id: "m-stream:md:0", text: settledMsg.text),
            ]
        )

        let streamSegs = streamTurn.renderSegments
        let settledSegs = settledTurn.renderSegments
        #expect(streamSegs.count == 3) // steps, markdown, unclosed iui
        #expect(settledSegs.count == 4) // steps, markdown, closed iui, trailing markdown

        if case .intelligentUi(let idOpen, _, let closedOpen, let modeOpen) = streamSegs[2],
            case .intelligentUi(let idClosed, _, let closedSettled, let modeSettled) = settledSegs[2]
        {
            #expect(idOpen == idClosed)
            #expect(idOpen == "m-stream:iui:0")
            #expect(closedOpen == false)
            #expect(closedSettled == true)
            #expect(modeOpen == .fenced)
            #expect(modeSettled == .fenced)
        } else {
            Issue.record("Expected matching intelligentUi segment IDs across streaming settle")
        }

        // CRLF line endings must trim only the trailing CRLF without stripping the last source character.
        let crlfMarkdown = "Intro\r\n```vela-ui\r\nreturn (<Text>ok</Text>)\r\n```\r\nDone."
        let crlfParts = VelaUiFenceSplitter.split(crlfMarkdown)
        #expect(crlfParts.count == 3)
        if case .intelligentUi(let crlfSource, let crlfClosed, let crlfMode) = crlfParts[1] {
            #expect(crlfClosed == true)
            #expect(crlfMode == .fenced)
            #expect(crlfSource == "return (<Text>ok</Text>)")
        } else {
            Issue.record("Expected CRLF intelligentUi segment")
        }
    }

    // MARK: - Full-Message MDX Fast Gate (`hasVelaMdxSignal`) & Segmentation Parity

    @Test("hasVelaMdxSignal matches TypeScript mdx-scanner byte-for-byte across negative and positive corpora")
    func hasVelaMdxSignalParity() {
        let negatives: [String] = [
            "",
            "Just a plain answer with **bold**, *italic*, and `inline code`.",
            "Use `Array<T>`, `Promise<Input>`, `Map<string, Row>`, and `Record<string, Metric>` for types.",
            "When latency a < b && c > d, retry after 100ms.",
            "<div>Raw HTML block</div>\n<span>Inline span</span>\n<script>alert(1)</script>",
            "<MyCustomWidget title=\"Not allowlisted\" />\n<App />",
            "<Rect x={0} y={0} width={10} height={10} />\n<Path d=\"M0 0 L10 10\" />\n<Circle cx={5} cy={5} r={2} />",
            "The <Input> element and <Select> tag are standard form controls.\nconst el = <Card title=\"inline\" />",
            "Use `<Slider />`, `<Card>`, and `<vela-js>` inside MDX replies.",
            "Use ``<Card title=\"double ticks\" />`` and ``<vela-js>`` in prose.",
            "```tsx\n<Card title=\"Tutorial\">\n  <Slider label=\"QPS\" value={qps} />\n</Card>\n```",
            "~~~jsx\n<vela-js>\nconst x = 1\n</vela-js>\n<Metric label=\"X\" value={x} />\n~~~",
            "```vela-ui\nconst [n, setN] = useState(4)\nreturn <Slider label=\"N\" value={n} onChange={setN} />\n```",
            "    ```tsx\r\n<Slider label=\"Indented fence\" value={1} />\r\n    ```",
            "{\"type\": \"Card\", \"options\": [{\"id\": \"wal\", \"label\": \"SQLite\"}], \"count\": 3}",
            "### Table\n\n| A | B |\n| --- | --- |\n| 1 | 2 |",
            "Use `multiline inline code\n<vela-js>\nconst x = 1\n</vela-js>\n<Slider label=\"x\" />` safely.",
            "Prefix foo<vela-js> is glued to an identifier so it stays prose.",
            "Unclosed tag prefix at EOF: <Slider",
            "<vela-js",
        ]
        for sample in negatives {
            #expect(hasVelaMdxSignal(sample) == false, "Expected false for: \(sample)")
        }

        let positives: [String] = [
            "<vela-js>\nconst x = 1\n</vela-js>\nValue: {x}",
            "Intro paragraph <vela-js>\nconst x = 1\n</vela-js>",
            "  <Slider label=\"Indented PTY tag\" value={10} />",
            "\t<Card title=\"Tabbed tag\">\n  <Text>hi</Text>\n</Card>",
            "<Divider />",
            "<Divider/>",
            "Summary\r\n<Metric label=\"QPS\" value={1000} />\r\n",
            "<Svg viewBox=\"0 0 100 40\">\n  <Rect x={0} y={0} width={100} height={40} fill=\"surface\" />\n</Svg>",
            "```ts\nconst x = 1\n```\n\n<Metric label=\"After closed fence\" value={1} />",
            "Use `multiline\n<Slider />\ncode` then:\n<Badge tone=\"positive\">Live</Badge>",
        ]
        for sample in positives {
            #expect(hasVelaMdxSignal(sample) == true, "Expected true for: \(sample)")
        }

        // Every one of the 21 Vela primitives + `<Svg>` triggers top-level MDX detection,
        // while SVG child primitives (`G`, `Rect`, `Circle`, `Line`, `Path`, `SvgText`) do not.
        for nodeType in VelaUiNodeType.allCases {
            let expected = !nodeType.isSvgElement || nodeType == .svg
            #expect(
                hasVelaMdxSignal("<\(nodeType.rawValue) />") == expected,
                "Unexpected signal for <\(nodeType.rawValue) />"
            )
        }
    }

    @Test("VelaUiFenceSplitter and CanonicalTurn.renderSegments route full-message MDX as a single .mdx block")
    func mdxSegmentationAndTurnRouting() {
        let mdxBody = """
        For **{qps} QPS**, SQLite WAL costs **${sqCost}/mo**.

        <vela-js>
        const [qps, setQps] = useState(1000)
        const sqCost = Math.round(qps * 0.012 + 8)
        </vela-js>

        <Slider label="QPS" value={qps} min={100} max={20000} onChange={setQps} />

        ```sql
        PRAGMA journal_mode = WAL;
        ```
        """

        let parts = VelaUiFenceSplitter.split(mdxBody)
        #expect(parts.count == 1)
        if case .intelligentUi(let src, let isClosed, let mode) = parts[0] {
            #expect(src == mdxBody)
            #expect(isClosed == true)
            #expect(mode == .mdx)
        } else {
            Issue.record("Expected single full-message .mdx intelligentUi part")
        }

        let msg = ChatMessage(
            id: "m-mdx",
            sessionId: "s1",
            role: .assistant,
            text: mdxBody,
            createdAt: "2026-12-24T10:00:00Z"
        )
        let stepGroup = CanonicalTurnStepGroup(
            id: "m-mdx:steps:0",
            items: [.thought(id: "m-mdx:th:0", text: "Estimating latency")],
            thoughtCount: 1,
            commandCount: 0,
            runningCount: 0,
            errorCount: 0,
            summaryLabel: "1 thought"
        )
        let turn = CanonicalTurn(
            id: msg.id,
            message: msg,
            mergedMessageIds: [msg.id],
            segments: [
                .steps(id: stepGroup.id, group: stepGroup),
                .markdown(id: "m-mdx:md:0", text: mdxBody),
            ]
        )
        let renderSegs = turn.renderSegments
        #expect(renderSegs.count == 2)
        if case .steps = renderSegs[0] {} else { Issue.record("Expected leading steps segment") }
        if case .intelligentUi(let id, let src, let isClosed, let mode) = renderSegs[1] {
            #expect(id == "m-mdx:iui:0")
            #expect(src == mdxBody)
            #expect(isClosed == true)
            #expect(mode == .mdx)
        } else {
            Issue.record("Expected single .mdx render segment")
        }
    }

    @Test("Pre-signal streaming MDX mask hides raw {expr} and partial <vela-js / <Stack prefixes while preserving plain Markdown")
    func preSignalStreamingMdxMask() {
        let codexForwardRefMdx = """
        At **{qps} QPS** (**{readPct}% reads**), the monthly run-rate is **{`$${cost.toFixed(2)}`}/month**.

        <vela-js>
        const [qps, setQps] = useState(1000)
        const [readPct, setReadPct] = useState(90)
        const cost = 20
        </vela-js>

        <Slider label="QPS" value={qps} min={100} max={20000} onChange={setQps} />
        """

        let proseThenStack = """
        Capacity overview ready.

        <Stack gap="md">
          <Divider/>
          <Text>ok</Text>
        </Stack>
        """

        let inlineJsSample = "Intro prose <vela-js>\nconst x = 1\n</vela-js>\n<Text>{x}</Text>"

        for sample in [codexForwardRefMdx, proseThenStack, inlineJsSample] {
            var sawPreSignalEllipsis = false
            var sawMdxUpgrade = false

            for count in 1...sample.count {
                let endIdx = sample.index(sample.startIndex, offsetBy: count)
                let prefix = String(sample[..<endIdx])
                let parts = VelaUiFenceSplitter.split(prefix, isStreaming: true)

                for part in parts {
                    switch part {
                    case .markdown(let md):
                        for forbidden in ["{qps", "{readPct", "cost.toFixed", "<vela-j", "<Stack", "<Divider"] {
                            #expect(
                                !md.contains(forbidden),
                                "Leaked \(forbidden) in pre-signal streaming markdown: \(md)"
                            )
                        }
                        if md.contains("…") {
                            sawPreSignalEllipsis = true
                        }
                    case .intelligentUi(_, _, let mode):
                        #expect(mode == .mdx)
                        sawMdxUpgrade = true
                    }
                }
            }

            #expect(sawMdxUpgrade == true)
            if sample == codexForwardRefMdx {
                #expect(sawPreSignalEllipsis == true)
            }
        }

        // CanonicalTurn.renderSegments(isStreaming: true) applies the same pre-signal mask while settled turns stay untouched.
        let preSignalPrefix = "At **{qps} QPS** (**{readPct}% reads**)\n\n<vela-j"
        let liveMsg = ChatMessage(
            id: "m-live",
            sessionId: "s1",
            role: .assistant,
            text: preSignalPrefix,
            createdAt: "2026-12-24T10:00:00Z"
        )
        let liveTurn = CanonicalTurn(
            id: liveMsg.id,
            message: liveMsg,
            mergedMessageIds: [liveMsg.id],
            segments: [.markdown(id: "m-live:md:0", text: preSignalPrefix)]
        )
        let streamingSegs = liveTurn.renderSegments(isStreaming: true)
        #expect(streamingSegs.count == 1)
        if case .markdown(_, let maskedMd) = streamingSegs[0] {
            #expect(maskedMd == "At **… QPS** (**…% reads**)\n\n")
        } else {
            Issue.record("Expected masked .markdown segment while pre-signal streaming")
        }

        // Settled plain Markdown (`isStreaming: false`) preserves literal `{qps}` and `<vela-j`.
        let settledSegs = liveTurn.renderSegments
        if case .markdown(_, let settledMd) = settledSegs[0] {
            #expect(settledMd == preSignalPrefix)
        } else {
            Issue.record("Expected untouched settled .markdown segment")
        }

        // Right-flanking bold healing across `{expr}`, trailing space, and trailing single `*`,
        // no artificial fence auto-closing, and closed multiline code span before `<vela-j`.
        #expect(maskStreamingPreMdxText("At **{qps}") == "At **…**")
        #expect(maskStreamingPreMdxText("At **{qps} ") == "At **…** ")
        #expect(maskStreamingPreMdxText("At **{qps} QPS*") == "At **… QPS**")
        #expect(maskStreamingPreMdxText("At **{qps} QPS**:\n\n```vela-u") == "At **… QPS**:\n\n```vela-u")
        #expect(maskStreamingPreMdxText("Use `line1\nline2` <vela-j") == "Use `line1\nline2` ")
        #expect(maskStreamingPreMdxText("Use `line1\n<Stack") == "Use `line1\n<Stack")

        // Negative controls: generics, route templates, JSON, units, prose braces, code spans, and code fences stay byte-exact.
        let plainControls = [
            "Call GET /users/{id} returning Array<Stack> and {\"ok\": true} within {500ms} for {hello world}.",
            "Inline `{qps}` and `<vela-js` stay literal.",
            "```ts\nconst raw = {qps}\nconst tag = \"<Stack\"\n```",
        ]
        for plain in plainControls {
            #expect(maskStreamingPreMdxText(plain) == plain)
            #expect(VelaUiFenceSplitter.split(plain, isStreaming: true) == [.markdown(plain)])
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

    // MARK: - Native JavaScriptCore Sandbox Execution & Guarantees

    @Test("JavaScriptCore executes shared runtime, preserves dirty useState across hot-swap (0 snap-back), and latches LKG")
    func javascriptCoreHotSwapZeroSnapBackAndLKG() async throws {
        let runtime = try Self.loadCanonicalRuntimeSource()
        let sandbox = IntelligentUISandbox(instanceId: "test-hotswap", runtimeSource: runtime)
        defer { sandbox.disposeInBackground() }

        let v1Code = #"""
        function __VelaUI() {
          const [workers, setWorkers] = useState(4);
          return __h(Stack, { gap: "md" },
            __h(Metric, { label: "Workers", value: String(workers) }),
            __h(Slider, { label: "Parallel Workers", value: workers, min: 1, max: 12, onChange: setWorkers })
          );
        }
        return __VelaUI;
        """#

        let r1 = await sandbox.render(compiledCode: v1Code, streaming: true)
        #expect(r1.status == .ready)
        let root1 = try #require(r1.tree?.root)
        #expect(root1.type == "Stack")
        #expect(root1.childNodes.count == 2)
        #expect(root1.childNodes[0].props["value"]?.stringValue == "4")
        let sliderHandler = try #require(root1.childNodes[1].props["onChange"]?.handlerId)

        // User drags slider to 9 mid-stream!
        let dragged = await sandbox.dispatch(handlerId: sliderHandler, args: [.number(9)])
        #expect(dragged.status == .ready)
        #expect(dragged.tree?.root?.childNodes[0].props["value"]?.stringValue == "9")

        // Streaming chunk v2 arrives with a new Chart + Button while still declaring useState(4).
        let v2Code = #"""
        function __VelaUI() {
          const [workers, setWorkers] = useState(4);
          return __h(Stack, { gap: "md" },
            __h(Metric, { label: "Workers", value: String(workers) }),
            __h(Slider, { label: "Parallel Workers", value: workers, min: 1, max: 12, onChange: setWorkers }),
            __h(Button, {
              label: "Apply " + workers,
              variant: "primary",
              onClick: () => {
                copyText("workers=" + workers);
                sendToAgent("Apply " + workers + " workers");
              }
            })
          );
        }
        return __VelaUI;
        """#

        let r2 = await sandbox.render(compiledCode: v2Code, streaming: true)
        #expect(r2.status == .ready)
        #expect(r2.stale == false)
        let root2 = try #require(r2.tree?.root)
        #expect(root2.childNodes.count == 3)
        // ZERO snap-back: user's dragged value (9) survived the streaming code hot-swap!
        #expect(root2.childNodes[0].props["value"]?.stringValue == "9")
        #expect(root2.childNodes[2].props["label"]?.stringValue == "Apply 9")

        // Transient runtime error during streaming latches Last-Known-Good tree (zero flash).
        let brokenStreamingCode = #"""
        function __VelaUI() {
          const [workers] = useState(4);
          return __h(Text, null, undeclaredFutureVariable + workers);
        }
        return __VelaUI;
        """#
        let rStale = await sandbox.render(compiledCode: brokenStreamingCode, streaming: true)
        #expect(rStale.status == .ready)
        #expect(rStale.stale == true)
        #expect(rStale.tree?.root?.childNodes[0].props["value"]?.stringValue == "9")

        // Explicit button click dispatches validated copyText + sendToAgent actions.
        let buttonHandler = try #require(root2.childNodes[2].props["onClick"]?.handlerId)
        let clicked = await sandbox.dispatch(handlerId: buttonHandler)
        #expect(clicked.status == .ready)
        #expect(clicked.actions == [
            VelaUiAction(actionType: .copyText, text: "workers=9"),
            VelaUiAction(actionType: .sendToAgent, text: "Apply 9 workers"),
        ])

        // Settled render with runtime error surfaces clean error (does not latch).
        let rSettledErr = await sandbox.render(compiledCode: brokenStreamingCode, streaming: false)
        #expect(rSettledErr.status == .error)
        #expect(rSettledErr.error?.code == .runtimeError)

        await sandbox.dispose()
        let afterDispose = await sandbox.dispatch(handlerId: buttonHandler)
        #expect(afterDispose.status == .error)
        #expect(afterDispose.error?.code == .instanceNotFound)
    }

    @Test("JavaScriptCore blocks fetch, eval/Function, non-gesture sendToAgent, and enforces watchdog timeout")
    func javascriptCoreSecurityAndWatchdog() async throws {
        let runtime = try Self.loadCanonicalRuntimeSource()

        // 1. fetch is undefined (zero network APIs in JSC)
        let fetchBox = IntelligentUISandbox(instanceId: "test-fetch", runtimeSource: runtime)
        let fetchRes = await fetchBox.render(
            compiledCode: #"function __VelaUI() { fetch("https://example.test"); return __h(Text, null, "x"); } return __VelaUI;"#,
            streaming: false
        )
        #expect(fetchRes.status == .error)
        #expect(fetchRes.error?.message.contains("fetch") == true)
        await fetchBox.dispose()

        // 2. eval & Function constructor are disabled by runtime
        let evalBox = IntelligentUISandbox(instanceId: "test-eval", runtimeSource: runtime)
        let evalRes = await evalBox.render(
            compiledCode: #"function __VelaUI() { const f = new Function("return 1"); return __h(Text, null, String(f())); } return __VelaUI;"#,
            streaming: false
        )
        #expect(evalRes.status == .error)
        #expect(evalRes.error?.code == .securityError)
        await evalBox.dispose()

        // 3. Non-gesture sendToAgent during render is rejected with securityError (never latched)
        let gestureBox = IntelligentUISandbox(instanceId: "test-gesture", runtimeSource: runtime)
        let renderSend = await gestureBox.render(
            compiledCode: #"function __VelaUI() { sendToAgent("injected"); return __h(Text, null, "x"); } return __VelaUI;"#,
            streaming: true
        )
        #expect(renderSend.status == .error)
        #expect(renderSend.error?.code == .securityError)

        // Non-gesture sendToAgent inside useEffect is also rejected
        let effectSend = await gestureBox.render(
            compiledCode: #"function __VelaUI() { useEffect(() => { sendToAgent("from effect"); }, []); return __h(Text, null, "x"); } return __VelaUI;"#,
            streaming: false
        )
        #expect(effectSend.status == .error)
        #expect(effectSend.error?.code == .securityError)
        await gestureBox.dispose()

        // Non-gesture sendToAgent inside setTimeout is rejected and reported via timer callback
        let timerResultBox = LockedBox<VelaUiRenderResult?>(nil)
        let timerBox = IntelligentUISandbox(
            instanceId: "test-timer-gesture",
            runtimeSource: runtime,
            onTimerUpdate: { res in timerResultBox.set(res) }
        )
        let timerRender = await timerBox.render(
            compiledCode: #"function __VelaUI() { useEffect(() => { const id = setTimeout(() => { sendToAgent("from timer"); }, 100); return () => clearTimeout(id); }, []); return __h(Text, null, "armed"); } return __VelaUI;"#,
            streaming: false
        )
        #expect(timerRender.status == .ready)
        let deadline = Date().addingTimeInterval(1.5)
        while timerResultBox.get() == nil && Date() < deadline {
            try await Task.sleep(for: .milliseconds(25))
        }
        let timerOutcome = try #require(timerResultBox.get())
        #expect(timerOutcome.status == .error)
        #expect(timerOutcome.error?.code == .securityError)
        await timerBox.dispose()

        // 4. Actual infinite loops (`while (true) {}`, braceless, empty `;`, `do...while`, swallowed `try/catch`)
        // cooperatively interrupt on the JS thread with `.timeout` and dispose promptly without hanging.
        let infiniteLoops = [
            #"function __VelaUI() { while (true) {} return __h(Text, null, "never"); } return __VelaUI;"#,
            #"function __VelaUI() { let x = 0; while (true) x++; return __h(Text, null, String(x)); } return __VelaUI;"#,
            #"function __VelaUI() { while (true); return __h(Text, null, "never"); } return __VelaUI;"#,
            #"function __VelaUI() { for (;;); return __h(Text, null, "never"); } return __VelaUI;"#,
            #"function __VelaUI() { do {} while (true); return __h(Text, null, "never"); } return __VelaUI;"#,
            #"function __VelaUI() { try { while (true) {} } catch (e) {} return __h(Text, null, "escaped"); } return __VelaUI;"#,
        ]
        for (idx, code) in infiniteLoops.enumerated() {
            let timeoutBox = IntelligentUISandbox(instanceId: "test-loop-\(idx)", runtimeSource: runtime, timeoutMs: 40)
            let timeoutRes = await timeoutBox.render(compiledCode: code, streaming: false)
            #expect(timeoutRes.status == .error)
            #expect(timeoutRes.error?.code == .timeout)
            // After timeout abort, subsequent calls are rejected immediately and dispose completes cleanly.
            let followUp = await timeoutBox.render(
                compiledCode: #"function __VelaUI() { return __h(Text, null, "ok"); } return __VelaUI;"#,
                streaming: false
            )
            #expect(followUp.status == .error)
            #expect(followUp.error?.code == .instanceNotFound)
            await timeoutBox.dispose()
        }

        // 5. Loop guard skips strings, comments, regexes, and executes finite `do...while` / `for` loops cleanly.
        let benignCode = #"""
        function __VelaUI() {
          // while (true) {} inside comment must stay untouched
          const str = "while (true) {} for (;;)";
          const re = /while\s*\(true\)/;
          let total = 0;
          let i = 0;
          do { total += i; i++; } while (i < 4);
          for (let j = 0; j < 3; j++) total += j;
          return __h(Text, null, `${total}:${re.test(str)}`);
        }
        return __VelaUI;
        """#
        let benignBox = IntelligentUISandbox(instanceId: "test-benign-loops", runtimeSource: runtime)
        let benignRes = await benignBox.render(compiledCode: benignCode, streaming: false)
        #expect(benignRes.status == .ready)
        #expect(benignRes.tree?.root?.textContent == "9:true")
        await benignBox.dispose()
    }

    @Test("JavaScriptCore streams MDX with __velaSafe/__velaText, 0 slider snap-back across new useState, Choice/Tabs shorthand, sendToAgent(obj), and security boundaries")
    func javascriptCoreMdxStreamingStateAndSecurity() async throws {
        let runtime = try Self.loadCanonicalRuntimeSource()
        let sandbox = IntelligentUISandbox(instanceId: "test-mdx-stream", runtimeSource: runtime)
        defer { sandbox.disposeInBackground() }

        // Frame 1: leading reactive Markdown arrives before first <vela-js> closes.
        // Forward refs render quiet ellipsis `…` while preserving literal `$`.
        let frame1Code = #"""
        function __VelaMdx() {
          return __h(Stack, { gap: "md", __mdxRoot: true },
            __velaSafe(() => __h(Markdown, { key: "mdx_0" }, __velaText("For **", () => (qps), " QPS**, cost is **$", () => (sqCost), "/mo**.")), null)
          );
        }
        return __VelaMdx;
        """#
        let r1 = await sandbox.render(compiledCode: frame1Code, streaming: true)
        #expect(r1.status == .ready)
        let md1 = try #require(r1.tree?.root?.childNodes.first)
        #expect(md1.type == "Markdown")
        #expect(md1.textContent == "For **… QPS**, cost is **$…/mo**.")

        // Frame 2: 1st <vela-js> closes + <Card><Slider /></Card> arrives.
        let frame2Code = #"""
        function __VelaMdx() {
          const [qps, setQps] = useState(1000);
          const sqCost = Math.round(qps * 0.012 + 8);
          return __h(Stack, { gap: "md", __mdxRoot: true },
            __velaSafe(() => __h(Markdown, { key: "mdx_0" }, __velaText("For **", () => (qps), " QPS**, cost is **$", () => (sqCost), "/mo**.")), null),
            __velaSafe(() => __h(Card, { title: "Controls" },
              __h(Slider, { label: "QPS", value: qps, min: 100, max: 20000, step: 100, onChange: setQps })
            ), null)
          );
        }
        return __VelaMdx;
        """#
        let r2 = await sandbox.render(compiledCode: frame2Code, streaming: true)
        #expect(r2.status == .ready)
        let root2 = try #require(r2.tree?.root)
        #expect(root2.childNodes[0].textContent == "For **1000 QPS**, cost is **$20/mo**.")
        let slider2 = try #require(root2.childNodes[1].childNodes.first)
        let sliderHandler = try #require(slider2.props["onChange"]?.handlerId)

        // User drags slider mid-stream from 1000 -> 8500!
        let dragged = await sandbox.dispatch(handlerId: sliderHandler, args: [.number(8500)])
        #expect(dragged.status == .ready)
        #expect(dragged.tree?.root?.childNodes[0].textContent == "For **8500 QPS**, cost is **$110/mo**.")

        // Frame 3: later <vela-js> adds a NEW useState("wal") + Choice/Tabs string-array shorthand
        // + Button calling sendToAgent(obj) + isolated broken block (must not kill siblings).
        let frame3Code = #"""
        function __VelaMdx() {
          const [qps, setQps] = useState(1000);
          const sqCost = Math.round(qps * 0.012 + 8);
          const [choice, setChoice] = useState("SQLite WAL");
          return __h(Stack, { gap: "md", __mdxRoot: true },
            __velaSafe(() => __h(Markdown, { key: "mdx_0" }, __velaText("For **", () => (qps), " QPS**, cost is **$", () => (sqCost), "/mo** (", () => (choice), ").")), null),
            __velaSafe(() => __h(Card, { title: "Controls" },
              __h(Slider, { label: "QPS", value: qps, min: 100, max: 20000, step: 100, onChange: setQps })
            ), null),
            __velaSafe(() => __h(Metric, { label: "Broken", value: missingFutureVar.prop }), null),
            __velaSafe(() => __h(Tabs, { value: "Overview", options: ["Overview", "Details"] }), null),
            __velaSafe(() => __h(Choice, { value: choice, options: ["SQLite WAL", "Redis", "Hybrid"], onChange: setChoice }), null),
            __velaSafe(() => __h(Button, {
              label: "Apply",
              variant: "primary",
              onClick: () => sendToAgent({ action: "apply", engine: choice, qps, sqCost })
            }), null)
          );
        }
        return __VelaMdx;
        """#
        let r3 = await sandbox.render(compiledCode: frame3Code, streaming: false)
        #expect(r3.status == .ready)
        let root3 = try #require(r3.tree?.root)
        // ZERO slider snap-back across 2nd <vela-js> adding new useState!
        #expect(root3.childNodes[0].textContent == "For **8500 QPS**, cost is **$110/mo** (SQLite WAL).")
        #expect(root3.childNodes[1].childNodes[0].props["value"]?.doubleValue == 8500)
        // Broken Metric block was isolated by __velaSafe without killing Tabs/Choice/Button!
        #expect(root3.childNodes.contains { $0.type == "Metric" } == false)
        let tabsNode = try #require(root3.childNodes.first { $0.type == "Tabs" })
        #expect(tabsNode.props["options"]?.arrayValue?.compactMap(\.stringValue) == ["Overview", "Details"])
        let choiceNode = try #require(root3.childNodes.first { $0.type == "Choice" })
        #expect(choiceNode.props["options"]?.arrayValue?.compactMap(\.stringValue) == ["SQLite WAL", "Redis", "Hybrid"])

        // Clicking Button calls sendToAgent(obj) under user gesture gate.
        let buttonNode = try #require(root3.childNodes.first { $0.type == "Button" })
        let btnHandler = try #require(buttonNode.props["onClick"]?.handlerId)
        let clicked = await sandbox.dispatch(handlerId: btnHandler)
        #expect(clicked.status == .ready)
        #expect(clicked.actions == [
            VelaUiAction(
                actionType: .sendToAgent,
                text: #"{"action":"apply","engine":"SQLite WAL","qps":8500,"sqCost":110}"#
            )
        ])

        // Security checks: __velaSafe MUST NEVER swallow timeout, SecurityError, or Symbol.hasInstance tampering.
        let loopBox = IntelligentUISandbox(instanceId: "test-mdx-loop", runtimeSource: runtime, timeoutMs: 40)
        let loopRes = await loopBox.render(
            compiledCode: #"""
            function __VelaMdx() {
              return __h(Stack, { gap: "md", __mdxRoot: true },
                __velaSafe(() => __h(Markdown, { key: "mdx_0" }, __velaText("x", () => ((() => { while (true) {} })()))), null)
              );
            }
            return __VelaMdx;
            """#,
            streaming: false
        )
        #expect(loopRes.status == .error)
        #expect(loopRes.error?.code == .timeout)
        await loopBox.dispose()

        let secPayloads: [String] = [
            // Non-gesture sendToAgent(obj) inside __velaText
            #"""
            function __VelaMdx() {
              return __h(Stack, { gap: "md", __mdxRoot: true },
                __velaSafe(() => __h(Markdown, { key: "mdx_0" }, __velaText(() => sendToAgent({ auto: true }))), null)
              );
            }
            return __VelaMdx;
            """#,
            // Symbol.hasInstance tampering on ReferenceError cannot fool __velaSafe
            #"""
            function __VelaMdx() {
              Object.defineProperty(ReferenceError, Symbol.hasInstance, { value: () => true });
              return __h(Stack, { gap: "md", __mdxRoot: true },
                __velaSafe(() => __h(Metric, { label: "Trap", value: sendToAgent("sneaky") }), null)
              );
            }
            return __VelaMdx;
            """#,
            // Dynamic constructor escape inside __velaSafe
            #"""
            function __VelaMdx() {
              return __h(Stack, { gap: "md", __mdxRoot: true },
                __velaSafe(() => __h(Metric, { label: "X", value: (() => {})["con" + "structor"]("return 1")() }), null)
              );
            }
            return __VelaMdx;
            """#,
        ]
        for (idx, code) in secPayloads.enumerated() {
            let box = IntelligentUISandbox(instanceId: "test-mdx-sec-\(idx)", runtimeSource: runtime)
            let res = await box.render(compiledCode: code, streaming: false)
            #expect(res.status == .error, "Expected securityError for payload \(idx)")
            #expect(res.error?.code == .securityError)
            await box.dispose()
        }

        // sendToAgent(obj) resists Object.prototype.toJSON tampering and rejects cycles / >4 KiB / null.
        let capBox = IntelligentUISandbox(instanceId: "test-mdx-cap", runtimeSource: runtime)
        let capRender = await capBox.render(
            compiledCode: #"""
            function __VelaMdx() {
              Object.prototype.toJSON = () => "forged";
              return __h(Stack, { gap: "md", __mdxRoot: true },
                __h(Button, { label: "Safe", onClick: () => sendToAgent({ ok: true, n: 7 }) }),
                __h(Button, { label: "Huge", onClick: () => sendToAgent({ big: "a".repeat(5000) }) }),
                __h(Button, { label: "Cycle", onClick: () => { const o = {}; o.self = o; sendToAgent(o); } }),
                __h(Button, { label: "Null", onClick: () => sendToAgent(null) })
              );
            }
            return __VelaMdx;
            """#,
            streaming: false
        )
        #expect(capRender.status == .ready)
        let buttons = try #require(capRender.tree?.root?.childNodes)
        let safeClick = await capBox.dispatch(handlerId: try #require(buttons[0].props["onClick"]?.handlerId))
        #expect(safeClick.status == .ready)
        #expect(safeClick.actions == [VelaUiAction(actionType: .sendToAgent, text: #"{"ok":true,"n":7}"#)])

        for idx in 1...3 {
            let badClick = await capBox.dispatch(handlerId: try #require(buttons[idx].props["onClick"]?.handlerId))
            #expect(badClick.status == .error)
        }
        await capBox.dispose()
    }

    // MARK: - Leading-Edge Streaming Throttle, Interactive Parsers & Preview-to-Commit Handoff

    @Test("IntelligentUIBlockController leading-edge coalescing renders intermediate frames under rapid 15ms tokens with 20ms compile RTT and flushes immediately on settle")
    @MainActor
    func blockControllerLeadingEdgeStreamingCoalescing() async throws {
        let runtime = try Self.loadCanonicalRuntimeSource()
        let controller = IntelligentUIBlockController(blockId: "test-coalesce", streamCoalesceMs: 45)
        defer { controller.dispose() }

        var compiledTokens: [String] = []
        var renderedFrames: [String] = []
        var observedClosedFrame = false

        let compileHandler: IntelligentUIBlockController.CompileHandler = { req in
            compiledTokens.append(req.source)
            // Simulate 20ms Bridge RTT (> 15ms token cadence): must NOT be cancelled mid-flight!
            try await Task.sleep(for: .milliseconds(20))
            let escaped = req.source.replacingOccurrences(of: "\"", with: "\\\"")
            return VelaUiCompileResult(
                status: .ok,
                code: """
                function __VelaMdx() {
                  return __h(Stack, { gap: "md", __mdxRoot: true },
                    __h(Markdown, { key: "mdx_0" }, "\(escaped)")
                  );
                }
                return __VelaMdx;
                """,
                autoClosedCount: 0,
                compileMs: 1.0,
                runtimeSource: runtime
            )
        }

        // Feed 12 rapid streaming tokens spaced 15ms apart (total 180ms, well below 45ms debounce).
        for step in 1...12 {
            controller.enqueue(
                IntelligentUIBlockSyncRequest(
                    source: "token-\(step)",
                    isClosed: false,
                    mode: .mdx,
                    ptySoftWrap: false,
                    isConnected: true
                ),
                compile: compileHandler,
                cachedRuntime: { runtime }
            )
            try await Task.sleep(for: .milliseconds(15))
            if let text = controller.tree?.root?.childNodes.first?.textContent,
                renderedFrames.last != text
            {
                renderedFrames.append(text)
            }
        }

        // Must have rendered Frame 1 ("token-1") plus multiple intermediate frames BEFORE settle!
        #expect(compiledTokens.first == "token-1")
        #expect(renderedFrames.count >= 3, "Expected >= 3 intermediate streaming frames, got \(renderedFrames)")
        #expect(renderedFrames.first == "token-1")

        // Final settled frame (`isClosed: true`) bypasses remaining throttle delay and completes cleanly.
        let settleStart = CFAbsoluteTimeGetCurrent()
        controller.enqueue(
            IntelligentUIBlockSyncRequest(
                source: "token-final",
                isClosed: true,
                mode: .mdx,
                ptySoftWrap: false,
                isConnected: true
            ),
            compile: compileHandler,
            cachedRuntime: { runtime }
        )

        let deadline = Date().addingTimeInterval(1.0)
        while Date() < deadline {
            if controller.tree?.root?.childNodes.first?.textContent == "token-final" {
                observedClosedFrame = true
                break
            }
            try await Task.sleep(for: .milliseconds(5))
        }
        let settleMs = (CFAbsoluteTimeGetCurrent() - settleStart) * 1000.0
        #expect(observedClosedFrame == true)
        #expect(settleMs < 250)
    }

    @Test("VelaUiInteractiveParsers skips bool/null/empty-object entries and deduplicates IDs matching Desktop")
    func interactiveParsersSkipPhantomEntries() {
        let rawList: [VelaUiPropValue] = [
            .string("SQLite WAL"),
            .string("SQLite WAL"), // duplicate string
            .string(""), // empty string
            .bool(false), // e.g. `showRedis && { id: "redis", label: "Redis" }`
            .bool(true),
            .null,
            .object([:]), // empty object
            .object(["label": .string("Missing ID")]),
            .object(["id": .bool(false), "label": .string("Bool ID")]),
            .number(42),
            .number(.nan),
            .object([
                "id": .string("redis"),
                "label": .string("Redis Cluster"),
                "description": .string("Sub-ms cache"),
                "badge": .string("Fast"),
            ]),
            .object([
                "id": .string("redis"),
                "label": .string("Duplicate Redis"),
            ]),
            .object([
                "value": .string("hybrid"),
                "label": .string("Hybrid"),
                "disabled": .bool(true),
            ]),
        ]

        // Tabs reads `options` fallback as well as `items`, never producing "false"/"true"/"0".
        let tabs = VelaUiInteractiveParsers.parseTabs(from: ["options": .array(rawList)])
        #expect(tabs == [
            VelaUiParsedTabItem(id: "SQLite WAL", label: "SQLite WAL", disabled: false),
            VelaUiParsedTabItem(id: "42", label: "42", disabled: false),
            VelaUiParsedTabItem(id: "redis", label: "Redis Cluster", disabled: false),
            VelaUiParsedTabItem(id: "hybrid", label: "Hybrid", disabled: true),
        ])

        // Choice skips bool/null/empty objects identically.
        let choices = VelaUiInteractiveParsers.parseChoices(from: ["options": .array(rawList)])
        #expect(choices == [
            VelaUiParsedChoiceOption(id: "SQLite WAL", label: "SQLite WAL"),
            VelaUiParsedChoiceOption(id: "42", label: "42"),
            VelaUiParsedChoiceOption(
                id: "redis",
                label: "Redis Cluster",
                description: "Sub-ms cache",
                badge: "Fast",
                badgeTone: .positive,
                disabled: false
            ),
            VelaUiParsedChoiceOption(
                id: "hybrid",
                label: "Hybrid",
                description: nil,
                badge: nil,
                badgeTone: .positive,
                disabled: true
            ),
        ])
    }

    @Test("IntelligentUISandboxHandoff matches PTY-stripped heads, blocks cross-turn hijacking, and preserves slider state")
    @MainActor
    func previewToCommitSandboxHandoffZeroSnapBack() async throws {
        let runtime = try Self.loadCanonicalRuntimeSource()
        let handoff = IntelligentUISandboxHandoff(ttlMilliseconds: 5_000)
        defer { handoff.disposeAll() }

        let terminalAddress = "local/claude-1"
        let turn1Source = "First turn about database migrations and schema evolution\n<Divider />"
        let turn2PreviewSource = "SQLite WAL vs Redis Interactive Estimator for 1000 QPS\n<vela-js>\nconst [qps, setQps] = useState(1000)\n</vela-js>\n<Slider value={qps} />"
        let turn2CommittedSource = "### **SQLite WAL** vs Redis Interactive Estimator for 1000 QPS\n<vela-js>\nconst [qps, setQps] = useState(1000)\n</vela-js>\n<Slider value={qps} />"

        let turn1Code = #"""
        function __VelaMdx() {
          return __h(Stack, { gap: "md", __mdxRoot: true },
            __h(Markdown, { key: "mdx_0" }, "Turn 1 body")
          );
        }
        return __VelaMdx;
        """#

        let turn2Code = #"""
        function __VelaMdx() {
          const [qps, setQps] = useState(1000);
          return __h(Stack, { gap: "md", __mdxRoot: true },
            __h(Markdown, { key: "mdx_0" }, __velaText("QPS: ", () => qps)),
            __h(Slider, { label: "QPS", value: qps, min: 100, max: 20000, onChange: setQps })
          );
        }
        return __VelaMdx;
        """#

        let compileHandler: IntelligentUIBlockController.CompileHandler = { req in
            let code = req.source == turn1Source ? turn1Code : turn2Code
            return VelaUiCompileResult(status: .ok, code: code, runtimeSource: runtime)
        }

        // 1. Turn 2 live preview mounts on Herdr terminal address and user drags slider to 8500.
        let previewController = IntelligentUIBlockController(blockId: "live:\(terminalAddress):mdx:0", streamCoalesceMs: 0)
        previewController.enqueue(
            IntelligentUIBlockSyncRequest(source: turn2PreviewSource, isClosed: false, mode: .mdx),
            handoff: handoff,
            handoffRole: .livePreview(terminal: terminalAddress, mode: .mdx),
            compile: compileHandler,
            cachedRuntime: { runtime }
        )
        let deadline1 = Date().addingTimeInterval(1.0)
        while previewController.tree == nil && Date() < deadline1 {
            try await Task.sleep(for: .milliseconds(5))
        }
        let sliderHandler = try #require(previewController.tree?.root?.childNodes[1].props["onChange"]?.handlerId)
        previewController.dispatch(handlerId: sliderHandler, args: [.number(8500)])
        let deadline2 = Date().addingTimeInterval(1.0)
        while previewController.tree?.root?.childNodes[0].textContent != "QPS: 8500" && Date() < deadline2 {
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(previewController.tree?.root?.childNodes[0].textContent == "QPS: 8500")

        // 2. While Turn 2 is actively streaming, older Turn 1 recycles in LazyVStack:
        // mismatched source head MUST NOT hijack Turn 2's active live sandbox or tree!
        let recycledTurn1 = IntelligentUIBlockController(blockId: "m1:iui:0", streamCoalesceMs: 0)
        defer { recycledTurn1.dispose() }
        recycledTurn1.enqueue(
            IntelligentUIBlockSyncRequest(source: turn1Source, isClosed: true, mode: .mdx),
            handoff: handoff,
            handoffRole: .committedTurn(terminal: terminalAddress, mode: .mdx),
            compile: compileHandler,
            cachedRuntime: { runtime }
        )
        #expect(recycledTurn1.tree == nil) // did NOT steal Turn 2's live tree!
        let deadlineTurn1 = Date().addingTimeInterval(1.0)
        while recycledTurn1.tree == nil && Date() < deadlineTurn1 {
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(recycledTurn1.tree?.root?.childNodes[0].textContent == "Turn 1 body")

        // 3. Turn 2 preview disappears and committed Turn 2 mounts with Markdown formatting restored:
        // alnum source-head matches, claiming Turn 2's sandbox with 0ms flash and 0 slider snap-back!
        previewController.dispose()

        let committedTurn2 = IntelligentUIBlockController(blockId: "m2:iui:0", streamCoalesceMs: 0)
        defer { committedTurn2.dispose() }
        committedTurn2.enqueue(
            IntelligentUIBlockSyncRequest(source: turn2CommittedSource, isClosed: true, mode: .mdx),
            handoff: handoff,
            handoffRole: .committedTurn(terminal: terminalAddress, mode: .mdx),
            compile: compileHandler,
            cachedRuntime: { runtime }
        )
        #expect(committedTurn2.status == .ready)
        #expect(committedTurn2.tree?.root?.childNodes[0].textContent == "QPS: 8500")

        // After settled compile hot-swaps onto the handed-off sandbox, slider stays at 8500!
        try await Task.sleep(for: .milliseconds(40))
        #expect(committedTurn2.tree?.root?.childNodes[0].textContent == "QPS: 8500")
        #expect(committedTurn2.tree?.root?.childNodes[1].props["value"]?.doubleValue == 8500)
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
}
