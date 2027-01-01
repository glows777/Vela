import CoreGraphics
import Foundation
import Observation
import VelaProtocol

#if os(iOS)
import SwiftUI
import UIKit
import WebRTC
#endif

/// Observable state controller for Vela iOS 26 Remote Screen Control.
///
/// Pure state, input routing, Fit-to-Phone debouncing, clipboard sync, one-shot unlock,
/// and background energy/auto-disconnect logic compile cross-platform so `swift test` on macOS
/// covers the full state machine deterministically, while iOS links `ScreenRTCClient` & `UIImage`.
@MainActor
@Observable
public final class ScreenLiveModel {
    private static let qualityTierKey = "vela.screen.qualityTier"
    private static let qualityHoldKey = "vela.screen.qualityHold"
    private static let touchModeKey = "vela.screen.touchMode"
    private static let audioMutedKey = "vela.screen.audioMuted"
    private static let fitToPhoneKey = "vela.screen.fitToPhone"
    private static let hudVisibleKey = "vela.screen.hudVisible"

    @ObservationIgnored private let transport: any ScreenTransport
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let backgroundDisconnectSeconds: Double
    @ObservationIgnored private let fitDebounceEnabled: Bool
    @ObservationIgnored private var eventTask: Task<Void, Never>?
    @ObservationIgnored private var fitDebounceTask: Task<Void, Never>?
    @ObservationIgnored private var backgroundTimerTask: Task<Void, Never>?
    @ObservationIgnored private var clipboardNoticeTask: Task<Void, Never>?
    @ObservationIgnored private var credentials: BridgeCredentials?
    @ObservationIgnored private var motionSeq: UInt32 = 0
    @ObservationIgnored private var phoneFitPlanner = ScreenPhoneFitPlanner()
    @ObservationIgnored private var lastStageSize: CGSize = .zero
    @ObservationIgnored private var lastScreenScale: Double = 2.0
    @ObservationIgnored private var lastKeyboardVisible = false
    @ObservationIgnored private var rtcStartedForConnection = false

    #if os(iOS)
    @ObservationIgnored private var rtcClient: ScreenRTCClient?
    public private(set) var videoTrack: RTCVideoTrack?
    public private(set) var fallbackImage: UIImage?
    #endif

    // MARK: - Presentation & Connection State

    public var isFullScreenPresented = false
    public var isMinimized = false
    public var isQuickRowVisible = true
    public var isWindowPickerPresented = false
    public var isUnlockPromptPresented = false
    public private(set) var hostDisplayName: String = ""
    public private(set) var transportStatus: ScreenTransportStatus = .disconnected
    public private(set) var lastError: String?
    public private(set) var isInBackground = false
    public private(set) var didAutoDisconnectInBackground = false

    // MARK: - Host Screen State

    public private(set) var hostStatus: ScreenHostStatusPayload?
    public private(set) var displays: [ScreenDisplayInfo] = []
    public private(set) var activeDisplayId: UInt32?
    public private(set) var windows: [ScreenWindowSummary] = []
    public private(set) var windowsSupported = false
    public private(set) var activeWindow: ScreenWindowSummary?
    public private(set) var phoneDisplay = ScreenPhoneDisplayState(active: false, supported: false)
    public private(set) var privacyScreen = ScreenPrivacyStatus(state: .off, supported: false)
    public private(set) var isLocked = false
    public private(set) var unlockState: ScreenUnlockState = .idle
    public private(set) var audioSupported = false
    public private(set) var availableCodecs: [ScreenCodecId] = []
    public private(set) var rtcState: ScreenRtcConnectionState = .closed
    public private(set) var rtcStats: ScreenHostRtcStatsPayload?
    public private(set) var isVideoReady = false
    public private(set) var videoNaturalSize: CGSize = .zero
    public private(set) var latestFrameSeq: UInt32 = 0
    public private(set) var latestJpegData: Data?
    public private(set) var latestFrameSize: CGSize = .zero
    public private(set) var lastReceivedClipboard: String?
    public private(set) var clipboardNoticeVisible = false
    public private(set) var pulseSeq: UInt32 = 0

    // MARK: - User Controls & Touch Geometry

