import os
import VelaTestSupport
import XCTest

@MainActor
final class WelcomeTests: XCTestCase {
    private func startTour() -> XCUIApplication {
        launchCleanApp(verifyHeadline: true)
    }

    private func expect(_ title: String, in app: XCUIApplication) {
        let heading = app.staticTexts["pageTitle"]
        XCTAssertTrue(heading.wait(for: \.label, toEqual: title, timeout: 5))
    }

    func testPhysicalPrinterControls() {
        let app = startTour()
        func point(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
            app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y))
        }
        point(0.25, 0.416).tap()
        expect("One task per topic.", in: app)
        point(0.65, 0.465).press(
            forDuration: 0.1, thenDragTo: point(0.65, 0.344), withVelocity: 90, thenHoldForDuration: 0.12)
        expect("See the result.", in: app)
        point(0.65, 0.465).press(
            forDuration: 0.1, thenDragTo: point(0.65, 0.62), withVelocity: 118, thenHoldForDuration: 0.13)
        expect("One task per topic.", in: app)
        app.buttons["page1"].tap()
        expect("Meet Vela.", in: app)
    }

    func testHandFeedAndResume() {
        let app = startTour()
        let center = app.coordinate(withNormalizedOffset: CGVector(dx: 0.54, dy: 0.37))
        let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.54, dy: 0.165))
        center.press(forDuration: 0.1, thenDragTo: top, withVelocity: 184, thenHoldForDuration: 0.18)
        expect("One task per topic.", in: app)
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 8))
        app.activate()
        expect("One task per topic.", in: app)
        let right = app.coordinate(withNormalizedOffset: CGVector(dx: 0.87, dy: 0.37))
        center.press(forDuration: 0.12, thenDragTo: right, withVelocity: 190, thenHoldForDuration: 0.24)
        expect("Meet Vela.", in: app)
        XCTAssertTrue(app.buttons["sound"].isHittable)
        app.buttons["motion"].tap()
        XCTAssertEqual(app.buttons["motion"].label, "Resume motion")
        let page3 = app.buttons["page3"]
        XCTAssertTrue(page3.wait(for: \.isHittable, toEqual: true, timeout: 5))
        page3.tap()
        expect("See the result.", in: app)
        app.buttons["page1"].tap()
        app.buttons["motion"].tap()
        expect("Meet Vela.", in: app)
    }

    func testPressToPairAndReplay() {
        let app = startTour()
        let enter = app.buttons["enter"]
        expect("Meet Vela.", in: app)
        enter.tap()
        expect("One task per topic.", in: app)
        enter.tap()
        expect("See the result.", in: app)
        enter.tap()

        let connect = app.buttons["connectBridge"]
        XCTAssertTrue(connect.waitForExistence(timeout: 6))
        XCTAssertFalse(connect.isEnabled)
        XCTAssertTrue(app.buttons["scanQR"].exists)
        XCTAssertTrue(app.buttons["pasteLink"].exists)

        let urlField = app.textFields["bridgeURL"]
        XCTAssertTrue(urlField.waitForExistence(timeout: 4))
        urlField.tap()
        urlField.typeText("https://bridge.example.test:8443")

        let tokenField = app.textFields["bridgeToken"]
        XCTAssertTrue(tokenField.waitForExistence(timeout: 4))
        tokenField.tap()
        tokenField.typeText("test-token-value")

        XCTAssertTrue(connect.isEnabled)

        let doneEditing = app.buttons["doneEditing"]
        if doneEditing.exists {
            doneEditing.tap()
        }

        XCTAssertTrue(app.buttons["replay"].waitForExistence(timeout: 4))
        app.buttons["replay"].tap()
        expect("Meet Vela.", in: app)

        let page3 = app.buttons["page3"]
        XCTAssertTrue(page3.wait(for: \.isHittable, toEqual: true, timeout: 5))
        page3.tap()
        expect("See the result.", in: app)
        enter.tap()
        XCTAssertTrue(connect.waitForExistence(timeout: 5))

        app.terminate()
        app.launch()
        XCTAssertTrue(app.buttons["replay"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.buttons["scanQR"].waitForExistence(timeout: 5))
        app.buttons["replay"].tap()
        expect("Meet Vela.", in: app)
    }

    func testLivePairingPortalRevealReplayAndUnpair() throws {
        let token = "ui-test-bridge-token"
        let server = try LocalHealthStubServer(expectedToken: token)
        defer { server.stop() }

        let app = startTour()
        app.buttons["page3"].tap()
        expect("See the result.", in: app)
        app.buttons["enter"].tap()

        let urlField = app.textFields["bridgeURL"]
        XCTAssertTrue(urlField.waitForExistence(timeout: 6))
        urlField.tap()
        urlField.typeText("http://127.0.0.1:\(server.port)")

        let tokenField = app.textFields["bridgeToken"]
        XCTAssertTrue(tokenField.waitForExistence(timeout: 4))
        tokenField.tap()
        tokenField.typeText("wrong-token")

        if app.buttons["doneEditing"].exists {
            app.buttons["doneEditing"].tap()
        }

        let connect = app.buttons["connectBridge"]
        XCTAssertTrue(connect.waitForExistence(timeout: 4))
        XCTAssertTrue(connect.isEnabled)
        connect.tap()

        // Rejected token surfaces inline error banner without leaving onboarding.
        XCTAssertTrue(app.descendants(matching: .any)["pairingError"].waitForExistence(timeout: 6))

        // Replace wrong token with valid token and tap Verify & Connect.
        tokenField.tap()
        tokenField.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 16))
        tokenField.typeText(token)
        if app.buttons["doneEditing"].exists {
            app.buttons["doneEditing"].tap()
        }

        XCTAssertTrue(connect.waitForExistence(timeout: 4))
        XCTAssertTrue(connect.isEnabled)
        connect.tap()

        // Verify -> Emerald Checkmark -> Inverse Concentric Portal Reveal -> Live VelaRootView.
        let connectionPill = app.buttons["connectionPill"]
        XCTAssertTrue(connectionPill.waitForExistence(timeout: 8))
        XCTAssertTrue(
            app.staticTexts["Allow bun run desktop:check in apps/desktop?"].waitForExistence(timeout: 6)
        )
        attachScreenshot("LiveInboxSnapshot")

        // Navigate to Settings -> Replay Paper Press -> Close Replay -> Unpair.
        let settingsTab = app.tabBars.buttons["Settings"]
        XCTAssertTrue(settingsTab.waitForExistence(timeout: 4))
        settingsTab.tap()

        let replayIntro = app.buttons["replayIntroSetting"]
        XCTAssertTrue(replayIntro.waitForExistence(timeout: 4))
        replayIntro.tap()
        expect("Meet Vela.", in: app)

        let closeReplay = app.buttons["closeReplay"]
        XCTAssertTrue(closeReplay.waitForExistence(timeout: 4))
        closeReplay.tap()

        let unpair = app.buttons["unpairBridge"]
        XCTAssertTrue(unpair.waitForExistence(timeout: 6))
        unpair.tap()

        XCTAssertTrue(app.buttons["scanQR"].waitForExistence(timeout: 6))
    }

    func testSlice4ShellAgentsNewAgentAndLiveTerminal() throws {
        let token = "slice4-ui-token"
        let server = try LocalHealthStubServer(expectedToken: token)
        defer { server.stop() }

        let app = startTour()
        pair(app: app, port: server.port, token: token)

        // 1. Ensure clean Mono Light for Inbox + NewAgentSheet screenshots, then verify Needs You + Active & Recent.
        XCTAssertTrue(app.tabBars.buttons["Settings"].waitForExistence(timeout: 4))
        app.tabBars.buttons["Settings"].tap()
        let lightSegment = app.buttons["Light"]
        if lightSegment.waitForExistence(timeout: 3) {
            lightSegment.tap()
        }
        app.tabBars.buttons["Inbox"].tap()

        XCTAssertTrue(app.staticTexts["Allow bun run desktop:check in apps/desktop?"].waitForExistence(timeout: 6))
        XCTAssertTrue(app.staticTexts["Bridge Server"].waitForExistence(timeout: 4))
        attachScreenshot("Slice4_01_Inbox_Light")

        // 2. NewAgentSheet: verify all 5 real brand engines + zsh + Bypass permissions default ON.
        let newAgentBtn = app.buttons["inboxNewAgent"]
        XCTAssertTrue(newAgentBtn.waitForExistence(timeout: 4))
        newAgentBtn.tap()

        for engine in ["claude", "codex", "pi", "agy", "vela", "shell"] {
            XCTAssertTrue(app.buttons["newAgentEngine_\(engine)"].waitForExistence(timeout: 4))
        }
        let bypassToggle = app.switches["newAgentBypassToggle"]
        XCTAssertTrue(bypassToggle.waitForExistence(timeout: 4))
        XCTAssertEqual(bypassToggle.value as? String, "1")
        attachScreenshot("Slice4_02_NewAgentSheet_Light")

        // Launch a fresh agent and verify push into AgentDetailShellView.
        let launchBtn = app.buttons["launchNewAgent"]
        XCTAssertTrue(launchBtn.waitForExistence(timeout: 4))
        XCTAssertTrue(launchBtn.isEnabled)
        launchBtn.tap()

        let openTermCTA = app.buttons["openLiveTerminalCTA"]
        XCTAssertTrue(openTermCTA.waitForExistence(timeout: 6))

        // Navigate back to Inbox, then switch to Settings -> OLED Dark for dark screenshots.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.tabBars.buttons["Settings"].waitForExistence(timeout: 4))
        app.tabBars.buttons["Settings"].tap()
        let darkSegment = app.buttons["OLED Dark"]
        XCTAssertTrue(darkSegment.waitForExistence(timeout: 4))
        darkSegment.tap()

        // 3. Agents tab: Machine -> Space tree, multi-pane P1/P2, collapsible >_ N workspace terminals.
        let agentsTab = app.tabBars.buttons["Agents"]
        XCTAssertTrue(agentsTab.waitForExistence(timeout: 4))
        agentsTab.tap()

        XCTAssertTrue(app.staticTexts["Vela"].waitForExistence(timeout: 6))
        XCTAssertTrue(app.staticTexts["LINUX-BOX"].waitForExistence(timeout: 4))
        XCTAssertTrue(app.staticTexts["P1"].waitForExistence(timeout: 4))
        XCTAssertTrue(app.staticTexts["P2"].waitForExistence(timeout: 4))

        let shellsChip = app.buttons["spaceTerminalsChip_sp-vela"]
        XCTAssertTrue(shellsChip.waitForExistence(timeout: 4))
        shellsChip.tap()
        XCTAssertTrue(app.staticTexts["dev-server"].waitForExistence(timeout: 4))
        attachScreenshot("Slice4_03_Agents_Dark")

        // 4. Open multi-pane agent -> verify [1 | 2] switcher -> switch to Live SwiftTerm Terminal.
        app.staticTexts["Bridge Server"].tap()
        XCTAssertTrue(app.buttons["paneSwitch_1"].waitForExistence(timeout: 4))
        XCTAssertTrue(app.buttons["paneSwitch_2"].waitForExistence(timeout: 4))

        let termModeBtn = app.buttons["stageModeTerminal"]
        XCTAssertTrue(termModeBtn.waitForExistence(timeout: 4))
        termModeBtn.tap()

        XCTAssertTrue(app.descendants(matching: .any)["swiftTermSurface"].waitForExistence(timeout: 6))
        XCTAssertTrue(app.buttons["terminalTabAgent"].waitForExistence(timeout: 4))
        XCTAssertTrue(app.buttons["spawnSpaceShell"].waitForExistence(timeout: 4))
        XCTAssertTrue(app.buttons["termKeyCtrl"].waitForExistence(timeout: 4))
        XCTAssertTrue(app.buttons["termWidth_80c"].waitForExistence(timeout: 4))
        XCTAssertTrue(app.buttons["termWidth_Fit"].waitForExistence(timeout: 4))

        // Wait briefly for hermetic binary 0x01 ANSI PTY output frame to render in SwiftTerm.
        XCTAssertTrue(server.waitForAttach(timeout: 5.0))
        Thread.sleep(forTimeInterval: 0.4)
        attachScreenshot("Slice4_04_LiveTerminal_SwiftTerm")

        // Exercise [Fit] width toggle and sticky Ctrl modifier.
        app.buttons["termWidth_Fit"].tap()
        app.buttons["termKeyCtrl"].tap()
        app.buttons["termWidth_80c"].tap()

        // Navigate back, verify Search quick-switcher shows finished sessions, then unpair cleanly.
        app.navigationBars.buttons.element(boundBy: 0).tap()

        let searchTab = app.tabBars.buttons["Search"]
        if searchTab.waitForExistence(timeout: 4) {
            searchTab.tap()
            XCTAssertTrue(app.staticTexts["Finished archive session"].waitForExistence(timeout: 5))
        }

        // Exit iOS 26 morphed Search tab back to full TabBar, restore System appearance, and unpair cleanly.
        if !app.tabBars.buttons["Settings"].exists {
            app.tabBars.buttons.element(boundBy: 0).tap()
        }
        XCTAssertTrue(app.tabBars.buttons["Settings"].waitForExistence(timeout: 4))
        app.tabBars.buttons["Settings"].tap()
        let systemSegment = app.buttons["System"]
        if systemSegment.waitForExistence(timeout: 2) {
            systemSegment.tap()
        }
        let unpair = app.buttons["unpairBridge"]
        XCTAssertTrue(unpair.waitForExistence(timeout: 6))
        unpair.tap()
        XCTAssertTrue(app.buttons["scanQR"].waitForExistence(timeout: 6))
    }
}

