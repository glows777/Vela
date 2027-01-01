import CoreGraphics
import Foundation
import os
import Testing
import VelaTestSupport
@testable import VelaProtocol
@testable import VelaUI

@Suite("Remote Screen Protocol Resilience, Codecs, Auth Errors & Lifecycle")
struct ScreenLiveResilienceTests {
    private static func makeIsolatedDefaults() throws -> (defaults: UserDefaults, suiteName: String) {
        let suiteName = "vela.screen.resilience.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        return (defaults, suiteName)
    }

    private static let testCredentials = BridgeCredentials(
        baseURL: URL(string: "https://mac.tailnet.ts.net:8443")!,
        token: "tok-resilience",
        name: "Studio Mac"
    )

    // MARK: - Defect 1 & Hardening 3: Codec Negotiation & View Bounds

    @MainActor
    @Test("rtc_start advertises only WebRTC.xcframework-supported H.264/JPEG codecs (never H.265) and clamps view bounds")
    func rtcStartCodecsExcludeH265AndClampView() async throws {
        let (defaults, suite) = try Self.makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }

        let transport = StubScreenTransport()
        let model = ScreenLiveModel(transport: transport, defaults: defaults, fitDebounceEnabled: false)
        model.updateStageGeometry(size: CGSize(width: 9_000, height: 12_000), scale: 3.0, keyboardVisible: false)
        model.open(credentials: Self.testCredentials)

        let gotStart = await screenTestWaitUntil {
            await transport.sentMessages.contains(where: {
                if case .rtcStart = $0 { return true }
                return false
            })
        }
        #expect(gotStart)