    public var cursorNormalized = CGPoint(x: 0.5, y: 0.5)
    public var viewport = ScreenViewportTransform.identity
    public var stickyModifiers = ScreenStickyModifiers()

    public var touchMode: ScreenTouchMode {
        didSet {
            defaults.set(touchMode.rawValue, forKey: Self.touchModeKey)
        }
    }

    public var qualityTier: ScreenQualityTier {
        didSet {
            guard qualityTier != oldValue else { return }
            defaults.set(qualityTier.rawValue, forKey: Self.qualityTierKey)
            sendCurrentQuality()
        }
    }

    public var qualityHold: Bool {
        didSet {
            guard qualityHold != oldValue else { return }
            defaults.set(qualityHold, forKey: Self.qualityHoldKey)
            sendCurrentQuality()
        }
    }

    public var isAudioMuted: Bool {
        didSet {
            defaults.set(isAudioMuted, forKey: Self.audioMutedKey)
            #if os(iOS)
            rtcClient?.setAudioMuted(isAudioMuted)
            #endif
        }
    }

    public var fitToPhoneEnabled: Bool {
        didSet {
            guard fitToPhoneEnabled != oldValue else { return }
            defaults.set(fitToPhoneEnabled, forKey: Self.fitToPhoneKey)
            schedulePhoneFitEvaluation(immediate: true)
        }
    }

    public var isHudVisible: Bool {
        didSet {
            defaults.set(isHudVisible, forKey: Self.hudVisibleKey)
        }
    }

    public var isSessionActive: Bool {
        isFullScreenPresented || isMinimized
    }

    public var contentAspectSize: CGSize {
        if isVideoReady, videoNaturalSize.width > 0, videoNaturalSize.height > 0 {
            return videoNaturalSize
        }
        if latestFrameSize.width > 0, latestFrameSize.height > 0 {
            return latestFrameSize
        }
        if let status = hostStatus, status.width > 0, status.height > 0 {
            return CGSize(width: status.width, height: status.height)
        }
        return CGSize(width: 16, height: 10)
    }

    public var hasPicture: Bool {
        isVideoReady || latestJpegData != nil
    }

    public var hudSummaryText: String {
        ScreenHudFormatter.summaryLine(
            stats: rtcStats,
            fallbackCodec: isVideoReady ? (rtcStats?.codec ?? .h264High) : .jpeg
        )
    }

    public init(
        transport: any ScreenTransport = ScreenWebSocketClient(),
        defaults: UserDefaults = .standard,
        backgroundDisconnectSeconds: Double = ScreenBackgroundPolicy.autoDisconnectSeconds,
        fitDebounceEnabled: Bool = true
    ) {
        self.transport = transport
        self.defaults = defaults
        self.backgroundDisconnectSeconds = max(0.05, backgroundDisconnectSeconds)
        self.fitDebounceEnabled = fitDebounceEnabled

        self.touchMode = defaults.string(forKey: Self.touchModeKey)
            .flatMap(ScreenTouchMode.init(rawValue:)) ?? .trackpad
        self.qualityTier = defaults.string(forKey: Self.qualityTierKey)
            .flatMap(ScreenQualityTier.init(rawValue:)) ?? .balanced
        self.qualityHold = defaults.bool(forKey: Self.qualityHoldKey)
        self.isAudioMuted = defaults.bool(forKey: Self.audioMutedKey)
        self.fitToPhoneEnabled = defaults.object(forKey: Self.fitToPhoneKey) as? Bool ?? false
        self.isHudVisible = defaults.object(forKey: Self.hudVisibleKey) as? Bool ?? true

        startTransportEventLoop()
    }

    deinit {
        eventTask?.cancel()
        fitDebounceTask?.cancel()
        backgroundTimerTask?.cancel()
        clipboardNoticeTask?.cancel()
    }

    // MARK: - Session Lifecycle

    public func open(credentials: BridgeCredentials) {
        self.credentials = credentials
        self.hostDisplayName = credentials.name
        self.didAutoDisconnectInBackground = false
        self.lastError = nil
        self.isMinimized = false
        self.isFullScreenPresented = true
        if !transportStatus.isConnected {
            connectTransport(with: credentials)
        }
    }

