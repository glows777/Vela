import CoreGraphics
import Foundation
import os
import Testing
import VelaTestSupport
@testable import VelaProtocol
@testable import VelaUI

actor StubScreenTransport: ScreenTransport {
    private var continuations: [UUID: AsyncStream<ScreenTransportEvent>.Continuation] = [:]
    private(set) var sentMessages: [ScreenViewerMessage] = []
    private(set) var connectCount = 0
    private(set) var disconnectCount = 0
    private(set) var reconnectNowCount = 0
    private(set) var lastParams: ScreenConnectParams?
    private var nextSendError: Error?
    private var sendDelayMilliseconds: Int = 0

    func setNextSendError(_ error: Error?) {
        nextSendError = error
    }

    func setSendDelayMilliseconds(_ ms: Int) {
        sendDelayMilliseconds = ms
    }

    func events() -> AsyncStream<ScreenTransportEvent> {
        let id = UUID()
        return AsyncStream { continuation in
            continuations[id] = continuation
            continuation.onTermination = { [weak self] _ in
                Task { await self?.remove(id) }
            }
        }
    }

    func connect(credentials: BridgeCredentials, params: ScreenConnectParams) {
        connectCount += 1
        lastParams = params
        emit(.statusChanged(.connected))
    }

    func disconnect() {
        disconnectCount += 1
        emit(.statusChanged(.disconnected))
    }

    func send(_ message: ScreenViewerMessage) async throws {
        if sendDelayMilliseconds > 0 {
            try? await Task.sleep(for: .milliseconds(sendDelayMilliseconds))
        }
        if let err = nextSendError {
            nextSendError = nil
            throw err
        }
        sentMessages.append(message)
    }

    func reconnectNow() {
        reconnectNowCount += 1
        connectCount += 1
        emit(.statusChanged(.connected))
    }

    func emit(_ event: ScreenTransportEvent) {
        for cont in continuations.values {
            cont.yield(event)
        }
    }

    func clearSent() {
        sentMessages.removeAll()
    }

    private func remove(_ id: UUID) {
        continuations.removeValue(forKey: id)
    }
}

@MainActor
func screenTestWaitUntil(
    timeoutSeconds: Double = 2.0,
    condition: @MainActor () async -> Bool
) async -> Bool {
    let deadline = ContinuousClock.now + .seconds(timeoutSeconds)
    while !(await condition()) {
        if ContinuousClock.now >= deadline { return false }
        try? await Task.sleep(for: .milliseconds(10))
    }
    return true
}

enum ScreenTestFixtures {
    static let sampleJpeg = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0xFF, 0xD9])

    static func makeStatus(
        locked: Bool = false,
        phoneSupported: Bool = true,
        phoneActive: Bool = false,
        privacyState: ScreenPrivacyState = .off,
        privacySupported: Bool = true,
        error: String? = nil
    ) -> ScreenHostStatusPayload {
        ScreenHostStatusPayload(
            displayId: 1,
            width: 1920,
            height: 1080,
            scale: 2.0,
            mode: locked ? .locked : .display,
            locked: locked,
            displays: [
                ScreenDisplayInfo(id: 1, name: "Built-in", width: 1920, height: 1080, scale: 2, primary: true),
                ScreenDisplayInfo(id: 2, name: "Studio Display", width: 2560, height: 1440, scale: 2, primary: false),
            ],
            windows: true,
            window: nil,
            phoneDisplay: ScreenPhoneDisplayState(active: phoneActive, supported: phoneSupported),
            privacyScreen: ScreenPrivacyStatus(state: privacyState, supported: privacySupported),
            audio: true,
            codecs: [.h264Conhigh, .h264High, .h264Main, .h264Baseline, .jpeg],
            error: error
        )
    }
}

@Suite("Remote Screen Core, WebSocket Transport & Live Model")
struct ScreenLiveTests {
    private static let sampleJpeg = ScreenTestFixtures.sampleJpeg