        let startMsg = await transport.sentMessages.first(where: {
            if case .rtcStart = $0 { return true }
            return false
        })
        guard case .rtcStart(let audio, let view, _, let codecs, let hevc444) = startMsg else {
            Issue.record("Expected rtc_start message on connect")
            return
        }
        #expect(audio == true)
        #expect(hevc444 == false)
        #expect(codecs == [.h264Conhigh, .h264High, .h264Main, .h264Baseline, .jpeg])
        #expect(codecs?.contains(.h265) == false)
        #expect(codecs?.contains(.h265444) == false)
        #expect(view == ScreenViewSize(w: 16_384, h: 16_384))
        model.disconnectAndDismiss()
    }

    // MARK: - Defect 2: Lock-Screen JPEG Visibility & Same-Resolution Unlock Recovery

    @MainActor
    @Test("showsLiveVideo hides frozen WebRTC during lock/stall and recovers on same-resolution post-unlock frame")
    func lockScreenFallbackAndSameResolutionUnlockRecovery() async throws {
        let (defaults, suite) = try Self.makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }

        let transport = StubScreenTransport()
        let model = ScreenLiveModel(transport: transport, defaults: defaults, fitDebounceEnabled: false)
        model.open(credentials: Self.testCredentials)
        #expect(await screenTestWaitUntil { model.transportStatus.isConnected })

        // Simulate live 1920x1080 WebRTC video stream.
        model.setVideoTrackActive(true)
        await transport.emit(.hostMessage(.rtc(state: .connected, codec: .h264Conhigh, reason: nil)))
        #expect(await screenTestWaitUntil { model.rtcState == .connected })
        model.noteVideoFrameRendered(size: CGSize(width: 1920, height: 1080))
        #expect(model.showsLiveVideo)

        // Mac locks while PC stays connected; Go streams binary lock-screen JPEG.
        await transport.emit(.hostMessage(.status(ScreenTestFixtures.makeStatus(locked: true))))
        await transport.emit(.binaryFrame(ScreenBinaryFrame(
            seq: 101,
            width: 1920,
            height: 1080,
            jpeg: ScreenTestFixtures.sampleJpeg
        )))
        #expect(await screenTestWaitUntil { model.isLocked && model.latestFrameSeq == 101 })
        #expect(!model.showsLiveVideo)
        #expect(model.isVideoReady)
        #expect(model.hasPicture)

        // Trailing frame arriving while still locked must NOT uncover frozen video prematurely.
        model.noteVideoFrameRendered(size: CGSize(width: 1920, height: 1080))
        #expect(!model.showsLiveVideo)

        // Mac unlocks at the exact same 1920x1080 resolution: wait for first fresh post-unlock frame.
        await transport.emit(.hostMessage(.unlockResult(status: .unlocked, message: nil)))
        await transport.emit(.hostMessage(.status(ScreenTestFixtures.makeStatus(locked: false))))
        #expect(await screenTestWaitUntil { !model.isLocked })
        #expect(!model.showsLiveVideo)

        // First post-unlock rendered frame immediately restores live video even at identical dimensions.
        model.noteVideoFrameRendered(size: CGSize(width: 1920, height: 1080))
        #expect(model.showsLiveVideo)

        // Stalled RTC state must also uncover JPEG fallback.
        await transport.emit(.hostMessage(.rtc(state: .stalled, codec: .h264Conhigh, reason: nil)))
        #expect(await screenTestWaitUntil { model.rtcState == .stalled })
        #expect(!model.showsLiveVideo)
        #expect(model.hasPicture)

        model.disconnectAndDismiss()
    }

    // MARK: - Defect 3: Fatal HTTP 401 & WS 4001 Fail Fast Without Reconnect Loop

    @Test("ScreenWebSocketClient fails fast on HTTP 401 and WS close 4001 without reconnecting")
    func webSocketFailsFastOn401And4001() async throws {
        // 1. HTTP 401 Unauthorized -> immediate `.failed(...)`, zero reconnect attempts.
        let server401 = try MockBridgeLoopbackServer(expectedToken: "valid-secret")
        defer { server401.stop() }

        let client401 = ScreenWebSocketClient(
            reconnectBaseDelaySeconds: 0.05,
            reconnectMaxDelaySeconds: 0.1
        )
        let statuses401 = OSAllocatedUnfairLock<[ScreenTransportStatus]>(initialState: [])
        let stream401 = await client401.events()
        let task401 = Task {
            for await event in stream401 {
                if case .statusChanged(let status) = event {
                    statuses401.withLock { $0.append(status) }
                    if case .failed = status { return }
                }
            }
        }
        await client401.connect(
            credentials: BridgeCredentials(
                baseURL: URL(string: "http://127.0.0.1:\(server401.port)")!,
                token: "wrong-secret",
                name: "Test Mac"
            ),
            params: ScreenConnectParams()
        )
        let failed401 = await screenTestWaitUntil(timeoutSeconds: 3) {
            statuses401.withLock { list in list.contains(where: { if case .failed = $0 { return true }; return false }) }
        }
        task401.cancel()
        await client401.disconnect()

        #expect(failed401)
        let observed401 = statuses401.withLock { $0 }
        #expect(!observed401.contains(where: { if case .reconnecting = $0 { return true }; return false }))
        let failMsg401 = observed401.compactMap { s -> String? in
            if case .failed(let msg) = s { return msg }
            return nil
        }.first
        #expect(failMsg401?.contains("401") == true)
        #expect(failMsg401?.contains("wrong-secret") == false)

        // 2. WS close code 4001 (Token rotated) -> immediate `.failed(...)`, zero reconnect attempts.
        let token4001 = "rotated-token-test"
        let server4001 = try MockBridgeLoopbackServer(
            expectedToken: token4001,
            onScreenConnect: { _, conn in
                conn.close(code: 4001, reason: "token rotated")
            }
        )
        defer { server4001.stop() }

        let client4001 = ScreenWebSocketClient(
            reconnectBaseDelaySeconds: 0.05,
            reconnectMaxDelaySeconds: 0.1
        )
        let statuses4001 = OSAllocatedUnfairLock<[ScreenTransportStatus]>(initialState: [])
        let stream4001 = await client4001.events()
        let task4001 = Task {
            for await event in stream4001 {
                if case .statusChanged(let status) = event {
                    statuses4001.withLock { $0.append(status) }
                    if case .failed = status { return }
                }
            }
        }
        await client4001.connect(
            credentials: BridgeCredentials(
                baseURL: URL(string: "http://127.0.0.1:\(server4001.port)")!,
                token: token4001,
                name: "Test Mac"
            ),
            params: ScreenConnectParams()
        )
        let failed4001 = await screenTestWaitUntil(timeoutSeconds: 3) {
            statuses4001.withLock { list in list.contains(where: { if case .failed = $0 { return true }; return false }) }
        }
        task4001.cancel()
        await client4001.disconnect()

        #expect(failed4001)
        let observed4001 = statuses4001.withLock { $0 }
        #expect(!observed4001.contains(where: { if case .reconnecting = $0 { return true }; return false }))
        let failMsg4001 = observed4001.compactMap { s -> String? in
            if case .failed(let msg) = s { return msg }
            return nil
        }.first
        #expect(failMsg4001?.contains("4001") == true)
    }

    // MARK: - Defect 5: Phone Fit Disable Before Initial Debounce

    @Test("ScreenPhoneFitPlanner emits .disable when host virtual display is already active even if lastSent is nil")
    func phoneFitDisableBeforeInitialSend() {
        var planner = ScreenPhoneFitPlanner()
        #expect(planner.lastSent == nil)

        let decision = planner.evaluate(
            enabled: false,
            supported: true,
            stageSize: CGSize(width: 393, height: 852),
            screenScale: 3.0,
            keyboardVisible: false,
            hostActive: true
        )
        #expect(decision == .disable)

        // Second evaluation before host confirms off must not spam duplicate `.disable`.
        let duplicate = planner.evaluate(
            enabled: false,
            supported: true,
            stageSize: CGSize(width: 393, height: 852),
            screenScale: 3.0,
            keyboardVisible: false,
            hostActive: true
        )
        #expect(duplicate == nil)
    }

    // MARK: - Hardenings 1, 2 & 3: Coalescing, Foreground Reconnect, CJK IME, Limits & Cross-Host Reset

    @MainActor
    @Test("WS motion coalescing, foreground reconnectNow, CJK IME text guard, limits, unlock timeout & cross-host cleanup")
    func hardeningsCoalescingLimitsCjkAndCrossHostReset() async throws {
        let (defaults, suite) = try Self.makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }

        let transport = StubScreenTransport()
        let model = ScreenLiveModel(
            transport: transport,
            defaults: defaults,
            unlockTimeoutSeconds: 0.12,
            fitDebounceEnabled: false
        )
        model.open(credentials: Self.testCredentials)
        #expect(await screenTestWaitUntil { model.transportStatus.isConnected })

        // 1. CJK single character with sticky modifier stays `.text("你")`, while ASCII `"c"` uses `.key`.
        await transport.clearSent()
        model.stickyModifiers.tap(.cmd)
        model.sendText("你")
        model.sendText("c")
        #expect(await screenTestWaitUntil { await transport.sentMessages.count >= 2 })
        let textMsgs = await transport.sentMessages
        #expect(textMsgs.contains(.text("你")))
        #expect(textMsgs.contains(.key(key: "c", action: .press, modifiers: [.cmd])))

        // 2. Unlock length > 1024 fails loudly without transmitting; valid unlock times out cleanly.
        await transport.clearSent()
        let oversizedPassword = String(repeating: "a", count: ScreenLiveModel.maxUnlockPasswordCharacters + 1)
        model.unlock(password: oversizedPassword)
        if case .failed(let msg) = model.unlockState {
            #expect(msg.contains("1,024") || msg.contains("1024"))
            #expect(!msg.contains("aaaa"))
        } else {
            Issue.record("Expected oversized password to fail loudly")
        }
        #expect(await transport.sentMessages.isEmpty)

        model.unlock(password: "valid-wait-timeout")
        #expect(model.unlockState == .unlocking)
        let timedOut = await screenTestWaitUntil(timeoutSeconds: 2) {
            if case .failed(let msg) = model.unlockState { return msg.contains("timed out") }
            return false
        }
        #expect(timedOut)

        // 3. Oversized clipboard is clamped to 65,536 characters.
        await transport.clearSent()
        let hugeClip = String(repeating: "x", count: ScreenLiveModel.maxClipboardCharacters + 500)
        model.sendClipboardText(hugeClip)
        #expect(await screenTestWaitUntil {
            await transport.sentMessages.contains(where: {
                if case .clipboard(let text) = $0 { return text.count == ScreenLiveModel.maxClipboardCharacters }
                return false
            })
        })

        // 4. WS fallback pointer(move) burst coalesces to fewer sends than generated moves and delivers final seq.
        await transport.clearSent()
        await transport.setSendDelayMilliseconds(25)
        for _ in 1...12 {
            model.moveTrackpadCursor(delta: CGSize(width: 4, height: 2), stageSize: CGSize(width: 400, height: 800))
        }
        let deliveredLatestMove = await screenTestWaitUntil(timeoutSeconds: 2) {
            await transport.sentMessages.contains(where: {
                if case .pointer(.move, _, _, let seq, _, .motion) = $0 { return seq == 12 }
                return false
            })
        }
        await transport.setSendDelayMilliseconds(0)
        #expect(deliveredLatestMove)
        let sentMoveCount = await transport.sentMessages.filter {
            if case .pointer(.move, _, _, _, _, _) = $0 { return true }
            return false
        }.count
        #expect(sentMoveCount < 12)

        // 5. Returning to foreground while `.reconnecting` triggers `transport.reconnectNow()`.
        await transport.emit(.statusChanged(.reconnecting(attempt: 2, delaySeconds: 4.0, lastError: "net down")))
        #expect(await screenTestWaitUntil {
            if case .reconnecting = model.transportStatus { return true }
            return false
        })
        model.handleScenePhase(isBackground: false)
        #expect(await screenTestWaitUntil { await transport.reconnectNowCount == 1 })

        // 6. disconnectAndDismiss() clears cross-host state cleanly.
        await transport.emit(.hostMessage(.status(ScreenTestFixtures.makeStatus(phoneActive: true))))
        await transport.emit(.hostMessage(.windows([
            ScreenWindowSummary(
                id: 99,
                pid: 42,
                app: "Finder",
                title: "Home",
                bounds: ScreenRect(x: 0, y: 0, width: 800, height: 600),
                displayId: 1,
                focused: true
            ),
        ])))
        await transport.emit(.hostMessage(.rtcStats(ScreenHostRtcStatsPayload(
            width: 1920,
            height: 1080,
            fps: 60,
            kbps: 4000,
            codec: .h264Conhigh,
            captureAgeMs: 5
        ))))
        #expect(await screenTestWaitUntil { !model.displays.isEmpty && !model.windows.isEmpty && model.rtcStats != nil })

        model.disconnectAndDismiss()
        #expect(model.hostStatus == nil)
        #expect(model.activeDisplayId == nil)
        #expect(model.activeWindow == nil)
        #expect(model.displays.isEmpty)
        #expect(model.windows.isEmpty)
        #expect(model.rtcStats == nil)
        #expect(model.lastError == nil)
        #expect(!model.isLocked)
        #expect(!model.phoneDisplay.active)
    }

    // MARK: - Clean Status Recovery: Clears Stale lastError

    @MainActor
    @Test("Clean host status clears stale lastError while non-empty status error still surfaces")
    func cleanStatusClearsStaleLastError() async throws {
        let (defaults, suite) = try Self.makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }

        let transport = StubScreenTransport()
        let model = ScreenLiveModel(transport: transport, defaults: defaults, fitDebounceEnabled: false)
        model.open(credentials: Self.testCredentials)
        #expect(await screenTestWaitUntil { model.transportStatus.isConnected })

        // Host reports transient error in status payload -> surfaced in lastError.
        await transport.emit(.hostMessage(.status(ScreenTestFixtures.makeStatus(
            error: "Screen Recording permission required"
        ))))
        #expect(await screenTestWaitUntil { model.lastError == "Screen Recording permission required" })

        // Subsequent clean status (error == nil) clears stale lastError.
        await transport.emit(.hostMessage(.status(ScreenTestFixtures.makeStatus(error: nil))))
        #expect(await screenTestWaitUntil { model.lastError == nil })

        // Wire/RTC error also clears when host sends a clean status (error == "").
        await transport.emit(.wireError("Transient wire frame decode warning"))
        #expect(await screenTestWaitUntil { model.lastError == "Transient wire frame decode warning" })
        await transport.emit(.hostMessage(.status(ScreenTestFixtures.makeStatus(error: ""))))
        #expect(await screenTestWaitUntil { model.lastError == nil })

        model.disconnectAndDismiss()
    }

    // MARK: - WebRTC .failed Recovery: rtc_stop + Bounded Backoff Retry + Reset & Cancellation

    @MainActor
    @Test("WebRTC .failed sends rtc_stop(rtc_failed), retries rtc_start up to cap, resets on .connected, and cancels on disconnect or lock")
    func rtcFailedTriggersBoundedRetryResetAndCancel() async throws {
        let (defaults, suite) = try Self.makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }

        #expect(ScreenLiveModel.defaultRTCRetryDelaysSeconds == [1.5, 4.0, 10.0])

        let transport = StubScreenTransport()
        let model = ScreenLiveModel(
            transport: transport,
            defaults: defaults,
            fitDebounceEnabled: false,
            rtcRetryDelaysSeconds: [0.02, 0.03, 0.04]
        )
        model.open(credentials: Self.testCredentials)
        #expect(await screenTestWaitUntil {
            await transport.sentMessages.contains(where: { if case .rtcStart = $0 { return true }; return false })
        })

        // 1. Three consecutive `.failed` events each emit `rtc_stop(reason: "rtc_failed")` followed by `rtc_start`.
        for attempt in 1...3 {
            await transport.clearSent()
            model.setVideoTrackActive(true)
            model.noteVideoFrameRendered(size: CGSize(width: 1920, height: 1080))
            model.handleRTCConnectionStateChange(.failed)

            #expect(model.rtcState == .fallbackJpeg)
            #expect(!model.isVideoReady)
            #expect(!model.hasActiveVideoTrack)

            let recovered = await screenTestWaitUntil(timeoutSeconds: 1.5) {
                let msgs = await transport.sentMessages
                return msgs.contains(.rtcStop(reason: "rtc_failed"))
                    && msgs.contains(where: { if case .rtcStart = $0 { return true }; return false })
            }
            #expect(recovered, "Expected retry attempt #\(attempt) to emit rtc_stop and rtc_start")

            let msgs = await transport.sentMessages
            let stopIndex = msgs.firstIndex(of: .rtcStop(reason: "rtc_failed"))
            let startIndex = msgs.firstIndex(where: { if case .rtcStart = $0 { return true }; return false })
            #expect(stopIndex != nil && startIndex != nil && stopIndex! < startIndex!)
        }

        // 2. A 4th `.failed` exceeds the 3-attempt cap: sends `rtc_stop` but schedules zero further `rtc_start`.
        await transport.clearSent()
        model.handleRTCConnectionStateChange(.failed)
        #expect(await screenTestWaitUntil {
            await transport.sentMessages.contains(.rtcStop(reason: "rtc_failed"))
        })
        try? await Task.sleep(for: .milliseconds(100))
        let cappedMsgs = await transport.sentMessages
        #expect(!cappedMsgs.contains(where: { if case .rtcStart = $0 { return true }; return false }))

        // 3. Re-establishing `.connected` resets the retry budget so a later `.failed` retries again.
        model.handleRTCConnectionStateChange(.connected)
        #expect(model.rtcState == .connected)
        await transport.clearSent()
        model.handleRTCConnectionStateChange(.failed)
        #expect(await screenTestWaitUntil(timeoutSeconds: 1.5) {
            await transport.sentMessages.contains(where: { if case .rtcStart = $0 { return true }; return false })
        })

        // 4. Locking the remote Mac suppresses RTC retries while locked and resumes deferred recovery on unlock.
        model.handleRTCConnectionStateChange(.connected)
        await transport.emit(.hostMessage(.status(ScreenTestFixtures.makeStatus(locked: true))))
        #expect(await screenTestWaitUntil { model.isLocked })
        await transport.clearSent()
        model.handleRTCConnectionStateChange(.failed)
        #expect(await screenTestWaitUntil {
            await transport.sentMessages.contains(.rtcStop(reason: "rtc_failed"))
        })
        try? await Task.sleep(for: .milliseconds(80))
        let lockedMsgs = await transport.sentMessages
        #expect(!lockedMsgs.contains(where: { if case .rtcStart = $0 { return true }; return false }))

        // Unlocking via clean status resumes the deferred RTC recovery automatically.
        await transport.emit(.hostMessage(.status(ScreenTestFixtures.makeStatus(locked: false))))
        #expect(await screenTestWaitUntil { !model.isLocked })
        #expect(await screenTestWaitUntil(timeoutSeconds: 1.5) {
            await transport.sentMessages.contains(where: { if case .rtcStart = $0 { return true }; return false })
        })

        // 5. Locking mid-backoff cancels the pending timer and unlockResult(.unlocked) resumes recovery
        //    without burning extra attempts or bypassing the retry cap.
        model.handleRTCConnectionStateChange(.connected)
        let lockMidBackoffTransport = StubScreenTransport()
        let lockMidBackoffModel = ScreenLiveModel(
            transport: lockMidBackoffTransport,
            defaults: defaults,
            fitDebounceEnabled: false,
            rtcRetryDelaysSeconds: [0.06, 0.06]
        )
        lockMidBackoffModel.open(credentials: Self.testCredentials)
        #expect(await screenTestWaitUntil {
            await lockMidBackoffTransport.sentMessages.contains(where: {
                if case .rtcStart = $0 { return true }; return false
            })
        })
        await lockMidBackoffTransport.clearSent()
        lockMidBackoffModel.handleRTCConnectionStateChange(.failed)
        // Lock before the 60ms retry timer fires -> timer canceled, zero rtc_start while locked.
        await lockMidBackoffTransport.emit(.hostMessage(.status(ScreenTestFixtures.makeStatus(locked: true))))
        #expect(await screenTestWaitUntil { lockMidBackoffModel.isLocked })
        try? await Task.sleep(for: .milliseconds(100))
        #expect(await !lockMidBackoffTransport.sentMessages.contains(where: {
            if case .rtcStart = $0 { return true }; return false
        }))

        // Unlock via unlockResult(.unlocked) -> resumes retry #1 cleanly.
        await lockMidBackoffTransport.emit(.hostMessage(.unlockResult(status: .unlocked, message: nil)))
        #expect(await screenTestWaitUntil { !lockMidBackoffModel.isLocked })
        #expect(await screenTestWaitUntil(timeoutSeconds: 1.5) {
            await lockMidBackoffTransport.sentMessages.contains(where: {
                if case .rtcStart = $0 { return true }; return false
            })
        })

        // Retry #2 runs, then retry #3 is still capped at 2 attempts even across another lock/unlock cycle.
        await lockMidBackoffTransport.clearSent()
        lockMidBackoffModel.handleRTCConnectionStateChange(.failed)
        #expect(await screenTestWaitUntil(timeoutSeconds: 1.5) {
            await lockMidBackoffTransport.sentMessages.contains(where: {
                if case .rtcStart = $0 { return true }; return false
            })
        })
        await lockMidBackoffTransport.clearSent()
        lockMidBackoffModel.handleRTCConnectionStateChange(.failed)
        #expect(await screenTestWaitUntil {
            await lockMidBackoffTransport.sentMessages.contains(.rtcStop(reason: "rtc_failed"))
        })
        await lockMidBackoffTransport.emit(.hostMessage(.status(ScreenTestFixtures.makeStatus(locked: true))))
        #expect(await screenTestWaitUntil { lockMidBackoffModel.isLocked })
        await lockMidBackoffTransport.emit(.hostMessage(.status(ScreenTestFixtures.makeStatus(locked: false))))
        #expect(await screenTestWaitUntil { !lockMidBackoffModel.isLocked })
        try? await Task.sleep(for: .milliseconds(100))
        #expect(await !lockMidBackoffTransport.sentMessages.contains(where: {
            if case .rtcStart = $0 { return true }; return false
        }))
        lockMidBackoffModel.disconnectAndDismiss()

        // 6. Disconnecting cancels an in-flight retry timer before `rtc_start` fires.
        let slowTransport = StubScreenTransport()
        let cancelModel = ScreenLiveModel(
            transport: slowTransport,
            defaults: defaults,
            fitDebounceEnabled: false,
            rtcRetryDelaysSeconds: [0.08, 0.16, 0.32]
        )
        cancelModel.open(credentials: Self.testCredentials)
        #expect(await screenTestWaitUntil {
            await slowTransport.sentMessages.contains(where: { if case .rtcStart = $0 { return true }; return false })
        })
        await slowTransport.clearSent()
        cancelModel.handleRTCConnectionStateChange(.failed)
        cancelModel.disconnectAndDismiss()
        try? await Task.sleep(for: .milliseconds(150))
        let postDisconnectMsgs = await slowTransport.sentMessages
        #expect(!postDisconnectMsgs.contains(where: { if case .rtcStart = $0 { return true }; return false }))

        model.disconnectAndDismiss()
    }
}