/// Hermetic loopback fixture backed by shared `MockBridgeLoopbackServer` for Welcome,
/// NewAgentSheet, Agents tree, and live SwiftTerm binary PTY tests.
private final class LocalHealthStubServer: @unchecked Sendable {
    var port: UInt16 { server.port }
    private let server: MockBridgeLoopbackServer
    private let attachSemaphore = DispatchSemaphore(value: 0)
    private let attachSeen = OSAllocatedUnfairLock<Bool>(initialState: false)

    init(expectedToken: String) throws {
        let attachSeen = self.attachSeen
        let attachSemaphore = self.attachSemaphore
        self.server = try MockBridgeLoopbackServer(
            expectedToken: expectedToken,
            serverId: "ui-test-srv",
            serverName: "Workstation",
            initialSnapshotJSON: Self.snapshotEventJSON,
            onRequest: { req, conn in
                switch req.method {
                case "attach":
                    let streamId = (req.payload["streamId"] as? String) ?? "stub-stream"
                    let options = req.payload["opts"] as? [String: Any]
                    let address = (options?["terminal"] as? String) ?? "t-codex"
                    let now = Int64(Date().timeIntervalSince1970 * 1000)
                    conn.sendJSON([
                        "type": "res",
                        "id": req.id,
                        "ok": true,
                        "data": [
                            "streamId": streamId,
                            "automaticInput": true,
                            "resizeNotifications": true,
                            "mode": "interactive",
                            "terminal": [
                                "address": address, "engine": "codex", "name": "bridge-server",
                                "title": "Bridge Server", "labels": ["herdr.space": "sp-vela"],
                                "argv": ["codex"], "cwd": "/workspace/vela/apps/desktop",
                                "state": "live", "created_ms": now - 120_000,
                                "cols": 96, "rows": 32, "keep": false, "turn": 3,
                                "reported": true, "records": [:], "identity": "id-codex",
                            ],
                        ],
                    ])
                    let ansiSample =
                        "\u{1B}[1;32mvela@workstation\u{1B}[0m:\u{1B}[36m~/workspace/vela\u{1B}[0m$ bun test apps/desktop/src/bridge/\r\n"
                        + "\u{1B}[32m✓\u{1B}[0m bridge-protocol.test.ts (14 pass)\r\n"
                        + "\u{1B}[32m✓\u{1B}[0m bridge-server.test.ts (18 pass)\r\n"
                        + "\u{1B}[90m--- Host Bridge WS live · 80c safe width active ---\u{1B}[0m\r\n"
                        + "\u{1B}[1;33m▸\u{1B}[0m codex: streaming binary PTY frames + CREDIT ack \u{1B}[32m● live\u{1B}[0m\r\n"
                        + "\u{1B}[1;32mvela@workstation\u{1B}[0m:\u{1B}[36m~/workspace/vela\u{1B}[0m$ "
                    conn.sendPTY(kind: 0x01, streamId: streamId, payload: Data(ansiSample.utf8))
                    let shouldSignal = attachSeen.withLock { seen -> Bool in
                        if seen { return false }
                        seen = true
                        return true
                    }
                    if shouldSignal { attachSemaphore.signal() }
                    return .handled

                case "run", "launchAgent":
                    return .json([
                        "address": "t-spawned", "engine": "claude", "name": "new-mobile-task",
                        "title": "New Mobile Agent", "labels": ["herdr.space": "sp-vela"],
                        "argv": ["claude", "--dangerously-skip-permissions"], "cwd": "/workspace/vela",
                        "state": "live", "created_ms": 1_766_200_200_000, "cols": 100, "rows": 32,
                        "keep": false, "turn": 1, "reported": true,
                        "status": ["state": "idle", "app": "claude-code", "title": "Ready"],
                        "status_ms": 1_766_200_200_000, "records": [:], "identity": "id-spawned",
                    ])

                case "getTranscript":
                    let terminal = (req.payload["terminal"] as? String) ?? "t-spawned"
                    return .json([
                        "terminal": terminal,
                        "binding": ["kind": "unbound"],
                        "messages": [],
                        "hasEarlier": false,
                        "totalLines": 0,
                    ])

                default:
                    return .null
                }
            },
            onBinaryFrame: { frame, conn in
                guard let decoded = MockBridgeLoopbackServer.decodePTYFrame(frame), decoded.kind == 0x02 else { return }
                conn.sendPTY(kind: 0x01, streamId: decoded.streamId, payload: decoded.payload)
            }
        )
    }

