import os
import UIKit
import VelaTestSupport
import XCTest

@MainActor
final class RemoteScreenUITests: XCTestCase {
    func testRemoteScreenEndToEndLoopbackFlow() throws {
        let token = "slice6-remote-screen-ui-token"
        let server = try RemoteScreenStubServer(expectedToken: token)
        defer { server.stop() }

        let app = launchCleanApp()
        pair(app: app, port: server.port, token: token)

        // 1. Verify restrained entry in Settings, then launch from Inbox toolbar.
        XCTAssertTrue(app.tabBars.buttons["Settings"].waitForExistence(timeout: 6))
        app.tabBars.buttons["Settings"].tap()
        XCTAssertTrue(app.buttons["settingsRemoteScreenButton"].waitForExistence(timeout: 4))

        app.tabBars.buttons["Inbox"].tap()
        let inboxScreenBtn = app.buttons["inboxRemoteScreenButton"]
        XCTAssertTrue(inboxScreenBtn.waitForExistence(timeout: 5))
        inboxScreenBtn.tap()

        // 2. Verify full-screen ScreenLiveView opens, connects via /v1/screen/ws, and renders the real JPEG frame & HUD.
        XCTAssertTrue(app.descendants(matching: .any)["remoteScreenLiveView"].waitForExistence(timeout: 6))
        XCTAssertTrue(server.waitForScreenConnected(timeout: 6))
        XCTAssertTrue(app.images["remoteScreenFallbackFrame"].waitForExistence(timeout: 6))
        XCTAssertTrue(app.descendants(matching: .any)["remoteScreenPerformanceHud"].waitForExistence(timeout: 4))
        XCTAssertTrue(app.descendants(matching: .any)["remoteScreenCursor"].waitForExistence(timeout: 4))
        attachScreenshot("Slice6_01_RemoteScreen_Trackpad")

        // 3. Toggle Touch Mode (Trackpad -> Direct Touch -> Trackpad).
        let modeButton = app.buttons["remoteScreenTouchModeButton"]
        XCTAssertTrue(modeButton.waitForExistence(timeout: 4))
        modeButton.tap()
        XCTAssertFalse(app.descendants(matching: .any)["remoteScreenCursor"].waitForExistence(timeout: 1.5))
        modeButton.tap()
        XCTAssertTrue(app.descendants(matching: .any)["remoteScreenCursor"].waitForExistence(timeout: 3))

        // 4. Exercise ScreenQuickRow sticky modifier, macOS combo, collapse & re-expand.
        let cmdMod = app.buttons["screenModifier_cmd"]
        XCTAssertTrue(cmdMod.waitForExistence(timeout: 4))
        cmdMod.tap()
        let cmdC = app.buttons["screenCombo_cmdC"]
        XCTAssertTrue(cmdC.waitForExistence(timeout: 4))
        cmdC.tap()
        XCTAssertTrue(server.waitForViewerMessage(type: "key", timeout: 4))

        app.buttons["screenQuickRowCollapseButton"].tap()
        let expandBtn = app.buttons["remoteScreenQuickRowExpandButton"]
        XCTAssertTrue(expandBtn.waitForExistence(timeout: 4))
        expandBtn.tap()
        XCTAssertTrue(app.buttons["screenQuickKey_Escape"].waitForExistence(timeout: 4))

        // 5. Verify Fit to Phone sends phone_display & Privacy Screen unsupported alert shows honest reason.
        let fitBtn = app.buttons["remoteScreenFitPhoneButton"]
        XCTAssertTrue(fitBtn.waitForExistence(timeout: 4))
        fitBtn.tap()
        XCTAssertTrue(server.waitForViewerMessage(type: "phone_display", timeout: 4))

        app.buttons["remoteScreenPrivacyButton"].tap()
        let okAlertBtn = app.alerts.buttons["OK"]
        XCTAssertTrue(okAlertBtn.waitForExistence(timeout: 4))
        okAlertBtn.tap()

        // 6. Verify Lock -> Unlock flow (SecureField submits one-shot password, host unlocks).
        app.buttons["remoteScreenLockButton"].tap()
        let unlockField = app.secureTextFields["remoteScreenUnlockField"]
        XCTAssertTrue(unlockField.waitForExistence(timeout: 5))
        attachScreenshot("Slice6_02_RemoteScreen_UnlockPrompt")
        unlockField.tap()
        unlockField.typeText("demo-unlock-pass")
        app.buttons["remoteScreenUnlockSubmit"].tap()
        XCTAssertTrue(server.waitForViewerMessage(type: "unlock", timeout: 5))
        XCTAssertFalse(unlockField.waitForExistence(timeout: 2))

        // 7. Minimize to floating PiP capsule on VelaRootView -> Restore -> Disconnect cleanly.
        app.buttons["remoteScreenMinimizeButton"].tap()
        let pipBar = app.descendants(matching: .any)["remoteScreenFloatingPiP"]
        XCTAssertTrue(pipBar.waitForExistence(timeout: 5))
        attachScreenshot("Slice6_03_RemoteScreen_FloatingPiP")

        app.buttons["remoteScreenPiPResume"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["remoteScreenLiveView"].waitForExistence(timeout: 5))

        app.buttons["remoteScreenDisconnectButton"].tap()
        XCTAssertTrue(inboxScreenBtn.waitForExistence(timeout: 5))
        XCTAssertFalse(pipBar.exists)

        // 8. Verify Quick Switcher Remote Screen entry exists in detached Search tab.
        if app.tabBars.buttons["Search"].waitForExistence(timeout: 3) {
            app.tabBars.buttons["Search"].tap()
            XCTAssertTrue(app.buttons["quickSwitcherRemoteScreenRow"].waitForExistence(timeout: 4))
        }
        XCTAssertEqual(app.state, .runningForeground)
    }
}

