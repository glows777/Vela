import CryptoKit
import Network
import os
import XCTest

@MainActor
final class ChatStageUITests: XCTestCase {
    private func launchCleanApp() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        if app.buttons["page1"].waitForExistence(timeout: 3) {
            XCTAssertTrue(app.buttons["enter"].waitForExistence(timeout: 6))
            return app
        }
        if app.tabBars.buttons["Settings"].waitForExistence(timeout: 2) {
            app.tabBars.buttons["Settings"].tap()
            let unpair = app.buttons["unpairBridge"]
            XCTAssertTrue(unpair.waitForExistence(timeout: 5))
            unpair.tap()
        }
        XCTAssertTrue(app.buttons["replay"].waitForExistence(timeout: 6))
        app.buttons["replay"].tap()
        XCTAssertTrue(app.buttons["enter"].waitForExistence(timeout: 6))
        return app
    }

    private func pair(app: XCUIApplication, port: UInt16, token: String) {
        app.buttons["page3"].tap()
        XCTAssertTrue(app.staticTexts["pageTitle"].wait(for: \.label, toEqual: "See the result.", timeout: 5))
        app.buttons["enter"].tap()

        let urlField = app.textFields["bridgeURL"]
        XCTAssertTrue(urlField.waitForExistence(timeout: 6))
        urlField.tap()
        urlField.typeText("http://127.0.0.1:\(port)")

        let tokenField = app.textFields["bridgeToken"]
        XCTAssertTrue(tokenField.waitForExistence(timeout: 4))
        tokenField.tap()
        tokenField.typeText(token)

        if app.buttons["doneEditing"].exists {
            app.buttons["doneEditing"].tap()
        }

        let connect = app.buttons["connectBridge"]
        XCTAssertTrue(connect.waitForExistence(timeout: 4))
        connect.tap()
        XCTAssertTrue(app.buttons["connectionPill"].waitForExistence(timeout: 8))
    }

    private func attachScreenshot(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    func testSlice5StructuredChatApprovalModelSideChatAndSlash() throws {
        let token = "slice5-chat-ui-token"
        let server = try Slice5BridgeStubServer(expectedToken: token)
        defer { server.stop() }

        let app = launchCleanApp()
        pair(app: app, port: server.port, token: token)

        // Ensure clean Mono Light first.
        XCTAssertTrue(app.tabBars.buttons["Settings"].waitForExistence(timeout: 4))
        app.tabBars.buttons["Settings"].tap()
        if app.buttons["Light"].waitForExistence(timeout: 3) {
            app.buttons["Light"].tap()
        }
        app.tabBars.buttons["Inbox"].tap()

        // 1. Open blocked Claude session -> verify structured transcript, Thought+Commands, <hc>, Context Ring & Approval Card.
        let urgentCard = app.staticTexts["Allow bun run desktop:check in apps/desktop?"]
        XCTAssertTrue(urgentCard.waitForExistence(timeout: 6))
        urgentCard.tap()

        XCTAssertTrue(app.descendants(matching: .any)["chatApprovalCard"].waitForExistence(timeout: 6))
        XCTAssertTrue(app.buttons["approvalOption_0"].waitForExistence(timeout: 4))
        XCTAssertTrue(app.buttons["composerModelChip"].waitForExistence(timeout: 4))
        XCTAssertTrue(app.descendants(matching: .any)["contextUsageRing"].waitForExistence(timeout: 4))
        XCTAssertTrue(app.buttons["hcReportCard_worker-bridge"].waitForExistence(timeout: 4))
        attachScreenshot("Slice5_01_ChatApproval_Light")

        // Resolve approval via one-tap primary button and verify expectedForegroundPid/expectedTurn payload.
        app.buttons["approvalOption_0"].tap()
        XCTAssertTrue(server.waitForApprovalResolved(timeout: 5.0))

        // 2. Open concentric Model / Effort / Mode sheet, verify choices, and apply Effort change.
        app.buttons["composerModelChip"].tap()
        XCTAssertTrue(app.buttons["modelChoice_claude-opus-4-6"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["effortChoice_high"].waitForExistence(timeout: 4))
        XCTAssertTrue(app.buttons["modeChoice_plan"].waitForExistence(timeout: 4))
        attachScreenshot("Slice5_02_ModelSheet_Light")

        app.buttons["effortChoice_high"].tap()
        XCTAssertTrue(server.waitForModelApplied(timeout: 5.0))
        app.buttons["modelSheetDone"].tap()

        // 3. Switch to OLED Dark and verify `/` slash popover + `/btw` floating side-chat card.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.tabBars.buttons["Settings"].waitForExistence(timeout: 4))
        app.tabBars.buttons["Settings"].tap()
        XCTAssertTrue(app.buttons["OLED Dark"].waitForExistence(timeout: 4))
        app.buttons["OLED Dark"].tap()

        app.tabBars.buttons["Inbox"].tap()
        let codexRow = app.staticTexts["Bridge Server"]
        XCTAssertTrue(codexRow.waitForExistence(timeout: 5))
        codexRow.tap()

        let input = app.textFields["chatComposerInput"]
        let textView = app.textViews["chatComposerInput"]
        let composer = input.waitForExistence(timeout: 4) ? input : textView
        XCTAssertTrue(composer.waitForExistence(timeout: 4))
        composer.tap()
        composer.typeText("/rev")
        XCTAssertTrue(app.buttons["slashItem_review"].waitForExistence(timeout: 4))

        // Clear and ask a `/btw` side question.
        composer.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 4))
        composer.typeText("/btw what port is configured?")
        let sendBtn = app.buttons["composerSendButton"]
        XCTAssertTrue(sendBtn.waitForExistence(timeout: 4))
        sendBtn.tap()

        XCTAssertTrue(app.descendants(matching: .any)["sideChatCard"].waitForExistence(timeout: 6))
        XCTAssertTrue(app.buttons["sideChatClose"].waitForExistence(timeout: 6))
        Thread.sleep(forTimeInterval: 0.3)
        attachScreenshot("Slice5_03_ChatSideCard_Dark")

        app.buttons["sideChatClose"].tap()
        XCTAssertTrue(server.waitForSideChatClosed(timeout: 4.0))

        // 4. Open a long 18-turn Antigravity chat and verify initial bottom landing + smooth reverse scroll.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.tabBars.buttons["Inbox"].tap()
        let agyRow = app.staticTexts["Long Markdown Session"]
        XCTAssertTrue(agyRow.waitForExistence(timeout: 5))
        agyRow.tap()

        // Final turn marker must be visible on screen immediately without manual scrolling,
        // and `hasEarlier: true` must not prematurely trigger an automatic earlier-page load.
        let finalTurnMarker = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "FINAL_TURN_SENTINEL_17")).firstMatch
        XCTAssertTrue(finalTurnMarker.waitForExistence(timeout: 6))
        XCTAssertTrue(finalTurnMarker.isHittable, "Initial bottom scroll must land on the final assistant turn")
        XCTAssertEqual(server.loadEarlierCallCount(), 0, "Initial bottom landing must not prematurely trigger loadEarlierTranscript")
        attachScreenshot("Issue1134_LongChat_InitialBottom_Dark")

        // Swipe up through several screens of tall nested-list turns, verify scroll genuinely moved
        // to earlier turns (no snap-back), then return to bottom and verify the final turn returns.
        let scrollView = app.scrollViews.firstMatch
        XCTAssertTrue(scrollView.waitForExistence(timeout: 4))
        for _ in 0..<4 {
            scrollView.swipeDown()
        }
        let earlierTurn = app.staticTexts.containing(
            NSPredicate(format: "label CONTAINS %@ OR label CONTAINS %@ OR label CONTAINS %@", "Turn 1 Summary", "Turn 2 Summary", "Turn 3 Summary")
        ).firstMatch
        XCTAssertTrue(earlierTurn.waitForExistence(timeout: 4), "Scrolling up must reveal earlier turns without snapping back")
        attachScreenshot("Issue1134_LongChat_ScrolledUp_Dark")
        for _ in 0..<5 {
            scrollView.swipeUp()
        }
        XCTAssertTrue(finalTurnMarker.waitForExistence(timeout: 5))
        XCTAssertTrue(finalTurnMarker.isHittable, "Scrolling back down must return to the final assistant turn")

        // Clean up back to System appearance and unpair.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.tabBars.buttons["Settings"].tap()
        if app.buttons["System"].waitForExistence(timeout: 2) {
            app.buttons["System"].tap()
        }
        let unpair = app.buttons["unpairBridge"]
        XCTAssertTrue(unpair.waitForExistence(timeout: 6))
        unpair.tap()
        XCTAssertTrue(app.buttons["scanQR"].waitForExistence(timeout: 6))
    }
}