    @MainActor
    private func waitUntil(
        timeoutSeconds: Double = 2.0,
        condition: @MainActor () async -> Bool
    ) async -> Bool {
        await screenTestWaitUntil(timeoutSeconds: timeoutSeconds, condition: condition)
    }

    private static func makeStatus(
        locked: Bool = false,
        phoneSupported: Bool = true,
        phoneActive: Bool = false,
        privacyState: ScreenPrivacyState = .off,
        privacySupported: Bool = true
    ) -> ScreenHostStatusPayload {
        ScreenTestFixtures.makeStatus(
            locked: locked,
            phoneSupported: phoneSupported,
            phoneActive: phoneActive,
            privacyState: privacyState,
            privacySupported: privacySupported
        )
    }

    // MARK: - Endpoint & Core Geometry

    @Test("BridgeEndpoint builds /v1/screen/ws query parameters without embedding credentials")
    func endpointScreenURL() throws {
        let endpoint = try BridgeEndpoint.normalize(urlString: "https://mac.tailnet.ts.net:8443/v1/ws")
        let url = endpoint.screenWebSocketURL(
            displayId: 2,
            windowId: 77,
            fit: ScreenViewSize(w: 394, h: 852),
            binary: true,
            ack: true
        )
        #expect(url.scheme == "wss")
        #expect(url.path == "/v1/screen/ws")
        let query = url.query ?? ""
        #expect(query.contains("bin=1"))
        #expect(query.contains("ack=1"))
        #expect(query.contains("display=2"))
        #expect(query.contains("window=77"))
        #expect(query.contains("fit=394x852"))
        #expect(!query.lowercased().contains("token"))
        #expect(!query.lowercased().contains("bearer"))
    }

    @Test("ScreenViewportTransform maps direct touches accurately across letterboxing and zoom/pan")
    func viewportCoordinateMapping() throws {
        let content = CGSize(width: 1920, height: 1080) // 16:9
        let stage = CGSize(width: 400, height: 800)      // portrait phone

        let fit = ScreenViewportTransform.aspectFitRect(content: content, in: stage)
        #expect(abs(fit.width - 400) < 0.01)
        #expect(abs(fit.height - 225) < 0.01)
        #expect(abs(fit.minY - 287.5) < 0.01)

        // Center of stage maps to (0.5, 0.5) at identity zoom.
        let centerNorm = try #require(
            ScreenViewportTransform.identity.normalizedPoint(
                fromStagePoint: CGPoint(x: 200, y: 400),
                content: content,
                in: stage
            )
        )
        #expect(abs(centerNorm.x - 0.5) < 0.001)
        #expect(abs(centerNorm.y - 0.5) < 0.001)

        // Round-trip under 2x zoom + offset.
        let zoomed = ScreenViewportTransform(scale: 2.0, offset: CGSize(width: -80, height: 0))
            .clamped(content: content, in: stage)
        let targetNorm = CGPoint(x: 0.75, y: 0.25)
        let stagePt = zoomed.stagePoint(fromNormalized: targetNorm, content: content, in: stage)
        let recovered = try #require(zoomed.normalizedPoint(fromStagePoint: stagePt, content: content, in: stage))
        #expect(abs(recovered.x - targetNorm.x) < 0.001)
        #expect(abs(recovered.y - targetNorm.y) < 0.001)

