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

    public static let maxUnlockPasswordCharacters = 1_024
    public static let maxClipboardCharacters = 65_536
    public static let defaultUnlockTimeoutSeconds: Double = 25.0
    public static let defaultRTCRetryDelaysSeconds: [Double] = [1.5, 4.0, 10.0]

    @ObservationIgnored let transport: any ScreenTransport
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored let backgroundDisconnectSeconds: Double
    @ObservationIgnored let unlockTimeoutSeconds: Double
    @ObservationIgnored let fitDebounceEnabled: Bool
    @ObservationIgnored let rtcRetryDelaysSeconds: [Double]
    @ObservationIgnored var eventTask: Task<Void, Never>?
    @ObservationIgnored var fitDebounceTask: Task<Void, Never>?
    @ObservationIgnored var backgroundTimerTask: Task<Void, Never>?
    @ObservationIgnored var unlockTimeoutTask: Task<Void, Never>?
    @ObservationIgnored var clipboardNoticeTask: Task<Void, Never>?
    @ObservationIgnored var rtcRetryTask: Task<Void, Never>?
    @ObservationIgnored var rtcRetryAttempts = 0
    @ObservationIgnored var rtcRecoveryPendingAfterUnlock = false
    @ObservationIgnored var pendingSendTask: Task<Void, Never>?
    @ObservationIgnored var motionFlushTask: Task<Void, Never>?
    @ObservationIgnored var pendingMotionMessage: ScreenViewerMessage?
    @ObservationIgnored var sessionGeneration: UInt64 = 0
    @ObservationIgnored private var credentials: BridgeCredentials?
    @ObservationIgnored private var motionSeq: UInt32 = 0
    @ObservationIgnored var phoneFitPlanner = ScreenPhoneFitPlanner()
    @ObservationIgnored var lastStageSize: CGSize = .zero
    @ObservationIgnored var lastScreenScale: Double = 2.0
    @ObservationIgnored var lastKeyboardVisible = false
    @ObservationIgnored var rtcStartedForConnection = false

    #if os(iOS)
    @ObservationIgnored var rtcClient: ScreenRTCClient?
    @ObservationIgnored var backgroundTaskID: UIBackgroundTaskIdentifier = .invalid
    public internal(set) var videoTrack: RTCVideoTrack?
    public internal(set) var fallbackImage: UIImage?
    #endif

    // MARK: - Presentation & Connection State

    public var isFullScreenPresented = false
    public var isMinimized = false
    public var isQuickRowVisible = true
    public var isWindowPickerPresented = false
    public var isUnlockPromptPresented = false
    public private(set) var hostDisplayName: String = ""
    public internal(set) var transportStatus: ScreenTransportStatus = .disconnected
    public internal(set) var lastError: String?
    public internal(set) var isInBackground = false
    public internal(set) var didAutoDisconnectInBackground = false

    // MARK: - Host Screen State

    public internal(set) var hostStatus: ScreenHostStatusPayload?
    public internal(set) var displays: [ScreenDisplayInfo] = []
    public internal(set) var activeDisplayId: UInt32?
    public internal(set) var windows: [ScreenWindowSummary] = []
    public internal(set) var windowsSupported = false
    public internal(set) var activeWindow: ScreenWindowSummary?
    public internal(set) var phoneDisplay = ScreenPhoneDisplayState(active: false, supported: false)
    public internal(set) var privacyScreen = ScreenPrivacyStatus(state: .off, supported: false)
    public internal(set) var isLocked = false
    public internal(set) var unlockState: ScreenUnlockState = .idle
    public internal(set) var audioSupported = false
    public internal(set) var availableCodecs: [ScreenCodecId] = []
    public internal(set) var rtcState: ScreenRtcConnectionState = .closed
    public internal(set) var rtcStats: ScreenHostRtcStatsPayload?
    public internal(set) var isVideoReady = false
    public internal(set) var hasActiveVideoTrack = false
    public internal(set) var awaitingPostUnlockVideoFrame = false
    public internal(set) var videoNaturalSize: CGSize = .zero
    public internal(set) var latestFrameSeq: UInt32 = 0
    public internal(set) var latestJpegData: Data?
    public internal(set) var latestFrameSize: CGSize = .zero
    public internal(set) var lastReceivedClipboard: String?
    public internal(set) var clipboardNoticeVisible = false
    public internal(set) var pulseSeq: UInt32 = 0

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

    /// Whether the hardware WebRTC video layer should be presented over the binary JPEG layer.
    /// Explicitly hides frozen WebRTC video during lock-screen, post-unlock frame wait, stalls,
    /// and JPEG fallback without resetting `isVideoReady`, so same-resolution unlocks recover
    /// as soon as the first fresh post-unlock frame renders.
    public var showsLiveVideo: Bool {
        isVideoReady
            && hasActiveVideoTrack
            && !isLocked
            && !awaitingPostUnlockVideoFrame
            && rtcState != .fallbackJpeg
            && rtcState != .stalled
            && rtcState != .failed
            && rtcState != .closed
    }

    public var contentAspectSize: CGSize {
        if showsLiveVideo, videoNaturalSize.width > 0, videoNaturalSize.height > 0 {
            return videoNaturalSize
        }
        if latestFrameSize.width > 0, latestFrameSize.height > 0 {
            return latestFrameSize
        }
        if isVideoReady, videoNaturalSize.width > 0, videoNaturalSize.height > 0 {
            return videoNaturalSize
        }
        if let status = hostStatus, status.width > 0, status.height > 0 {
            return CGSize(width: status.width, height: status.height)
        }
        return CGSize(width: 16, height: 10)
    }

    public var hasPicture: Bool {
        showsLiveVideo || latestJpegData != nil
    }

    public var hudSummaryText: String {
        ScreenHudFormatter.summaryLine(
            stats: rtcStats,
            fallbackCodec: showsLiveVideo ? (rtcStats?.codec ?? .h264High) : .jpeg
        )
    }

    public init(
        transport: any ScreenTransport = ScreenWebSocketClient(),
        defaults: UserDefaults = .standard,
        backgroundDisconnectSeconds: Double = ScreenBackgroundPolicy.autoDisconnectSeconds,
        unlockTimeoutSeconds: Double = ScreenLiveModel.defaultUnlockTimeoutSeconds,
        fitDebounceEnabled: Bool = true,
        rtcRetryDelaysSeconds: [Double] = ScreenLiveModel.defaultRTCRetryDelaysSeconds
    ) {
        self.transport = transport
        self.defaults = defaults
        self.backgroundDisconnectSeconds = max(0.05, backgroundDisconnectSeconds)
        self.unlockTimeoutSeconds = max(0.05, unlockTimeoutSeconds)
        self.fitDebounceEnabled = fitDebounceEnabled
        self.rtcRetryDelaysSeconds = rtcRetryDelaysSeconds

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
        unlockTimeoutTask?.cancel()
        clipboardNoticeTask?.cancel()
        rtcRetryTask?.cancel()
        pendingSendTask?.cancel()
        motionFlushTask?.cancel()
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
        isInBackground = false
        didAutoDisconnectInBackground = false
        disconnectTransport(reason: "viewer_closed")
        clearHostSessionState()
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
            cancelRTCRetry(resetAttempts: false)
            #if os(iOS)
            beginBackgroundDisconnectTask()
            #endif
            sendMessage(.rtcQuality(
                quality: ScreenBackgroundPolicy.backgroundQualityPreset,
                background: true
            ))
            armBackgroundDisconnectTimer()
        } else {
            backgroundTimerTask?.cancel()
            backgroundTimerTask = nil
            #if os(iOS)
            endBackgroundDisconnectTask()
            ScreenAudioOut.shared.resumeIfPlaying()
            #endif
            let wasBackground = isInBackground
            isInBackground = false
            if didAutoDisconnectInBackground, isSessionActive, let credentials {
                didAutoDisconnectInBackground = false
                connectTransport(with: credentials)
            } else if case .reconnecting = transportStatus {
                let transport = self.transport
                Task {
                    await transport.reconnectNow()
                }
            } else if wasBackground, transportStatus.isConnected {
                sendCurrentQuality(background: false)
                if rtcState == .fallbackJpeg && !isLocked && !hasActiveVideoTrack {
                    cancelRTCRetry(resetAttempts: true)
                    rtcStartedForConnection = true
                    startRTCNegotiation()
                }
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
    /// Keychain, logs, or error strings. Enforces length ceiling, surfaces send failures,
    /// and arms a timeout so the unlock sheet never sticks indefinitely.
    public func unlock(password: String) {
        guard !password.isEmpty, unlockState != .unlocking else { return }
        guard password.count <= Self.maxUnlockPasswordCharacters else {
            unlockState = .failed("Password exceeds the \(Self.maxUnlockPasswordCharacters)-character limit.")
            return
        }
        unlockState = .unlocking
        armUnlockTimeout()
        sendMessage(.unlock(password: password)) { [weak self] error in
            guard let self, self.unlockState == .unlocking else { return }
            self.cancelUnlockTimeout()
            self.unlockState = .failed(error.localizedDescription)
        }
    }

    public func resetUnlockError() {
        if case .failed = unlockState {
            unlockState = .idle
        }
    }

    public func sendClipboardText(_ text: String) {
        let bounded = String(text.prefix(Self.maxClipboardCharacters))
        sendReliableInput(.clipboard(text: bounded))
    }

    /// Writes `text` to the remote clipboard and issues `⌘V` on the exact same ordered transport
    /// path so the host never processes the paste keystroke before the clipboard update arrives.
    public func pasteClipboardTextToHost(_ text: String) {
        guard !text.isEmpty else { return }
        let bounded = String(text.prefix(Self.maxClipboardCharacters))
        let batch: [ScreenViewerMessage] = [
            .clipboard(text: bounded),
            makeKeyMessage("v", extraModifiers: [.cmd]),
        ]
        #if os(iOS)
        if rtcClient?.sendInputBatch(batch) == true {
            return
        }
        #endif
        sendMessagesInOrder(batch)
    }

    #if os(iOS)
    public func pastePhoneClipboardToHost() {
        guard let text = UIPasteboard.general.string, !text.isEmpty else { return }
        pasteClipboardTextToHost(text)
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
        sendReliableInput(makeKeyMessage(key, extraModifiers: extraModifiers))
    }

    private func makeKeyMessage(_ key: String, extraModifiers: [ScreenKeyModifier] = []) -> ScreenViewerMessage {
        var combined = stickyModifiers.activeWireModifiers
        for mod in extraModifiers where !combined.contains(mod) {
            combined.append(mod)
        }
        stickyModifiers.consumeOneShot()
        return .key(key: key, action: .press, modifiers: combined.isEmpty ? nil : combined)
    }

    public func sendText(_ text: String) {
        guard !text.isEmpty else { return }
        if stickyModifiers.hasActive, Self.isSinglePrintableASCII(text) {
            sendKey(text)
            return
        }
        sendReliableInput(.text(text))
    }

    private static func isSinglePrintableASCII(_ text: String) -> Bool {
        guard text.count == 1,
              text.unicodeScalars.count == 1,
              let scalar = text.unicodeScalars.first
        else {
            return false
        }
        return scalar.value >= 0x20 && scalar.value <= 0x7E
    }

    public func resetZoom() {
        viewport = .identity
    }

    public func setVideoTrackActive(_ active: Bool) {
        hasActiveVideoTrack = active
    }

    public func markVideoFrameReady(size: CGSize) {
        guard size.width > 0, size.height > 0 else { return }
        noteVideoFrameRendered(size: size)
    }

    public func noteVideoFrameRendered(size: CGSize? = nil) {
        if let size, size.width > 0, size.height > 0 {
            videoNaturalSize = size
        }
        isVideoReady = true
        if !isLocked {
            awaitingPostUnlockVideoFrame = false
        }
    }
}