/// Hermetic loopback HTTP + WS stub answering all Slice 5 Chat, Approval, Model, Slash, and `/btw` RPCs.
private final class Slice5BridgeStubServer: @unchecked Sendable {
    private(set) var port: UInt16 = 0
    private let listener: NWListener
    private let queue = DispatchQueue(label: "si.velab.Vela.s5-ui-bridge")
    private let connections = OSAllocatedUnfairLock<[NWConnection]>(initialState: [])
    private let flags = OSAllocatedUnfairLock<(approved: Bool, modelApplied: Bool, sideClosed: Bool, loadEarlierCalls: Int)>(
        initialState: (false, false, false, 0)
    )

    init(expectedToken: String) throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: params)
        self.listener = listener

        let ready = DispatchSemaphore(value: 0)
        let startup = OSAllocatedUnfairLock<(port: UInt16?, error: Error?)>(initialState: (nil, nil))
        listener.stateUpdateHandler = { state in
            switch state {
            case .ready:
                startup.withLock { $0.port = listener.port?.rawValue }
                ready.signal()
            case .failed(let err):
                startup.withLock { $0.error = err }
                ready.signal()
            default:
                break
            }
        }
        listener.newConnectionHandler = { [weak self, queue] conn in
            guard let self else { return }
            self.connections.withLock { $0.append(conn) }
            conn.start(queue: queue)
            self.handleConnection(conn, expectedToken: expectedToken)
        }

        listener.start(queue: queue)
        _ = ready.wait(timeout: .now() + 3)
        let res = startup.withLock { $0 }
        if let err = res.error {
            listener.cancel()
            throw err
        }
        guard let bound = res.port, bound > 0 else {
            listener.cancel()
            throw NSError(domain: "Slice5BridgeStubServer", code: 1)
        }
        self.port = bound
    }

    func waitForApprovalResolved(timeout: TimeInterval) -> Bool {
        waitUntil(timeout: timeout) { self.flags.withLock(\.approved) }
    }

    func waitForModelApplied(timeout: TimeInterval) -> Bool {
        waitUntil(timeout: timeout) { self.flags.withLock(\.modelApplied) }
    }

    func waitForSideChatClosed(timeout: TimeInterval) -> Bool {
        waitUntil(timeout: timeout) { self.flags.withLock(\.sideClosed) }
    }

    func loadEarlierCallCount() -> Int {
        flags.withLock(\.loadEarlierCalls)
    }

    private func waitUntil(timeout: TimeInterval, predicate: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if predicate() { return true }
            Thread.sleep(forTimeInterval: 0.03)
        }
        return predicate()
    }

    func stop() {
        listener.cancel()
        let active = connections.withLock { list -> [NWConnection] in
            let copy = list
            list.removeAll()
            return copy
        }
        for conn in active { conn.cancel() }
    }

    private func handleConnection(_ conn: NWConnection, expectedToken: String) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, _, _ in
            guard let self else { return }
            let req = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            let authorized = req.localizedCaseInsensitiveContains("authorization: bearer \(expectedToken)")

            if authorized && req.contains("GET /v1/ws"),
                let key = Self.headerValue("sec-websocket-key", in: req)
            {
                let accept = Self.wsAccept(for: key)
                let upgrade =
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
                var packet = Data(upgrade.utf8)
                packet.append(Self.wsTextFrame(Self.snapshotJSON))
                conn.send(content: packet, completion: .idempotent)
                self.readLoop(conn: conn, buffer: Data())
                return
            }

            let resp: String
            if authorized && req.contains("GET /v1/health") {
                let body = #"{"ok":true,"bridgeVersion":"1.0.0","serverId":"s5-srv","serverName":"Workstation","coreVersion":"0.1.23","coreName":"herdr-core","connection":"connected"}"#
                resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
            } else {
                let body = #"{"error":"unauthorized"}"#
                resp = "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
            }
            conn.send(content: Data(resp.utf8), completion: .contentProcessed { _ in conn.cancel() })
        }
    }

    private func readLoop(conn: NWConnection, buffer: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, done, err in
            guard let self, let data, !data.isEmpty, err == nil else { return }
            var next = buffer
            next.append(data)
            while let (opcode, payload, consumed) = Self.parseFrame(next) {
                next.removeFirst(consumed)
                if opcode == 0x1, let text = String(data: payload, encoding: .utf8) {
                    self.handleJSON(text, on: conn)
                } else if opcode == 0x9 {
                    conn.send(content: Self.wsFrame(opcode: 0xA, payload: payload), completion: .idempotent)
                } else if opcode == 0x8 {
                    conn.cancel()
                    return
                }
            }
            if !done { self.readLoop(conn: conn, buffer: next) }
        }
    }

    private func handleJSON(_ text: String, on conn: NWConnection) {
        guard let data = text.data(using: .utf8),
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            (obj["type"] as? String) == "req",
            let id = obj["id"] as? String,
            let payload = obj["payload"] as? [String: Any],
            let method = payload["method"] as? String
        else { return }

        switch method {
        case "getTranscript":
            let terminal = (payload["terminal"] as? String) ?? "t-claude"
            sendJSON(["type": "res", "id": id, "ok": true, "data": Self.transcriptPayload(for: terminal)], on: conn)

        case "loadEarlierTranscript":
            flags.withLock { $0.loadEarlierCalls += 1 }
            let terminal = (payload["terminal"] as? String) ?? "t-agy"
            sendJSON(["type": "res", "id": id, "ok": true, "data": Self.transcriptPayload(for: terminal)], on: conn)

        case "getApproval":
            let terminal = (payload["terminal"] as? String) ?? "t-claude"
            if terminal == "t-claude" && !flags.withLock(\.approved) {
                let snap: [String: Any] = [
                    "address": "t-claude",
                    "foregroundPid": 4105,
                    "turn": 4,
                    "statusKind": "permission",
                    "observedAtMs": Int64(Date().timeIntervalSince1970 * 1000),
                    "parsed": [
                        "kind": "permission",
                        "mode": "numbered",
                        "title": "Allow bun run desktop:check in apps/desktop?",
                        "screen": "Bash command\n  bun run --cwd apps/desktop desktop:check\n\n❯ 1. Allow once\n  2. Allow for session\n  3. Deny",
                        "options": [
                            ["label": "Allow once", "keys": ["1", "Enter"], "primary": true],
                            ["label": "Allow session", "keys": ["2", "Enter"]],
                            ["label": "Deny", "keys": ["3", "Enter"]],
                        ],
                    ],
                ]
                sendJSON(["type": "res", "id": id, "ok": true, "data": snap], on: conn)
            } else {
                sendJSON(["type": "res", "id": id, "ok": true, "data": NSNull()], on: conn)
            }

        case "resolveApproval":
            let input = payload["input"] as? [String: Any]
            if (input?["expectedForegroundPid"] as? Int) == 4105 && (input?["expectedTurn"] as? Int) == 4 {
                flags.withLock { $0.approved = true }
                sendJSON(["type": "res", "id": id, "ok": true, "data": ["ok": true, "via": "keys"]], on: conn)
            } else {
                sendJSON(["type": "res", "id": id, "ok": true, "data": ["ok": false, "stale": true, "reason": "Mismatch"]], on: conn)
            }

        case "getModelControl":
            let terminal = (payload["terminal"] as? String) ?? "t-claude"
            sendJSON(["type": "res", "id": id, "ok": true, "data": Self.modelStatePayload(terminal: terminal, effort: "medium")], on: conn)

        case "applyModelChange":
            let input = payload["input"] as? [String: Any]
            let terminal = (input?["terminal"] as? String) ?? "t-claude"
            let change = input?["change"] as? [String: Any]
            let newEffort = (change?["effort"] as? String) ?? "high"
            flags.withLock { $0.modelApplied = true }
            sendJSON([
                "type": "res",
                "id": id,
                "ok": true,
                "data": [
                    "ok": true,
                    "applied": true,
                    "state": Self.modelStatePayload(terminal: terminal, effort: newEffort),
                ],
            ], on: conn)

        case "listCommands":
            let cmds: [[String: Any]] = [
                ["name": "review", "description": "Run adversarial code review skill", "source": "skill"],
                ["name": "compact", "description": "Compact conversation context", "source": "builtin"],
                ["name": "mcp", "description": "Manage MCP servers in terminal", "source": "builtin", "opensTerminal": true],
            ]
            sendJSON(["type": "res", "id": id, "ok": true, "data": cmds], on: conn)

        case "askSideChat":
            sendJSON([
                "type": "res",
                "id": id,
                "ok": true,
                "data": [
                    "ok": true,
                    "via": "summary",
                    "thread": "side-thread-1",
                    "answer": "Host Bridge binds **127.0.0.1:4747** by default and publishes over `tailscale serve --https=8443`.",
                ],
            ], on: conn)

        case "closeSideChat":
            flags.withLock { $0.sideClosed = true }
            sendJSON(["type": "res", "id": id, "ok": true, "data": NSNull()], on: conn)

        case "send":
            sendJSON(["type": "res", "id": id, "ok": true, "data": ["turn": 5, "started": true, "status": "working"]], on: conn)

        default:
            sendJSON(["type": "res", "id": id, "ok": true, "data": NSNull()], on: conn)
        }
    }

    private static func transcriptPayload(for terminal: String) -> [String: Any] {
        if terminal == "t-agy" {
            var longMessages: [[String: Any]] = []
            var canonicalTurns: [[String: Any]] = []
            for idx in 0..<9 {
                let userMsg: [String: Any] = [
                    "id": "agy-u-\(idx)",
                    "sessionId": terminal,
                    "role": "user",
                    "text": "Turn \(idx): verify long nested Markdown layout and scroll landing.",
                    "createdAt": "2026-12-20T06:1\(idx):00.000Z",
                ]
                longMessages.append(userMsg)
                canonicalTurns.append([
                    "id": "agy-u-\(idx)",
                    "message": userMsg,
                    "mergedMessageIds": ["agy-u-\(idx)"],
                    "segments": [],
                ])
                let sentinel = idx == 8 ? "\n\n**FINAL_TURN_SENTINEL_17**" : ""
                let body = """
                1. **Slice 1: Strict isolation and broker — PR [#1117](https://github.com/glows777/Vela/pull/1117)**
                   - Isolates active views by `(ownerHarness, session)` inside `ArtifactsService`.
                   - Supports `claude`, `codex`, `agy`, `pi`, and `vela` without hijacking external terminals.

                2. **Slice 2: Optional integrations — PR [#1121](https://github.com/glows777/Vela/pull/1121)**
                   - Installs strictly on demand under `<VELA_DIR>/skills/open-artifacts`.
                   - Verification passed `check:static`, `typecheck`, `lint`, and `quality`.

                ---

                ### Turn \(idx) Summary

                1. First nested point with inline `StructuredText` code.
                2. Second point verifying `ContainerValues` block spacing.
                3. Third point verifying smooth bidirectional `LazyVStack` scrolling.\(sentinel)
                """
                let assistantMsg: [String: Any] = [
                    "id": "agy-a-\(idx)",
                    "sessionId": terminal,
                    "role": "assistant",
                    "text": body,
                    "durationMs": 1800,
                    "createdAt": "2026-12-20T06:1\(idx):05.000Z",
                ]
                longMessages.append(assistantMsg)
                canonicalTurns.append([
                    "id": "agy-a-\(idx)",
                    "message": assistantMsg,
                    "mergedMessageIds": ["agy-a-\(idx)"],
                    "segments": [
                        [
                            "kind": "markdown",
                            "id": "agy-a-\(idx):md:0",
                            "text": body,
                        ]
                    ],
                ])
            }
            return [
                "terminal": terminal,
                "binding": ["kind": "file", "engine": "agy", "sessionId": "sess-agy", "source": "/tmp/agy.jsonl"],
                "messages": longMessages,
                "canonicalTurns": canonicalTurns,
                "model": "gemini-3-pro",
                "effort": "high",
                "permissionMode": "default",
                "hasEarlier": true,
                "totalLines": 40,
            ]
        }

        let isCodex = terminal == "t-codex"
        let engine = isCodex ? "codex" : "claude"
        let u1: [String: Any] = [
            "id": "u1",
            "sessionId": terminal,
            "role": "user",
            "text": "<hc from=\"worker-bridge\" reach=\"t-codex\">Bridge WS protocol tests passed 10/10.</hc>\nVerify desktop:check and summarize the changes.",
            "createdAt": "2026-12-20T06:10:00.000Z",
        ]
        let a1Text = "I verified the bridge changes and prepared the validation command:\n\n```bash\nbun run --cwd apps/desktop desktop:check\n```\n\nReady to execute once approved."
        let a1: [String: Any] = [
            "id": "a1",
            "sessionId": terminal,
            "role": "assistant",
            "text": a1Text,
            "thinking": "Checked worker-bridge report and confirmed static checks cover main, bridge, and renderer targets.",
            "tools": [
                ["id": "call-1", "name": "read_file", "input": ["path": "apps/desktop/src/bridge/server.ts"], "output": "OK (752 lines)", "status": "done", "durationMs": 220],
                ["id": "call-2", "name": "bun_test", "input": ["command": "bun test bridge-server.test.ts"], "output": "10 pass, 0 fail", "status": "done", "durationMs": 840],
            ],
            "durationMs": 1400,
            "createdAt": "2026-12-20T06:10:02.000Z",
        ]
        let messages: [[String: Any]] = [u1, a1]
        let canonicalTurns: [[String: Any]] = [
            ["id": "u1", "message": u1, "mergedMessageIds": ["u1"], "segments": []],
            [
                "id": "a1",
                "message": a1,
                "mergedMessageIds": ["a1"],
                "segments": [
                    ["kind": "markdown", "id": "a1:md:0", "text": a1Text],
                ],
            ],
        ]
        return [
            "terminal": terminal,
            "binding": ["kind": "file", "engine": engine, "sessionId": "sess-\(engine)", "source": "/tmp/\(engine).jsonl"],
            "messages": messages,
            "canonicalTurns": canonicalTurns,
            "model": isCodex ? "gpt-5.4" : "claude-sonnet-4-6",
            "effort": "medium",
            "permissionMode": "default",
            "contextUsage": ["usedTokens": 168_000, "maxTokens": 200_000, "percent": 84.0],
            "hasEarlier": false,
            "totalLines": 12,
        ]
    }

    private static func modelStatePayload(terminal: String, effort: String) -> [String: Any] {
        [
            "terminal": terminal,
            "via": terminal == "t-codex" ? "codex" : "claude",
            "binding": "bind-s5",
            "capabilities": ["model": "live", "effort": "live", "mode": "live"],
            "models": [
                ["id": "claude-sonnet-4-6", "label": "Claude Sonnet 4.6", "efforts": ["low", "medium", "high"], "defaultEffort": "medium"],
                ["id": "claude-opus-4-6", "label": "Claude Opus 4.6", "efforts": ["medium", "high"], "defaultEffort": "high"],
            ],
            "efforts": ["low", "medium", "high"],
            "defaultEffort": "medium",
            "modes": [
                ["id": "default", "label": "Default"],
                ["id": "plan", "label": "Plan Mode"],
                ["id": "bypass", "label": "Bypass Permissions"],
            ],
            "current": ["model": "claude-sonnet-4-6", "effort": effort, "mode": "default"],
        ]
    }

    private func sendJSON(_ obj: [String: Any], on conn: NWConnection) {
        guard let data = try? JSONSerialization.data(withJSONObject: obj) else { return }
        conn.send(content: Self.wsFrame(opcode: 0x1, payload: data), completion: .idempotent)
    }

    private static func headerValue(_ name: String, in req: String) -> String? {
        let needle = name.lowercased() + ":"
        for line in req.components(separatedBy: "\r\n") where line.lowercased().hasPrefix(needle) {
            return line.dropFirst(needle.count).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return nil
    }

    private static func wsAccept(for key: String) -> String {
        let digest = Insecure.SHA1.hash(data: Data((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))
        return Data(digest).base64EncodedString()
    }

    private static func wsTextFrame(_ text: String) -> Data {
        wsFrame(opcode: 0x1, payload: Data(text.utf8))
    }

    private static func wsFrame(opcode: UInt8, payload: Data) -> Data {
        var frame = Data([0x80 | (opcode & 0x0F)])
        if payload.count < 126 {
            frame.append(UInt8(payload.count))
        } else {
            let count = UInt16(payload.count)
            frame.append(126)
            frame.append(UInt8((count >> 8) & 0xFF))
            frame.append(UInt8(count & 0xFF))
        }
        frame.append(payload)
        return frame
    }

    private static func parseFrame(_ data: Data) -> (UInt8, Data, Int)? {
        let b = [UInt8](data)
        guard b.count >= 2 else { return nil }
        let opcode = b[0] & 0x0F
        let masked = (b[1] & 0x80) != 0
        var len = Int(b[1] & 0x7F)
        var off = 2
        if len == 126 {
            guard b.count >= 4 else { return nil }
            len = Int((UInt16(b[2]) << 8) | UInt16(b[3]))
            off = 4
        }
        let maskLen = masked ? 4 : 0
        guard b.count >= off + maskLen + len else { return nil }
        var out = Array(b[(off + maskLen)..<(off + maskLen + len)])
        if masked {
            let mask = [b[off], b[off + 1], b[off + 2], b[off + 3]]
            for i in 0..<out.count { out[i] ^= mask[i % 4] }
        }
        return (opcode, Data(out), off + maskLen + len)
    }

    private static var snapshotJSON: String {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let claudeTerm: [String: Any] = [
            "address": "t-claude", "engine": "claude", "name": "ios-s5-chat",
            "title": "Review Bridge & Desktop Checks",
            "labels": ["herdr.space": "sp-vela", "herdr.pinned": "1"],
            "argv": ["claude"], "cwd": "/workspace/vela", "state": "live",
            "created_ms": now - 300_000, "finished_ms": NSNull(),
            "pid": 4102, "parent": NSNull(), "cols": 120, "rows": 36,
            "keep": true, "reason": NSNull(), "exit_code": NSNull(), "signal": NSNull(),
            "turn": 4, "reported": true,
            "status": [
                "state": "blocked", "app": "claude-code", "title": "Permission required",
                "msg": "Allow bun run desktop:check in apps/desktop?", "kind": "permission", "progress": NSNull(),
            ],
            "status_ms": now - 30_000, "records": [:],
            "foreground": ["pid": 4105, "name": "claude", "argv": ["claude"], "cwd": "/workspace/vela"],
            "first_message": NSNull(), "template": NSNull(), "identity": "id-claude",
        ]
        let codexTerm: [String: Any] = [
            "address": "t-codex", "engine": "codex", "name": "bridge-server",
            "title": "Bridge Server", "labels": ["herdr.space": "sp-vela"],
            "argv": ["codex"], "cwd": "/workspace/vela/apps/desktop", "state": "live",
            "created_ms": now - 600_000, "finished_ms": NSNull(),
            "pid": 4201, "parent": NSNull(), "cols": 120, "rows": 36,
            "keep": false, "reason": NSNull(), "exit_code": NSNull(), "signal": NSNull(),
            "turn": 3, "reported": true,
            "status": [
                "state": "idle", "app": "codex", "title": "Ready",
                "msg": NSNull(), "kind": NSNull(), "progress": NSNull(),
            ],
            "status_ms": now - 90_000, "records": [:],
            "foreground": ["pid": 4205, "name": "codex", "argv": ["codex"], "cwd": "/workspace/vela/apps/desktop"],
            "first_message": NSNull(), "template": NSNull(), "identity": "id-codex",
        ]
        let agyTerm: [String: Any] = [
            "address": "t-agy", "engine": "agy", "name": "long-markdown",
            "title": "Long Markdown Session", "labels": ["herdr.space": "sp-vela"],
            "argv": ["agy"], "cwd": "/workspace/vela", "state": "live",
            "created_ms": now - 900_000, "finished_ms": NSNull(),
            "pid": 4301, "parent": NSNull(), "cols": 120, "rows": 36,
            "keep": false, "reason": NSNull(), "exit_code": NSNull(), "signal": NSNull(),
            "turn": 9, "reported": true,
            "status": [
                "state": "idle", "app": "agy", "title": "Ready",
                "msg": NSNull(), "kind": NSNull(), "progress": NSNull(),
            ],
            "status_ms": now - 120_000, "records": [:],
            "foreground": ["pid": 4305, "name": "agy", "argv": ["agy"], "cwd": "/workspace/vela"],
            "first_message": NSNull(), "template": NSNull(), "identity": "id-agy",
        ]
        let sidebarItems: [[String: Any]] = [
            [
                "terminal": claudeTerm, "kind": "agent", "title": "Review Bridge & Desktop Checks",
                "engineTag": "claude", "tone": "waiting", "statusMark": "blocked",
                "pinned": true, "depth": 0, "paneDepth": 0,
                "activityMs": now - 30_000, "attentionRank": 0,
            ],
            [
                "terminal": codexTerm, "kind": "agent", "title": "Bridge Server",
                "engineTag": "codex", "tone": "idle", "statusMark": NSNull(),
                "pinned": false, "depth": 0, "paneDepth": 0,
                "activityMs": now - 90_000, "attentionRank": 2,
            ],
            [
                "terminal": agyTerm, "kind": "agent", "title": "Long Markdown Session",
                "engineTag": "agy", "tone": "idle", "statusMark": NSNull(),
                "pinned": false, "depth": 0, "paneDepth": 0,
                "activityMs": now - 120_000, "attentionRank": 2,
            ],
        ]
        let payload: [String: Any] = [
            "type": "event",
            "event": "snapshot",
            "data": [
                "connection": "connected",
                "version": "0.1.23",
                "coreName": "herdr-core",
                "features": ["attach.automatic_input"],
                "terminals": [claudeTerm, codexTerm, agyTerm],
                "machines": [],
                "docs": [
                    "": ["version": 1, "spaces": [["id": "sp-vela", "name": "Vela", "folder": "/workspace/vela", "tabs": []]]]
                ],
                "templates": [],
                "herdrAppAvailable": true,
                "sessionTitles": [:],
                "sidebarTree": [
                    "machines": [
                        [
                            "machine": NSNull(),
                            "isLocal": true,
                            "state": "connected",
                            "spaces": [
                                [
                                    "key": "::sp-vela",
                                    "spaceId": "sp-vela",
                                    "realSpaceId": "sp-vela",
                                    "name": "Vela",
                                    "folder": "/workspace/vela",
                                    "machine": NSNull(),
                                    "inHerdrDoc": true,
                                    "items": sidebarItems,
                                    "terminals": [],
                                ]
                            ],
                        ]
                    ],
                    "other": [],
                    "totalLive": 3,
                    "attentionAddresses": ["t-claude"],
                    "tabPanesByAddress": [:],
                ],
            ],
        ]
        let data = try! JSONSerialization.data(withJSONObject: payload)
        return String(data: data, encoding: .utf8)!
    }
}
