import CryptoKit
import Network
import os
import XCTest

@MainActor
final class WelcomeTests: XCTestCase {
    private func startTour() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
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
        let inboxShot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        inboxShot.name = "LiveInboxSnapshot"
        inboxShot.lifetime = .keepAlways
        add(inboxShot)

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
}

/// Minimal hermetic `127.0.0.1` HTTP + WebSocket stub answering `GET /v1/health` and `/v1/ws` snapshot push.
private final class LocalHealthStubServer: @unchecked Sendable {
    let port: UInt16
    private let listener: NWListener
    private let queue = DispatchQueue(label: "si.velab.Vela.ui-test-bridge")
    private let connections = OSAllocatedUnfairLock<[NWConnection]>(initialState: [])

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

        let connectionsBox = self.connections
        listener.newConnectionHandler = { [queue] connection in
            connectionsBox.withLock { $0.append(connection) }
            connection.start(queue: queue)
            connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { data, _, _, _ in
                let requestText = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                let authorized = requestText.localizedCaseInsensitiveContains("authorization: bearer \(expectedToken)")

                if authorized && requestText.contains("GET /v1/ws"),
                    let wsKey = Self.headerValue(named: "sec-websocket-key", in: requestText)
                {
                    let accept = Self.webSocketAccept(for: wsKey)
                    let upgrade =
                        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
                    var packet = Data(upgrade.utf8)
                    packet.append(Self.webSocketTextFrame(Self.snapshotEventJSON))
                    connection.send(content: packet, completion: .idempotent)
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

        listener.start(queue: queue)
        _ = ready.wait(timeout: .now() + 3)
        let result = startup.withLock { $0 }
        if let startError = result.error {
            listener.cancel()
            throw startError
        }
        guard let boundPort = result.port, boundPort > 0 else {
            listener.cancel()
            throw NSError(domain: "LocalHealthStubServer", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to bind loopback port."])
        }
        self.port = boundPort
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

    private static func webSocketTextFrame(_ text: String) -> Data {
        let payload = Data(text.utf8)
        var frame = Data([0x81])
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

    private static let snapshotEventJSON = #"""
    {"type":"event","event":"snapshot","data":{"connection":"connected","version":"0.1.23","coreName":"herdr-core","features":["attach.automatic_input"],"terminals":[{"address":"workstation/t-claude","machine":"workstation","engine":"claude","name":"ios-s3-review","title":"Fix Keychain & BridgeClient concurrency","labels":{"herdr.space":"sp-vela","herdr.pinned":"1"},"argv":["claude"],"cwd":"/workspace/vela","state":"live","created_ms":1766200000000,"finished_ms":null,"pid":4102,"parent":null,"cols":120,"rows":36,"keep":true,"reason":null,"exit_code":null,"signal":null,"turn":4,"reported":true,"status":{"state":"blocked","app":"claude-code","title":"Permission required","msg":"Allow bun run desktop:check in apps/desktop?","kind":"permission","progress":null},"status_ms":1766200100000,"records":{},"foreground":{"pid":4105,"name":"claude","argv":["claude"],"cwd":"/workspace/vela"},"first_message":{"sent":true,"reason":null,"started":true,"turn":1},"template":null,"identity":"id-claude"},{"address":"workstation/t-codex","machine":"workstation","engine":"codex","name":"bridge-server","title":"Host Bridge WebSocket & Binary PTY","labels":{"herdr.space":"sp-vela"},"argv":["codex"],"cwd":"/workspace/vela/apps/desktop","state":"live","created_ms":1766199000000,"finished_ms":null,"pid":4201,"parent":null,"cols":120,"rows":36,"keep":false,"reason":null,"exit_code":null,"signal":null,"turn":3,"reported":true,"status":{"state":"running","app":"codex","title":"Implementing binary-pty.ts","msg":null,"kind":null,"progress":null},"status_ms":1766200090000,"records":{},"foreground":{"pid":4205,"name":"codex","argv":["codex"],"cwd":"/workspace/vela/apps/desktop"},"first_message":null,"template":null,"identity":"id-codex"},{"address":"linux-box/t-pi","machine":"linux-box","engine":"pi","name":"e2e-runner","title":"Verify SwiftPM wire fixtures","labels":{"herdr.space":"sp-vela"},"argv":["pi"],"cwd":"/workspace/vela/apps/mobile","state":"live","created_ms":1766198000000,"finished_ms":null,"pid":4301,"parent":null,"cols":100,"rows":30,"keep":false,"reason":null,"exit_code":null,"signal":null,"turn":2,"reported":true,"status":{"state":"idle","app":"pi","title":"Ready","msg":null,"kind":null,"progress":null},"status_ms":1766200050000,"records":{},"foreground":{"pid":4302,"name":"pi","argv":["pi"],"cwd":"/workspace/vela/apps/mobile"},"first_message":null,"template":null,"identity":"id-pi"},{"address":"workstation/t-agy","machine":"workstation","engine":"agy","name":"motion-choreo","title":"Concentric Liquid Glass portal polish","labels":{"herdr.space":"sp-vela"},"argv":["agy"],"cwd":"/workspace/vela/apps/mobile","state":"live","created_ms":1766197000000,"finished_ms":null,"pid":4401,"parent":null,"cols":100,"rows":30,"keep":false,"reason":null,"exit_code":null,"signal":null,"turn":6,"reported":true,"status":{"state":"idle","app":"antigravity","title":"Ready","msg":null,"kind":null,"progress":null},"status_ms":1766200040000,"records":{},"foreground":{"pid":4402,"name":"antigravity","argv":["agy"],"cwd":"/workspace/vela/apps/mobile"},"first_message":null,"template":null,"identity":"id-agy"},{"address":"workstation/t-vela","machine":"workstation","engine":"vela","name":"vela-self","title":"Triage release checklist","labels":{"herdr.space":"sp-vela"},"argv":["vela"],"cwd":"/workspace/vela","state":"live","created_ms":1766196000000,"finished_ms":null,"pid":4501,"parent":null,"cols":100,"rows":30,"keep":false,"reason":null,"exit_code":null,"signal":null,"turn":2,"reported":true,"status":{"state":"idle","app":"vela","title":"Ready","msg":null,"kind":null,"progress":null},"status_ms":1766200030000,"records":{},"foreground":{"pid":4502,"name":"vela","argv":["vela"],"cwd":"/workspace/vela"},"first_message":null,"template":null,"identity":"id-vela"}],"machines":[{"name":"linux-box","target":"dev@linux-box.example.test","id":"m-linux","host":"linux-box.example.test","version":"0.1.23","state":"connected","session":"default","temporary":false,"via":false,"since_ms":1766190000000,"why":null,"keeps_running_after_logout":true,"logout_linger_user":"dev"}],"docs":{},"templates":[],"herdrAppAvailable":true,"sessionTitles":{}}}
    """#
}