    public func minimizeToPiP() {
        guard isFullScreenPresented else { return }
        isFullScreenPresented = false
        isMinimized = true
    }

    public func restoreFromPiP() {
        guard isMinimized else { return }
        isMinimized = false
        isFullScreenPresented = true
        if didAutoDisconnectInBackground, let credentials {
            didAutoDisconnectInBackground = false
            connectTransport(with: credentials)
        }
    }

    public func disconnectAndDismiss() {
        isFullScreenPresented = false
        isMinimized = false
        isWindowPickerPresented = false
        isUnlockPromptPresented = false
        disconnectTransport(reason: "viewer_closed")
    }

    public func reconnect() {
        guard let credentials else { return }
        didAutoDisconnectInBackground = false
        lastError = nil
        connectTransport(with: credentials)
    }

    public func handleScenePhase(isBackground: Bool) {
        guard isSessionActive || transportStatus.isConnected else { return }
        if isBackground {
            guard !isInBackground else { return }
            isInBackground = true
            sendMessage(.rtcQuality(
                quality: ScreenBackgroundPolicy.backgroundQualityPreset,
                background: true
            ))
            armBackgroundDisconnectTimer()
        } else {
            backgroundTimerTask?.cancel()
            backgroundTimerTask = nil
            let wasBackground = isInBackground
            isInBackground = false
            if didAutoDisconnectInBackground, isSessionActive, let credentials {
                didAutoDisconnectInBackground = false
                connectTransport(with: credentials)
            } else if wasBackground, transportStatus.isConnected {
                sendCurrentQuality(background: false)
            }
        }
    }

    // MARK: - Host Controls

    public func selectDisplay(_ displayId: UInt32) {
        activeDisplayId = displayId
        viewport = .identity
        sendMessage(.selectDisplay(displayId: displayId))
    }

    public func selectWindow(_ windowId: UInt32?) {
        viewport = .identity
        sendMessage(.selectWindow(windowId: windowId))
    }

    public func focusWindow(_ windowId: UInt32) {
        windows = ScreenWindowHelpers.bringForward(windows, windowId: windowId)
        sendMessage(.focusWindow(windowId: windowId))
    }

    public func closeWindow(_ windowId: UInt32) {
        windows.removeAll { $0.id == windowId }
        sendMessage(.closeWindow(windowId: windowId))
    }

    public func focusPreviousWindow() {
        if let prev = ScreenWindowHelpers.previousWindow(in: windows) {
            windows = ScreenWindowHelpers.bringForward(windows, windowId: prev.id)
        }
        sendMessage(.focusPrevious)
    }

    public func toggleFitToPhone() {
        guard phoneDisplay.supported else { return }
        fitToPhoneEnabled.toggle()
    }

    public func updateStageGeometry(size: CGSize, scale: Double, keyboardVisible: Bool) {
        lastStageSize = size
        lastScreenScale = scale
        lastKeyboardVisible = keyboardVisible
        guard fitToPhoneEnabled, phoneDisplay.supported else { return }
        schedulePhoneFitEvaluation(immediate: false)
    }

    public func togglePrivacyScreen() {
        guard privacyScreen.supported, privacyScreen.state != .unsupported else { return }
        let targetOn = privacyScreen.state != .on && privacyScreen.state != .proving
        sendMessage(.privacyScreen(on: targetOn))
    }

    public func lockHost() {
        sendMessage(.lock)
    }

    /// Sends a one-shot unlock password purely in memory. Never persists to UserDefaults,
    /// Keychain, logs, or error strings.
    public func unlock(password: String) {
        guard !password.isEmpty, unlockState != .unlocking else { return }
        unlockState = .unlocking
        sendMessage(.unlock(password: password))
    }

    public func resetUnlockError() {
        if case .failed = unlockState {
            unlockState = .idle
        }
    }

    public func sendClipboardText(_ text: String) {
        sendMessage(.clipboard(text: text))
    }

    #if os(iOS)
    public func pastePhoneClipboardToHost() {
        guard let text = UIPasteboard.general.string, !text.isEmpty else { return }
        sendMessage(.clipboard(text: text))
        sendKey("v", extraModifiers: [.cmd])
    }
    #endif