    func waitForAttach(timeout: TimeInterval) -> Bool {
        if attachSeen.withLock({ $0 }) { return true }
        return attachSemaphore.wait(timeout: .now() + timeout) == .success
    }

    func stop() {
        server.stop()
    }

    private static var snapshotEventJSON: String {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let t1 = now - 35_000
        let t2 = now - 120_000
        let t3 = now - 360_000
        let t4 = now - 840_000
        let t5 = now - 1_500_000
        let tOld = now - 7_200_000

        let claudeTerm: [String: Any] = [
            "address": "t-claude", "engine": "claude", "name": "ios-s3-review",
            "title": "Fix Keychain & BridgeClient concurrency",
            "labels": ["herdr.space": "sp-vela", "herdr.pinned": "1"],
            "argv": ["claude"], "cwd": "/workspace/vela", "state": "live",
            "created_ms": t3, "finished_ms": NSNull(), "pid": 4102, "parent": NSNull(),
            "cols": 120, "rows": 36, "keep": true, "reason": NSNull(), "exit_code": NSNull(),
            "signal": NSNull(), "turn": 4, "reported": true,
            "status": ["state": "blocked", "app": "claude-code", "title": "Permission required", "msg": "Allow bun run desktop:check in apps/desktop?", "kind": "permission", "progress": NSNull()],
            "status_ms": t1, "records": [:],
            "foreground": ["pid": 4105, "name": "claude", "argv": ["claude"], "cwd": "/workspace/vela"],
            "first_message": ["sent": true, "reason": NSNull(), "started": true, "turn": 1],
            "template": NSNull(), "identity": "id-claude",
        ]
        let codexTerm: [String: Any] = [
            "address": "t-codex", "engine": "codex", "name": "bridge-server",
            "title": "Host Bridge WebSocket & Binary PTY",
            "labels": ["herdr.space": "sp-vela", "herdr.tab": "tab-bridge"],
            "argv": ["codex"], "cwd": "/workspace/vela/apps/desktop", "state": "live",
            "created_ms": t4, "finished_ms": NSNull(), "pid": 4201, "parent": NSNull(),
            "cols": 120, "rows": 36, "keep": false, "reason": NSNull(), "exit_code": NSNull(),
            "signal": NSNull(), "turn": 3, "reported": true,
            "status": ["state": "working", "app": "codex", "title": "Implementing binary-pty.ts", "msg": "Streaming binary PTY frames + CREDIT ack", "kind": NSNull(), "progress": NSNull()],
            "status_ms": t2, "records": [:],
            "foreground": ["pid": 4205, "name": "codex", "argv": ["codex"], "cwd": "/workspace/vela/apps/desktop"],
            "first_message": NSNull(), "template": NSNull(), "identity": "id-codex",
        ]
        let agyTerm: [String: Any] = [
            "address": "t-agy", "engine": "agy", "name": "motion-choreo",
            "title": "Concentric Liquid Glass portal polish",
            "labels": ["herdr.space": "sp-vela", "herdr.tab": "tab-bridge"],
            "argv": ["agy"], "cwd": "/workspace/vela/apps/mobile", "state": "live",
            "created_ms": t5, "finished_ms": NSNull(), "pid": 4401, "parent": NSNull(),
            "cols": 100, "rows": 30, "keep": false, "reason": NSNull(), "exit_code": NSNull(),
            "signal": NSNull(), "turn": 6, "reported": true,
            "status": ["state": "idle", "app": "antigravity", "title": "Ready", "msg": NSNull(), "kind": NSNull(), "progress": NSNull()],
            "status_ms": t4, "records": [:],
            "foreground": ["pid": 4402, "name": "antigravity", "argv": ["agy"], "cwd": "/workspace/vela/apps/mobile"],
            "first_message": NSNull(), "template": NSNull(), "identity": "id-agy",
        ]
        let velaTerm: [String: Any] = [
            "address": "t-vela", "engine": "vela", "name": "vela-self",
            "title": "Triage release checklist",
            "labels": ["herdr.space": "sp-vela", "herdr.seen": "0"],
            "argv": ["vela"], "cwd": "/workspace/vela", "state": "live",
            "created_ms": t5, "finished_ms": NSNull(), "pid": 4501, "parent": NSNull(),
            "cols": 100, "rows": 30, "keep": false, "reason": NSNull(), "exit_code": NSNull(),
            "signal": NSNull(), "turn": 2, "reported": true,
            "status": ["state": "idle", "app": "vela", "title": "Done", "msg": "Checklist updated for v0.10", "kind": NSNull(), "progress": NSNull()],
            "status_ms": t3, "records": [:],
            "foreground": ["pid": 4502, "name": "vela", "argv": ["vela"], "cwd": "/workspace/vela"],
            "first_message": NSNull(), "template": NSNull(), "identity": "id-vela",
        ]
        let devTerm: [String: Any] = [
            "address": "t-dev", "name": "dev-server", "title": "dev-server",
            "labels": ["herdr.space": "sp-vela"], "argv": ["zsh"], "cwd": "/workspace/vela",
            "state": "live", "created_ms": t5, "finished_ms": NSNull(), "pid": 4550, "parent": NSNull(),
            "cols": 100, "rows": 30, "keep": false, "reason": NSNull(), "exit_code": NSNull(),
            "signal": NSNull(), "turn": 0, "reported": false, "status": NSNull(), "status_ms": NSNull(),
            "records": [:], "foreground": ["pid": 4551, "name": "vite", "argv": ["vite"], "cwd": "/workspace/vela"],
            "first_message": NSNull(), "template": NSNull(), "identity": "id-dev",
        ]
        let zshTerm: [String: Any] = [
            "address": "t-zsh", "name": "workspace-shell", "title": "workspace-shell",
            "labels": ["herdr.space": "sp-vela"], "argv": ["zsh"], "cwd": "/workspace/vela",
            "state": "live", "created_ms": t5, "finished_ms": NSNull(), "pid": 4560, "parent": NSNull(),
            "cols": 100, "rows": 30, "keep": false, "reason": NSNull(), "exit_code": NSNull(),
            "signal": NSNull(), "turn": 0, "reported": false, "status": NSNull(), "status_ms": NSNull(),
            "records": [:], "foreground": ["pid": 4560, "name": "zsh", "argv": ["zsh"], "cwd": "/workspace/vela"],
            "first_message": NSNull(), "template": NSNull(), "identity": "id-zsh",
        ]
        let piTerm: [String: Any] = [
            "address": "linux-box/t-pi", "machine": "linux-box", "engine": "pi",
            "name": "e2e-runner", "title": "Verify SwiftPM wire fixtures",
            "labels": ["herdr.space": "sp-linux"], "argv": ["pi"], "cwd": "/workspace/vela-mobile",
            "state": "live", "created_ms": t4, "finished_ms": NSNull(), "pid": 4301, "parent": NSNull(),
            "cols": 100, "rows": 30, "keep": false, "reason": NSNull(), "exit_code": NSNull(),
            "signal": NSNull(), "turn": 2, "reported": true,
            "status": ["state": "working", "app": "pi", "title": "Thinking", "msg": NSNull(), "kind": NSNull(), "progress": NSNull()],
            "status_ms": t2, "records": [:],
            "foreground": ["pid": 4302, "name": "pi", "argv": ["pi"], "cwd": "/workspace/vela-mobile"],
            "first_message": NSNull(), "template": NSNull(), "identity": "id-pi",
        ]
        let finishedTerm: [String: Any] = [
            "address": "t-finished", "engine": "claude", "name": "archive-task",
            "title": "Finished archive session", "labels": ["herdr.space": "sp-vela"],
            "argv": ["claude"], "cwd": "/workspace/vela", "state": "finished",
            "created_ms": tOld, "finished_ms": t5, "pid": NSNull(), "parent": NSNull(),
            "cols": 100, "rows": 30, "keep": false, "reason": "exited", "exit_code": 0,
            "signal": NSNull(), "turn": 5, "reported": true, "status": NSNull(), "status_ms": NSNull(),
            "records": [:], "foreground": NSNull(), "first_message": NSNull(),
            "template": NSNull(), "identity": "id-fin",
        ]

        let bridgePanes: [[String: Any]] = [
            ["address": "t-codex", "index": 1, "title": "Bridge Server", "kind": "agent"],
            ["address": "t-agy", "index": 2, "title": "Portal Motion", "kind": "agent"],
        ]
        let localItems: [[String: Any]] = [
            ["terminal": claudeTerm, "kind": "agent", "title": "Fix Keychain & BridgeClient concurrency", "engineTag": "claude", "tone": "waiting", "statusMark": "blocked", "pinned": true, "depth": 0, "paneDepth": 0, "activityMs": t1, "attentionRank": 0],
            ["terminal": codexTerm, "kind": "agent", "title": "Bridge Server", "engineTag": "codex", "tone": "working", "statusMark": "working", "pinned": false, "depth": 0, "tabKey": "tab-bridge", "paneDepth": 0, "activityMs": t2, "attentionRank": 1],
            ["terminal": agyTerm, "kind": "agent", "title": "Portal Motion", "engineTag": "agy", "tone": "idle", "statusMark": NSNull(), "pinned": false, "depth": 0, "tabKey": "tab-bridge", "paneDepth": 0, "activityMs": t4, "attentionRank": 2],
            ["terminal": velaTerm, "kind": "agent", "title": "Triage release checklist", "engineTag": "vela", "tone": "unread", "statusMark": "done", "pinned": false, "depth": 0, "paneDepth": 0, "activityMs": t3, "attentionRank": 2],
        ]
        let localTerminals: [[String: Any]] = [
            ["terminal": devTerm, "kind": "process", "title": "dev-server", "engineTag": "shell", "tone": "idle", "statusMark": NSNull(), "pinned": false, "depth": 0, "paneDepth": 0, "activityMs": t5, "attentionRank": 2],
            ["terminal": zshTerm, "kind": "shell", "title": "workspace-shell", "engineTag": "shell", "tone": "idle", "statusMark": NSNull(), "pinned": false, "depth": 0, "paneDepth": 0, "activityMs": t5, "attentionRank": 2],
        ]
        let remoteItems: [[String: Any]] = [
            ["terminal": piTerm, "kind": "agent", "title": "Verify SwiftPM wire fixtures", "engineTag": "pi", "tone": "working", "statusMark": "working", "pinned": false, "depth": 0, "paneDepth": 0, "activityMs": t2, "attentionRank": 1],
        ]

        let payload: [String: Any] = [
            "type": "event",
            "event": "snapshot",
            "data": [
                "connection": "connected", "version": "0.1.23", "coreName": "herdr-core",
                "features": ["attach.automatic_input"],
                "terminals": [claudeTerm, codexTerm, agyTerm, velaTerm, devTerm, zshTerm, piTerm, finishedTerm],
                "machines": [[
                    "name": "linux-box", "target": "dev@linux-box.example.test", "id": "m-linux",
                    "host": "linux-box.example.test", "version": "0.1.23", "state": "connected",
                    "session": "default", "temporary": false, "via": false, "since_ms": tOld,
                    "why": NSNull(), "keeps_running_after_logout": true, "logout_linger_user": "dev",
                ]],
                "docs": [
                    "": ["version": 1, "spaces": [["id": "sp-vela", "name": "Vela", "folder": "/workspace/vela", "tabs": [["id": "tab-bridge", "name": "Bridge & Portal", "terminals": ["t-codex", "t-agy"], "panes": ["t-codex": ["paneId": "p1", "title": "Bridge Server"], "t-agy": ["paneId": "p2", "title": "Portal Motion"]]]]]]],
                    "linux-box": ["machine": "linux-box", "version": 1, "spaces": [["id": "sp-linux", "name": "vela-mobile", "folder": "/workspace/vela-mobile", "tabs": []]]],
                ],
                "templates": [], "herdrAppAvailable": true, "sessionTitles": [:],
                "sidebarTree": [
                    "machines": [
                        ["machine": NSNull(), "isLocal": true, "state": "connected", "spaces": [[
                            "key": "::sp-vela", "spaceId": "sp-vela", "realSpaceId": "sp-vela", "name": "Vela",
                            "folder": "/workspace/vela", "machine": NSNull(), "inHerdrDoc": true,
                            "items": localItems, "terminals": localTerminals,
                        ]]],
                        ["machine": "linux-box", "isLocal": false, "state": "connected", "host": "linux-box.example.test", "spaces": [[
                            "key": "linux-box::sp-linux", "spaceId": "sp-linux", "realSpaceId": "sp-linux", "name": "vela-mobile",
                            "folder": "/workspace/vela-mobile", "machine": "linux-box", "inHerdrDoc": true,
                            "items": remoteItems, "terminals": [],
                        ]]],
                    ],
                    "other": [], "totalLive": 7, "attentionAddresses": ["t-claude"],
                    "tabPanesByAddress": ["t-codex": bridgePanes, "t-agy": bridgePanes],
                ],
            ],
        ]
        let data = try! JSONSerialization.data(withJSONObject: payload)
        return String(data: data, encoding: .utf8)!
    }
}
