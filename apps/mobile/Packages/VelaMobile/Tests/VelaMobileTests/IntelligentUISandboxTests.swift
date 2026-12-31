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

@Suite("Intelligent UI JavaScriptCore Sandbox, Coalescing, Interactive Parsers & Preview Handoff")
struct IntelligentUISandboxTests {
    // MARK: - Native JavaScriptCore Sandbox Execution & Guarantees

    @Test("JavaScriptCore executes shared runtime, preserves dirty useState across hot-swap (0 snap-back), and latches LKG")
    func javascriptCoreHotSwapZeroSnapBackAndLKG() async throws {
        let runtime = try IntelligentUITests.loadCanonicalRuntimeSource()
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
        let runtime = try IntelligentUITests.loadCanonicalRuntimeSource()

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
        let timerReceived = try await TestWaitSupport.waitUntil(
            timeout: .milliseconds(1500),
            pollInterval: .milliseconds(10)
        ) {
            timerResultBox.get() != nil
        }
        #expect(timerReceived)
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
        let runtime = try IntelligentUITests.loadCanonicalRuntimeSource()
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
        let runtime = try IntelligentUITests.loadCanonicalRuntimeSource()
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

        observedClosedFrame = try await TestWaitSupport.waitUntilMainActor(
            timeout: .seconds(1),
            pollInterval: .milliseconds(5)
        ) {
            controller.tree?.root?.childNodes.first?.textContent == "token-final"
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
        let runtime = try IntelligentUITests.loadCanonicalRuntimeSource()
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

        let turn2CommittedCode = #"""
        function __VelaMdx() {
          const [qps, setQps] = useState(1000);
          return __h(Stack, { gap: "md", __mdxRoot: true },
            __h(Markdown, { key: "mdx_0" }, __velaText("Committed QPS: ", () => qps)),
            __h(Slider, { label: "QPS", value: qps, min: 100, max: 20000, onChange: setQps })
          );
        }
        return __VelaMdx;
        """#

        let committedCompileCount = LockedBox<Int>(0)
        let compileHandler: IntelligentUIBlockController.CompileHandler = { req in
            if req.source == turn2CommittedSource {
                committedCompileCount.set(committedCompileCount.get() + 1)
                return VelaUiCompileResult(status: .ok, code: turn2CommittedCode, runtimeSource: runtime)
            }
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
        #expect(try await TestWaitSupport.waitUntilMainActor(timeout: .seconds(1)) { previewController.tree != nil })
        let sliderHandler = try #require(previewController.tree?.root?.childNodes[1].props["onChange"]?.handlerId)
        previewController.dispatch(handlerId: sliderHandler, args: [.number(8500)])
        #expect(
            try await TestWaitSupport.waitUntilMainActor(timeout: .seconds(1)) {
                previewController.tree?.root?.childNodes[0].textContent == "QPS: 8500"
            }
        )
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
        #expect(try await TestWaitSupport.waitUntilMainActor(timeout: .seconds(1)) { recycledTurn1.tree != nil })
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

        // Wait deterministically for the settled compile hot-swap onto the handed-off sandbox, then verify 0 snap-back!
        #expect(
            try await TestWaitSupport.waitUntilMainActor(timeout: .seconds(1)) {
                committedCompileCount.get() >= 1
                    && committedTurn2.tree?.root?.childNodes[0].textContent == "Committed QPS: 8500"
            }
        )
        #expect(committedTurn2.tree?.root?.childNodes[0].textContent == "Committed QPS: 8500")
        #expect(committedTurn2.tree?.root?.childNodes[1].props["value"]?.doubleValue == 8500)
    }
}
