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
    private static func loadCanonicalRuntimeSource() throws -> String {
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
        if case .intelligentUi(let src1, let closed1) = parts[1] {
            #expect(closed1 == true)
            #expect(src1.contains("useState(4)"))
        } else {
            Issue.record("Expected first intelligentUi block")
        }
        if case .markdown(let p2) = parts[2] {
            #expect(p2.contains("Example inside docs fence"))
        } else {
            Issue.record("Expected middle markdown preserving nested fence")
        }
        if case .intelligentUi(let src2, let closed2) = parts[3] {
            #expect(closed2 == true)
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

        if case .intelligentUi(let idOpen, _, let closedOpen) = streamSegs[2],
            case .intelligentUi(let idClosed, _, let closedSettled) = settledSegs[2]
        {
            #expect(idOpen == idClosed)
            #expect(idOpen == "m-stream:iui:0")
            #expect(closedOpen == false)
            #expect(closedSettled == true)
        } else {
            Issue.record("Expected matching intelligentUi segment IDs across streaming settle")
        }

        // CRLF line endings must trim only the trailing CRLF without stripping the last source character.
        let crlfMarkdown = "Intro\r\n```vela-ui\r\nreturn (<Text>ok</Text>)\r\n```\r\nDone."
        let crlfParts = VelaUiFenceSplitter.split(crlfMarkdown)
        #expect(crlfParts.count == 3)
        if case .intelligentUi(let crlfSource, let crlfClosed) = crlfParts[1] {
            #expect(crlfClosed == true)
            #expect(crlfSource == "return (<Text>ok</Text>)")
        } else {
            Issue.record("Expected CRLF intelligentUi segment")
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
