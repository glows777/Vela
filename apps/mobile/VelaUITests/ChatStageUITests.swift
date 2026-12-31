import os
import VelaTestSupport
import XCTest

@MainActor
final class ChatStageUITests: XCTestCase {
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

/// Hermetic loopback Chat, Approval, Model, Slash, and `/btw` fixture backed by `MockBridgeLoopbackServer`.
/// Keeps `Slice5BridgeStubServer`, `transcriptPayload(for:)`, and `case "getTranscript":` anchors
/// so `apps/mobile/scripts/verify-simulator.sh` replay injection remains intact.
private final class Slice5BridgeStubServer: @unchecked Sendable {
    var port: UInt16 { server.port }
    private var server: MockBridgeLoopbackServer!
    private let flags = OSAllocatedUnfairLock<(approved: Bool, modelApplied: Bool, sideClosed: Bool, loadEarlierCalls: Int)>(
        initialState: (false, false, false, 0)
    )

    init(expectedToken: String) throws {
        self.server = try MockBridgeLoopbackServer(
            expectedToken: expectedToken,
            serverId: "s5-srv",
            serverName: "Workstation",
            initialSnapshotJSON: Self.snapshotJSON,
            onRequest: { [weak self] req, conn in
                guard let self else { return .null }
                self.handleRPC(id: req.id, method: req.method, payload: req.payload, on: conn)
                return .handled
            }
        )
    }

    func waitForApprovalResolved(timeout: TimeInterval) -> Bool {
        MockBridgeLoopbackServer.waitUntil(timeout: timeout) { self.flags.withLock(\.approved) }
    }

    func waitForModelApplied(timeout: TimeInterval) -> Bool {
        MockBridgeLoopbackServer.waitUntil(timeout: timeout) { self.flags.withLock(\.modelApplied) }
    }

    func waitForSideChatClosed(timeout: TimeInterval) -> Bool {
        MockBridgeLoopbackServer.waitUntil(timeout: timeout) { self.flags.withLock(\.sideClosed) }
    }

    func loadEarlierCallCount() -> Int {
        flags.withLock(\.loadEarlierCalls)
    }

    func stop() {
        server.stop()
    }

    private func sendJSON(_ obj: [String: Any], on conn: MockBridgeLoopbackServer.Connection) {
        conn.sendJSON(obj)
    }

    private func handleRPC(
        id: String,
        method: String,
        payload: [String: Any],
        on conn: MockBridgeLoopbackServer.Connection
    ) {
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
                    "address": "t-claude", "foregroundPid": 4105, "turn": 4,
                    "statusKind": "permission", "observedAtMs": Int64(Date().timeIntervalSince1970 * 1000),
                    "parsed": [
                        "kind": "permission", "mode": "numbered",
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
            sendJSON(["type": "res", "id": id, "ok": true, "data": ["ok": true, "applied": true, "state": Self.modelStatePayload(terminal: terminal, effort: newEffort)]], on: conn)

        case "listCommands":
            let cmds: [[String: Any]] = [
                ["name": "review", "description": "Run adversarial code review skill", "source": "skill"],
                ["name": "compact", "description": "Compact conversation context", "source": "builtin"],
                ["name": "mcp", "description": "Manage MCP servers in terminal", "source": "builtin", "opensTerminal": true],
            ]
            sendJSON(["type": "res", "id": id, "ok": true, "data": cmds], on: conn)

        case "askSideChat":
            sendJSON([
                "type": "res", "id": id, "ok": true,
                "data": [
                    "ok": true, "via": "summary", "thread": "side-thread-1",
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