/// Loopback `/v1/screen/ws` test double emitting real encoded JPEG frames, status, windows, stats, and unlock replies.
private final class RemoteScreenStubServer: @unchecked Sendable {
    var port: UInt16 { server.port }
    private var server: MockBridgeLoopbackServer!
    private let state = OSAllocatedUnfairLock<(
        connected: Bool,
        receivedTypes: [String],
        pulseSeq: Int,
        pulseTimer: DispatchSourceTimer?
    )>(
        initialState: (false, [], 1, nil)
    )
    private let pulseQueue = DispatchQueue(label: "si.velab.VelaUITests.screen-pulse")

    init(expectedToken: String) throws {
        let jpegBytes = Self.makeValidJpegData()
        self.server = try MockBridgeLoopbackServer(
            expectedToken: expectedToken,
            serverId: "s6-srv",
            serverName: "MacBook Pro",
            onScreenConnect: { [weak self] _, conn in
                self?.state.withLock { $0.connected = true }
                conn.sendJSON(Self.statusPayload(locked: false))
                conn.sendJSON([
                    "type": "windows",
                    "windows": [
                        [
                            "id": 101,
                            "pid": 500,
                            "app": "Xcode",
                            "bundleId": "com.apple.dt.Xcode",
                            "title": "Vela.xcodeproj",
                            "bounds": ["x": 0, "y": 0, "width": 1440, "height": 900],
                            "displayId": 1,
                            "focused": true,
                        ],
                        [
                            "id": 102,
                            "pid": 501,
                            "app": "Safari",
                            "bundleId": "com.apple.Safari",
                            "title": "Vela Docs",
                            "bounds": ["x": 40, "y": 40, "width": 1200, "height": 800],
                            "displayId": 1,
                            "focused": false,
                        ],
                    ],
                ])
                conn.sendJSON([
                    "type": "rtc_stats",
                    "width": 1280,
                    "height": 720,
                    "fps": 60.0,
                    "kbps": 8400.0,
                    "rttMs": 24.0,
                    "codec": "jpeg",
                    "captureAgeMs": 9.0,
                ])
                conn.sendBinary(Self.encodeBinaryJpegFrame(seq: 1, width: 320, height: 200, jpeg: jpegBytes))
                conn.sendJSON(["type": "pulse", "seq": 1, "frames": 1, "captureAgeMs": 9.0])
                self?.startPulseTimer(for: conn)
            },
            onScreenMessage: { [weak self] data, conn in
                guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let type = obj["type"] as? String
                else { return }
                self?.state.withLock { $0.receivedTypes.append(type) }
                switch type {
                case "lock":
                    conn.sendJSON(Self.statusPayload(locked: true))
                case "unlock":
                    conn.sendJSON(["type": "unlock_result", "status": "unlocked"])
                    conn.sendJSON(Self.statusPayload(locked: false))
                default:
                    break
                }
            }
        )
    }