    // MARK: - Pointer, Scroll & Keyboard Input Routing

    public func moveTrackpadCursor(delta: CGSize, stageSize: CGSize) {
        let next = ScreenViewportTransform.applyTrackpadDelta(
            current: cursorNormalized,
            delta: delta,
            content: contentAspectSize,
            in: stageSize,
            scale: viewport.scale
        )
        cursorNormalized = next
        motionSeq &+= 1
        let msg = ScreenViewerMessage.pointer(
            action: .move,
            x: Double(next.x),
            y: Double(next.y),
            seq: motionSeq,
            channel: .motion
        )
        sendMotionInput(msg)
    }

    public func sendPointer(
        action: ScreenPointerAction,
        normalizedPoint: CGPoint? = nil,
        fresh: Bool? = nil
    ) {
        let pt = normalizedPoint ?? cursorNormalized
        let clampedX = min(max(Double(pt.x), 0), 1)
        let clampedY = min(max(Double(pt.y), 0), 1)
        cursorNormalized = CGPoint(x: clampedX, y: clampedY)
        let msg = ScreenViewerMessage.pointer(
            action: action,
            x: clampedX,
            y: clampedY,
            fresh: fresh,
            channel: .input
        )
        sendReliableInput(msg)
    }

    public func sendScroll(dx: Double, dy: Double, normalizedPoint: CGPoint? = nil) {
        let pt = normalizedPoint ?? cursorNormalized
        let msg = ScreenViewerMessage.scroll(
            dx: dx,
            dy: dy,
            x: min(max(Double(pt.x), 0), 1),
            y: min(max(Double(pt.y), 0), 1)
        )
        sendReliableInput(msg)
    }

    public func sendKey(_ key: String, extraModifiers: [ScreenKeyModifier] = []) {
        var combined = stickyModifiers.activeWireModifiers
        for mod in extraModifiers where !combined.contains(mod) {
            combined.append(mod)
        }
        stickyModifiers.consumeOneShot()
        let msg = ScreenViewerMessage.key(
            key: key,
            action: .press,
            modifiers: combined.isEmpty ? nil : combined
        )
        sendReliableInput(msg)
    }

    public func sendText(_ text: String) {
        guard !text.isEmpty else { return }
        if stickyModifiers.hasActive, text.count == 1 {
            sendKey(text)
            return
        }
        sendReliableInput(.text(text))
    }

    public func resetZoom() {
        viewport = .identity
    }

    public func markVideoFrameReady(size: CGSize) {
        guard size.width > 0, size.height > 0 else { return }
        videoNaturalSize = size
        isVideoReady = true
    }

    // MARK: - Internal Transport & WebRTC Handling

    private func connectTransport(with credentials: BridgeCredentials) {
        closeRTC()
        phoneFitPlanner.resetForReconnect()
        rtcStartedForConnection = false
        let initialFit: ScreenViewSize?
        if fitToPhoneEnabled,
           let target = ScreenPhoneFitPlanner.computeTarget(stageSize: lastStageSize, screenScale: lastScreenScale)
        {
            initialFit = ScreenViewSize(w: target.width, h: target.height)
        } else {
            initialFit = nil
        }
        let params = ScreenConnectParams(
            displayId: activeDisplayId,
            windowId: activeWindow?.id,
            fit: initialFit,
            binary: true,
            ack: true
        )
        let transport = self.transport
        Task {
            await transport.connect(credentials: credentials, params: params)
        }
    }

    private func disconnectTransport(reason: String) {
        backgroundTimerTask?.cancel()
        backgroundTimerTask = nil
        fitDebounceTask?.cancel()
        fitDebounceTask = nil
        closeRTC()
        if transportStatus.isConnected {
            sendMessage(.rtcStop(reason: reason))
        }
        let transport = self.transport
        Task {
            await transport.disconnect()
        }
        rtcState = .closed
        isVideoReady = false
        latestJpegData = nil
        #if os(iOS)
        fallbackImage = nil
        #endif
        stickyModifiers.clearAll()
        unlockState = .idle
    }

