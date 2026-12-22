import CryptoKit
import Network
import os
import XCTest

@MainActor
final class WelcomeTests: XCTestCase {
    private func startTour() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        if app.buttons["page1"].waitForExistence(timeout: 3) {
            XCTAssertTrue(app.buttons["enter"].waitForExistence(timeout: 6))
            if !app.staticTexts["pageTitle"].exists { XCTFail("The onboarding headline is missing.") }
            return app
        }
        // Self-heal if a prior interrupted run left paired credentials in Simulator Keychain.
        if app.tabBars.buttons["Settings"].waitForExistence(timeout: 2) {
            app.tabBars.buttons["Settings"].tap()
            let unpair = app.buttons["unpairBridge"]
            XCTAssertTrue(unpair.waitForExistence(timeout: 5))
            unpair.tap()
        }
        XCTAssertTrue(app.buttons["replay"].waitForExistence(timeout: 6))
        app.buttons["replay"].tap()
        XCTAssertTrue(app.buttons["enter"].waitForExistence(timeout: 6))
        if !app.staticTexts["pageTitle"].exists { XCTFail("The onboarding headline is missing.") }
        return app
    }

    private func expect(_ title: String, in app: XCUIApplication) {
        let heading = app.staticTexts["pageTitle"]
        XCTAssertTrue(heading.wait(for: \.label, toEqual: title, timeout: 5))
    }

    private func pairWithLoopbackServer(app: XCUIApplication, port: UInt16, token: String) {
        app.buttons["page3"].tap()
        expect("See the result.", in: app)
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
        XCTAssertTrue(connect.isEnabled)
        connect.tap()

        let connectionPill = app.buttons["connectionPill"]
        XCTAssertTrue(connectionPill.waitForExistence(timeout: 8))
    }

    private func attachScreenshot(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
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
        pairWithLoopbackServer(app: app, port: server.port, token: token)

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

/// Hermetic `127.0.0.1` HTTP + bidirectional RFC 6455 WebSocket bridge stub answering
/// `GET /v1/health`, `/v1/ws` snapshot push, `herdr.*` RPCs (`attach`, `run`, `detach`,
/// `markSeen`, `setActiveTerminal`, etc.), and framed binary `0x01`/`0x02` PTY streams.
private final class LocalHealthStubServer: @unchecked Sendable {
    private(set) var port: UInt16 = 0
    private let listener: NWListener
    private let queue = DispatchQueue(label: "si.velab.Vela.ui-test-bridge")
    private let connections = OSAllocatedUnfairLock<[NWConnection]>(initialState: [])
    private let attachSemaphore = DispatchSemaphore(value: 0)
    private let attachSeen = OSAllocatedUnfairLock<Bool>(initialState: false)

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
                let bound = listener.port?.rawValue
                startup.withLock { $0.port = bound }
                ready.signal()
            case .failed(let error):
                startup.withLock { $0.error = error }
                ready.signal()
            default:
                break
            }
        }

        listener.newConnectionHandler = { [weak self, queue] connection in
            guard let self else { return }
            self.connections.withLock { $0.append(connection) }
            connection.start(queue: queue)
            self.handleHTTPOrUpgrade(connection: connection, expectedToken: expectedToken)
        }

        listener.start(queue: queue)
        _ = ready.wait(timeout: .now() + 3)
        let result = startup.withLock { $0 }
        if let startError = result.error {
            listener.cancel()
            throw startError
        }
        guard let boundPort = result.port, boundPort > 0 else {
            listener.cancel()
            throw NSError(
                domain: "LocalHealthStubServer",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Failed to bind loopback port."]
            )
        }
        self.port = boundPort
    }

    func waitForAttach(timeout: TimeInterval) -> Bool {
        if attachSeen.withLock({ $0 }) { return true }
        return attachSemaphore.wait(timeout: .now() + timeout) == .success
    }

    func stop() {
        listener.cancel()
        let active = connections.withLock { list -> [NWConnection] in
            let copy = list
            list.removeAll()
            return copy
        }
        for conn in active {
            conn.cancel()
        }
    }

    private func handleHTTPOrUpgrade(connection: NWConnection, expectedToken: String) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, _, _ in
            guard let self else { return }
            let requestText = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            let authorized = requestText.localizedCaseInsensitiveContains("authorization: bearer \(expectedToken)")

            if authorized && requestText.contains("GET /v1/ws"),
                let wsKey = Self.headerValue(named: "sec-websocket-key", in: requestText)
            {
                let accept = Self.webSocketAccept(for: wsKey)
                let upgrade =
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
                var packet = Data(upgrade.utf8)
                packet.append(Self.webSocketFrame(opcode: 0x1, payload: Data(Self.snapshotEventJSON.utf8)))
                connection.send(content: packet, completion: .idempotent)
                self.readWebSocketLoop(connection: connection, buffer: Data())
                return
            }

            let response: String
            if authorized && requestText.contains("GET /v1/health") {
                let body = #"{"ok":true,"bridgeVersion":"1.0.0","serverId":"ui-test-srv","serverName":"Workstation","coreVersion":"0.1.23","coreName":"herdr-core","connection":"connected"}"#
                response = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
            } else {
                let body = #"{"error":"unauthorized"}"#
                response = "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
            }
            connection.send(content: Data(response.utf8), completion: .contentProcessed { _ in
                connection.cancel()
            })
        }
    }

    private func readWebSocketLoop(connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            guard let self, let data, !data.isEmpty, error == nil else { return }
            var nextBuffer = buffer
            nextBuffer.append(data)

            while let (opcode, payload, consumed) = Self.parseClientFrame(from: nextBuffer) {
                nextBuffer.removeFirst(consumed)
                switch opcode {
                case 0x1: // Text frame (JSON RPC)
                    if let text = String(data: payload, encoding: .utf8) {
                        self.handleClientJSON(text, on: connection)
                    }
                case 0x2: // Binary frame (`0x02 PTY_IN` echo back as `0x01 PTY_OUT`)
                    self.handleClientBinaryPTY(payload, on: connection)
                case 0x9: // Ping -> Pong
                    connection.send(content: Self.webSocketFrame(opcode: 0xA, payload: payload), completion: .idempotent)
                case 0x8: // Close
                    connection.cancel()
                    return
                default:
                    break
                }
            }

            if !isComplete {
                self.readWebSocketLoop(connection: connection, buffer: nextBuffer)
            }
        }
    }

    private func handleClientJSON(_ text: String, on connection: NWConnection) {
        guard let data = text.data(using: .utf8),
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let type = obj["type"] as? String
        else { return }

        guard type == "req",
            let id = obj["id"] as? String,
            let payload = obj["payload"] as? [String: Any],
            let method = payload["method"] as? String
        else { return }

        switch method {
        case "attach":
            let streamId = (payload["streamId"] as? String) ?? "stub-stream"
            let options = payload["opts"] as? [String: Any]
            let address = (options?["terminal"] as? String) ?? "t-codex"
            let now = Int64(Date().timeIntervalSince1970 * 1000)
            let response: [String: Any] = [
                "type": "res",
                "id": id,
                "ok": true,
                "data": [
                    "streamId": streamId,
                    "automaticInput": true,
                    "resizeNotifications": true,
                    "mode": "interactive",
                    "terminal": [
                        "address": address,
                        "engine": "codex",
                        "name": "bridge-server",
                        "title": "Bridge Server",
                        "labels": ["herdr.space": "sp-vela"],
                        "argv": ["codex"],
                        "cwd": "/workspace/vela/apps/desktop",
                        "state": "live",
                        "created_ms": now - 120_000,
                        "cols": 96,
                        "rows": 32,
                        "keep": false,
                        "turn": 3,
                        "reported": true,
                        "records": [:],
                        "identity": "id-codex",
                    ],
                ],
            ]
            sendJSON(response, on: connection)

            // Push realistic colored ANSI PTY output right after attach succeeds.
            let ansiSample =
                "\u{1B}[1;32mvela@workstation\u{1B}[0m:\u{1B}[36m~/workspace/vela\u{1B}[0m$ bun test apps/desktop/src/bridge/\r\n"
                + "\u{1B}[32m✓\u{1B}[0m bridge-protocol.test.ts (14 pass)\r\n"
                + "\u{1B}[32m✓\u{1B}[0m bridge-server.test.ts (18 pass)\r\n"
                + "\u{1B}[90m--- Host Bridge WS live · 80c safe width active ---\u{1B}[0m\r\n"
                + "\u{1B}[1;33m▸\u{1B}[0m codex: streaming binary PTY frames + CREDIT ack \u{1B}[32m● live\u{1B}[0m\r\n"
                + "\u{1B}[1;32mvela@workstation\u{1B}[0m:\u{1B}[36m~/workspace/vela\u{1B}[0m$ "
            let binaryFrame = Self.encodePTYFrame(kind: 0x01, streamId: streamId, payload: Data(ansiSample.utf8))
            connection.send(content: Self.webSocketFrame(opcode: 0x2, payload: binaryFrame), completion: .idempotent)

            let shouldSignal = attachSeen.withLock { seen -> Bool in
                if seen { return false }
                seen = true
                return true
            }
            if shouldSignal { attachSemaphore.signal() }

        case "run":
            let created: [String: Any] = [
                "address": "t-spawned",
                "engine": "claude",
                "name": "new-mobile-task",
                "title": "New Mobile Agent",
                "labels": ["herdr.space": "sp-vela"],
                "argv": ["claude", "--dangerously-skip-permissions"],
                "cwd": "/workspace/vela",
                "state": "live",
                "created_ms": 1766200200000,
                "cols": 100,
                "rows": 32,
                "keep": false,
                "turn": 1,
                "reported": true,
                "status": ["state": "idle", "app": "claude-code", "title": "Ready"],
                "status_ms": 1766200200000,
                "records": [:],
                "identity": "id-spawned",
            ]
            sendJSON(["type": "res", "id": id, "ok": true, "data": created], on: connection)

        default:
            sendJSON(["type": "res", "id": id, "ok": true, "data": NSNull()], on: connection)
        }
    }

    private func handleClientBinaryPTY(_ frame: Data, on connection: NWConnection) {
        guard frame.count >= 4, frame[0] == 0x02 else { return }
        let streamLen = Int((UInt16(frame[1]) << 8) | UInt16(frame[2]))
        guard frame.count >= 3 + streamLen else { return }
        let streamData = frame.subdata(in: 3..<(3 + streamLen))
        let payload = frame.subdata(in: (3 + streamLen)..<frame.count)
        guard let streamId = String(data: streamData, encoding: .utf8) else { return }
        let echo = Self.encodePTYFrame(kind: 0x01, streamId: streamId, payload: payload)
        connection.send(content: Self.webSocketFrame(opcode: 0x2, payload: echo), completion: .idempotent)
    }

    private func sendJSON(_ object: [String: Any], on connection: NWConnection) {
        guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
        connection.send(content: Self.webSocketFrame(opcode: 0x1, payload: data), completion: .idempotent)
    }

    private static func encodePTYFrame(kind: UInt8, streamId: String, payload: Data) -> Data {
        let idBytes = Data(streamId.utf8)
        let len = UInt16(idBytes.count)
        var out = Data(capacity: 3 + idBytes.count + payload.count)
        out.append(kind)
        out.append(UInt8((len >> 8) & 0xFF))
        out.append(UInt8(len & 0xFF))
        out.append(idBytes)
        out.append(payload)
        return out
    }

    private static func parseClientFrame(from data: Data) -> (opcode: UInt8, payload: Data, consumed: Int)? {
        let bytes = [UInt8](data)
        guard bytes.count >= 2 else { return nil }
        let opcode = bytes[0] & 0x0F
        let masked = (bytes[1] & 0x80) != 0
        var length = Int(bytes[1] & 0x7F)
        var offset = 2
        if length == 126 {
            guard bytes.count >= 4 else { return nil }
            length = Int((UInt16(bytes[2]) << 8) | UInt16(bytes[3]))
            offset = 4
        } else if length == 127 {
            guard bytes.count >= 10 else { return nil }
            var l64: UInt64 = 0
            for i in 0..<8 { l64 = (l64 << 8) | UInt64(bytes[2 + i]) }
            length = Int(l64)
            offset = 10
        }
        let maskLen = masked ? 4 : 0
        guard bytes.count >= offset + maskLen + length else { return nil }
        var payload = Array(bytes[(offset + maskLen)..<(offset + maskLen + length)])
        if masked {
            let mask = [bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]]
            for i in 0..<payload.count {
                payload[i] ^= mask[i % 4]
            }
        }
        return (opcode, Data(payload), offset + maskLen + length)
    }

    private static func headerValue(named name: String, in request: String) -> String? {
        let needle = name.lowercased() + ":"
        for line in request.components(separatedBy: "\r\n") {
            if line.lowercased().hasPrefix(needle) {
                return line.dropFirst(needle.count).trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return nil
    }

    private static func webSocketAccept(for key: String) -> String {
        let digest = Insecure.SHA1.hash(data: Data((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))
        return Data(digest).base64EncodedString()
    }

    private static func webSocketFrame(opcode: UInt8, payload: Data) -> Data {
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

    private static var snapshotEventJSON: String {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let t1 = now - 35_000        // 35s ago
        let t2 = now - 120_000       // 2m ago
        let t3 = now - 360_000       // 6m ago
        let t4 = now - 840_000       // 14m ago
        let t5 = now - 1_500_000     // 25m ago
        let tOld = now - 7_200_000   // 2h ago
        return """
        {"type":"event","event":"snapshot","data":{"connection":"connected","version":"0.1.23","coreName":"herdr-core","features":["attach.automatic_input"],"terminals":[{"address":"t-claude","engine":"claude","name":"ios-s3-review","title":"Fix Keychain & BridgeClient concurrency","labels":{"herdr.space":"sp-vela","herdr.pinned":"1"},"argv":["claude"],"cwd":"/workspace/vela","state":"live","created_ms":\(t3),"finished_ms":null,"pid":4102,"parent":null,"cols":120,"rows":36,"keep":true,"reason":null,"exit_code":null,"signal":null,"turn":4,"reported":true,"status":{"state":"blocked","app":"claude-code","title":"Permission required","msg":"Allow bun run desktop:check in apps/desktop?","kind":"permission","progress":null},"status_ms":\(t1),"records":{},"foreground":{"pid":4105,"name":"claude","argv":["claude"],"cwd":"/workspace/vela"},"first_message":{"sent":true,"reason":null,"started":true,"turn":1},"template":null,"identity":"id-claude"},{"address":"t-codex","engine":"codex","name":"bridge-server","title":"Host Bridge WebSocket & Binary PTY","labels":{"herdr.space":"sp-vela","herdr.tab":"tab-bridge"},"argv":["codex"],"cwd":"/workspace/vela/apps/desktop","state":"live","created_ms":\(t4),"finished_ms":null,"pid":4201,"parent":null,"cols":120,"rows":36,"keep":false,"reason":null,"exit_code":null,"signal":null,"turn":3,"reported":true,"status":{"state":"working","app":"codex","title":"Implementing binary-pty.ts","msg":"Streaming binary PTY frames + CREDIT ack","kind":null,"progress":null},"status_ms":\(t2),"records":{},"foreground":{"pid":4205,"name":"codex","argv":["codex"],"cwd":"/workspace/vela/apps/desktop"},"first_message":null,"template":null,"identity":"id-codex"},{"address":"t-agy","engine":"agy","name":"motion-choreo","title":"Concentric Liquid Glass portal polish","labels":{"herdr.space":"sp-vela","herdr.tab":"tab-bridge"},"argv":["agy"],"cwd":"/workspace/vela/apps/mobile","state":"live","created_ms":\(t5),"finished_ms":null,"pid":4401,"parent":null,"cols":100,"rows":30,"keep":false,"reason":null,"exit_code":null,"signal":null,"turn":6,"reported":true,"status":{"state":"idle","app":"antigravity","title":"Ready","msg":null,"kind":null,"progress":null},"status_ms":\(t4),"records":{},"foreground":{"pid":4402,"name":"antigravity","argv":["agy"],"cwd":"/workspace/vela/apps/mobile"},"first_message":null,"template":null,"identity":"id-agy"},{"address":"t-vela","engine":"vela","name":"vela-self","title":"Triage release checklist","labels":{"herdr.space":"sp-vela","herdr.seen":"0"},"argv":["vela"],"cwd":"/workspace/vela","state":"live","created_ms":\(t5),"finished_ms":null,"pid":4501,"parent":null,"cols":100,"rows":30,"keep":false,"reason":null,"exit_code":null,"signal":null,"turn":2,"reported":true,"status":{"state":"idle","app":"vela","title":"Done","msg":"Checklist updated for v0.10","kind":null,"progress":null},"status_ms":\(t3),"records":{},"foreground":{"pid":4502,"name":"vela","argv":["vela"],"cwd":"/workspace/vela"},"first_message":null,"template":null,"identity":"id-vela"},{"address":"t-dev","name":"dev-server","title":"dev-server","labels":{"herdr.space":"sp-vela"},"argv":["zsh"],"cwd":"/workspace/vela","state":"live","created_ms":\(t5),"finished_ms":null,"pid":4550,"parent":null,"cols":100,"rows":30,"keep":false,"reason":null,"exit_code":null,"signal":null,"turn":0,"reported":false,"status":null,"status_ms":null,"records":{},"foreground":{"pid":4551,"name":"vite","argv":["vite"],"cwd":"/workspace/vela"},"first_message":null,"template":null,"identity":"id-dev"},{"address":"t-zsh","name":"workspace-shell","title":"workspace-shell","labels":{"herdr.space":"sp-vela"},"argv":["zsh"],"cwd":"/workspace/vela","state":"live","created_ms":\(t5),"finished_ms":null,"pid":4560,"parent":null,"cols":100,"rows":30,"keep":false,"reason":null,"exit_code":null,"signal":null,"turn":0,"reported":false,"status":null,"status_ms":null,"records":{},"foreground":{"pid":4560,"name":"zsh","argv":["zsh"],"cwd":"/workspace/vela"},"first_message":null,"template":null,"identity":"id-zsh"},{"address":"linux-box/t-pi","machine":"linux-box","engine":"pi","name":"e2e-runner","title":"Verify SwiftPM wire fixtures","labels":{"herdr.space":"sp-linux"},"argv":["pi"],"cwd":"/workspace/vela-mobile","state":"live","created_ms":\(t4),"finished_ms":null,"pid":4301,"parent":null,"cols":100,"rows":30,"keep":false,"reason":null,"exit_code":null,"signal":null,"turn":2,"reported":true,"status":{"state":"working","app":"pi","title":"Thinking","msg":null,"kind":null,"progress":null},"status_ms":\(t2),"records":{},"foreground":{"pid":4302,"name":"pi","argv":["pi"],"cwd":"/workspace/vela-mobile"},"first_message":null,"template":null,"identity":"id-pi"},{"address":"t-finished","engine":"claude","name":"archive-task","title":"Finished archive session","labels":{"herdr.space":"sp-vela"},"argv":["claude"],"cwd":"/workspace/vela","state":"finished","created_ms":\(tOld),"finished_ms":\(t5),"pid":null,"parent":null,"cols":100,"rows":30,"keep":false,"reason":"exited","exit_code":0,"signal":null,"turn":5,"reported":true,"status":null,"status_ms":null,"records":{},"foreground":null,"first_message":null,"template":null,"identity":"id-fin"}],"machines":[{"name":"linux-box","target":"dev@linux-box.example.test","id":"m-linux","host":"linux-box.example.test","version":"0.1.23","state":"connected","session":"default","temporary":false,"via":false,"since_ms":\(tOld),"why":null,"keeps_running_after_logout":true,"logout_linger_user":"dev"}],"docs":{"":{"version":1,"spaces":[{"id":"sp-vela","name":"Vela","folder":"/workspace/vela","tabs":[{"id":"tab-bridge","name":"Bridge & Portal","terminals":["t-codex","t-agy"],"panes":{"t-codex":{"paneId":"p1","title":"Bridge Server"},"t-agy":{"paneId":"p2","title":"Portal Motion"}}}]}]},"linux-box":{"machine":"linux-box","version":1,"spaces":[{"id":"sp-linux","name":"vela-mobile","folder":"/workspace/vela-mobile","tabs":[]}]}},"templates":[],"herdrAppAvailable":true,"sessionTitles":{}}}
        """
    }
}