    func waitForScreenConnected(timeout: TimeInterval) -> Bool {
        MockBridgeLoopbackServer.waitUntil(timeout: timeout) { self.state.withLock(\.connected) }
    }

    func waitForViewerMessage(type: String, timeout: TimeInterval) -> Bool {
        MockBridgeLoopbackServer.waitUntil(timeout: timeout) {
            self.state.withLock { $0.receivedTypes.contains(type) }
        }
    }

    private func startPulseTimer(for conn: MockBridgeLoopbackServer.Connection) {
        let timer = DispatchSource.makeTimerSource(queue: pulseQueue)
        timer.schedule(deadline: .now() + .seconds(2), repeating: .seconds(2))
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            let seq = self.state.withLock { s -> Int in
                s.pulseSeq += 1
                return s.pulseSeq
            }
            conn.sendJSON(["type": "pulse", "seq": seq, "frames": seq, "captureAgeMs": 9.0])
        }
        state.withLock { s in
            s.pulseTimer?.cancel()
            s.pulseTimer = timer
        }
        timer.resume()
    }

    func stop() {
        let timer = state.withLock { s -> DispatchSourceTimer? in
            let existing = s.pulseTimer
            s.pulseTimer = nil
            return existing
        }
        timer?.cancel()
        server.stop()
    }

    private static func statusPayload(locked: Bool) -> [String: Any] {
        [
            "type": "status",
            "displayId": 1,
            "width": 1440,
            "height": 900,
            "scale": 2.0,
            "mode": locked ? "locked" : "display",
            "locked": locked,
            "displays": [
                [
                    "id": 1,
                    "name": "Built-in Retina",
                    "width": 1440,
                    "height": 900,
                    "scale": 2.0,
                    "primary": true,
                ]
            ],
            "windows": true,
            "phoneDisplay": ["active": false, "supported": true],
            "privacyScreen": [
                "state": "unsupported",
                "supported": false,
                "reason": "Simulated host has no physical privacy curtain.",
            ],
            "audio": true,
            "codecs": ["h264_conhigh", "h264_high", "jpeg"],
        ]
    }

    private static func makeValidJpegData() -> Data {
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 320, height: 200))
        let image = renderer.image { ctx in
            UIColor(red: 0.12, green: 0.13, blue: 0.16, alpha: 1).setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 320, height: 200))
            UIColor(red: 0.20, green: 0.82, blue: 0.60, alpha: 1).setFill()
            ctx.fill(CGRect(x: 24, y: 24, width: 272, height: 40))
        }
        return image.jpegData(compressionQuality: 0.8) ?? Data([0xFF, 0xD8, 0xFF, 0xD9])
    }

    private static func encodeBinaryJpegFrame(seq: UInt32, width: UInt16, height: UInt16, jpeg: Data) -> Data {
        var out = Data(capacity: 9 + jpeg.count)
        out.append(0x01)
        out.append(UInt8((seq >> 24) & 0xFF))
        out.append(UInt8((seq >> 16) & 0xFF))
        out.append(UInt8((seq >> 8) & 0xFF))
        out.append(UInt8(seq & 0xFF))
        out.append(UInt8((width >> 8) & 0xFF))
        out.append(UInt8(width & 0xFF))
        out.append(UInt8((height >> 8) & 0xFF))
        out.append(UInt8(height & 0xFF))
        out.append(jpeg)
        return out
    }
}
