import CryptoKit
import Network
import os
import XCTest

@MainActor
final class LocalizationUITests: XCTestCase {
    private func launchCleanApp(language: String, locale: String, settingsTabTitle: String) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments += ["-AppleLanguages", "(\(language))", "-AppleLocale", locale]
        app.launch()
        if app.buttons["page1"].waitForExistence(timeout: 3) {
            XCTAssertTrue(app.buttons["enter"].waitForExistence(timeout: 6))
            return app
        }
        if app.tabBars.buttons[settingsTabTitle].waitForExistence(timeout: 2) {
            app.tabBars.buttons[settingsTabTitle].tap()
            let unpair = app.buttons["unpairBridge"]
            XCTAssertTrue(unpair.waitForExistence(timeout: 5))
            unpair.tap()
        }
        XCTAssertTrue(app.buttons["replay"].waitForExistence(timeout: 6))
        app.buttons["replay"].tap()
        XCTAssertTrue(app.buttons["enter"].waitForExistence(timeout: 6))
        return app
    }

    private func pair(app: XCUIApplication, port: UInt16, token: String, expectedPage3Title: String) {
        app.buttons["page3"].tap()
        XCTAssertTrue(app.staticTexts["pageTitle"].wait(for: \.label, toEqual: expectedPage3Title, timeout: 5))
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

        let connectButton = app.buttons["connectBridge"]
        XCTAssertTrue(connectButton.waitForExistence(timeout: 4))
        connectButton.tap()
        XCTAssertTrue(app.buttons["connectionPill"].waitForExistence(timeout: 8))
    }

    func testZhHansLaunchRendersChineseOnboardingShellAndLanguageRow() throws {
        let token = "l10n-zh-token"
        let server = try LocalizationLoopbackServer(expectedToken: token)
        defer { server.stop() }

        let app = launchCleanApp(language: "zh-Hans", locale: "zh_Hans_CN", settingsTabTitle: "设置")
        XCTAssertTrue(app.staticTexts["pageTitle"].wait(for: \.label, toEqual: "认识 Vela。", timeout: 5))

        pair(app: app, port: server.port, token: token, expectedPage3Title: "所见即所得。")

        // Verify localized native tabs ("收件箱", "Agents", "设置")
        XCTAssertTrue(app.tabBars.buttons["收件箱"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.tabBars.buttons["Agents"].exists)
        let settingsTab = app.tabBars.buttons["设置"]
        XCTAssertTrue(settingsTab.exists)

        settingsTab.tap()
        let languageRow = app.buttons["settingsLanguageRow"]
        XCTAssertTrue(languageRow.waitForExistence(timeout: 5))
        XCTAssertTrue(languageRow.label.contains("语言"), "Expected Chinese Language label, got: \(languageRow.label)")
        XCTAssertTrue(languageRow.label.contains("简体中文"), "Expected autonym 简体中文, got: \(languageRow.label)")

        // Clean up paired Keychain credentials so Simulator starts fresh.
        let unpair = app.buttons["unpairBridge"]
        XCTAssertTrue(unpair.waitForExistence(timeout: 5))
        unpair.tap()
        XCTAssertTrue(app.buttons["connectBridge"].waitForExistence(timeout: 6))
    }

    func testEnglishLaunchRendersEnglishOnboardingShellAndLanguageRow() throws {
        let token = "l10n-en-token"
        let server = try LocalizationLoopbackServer(expectedToken: token)
        defer { server.stop() }

        let app = launchCleanApp(language: "en", locale: "en_US", settingsTabTitle: "Settings")
        XCTAssertTrue(app.staticTexts["pageTitle"].wait(for: \.label, toEqual: "Meet Vela.", timeout: 5))

        pair(app: app, port: server.port, token: token, expectedPage3Title: "See the result.")

        XCTAssertTrue(app.tabBars.buttons["Inbox"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.tabBars.buttons["Agents"].exists)
        let settingsTab = app.tabBars.buttons["Settings"]
        XCTAssertTrue(settingsTab.exists)

        settingsTab.tap()
        let languageRow = app.buttons["settingsLanguageRow"]
        XCTAssertTrue(languageRow.waitForExistence(timeout: 5))
        XCTAssertTrue(languageRow.label.contains("Language"), "Expected English Language label, got: \(languageRow.label)")
        XCTAssertTrue(languageRow.label.contains("English"), "Expected autonym English, got: \(languageRow.label)")

        let unpair = app.buttons["unpairBridge"]
        XCTAssertTrue(unpair.waitForExistence(timeout: 5))
        unpair.tap()
        XCTAssertTrue(app.buttons["connectBridge"].waitForExistence(timeout: 6))
    }
}

private final class LocalizationLoopbackServer: @unchecked Sendable {
    private(set) var port: UInt16 = 0
    private let listener: NWListener
    private let queue = DispatchQueue(label: "si.velab.VelaUITests.l10n-loopback")
    private let connections = OSAllocatedUnfairLock<[NWConnection]>(initialState: [])

    init(expectedToken: String) throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: params)
        self.listener = listener

        let ready = DispatchSemaphore(value: 0)
        let startup = OSAllocatedUnfairLock<(port: UInt16?, error: Error?)>(initialState: (nil, nil))
        listener.stateUpdateHandler = { st in
            switch st {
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
            conn.receive(minimumIncompleteLength: 1, maximumLength: 8192) { data, _, _, _ in
                guard let data, let req = String(data: data, encoding: .utf8) else {
                    conn.cancel()
                    return
                }
                guard req.localizedCaseInsensitiveContains("authorization: bearer \(expectedToken)") else {
                    let body = #"{"ok":false,"error":"unauthorized"}"#
                    let res = "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
                    conn.send(content: Data(res.utf8), completion: .contentProcessed { _ in conn.cancel() })
                    return
                }
                if req.contains("GET /v1/health") {
                    let body = #"{"ok":true,"bridgeVersion":"0.14.0","serverId":"srv-l10n","serverName":"Workstation","coreVersion":"0.1.23","coreName":"herdr-core","connection":"connected"}"#
                    let res = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
                    conn.send(content: Data(res.utf8), completion: .contentProcessed { _ in conn.cancel() })
                    return
                }
                if let key = Self.headerValue("sec-websocket-key", in: req) {
                    let digest = Insecure.SHA1.hash(data: Data((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))
                    let accept = Data(digest).base64EncodedString()
                    let upgrade = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
                    let snap = #"{"type":"event","event":"snapshot","data":{"connection":"connected","features":[],"terminals":[],"machines":[],"docs":{},"templates":[],"herdrAppAvailable":true,"sessionTitles":{}}}"#
                    var packet = Data(upgrade.utf8)
                    packet.append(Self.encodeTextFrame(Data(snap.utf8)))
                    conn.send(content: packet, completion: .idempotent)
                }
            }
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
            throw NSError(domain: "LocalizationLoopbackServer", code: 1)
        }
        self.port = bound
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

    private static func headerValue(_ name: String, in req: String) -> String? {
        let needle = name.lowercased() + ":"
        for line in req.components(separatedBy: "\r\n") where line.lowercased().hasPrefix(needle) {
            return line.dropFirst(needle.count).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return nil
    }

    private static func encodeTextFrame(_ payload: Data) -> Data {
        var frame = Data([0x81])
        if payload.count < 126 {
            frame.append(UInt8(payload.count))
        } else {
            let c = UInt16(payload.count)
            frame.append(126)
            frame.append(UInt8((c >> 8) & 0xFF))
            frame.append(UInt8(c & 0xFF))
        }
        frame.append(payload)
        return frame
    }
}