    private func armBackgroundDisconnectTimer() {
        backgroundTimerTask?.cancel()
        let timeout = backgroundDisconnectSeconds
        backgroundTimerTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: .seconds(timeout))
            } catch {
                return
            }
            guard let self, self.isInBackground else { return }
            self.didAutoDisconnectInBackground = true
            self.disconnectTransport(reason: "background_timeout")
        }
    }

    private func startTransportEventLoop() {
        let transport = self.transport
        eventTask = Task { @MainActor [weak self] in
            let stream = await transport.events()
            for await event in stream {
                guard !Task.isCancelled, let self else { return }
                self.handleTransportEvent(event)
            }
        }
    }

    private func handleTransportEvent(_ event: ScreenTransportEvent) {
        switch event {
        case .statusChanged(let status):
            transportStatus = status
            if status.isConnected {
                lastError = nil
                if !rtcStartedForConnection {
                    rtcStartedForConnection = true
                    startRTCNegotiation()
                }
            } else if case .failed(let message) = status {
                lastError = message
            } else if case .reconnecting = status {
                closeRTC()
                rtcStartedForConnection = false
                phoneFitPlanner.resetForReconnect()
            }

        case .binaryFrame(let frame):
            latestFrameSeq = frame.seq
            latestFrameSize = CGSize(width: Int(frame.width), height: Int(frame.height))
            latestJpegData = frame.jpeg
            #if os(iOS)
            if let decoded = UIImage(data: frame.jpeg) {
                fallbackImage = decoded
            }
            #endif
            sendMessage(.frameAck(seq: frame.seq))

        case .hostMessage(let msg):
            applyHostMessage(msg)

        case .pulseStalled:
            rtcState = .stalled
            closeRTC()
            rtcStartedForConnection = false

        case .wireError(let detail):
            lastError = detail
        }
    }

    private func applyHostMessage(_ msg: ScreenHostMessage) {
        switch msg {
        case .status(let payload):
            hostStatus = payload
            displays = payload.displays
            activeDisplayId = payload.displayId
            windowsSupported = payload.windows
            activeWindow = payload.window
            phoneDisplay = payload.phoneDisplay
            privacyScreen = payload.privacyScreen
            audioSupported = payload.audio
            availableCodecs = payload.codecs
            if let err = payload.error, !err.isEmpty {
                lastError = err
            }
            let wasLocked = isLocked
            isLocked = payload.locked
            if payload.locked && !wasLocked {
                isUnlockPromptPresented = true
                unlockState = .idle
            } else if !payload.locked {
                isUnlockPromptPresented = false
                unlockState = .idle
            }
            if fitToPhoneEnabled && payload.phoneDisplay.supported {
                schedulePhoneFitEvaluation(immediate: false)
            }

        case .rtcOffer(let sdp, _, _, let motionChannelId):
            handleRTCOffer(sdp: sdp, motionChannelId: motionChannelId)

        case .rtcIce(let candidate, let sdpMid, let sdpMLineIndex):
            #if os(iOS)
            rtcClient?.addRemoteIce(candidate: candidate, sdpMid: sdpMid, sdpMLineIndex: sdpMLineIndex)
            #else
            _ = (candidate, sdpMid, sdpMLineIndex)
            #endif

        case .rtc(let state, _, let reason):
            rtcState = state
            if state == .fallbackJpeg || state == .failed || state == .closed {
                isVideoReady = false
            }
            if let reason, !reason.isEmpty, state == .failed {
                lastError = reason
            }

        case .rtcStats(let stats):
            rtcStats = stats

        case .pulse(let seq, _, _, _):
            pulseSeq = seq

        case .windows(let list):
            windows = list

        case .clipboard(let text):
            lastReceivedClipboard = text
            #if os(iOS)
            UIPasteboard.general.string = text
            #endif
            showClipboardNotice()

        case .unlockResult(let status, let message):
            switch status {
            case .unlocked, .notLocked:
                isLocked = false
                unlockState = .idle
                isUnlockPromptPresented = false
            case .stillLocked:
                unlockState = .failed(message ?? "Incorrect password.")
            case .error:
                unlockState = .failed(message ?? "Unlock failed.")
            }
        }
    }

    private func startRTCNegotiation() {
        let view = lastStageSize.width > 0 && lastStageSize.height > 0
            ? ScreenViewSize(
                w: Int((lastStageSize.width * lastScreenScale).rounded()),
                h: Int((lastStageSize.height * lastScreenScale).rounded())
            )
            : nil
        sendMessage(.rtcStart(
            audio: true,
            view: view,
            quality: qualityTier.preset(hold: qualityHold),
            codecs: [.h264Conhigh, .h264High, .h265, .jpeg],
            hevc444: false
        ))
    }

    private func handleRTCOffer(sdp: String, motionChannelId: UInt16?) {
        #if os(iOS)
        closeRTC()
        rtcState = .connecting
        let client = ScreenRTCClient { [weak self] event in
            self?.handleRTCEvent(event)
        }
        client.setAudioMuted(isAudioMuted)
        rtcClient = client
        client.acceptOffer(sdp: sdp, motionChannelId: motionChannelId)
        #else
        _ = (sdp, motionChannelId)
        rtcState = .fallbackJpeg
        #endif
    }

    #if os(iOS)
    private func handleRTCEvent(_ event: ScreenRTCClient.Event) {
        switch event {
        case .answer(let sdp):
            sendMessage(.rtcAnswer(sdp: sdp))
        case .ice(let candidate, let sdpMid, let sdpMLineIndex):
            sendMessage(.rtcIce(candidate: candidate, sdpMid: sdpMid, sdpMLineIndex: sdpMLineIndex))
        case .connectionState(let state):
            rtcState = state
            if state == .failed || state == .closed {
                isVideoReady = false
                rtcState = .fallbackJpeg
            }
        case .videoTrack(let track):
            videoTrack = track
        case .audioTrack(let track):
            track.isEnabled = !isAudioMuted
        case .inputChannelOpen:
            break
        }
    }
    #endif

    private func closeRTC() {
        #if os(iOS)
        rtcClient?.close()
        rtcClient = nil
        videoTrack = nil
        #endif
        isVideoReady = false
    }

    private func sendCurrentQuality(background: Bool? = nil) {
        guard transportStatus.isConnected else { return }
        sendMessage(.rtcQuality(
            quality: qualityTier.preset(hold: qualityHold),
            background: background
        ))
    }

    private func schedulePhoneFitEvaluation(immediate: Bool) {
        fitDebounceTask?.cancel()
        if immediate || !fitDebounceEnabled {
            applyPhoneFitDecision()
            return
        }
        let delayMs = phoneFitPlanner.debounceDelayMs()
        fitDebounceTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: .milliseconds(delayMs))
            } catch {
                return
            }
            self?.applyPhoneFitDecision()
        }
    }

    private func applyPhoneFitDecision() {
        guard transportStatus.isConnected else { return }
        guard let decision = phoneFitPlanner.evaluate(
            enabled: fitToPhoneEnabled,
            supported: phoneDisplay.supported,
            stageSize: lastStageSize,
            screenScale: lastScreenScale,
            keyboardVisible: lastKeyboardVisible
        ) else {
            return
        }
        switch decision {
        case .enable(let target):
            sendMessage(.phoneDisplay(
                enabled: true,
                width: target.width,
                height: target.height,
                scale: target.scale
            ))
        case .disable:
            sendMessage(.phoneDisplay(enabled: false))
        }
    }

    private func showClipboardNotice() {
        clipboardNoticeVisible = true
        clipboardNoticeTask?.cancel()
        clipboardNoticeTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            self?.clipboardNoticeVisible = false
        }
    }

    private func sendMotionInput(_ message: ScreenViewerMessage) {
        #if os(iOS)
        if rtcClient?.sendMotion(message) == true { return }
        #endif
        sendMessage(message)
    }

    private func sendReliableInput(_ message: ScreenViewerMessage) {
        #if os(iOS)
        if rtcClient?.sendInput(message) == true { return }
        #endif
        sendMessage(message)
    }

    private func sendMessage(_ message: ScreenViewerMessage) {
        let transport = self.transport
        Task {
            try? await transport.send(message)
        }
    }
}