        // Trackpad relative movement clamps cleanly inside 0...1.
        let moved = ScreenViewportTransform.applyTrackpadDelta(
            current: CGPoint(x: 0.95, y: 0.05),
            delta: CGSize(width: 500, height: -500),
            content: content,
            in: stage,
            scale: 1.0
        )
        #expect(moved.x == 1.0)
        #expect(moved.y == 0.0)
    }

    @Test("ScreenPhoneFitPlanner computes even logical sizes, suppresses keyboard-height churn, and resets on reconnect")
    func phoneFitPlannerRules() {
        var planner = ScreenPhoneFitPlanner()
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)

        let first = planner.evaluate(
            enabled: true,
            supported: true,
            stageSize: CGSize(width: 393, height: 851),
            screenScale: 3.0,
            keyboardVisible: false,
            now: t0
        )
        #expect(first == .enable(ScreenPhoneFitTarget(width: 392, height: 850, scale: 3.0)))

        // Keyboard raising changes only height: must NOT rebuild the Mac virtual display.
        let duringKeyboard = planner.evaluate(
            enabled: true,
            supported: true,
            stageSize: CGSize(width: 393, height: 480),
            screenScale: 3.0,
            keyboardVisible: true,
            now: t0.addingTimeInterval(1)
        )
        #expect(duringKeyboard == nil)

        // Rapid change within busyWindow uses busyDebounceMs.
        #expect(planner.debounceDelayMs(now: t0.addingTimeInterval(1)) == ScreenPhoneFitPlanner.busyDebounceMs)

        // Turning off emits `.disable` once, then stays silent.
        let disabled = planner.evaluate(
            enabled: false,
            supported: true,
            stageSize: CGSize(width: 393, height: 851),
            screenScale: 3.0,
            keyboardVisible: false,
            now: t0.addingTimeInterval(5)
        )
        #expect(disabled == .disable)
        #expect(
            planner.evaluate(
                enabled: false,
                supported: true,
                stageSize: CGSize(width: 393, height: 851),
                screenScale: 3.0,
                keyboardVisible: false,
                now: t0.addingTimeInterval(6)
            ) == nil
        )

        // Reconnect resets `lastSent` so re-enabling sends fresh request.
        planner.resetForReconnect()
        let reconnected = planner.evaluate(
            enabled: true,
            supported: true,
            stageSize: CGSize(width: 3000, height: 1500),
            screenScale: 2.0,
            keyboardVisible: false,
            now: t0.addingTimeInterval(10)
        )
        #expect(reconnected == .enable(ScreenPhoneFitTarget(width: 2000, height: 1000, scale: 2.0)))
    }

    @Test("Sticky modifiers, window helpers, quality tiers, and HUD formatting behave deterministically")
    func coreHelpersAndModifiers() {
        var mods = ScreenStickyModifiers()
        mods.tap(.cmd)
        mods.tap(.shift)
        mods.tap(.shift) // locked
        #expect(mods.hold(for: .cmd) == .once)
        #expect(mods.hold(for: .shift) == .locked)
        #expect(mods.activeWireModifiers == [.cmd, .shift])

        mods.consumeOneShot()
        #expect(mods.hold(for: .cmd) == .off)
        #expect(mods.hold(for: .shift) == .locked)
        #expect(mods.activeWireModifiers == [.shift])

        let rect = ScreenRect(x: 0, y: 0, width: 800, height: 600)
        let windows = [
            ScreenWindowSummary(id: 10, pid: 1, app: "Safari", bundleId: "com.apple.Safari", title: "Tab 1", bounds: rect, displayId: 1, focused: true),
            ScreenWindowSummary(id: 11, pid: 1, app: "Safari", bundleId: "com.apple.Safari", title: "Tab 2", bounds: rect, displayId: 1, focused: false),
            ScreenWindowSummary(id: 20, pid: 2, app: "Terminal", bundleId: "com.apple.Terminal", title: "zsh", bounds: rect, displayId: 1, focused: false),
        ]
        #expect(ScreenWindowHelpers.frontWindow(in: windows)?.id == 10)
        #expect(ScreenWindowHelpers.previousWindow(in: windows)?.id == 20)
        let reordered = ScreenWindowHelpers.bringForward(windows, windowId: 20)
        #expect(reordered.first?.id == 20 && reordered.first?.focused == true)
        #expect(reordered[1].focused == false)

        let preset = ScreenQualityTier.high.preset(hold: true)
        #expect(preset == ScreenQualityPreset(fps: 60, kbps: 12_000, maxShort: 1_440, hold: true))

        let stats = ScreenHostRtcStatsPayload(
            width: 1920,
            height: 1080,
            fps: 59.6,
            kbps: 8_600,
            rttMs: 25.4,
            codec: .h264High,
            captureAgeMs: 8
        )
        #expect(ScreenHudFormatter.summaryLine(stats: stats) == "60 fps · 8.6 Mbps · 25 ms · H.264 High")
    }

    @Test("ScreenWindowIconDecoder accepts valid base64 PNGs and rejects non-PNG, malformed, or oversized icons")
    func windowIconDecoderValidation() throws {
        let validPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
        let decoded = try #require(ScreenWindowIconDecoder.decodePNGData(from: validPngBase64))
        #expect(decoded.starts(with: ScreenWindowIconDecoder.pngSignature))

        let svgBase64 = Data("<svg xmlns='http://www.w3.org/2000/svg'></svg>".utf8).base64EncodedString()
        let jpegBase64 = Self.sampleJpeg.base64EncodedString()
        let oversized = Data(ScreenWindowIconDecoder.pngSignature + [UInt8](repeating: 0, count: ScreenWindowIconDecoder.maxDecodedBytes))
            .base64EncodedString()

        func makePngHeader(width: UInt32, height: UInt32, chunk: [UInt8] = ScreenWindowIconDecoder.ihdrChunkType) -> String {
            var bytes = ScreenWindowIconDecoder.pngSignature
            bytes.append(contentsOf: [0x00, 0x00, 0x00, 0x0D])
            bytes.append(contentsOf: chunk)
            bytes.append(contentsOf: [
                UInt8((width >> 24) & 0xFF), UInt8((width >> 16) & 0xFF),
                UInt8((width >> 8) & 0xFF), UInt8(width & 0xFF),
                UInt8((height >> 24) & 0xFF), UInt8((height >> 16) & 0xFF),
                UInt8((height >> 8) & 0xFF), UInt8(height & 0xFF),
            ])
            return Data(bytes).base64EncodedString()
        }

        let shortPng = Data(ScreenWindowIconDecoder.pngSignature + [0, 0, 0, 0]).base64EncodedString()

        #expect(ScreenWindowIconDecoder.decodePNGData(from: nil) == nil)
        #expect(ScreenWindowIconDecoder.decodePNGData(from: "") == nil)
        #expect(ScreenWindowIconDecoder.decodePNGData(from: svgBase64) == nil)
        #expect(ScreenWindowIconDecoder.decodePNGData(from: jpegBase64) == nil)
        #expect(ScreenWindowIconDecoder.decodePNGData(from: "data:image/png;base64,\(validPngBase64)") == nil)
        #expect(ScreenWindowIconDecoder.decodePNGData(from: "\(validPngBase64)\n") == nil)
        #expect(ScreenWindowIconDecoder.decodePNGData(from: oversized) == nil)
        #expect(ScreenWindowIconDecoder.decodePNGData(from: shortPng) == nil)
        #expect(ScreenWindowIconDecoder.decodePNGData(from: makePngHeader(width: 48, height: 48, chunk: [0x74, 0x45, 0x58, 0x74])) == nil)
        #expect(ScreenWindowIconDecoder.decodePNGData(from: makePngHeader(width: 0, height: 48)) == nil)
        #expect(ScreenWindowIconDecoder.decodePNGData(from: makePngHeader(width: 257, height: 48)) == nil)
        #expect(ScreenWindowIconDecoder.decodePNGData(from: makePngHeader(width: 48, height: 257)) == nil)
        #expect(ScreenWindowIconDecoder.decodePNGData(from: makePngHeader(width: 4096, height: 4096)) == nil)
        #expect(ScreenWindowIconDecoder.decodePNGData(from: makePngHeader(width: 256, height: 256)) != nil)
    }

    // MARK: - Loopback ScreenWebSocketClient Tests

    @Test("ScreenWebSocketClient authenticates via Bearer header, decodes binary JPEG frames, and detects pulse stalls")
    func loopbackScreenWebSocketClient() async throws {
        let token = "screen-ws-secret-token"
        let recorded = OSAllocatedUnfairLock<(requestLines: [String], viewerMsgs: [ScreenViewerMessage])>(
            initialState: ([], [])
        )
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let server = try MockBridgeLoopbackServer(
            expectedToken: token,
            onScreenConnect: { requestLine, conn in
                recorded.withLock { $0.requestLines.append(requestLine) }
                if let statusData = try? encoder.encode(ScreenHostMessage.status(Self.makeStatus())) {
                    conn.sendText(statusData)
                }
                if let frameBytes = try? ScreenFrameCodec.encode(
                    ScreenBinaryFrame(seq: 7, width: 640, height: 360, jpeg: Self.sampleJpeg)
                ) {
                    conn.sendBinary(frameBytes)
                }
            },
            onScreenMessage: { data, _ in
                if let msg = try? decoder.decode(ScreenViewerMessage.self, from: data) {
                    recorded.withLock { $0.viewerMsgs.append(msg) }
                }
            }
        )
        defer { server.stop() }

        let client = ScreenWebSocketClient(
            pulseStallSeconds: 0.25,
            pulseCheckIntervalSeconds: 0.05,
            reconnectBaseDelaySeconds: 0.05,
            reconnectMaxDelaySeconds: 0.1
        )
        let stream = await client.events()

        let creds = BridgeCredentials(
            baseURL: URL(string: "http://127.0.0.1:\(server.port)")!,
            token: token,
            name: "Test Mac"
        )
        await client.connect(credentials: creds, params: ScreenConnectParams(binary: true, ack: true))

        let observed = OSAllocatedUnfairLock<(gotStatus: Bool, gotFrame: ScreenBinaryFrame?, gotStall: Bool, sentAck: Bool)>(
            initialState: (false, nil, false, false)
        )

        let collector = Task {
            for await event in stream {
                switch event {
                case .hostMessage(.status):
                    observed.withLock { $0.gotStatus = true }
                case .binaryFrame(let frame):
                    let shouldAck = observed.withLock { s -> Bool in
                        s.gotFrame = frame
                        if s.sentAck { return false }
                        s.sentAck = true
                        return true
                    }
                    if shouldAck {
                        try? await client.send(.frameAck(seq: frame.seq))
                    }
                case .pulseStalled:
                    observed.withLock { $0.gotStall = true }
                    return
                default:
                    break
                }
            }
        }

        let deadline = ContinuousClock.now + .seconds(4)
        while !observed.withLock(\.gotStall) && ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(20))
        }
        collector.cancel()
        await client.disconnect()

        let finalState = observed.withLock { $0 }
        #expect(finalState.gotStatus)
        #expect(finalState.gotFrame?.seq == 7)
        #expect(finalState.gotFrame?.width == 640)
        #expect(finalState.gotFrame?.height == 360)
        #expect(finalState.gotStall)

        let snapshot = recorded.withLock { $0 }
        #expect(!snapshot.requestLines.isEmpty)
        for line in snapshot.requestLines {
            #expect(line.contains("/v1/screen/ws"))
            #expect(!line.contains(token))
        }
        #expect(snapshot.viewerMsgs.contains(.frameAck(seq: 7)))
    }

    // MARK: - ScreenLiveModel State Machine, Privacy, Unlock & Background Policy

    @MainActor
    @Test("ScreenLiveModel routes inputs, enforces password zero-persistence, privacy guard, and background 5fps + auto-disconnect")
    func screenLiveModelLifecycle() async throws {
        let suiteName = "vela.screen.tests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let transport = StubScreenTransport()
        let model = ScreenLiveModel(
            transport: transport,
            defaults: defaults,
            backgroundDisconnectSeconds: 0.12,
            fitDebounceEnabled: false
        )
        let creds = BridgeCredentials(
            baseURL: URL(string: "https://mac.tailnet.ts.net:8443")!,
            token: "tok-123",
            name: "MBP"
        )

        model.open(credentials: creds)
        let connected = await waitUntil(timeoutSeconds: 2) { model.transportStatus.isConnected }
        #expect(connected)
        #expect(model.isFullScreenPresented)

        // Deliver status (unsupported privacy + locked) and binary JPEG frame.
        await transport.emit(.hostMessage(.status(Self.makeStatus(
            locked: true,
            phoneSupported: true,
            privacyState: .unsupported,
            privacySupported: false
        ))))
        await transport.emit(.binaryFrame(ScreenBinaryFrame(seq: 42, width: 1280, height: 720, jpeg: Self.sampleJpeg)))

        let synced = await waitUntil(timeoutSeconds: 2) { model.latestFrameSeq == 42 && model.isLocked }
        #expect(synced)
        #expect(model.isUnlockPromptPresented)
        #expect(model.latestJpegData == Self.sampleJpeg)

        // Unsupported privacy screen must remain a strict no-op.
        await transport.clearSent()
        model.togglePrivacyScreen()
        try? await Task.sleep(for: .milliseconds(30))
        let sentAfterPrivacy = await transport.sentMessages
        #expect(!sentAfterPrivacy.contains(where: { if case .privacyScreen = $0 { return true }; return false }))

        // One-shot unlock sends password and never stores it in UserDefaults.
        let canaryPassword = "ephemeral-unlock-canary-\(UUID().uuidString)"
        model.unlock(password: canaryPassword)
        let sentUnlock = await waitUntil(timeoutSeconds: 2) {
            await transport.sentMessages.contains(.unlock(password: canaryPassword))
        }
        #expect(sentUnlock)
        #expect(model.unlockState == .unlocking)
        let persistedDump = defaults.dictionaryRepresentation().description
        #expect(!persistedDump.contains(canaryPassword))

        await transport.emit(.hostMessage(.unlockResult(status: .unlocked, message: nil)))
        let unlocked = await waitUntil(timeoutSeconds: 2) { !model.isLocked && !model.isUnlockPromptPresented }
        #expect(unlocked)

        // Trackpad move uses monotonic seq on motion channel; drag uses fresh: true on input channel.
        model.moveTrackpadCursor(delta: CGSize(width: 24, height: -12), stageSize: CGSize(width: 400, height: 800))
        model.sendPointer(action: .down, fresh: true)
        model.stickyModifiers.tap(.cmd)
        model.sendKey("c")

        let gotInputs = await waitUntil(timeoutSeconds: 2) {
            let msgs = await transport.sentMessages
            return msgs.contains(where: {
                if case .pointer(.move, _, _, let seq, _, .motion) = $0 { return seq == 1 }
                return false
            }) && msgs.contains(where: {
                if case .pointer(.down, _, _, _, true, .input) = $0 { return true }
                return false
            }) && msgs.contains(.key(key: "c", action: .press, modifiers: [.cmd]))
        }
        #expect(gotInputs)
        #expect(!model.stickyModifiers.hasActive)

        // Fit to Phone toggle sends phone_display.
        model.updateStageGeometry(size: CGSize(width: 393, height: 852), scale: 3.0, keyboardVisible: false)
        model.toggleFitToPhone()
        let sentFit = await waitUntil(timeoutSeconds: 2) {
            await transport.sentMessages.contains(.phoneDisplay(enabled: true, width: 392, height: 852, scale: 3.0))
        }
        #expect(sentFit)

        // Minimize to PiP & restore.
        model.minimizeToPiP()
        #expect(model.isMinimized && !model.isFullScreenPresented)
        model.restoreFromPiP()
        #expect(!model.isMinimized && model.isFullScreenPresented)

        // Background immediately drops to 5fps and auto-disconnects after timeout; foreground reconnects.
        await transport.clearSent()
        model.handleScenePhase(isBackground: true)
        let sentBg5fps = await waitUntil(timeoutSeconds: 2) {
            await transport.sentMessages.contains(.rtcQuality(
                quality: ScreenQualityPreset(fps: 5),
                background: true
            ))
        }
        #expect(sentBg5fps)

        let autoDisconnected = await waitUntil(timeoutSeconds: 2) {
            model.didAutoDisconnectInBackground && !model.transportStatus.isConnected
        }
        #expect(autoDisconnected)

        model.handleScenePhase(isBackground: false)
        let reconnected = await waitUntil(timeoutSeconds: 2) {
            model.transportStatus.isConnected && !model.didAutoDisconnectInBackground
        }
        #expect(reconnected)

        model.disconnectAndDismiss()
        #expect(!model.isFullScreenPresented && !model.isMinimized)
    }

    @MainActor
    @Test("ScreenLiveModel surfaces send failures, restores pending unlock state, and preserves clipboard-before-paste ordering")
    func sendFailuresUnlockRecoveryAndClipboardPasteOrdering() async throws {
        let suiteName = "vela.screen.tests.recovery.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let transport = StubScreenTransport()
        let model = ScreenLiveModel(transport: transport, defaults: defaults, fitDebounceEnabled: false)
        let creds = BridgeCredentials(
            baseURL: URL(string: "https://mac.tailnet.ts.net:8443")!,
            token: "tok-recovery",
            name: "MBP"
        )
        model.open(credentials: creds)
        #expect(await waitUntil { model.transportStatus.isConnected })

        // 1. Unlock send failure restores unlockState to `.failed(...)` and surfaces `lastError` without sticking in `.unlocking`.
        await transport.clearSent()
        await transport.setNextSendError(ScreenWebSocketError.notConnected)
        model.unlock(password: "transient-secret")
        let failed = await waitUntil {
            if case .failed = model.unlockState { return true }
            return false
        }
        #expect(failed)
        #expect(model.lastError?.contains("not connected") == true)
        #expect(model.lastError?.contains("transient-secret") == false)

        // User can immediately retry once connected, and a mid-flight disconnect also unsticks `.unlocking`.
        model.unlock(password: "retry-secret")
        #expect(await waitUntil { model.unlockState == .unlocking })
        await transport.emit(.statusChanged(.reconnecting(attempt: 1, delaySeconds: 0.5, lastError: "socket dropped")))
        let unstuck = await waitUntil {
            if case .failed(let msg) = model.unlockState { return msg.contains("socket dropped") }
            return false
        }
        #expect(unstuck)

        // 2. Clipboard paste sends `.clipboard` strictly before `⌘V` in order, and aborts paste if clipboard write fails.
        await transport.emit(.statusChanged(.connected))
        #expect(await waitUntil { model.transportStatus.isConnected })
        await transport.clearSent()
        model.pasteClipboardTextToHost("hello clipboard")
        let gotOrderedPaste = await waitUntil {
            let msgs = await transport.sentMessages
            return msgs.count >= 2
        }
        #expect(gotOrderedPaste)
        let orderedMsgs = await transport.sentMessages
        #expect(orderedMsgs.first == .clipboard(text: "hello clipboard"))
        #expect(orderedMsgs.dropFirst().first == .key(key: "v", action: .press, modifiers: [.cmd]))

        // If clipboard write fails, ⌘V must not fire with stale remote clipboard contents.
        await transport.clearSent()
        await transport.setNextSendError(ScreenWebSocketError.notConnected)
        model.pasteClipboardTextToHost("aborted clipboard")
        try? await Task.sleep(for: .milliseconds(40))
        let afterFailedPaste = await transport.sentMessages
        #expect(afterFailedPaste.isEmpty)
        #expect(model.lastError != nil)

        model.disconnectAndDismiss()
    }
}
