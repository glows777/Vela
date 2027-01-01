import CoreGraphics
import Foundation
import VelaProtocol

#if os(iOS)
import UIKit
import WebRTC
#endif

// MARK: - Transport, WebRTC & Ordered Send Pipeline

extension ScreenLiveModel {
    private static let supportedRTCVideoCodecs: [ScreenCodecId] = [
        .h264Conhigh,
        .h264High,
        .h264Main,
        .h264Baseline,
        .jpeg,
    ]
    private static let maxViewSide = 16_384

    func connectTransport(with credentials: BridgeCredentials) {
        sessionGeneration &+= 1
        pendingSendTask?.cancel()
        pendingSendTask = nil
        motionFlushTask?.cancel()
        motionFlushTask = nil
        pendingMotionMessage = nil
        cancelUnlockTimeout()
        cancelRTCRetry(resetAttempts: true)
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

    func disconnectTransport(reason: String, onComplete: (@MainActor () -> Void)? = nil) {
        sessionGeneration &+= 1
        backgroundTimerTask?.cancel()
        backgroundTimerTask = nil
        fitDebounceTask?.cancel()
        fitDebounceTask = nil
        cancelUnlockTimeout()
        cancelRTCRetry(resetAttempts: true)
        pendingSendTask?.cancel()
        pendingSendTask = nil
        motionFlushTask?.cancel()
        motionFlushTask = nil
        pendingMotionMessage = nil
        closeRTC()
        let shouldNotifyStop = transportStatus.isConnected
        let transport = self.transport
        Task { @MainActor in
            if shouldNotifyStop {
                try? await transport.send(.rtcStop(reason: reason))
            }
            await transport.disconnect()
            onComplete?()
        }
        rtcState = .closed
        isVideoReady = false
        awaitingPostUnlockVideoFrame = false
        latestJpegData = nil
        latestFrameSize = .zero
        #if os(iOS)
        fallbackImage = nil
        #endif
        stickyModifiers.clearAll()
        unlockState = .idle
    }

    func clearHostSessionState() {
        hostStatus = nil
        displays = []
        activeDisplayId = nil
        windows = []
        windowsSupported = false
        activeWindow = nil
        phoneDisplay = ScreenPhoneDisplayState(active: false, supported: false)
        privacyScreen = ScreenPrivacyStatus(state: .off, supported: false)
        isLocked = false
        awaitingPostUnlockVideoFrame = false
        audioSupported = false
        availableCodecs = []
        rtcStats = nil
        lastError = nil
        lastReceivedClipboard = nil
        clipboardNoticeVisible = false
        pulseSeq = 0
        viewport = .identity
        #if os(iOS)
        endBackgroundDisconnectTask()
        #endif
    }

    #if os(iOS)
    func beginBackgroundDisconnectTask() {
        endBackgroundDisconnectTask()
        backgroundTaskID = UIApplication.shared.beginBackgroundTask(
            withName: "VelaRemoteScreenBackgroundDisconnect"
        ) { [weak self] in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if self.isInBackground {
                    self.didAutoDisconnectInBackground = true
                    self.disconnectTransport(reason: "background_expired") { [weak self] in
                        self?.endBackgroundDisconnectTask()
                    }
                } else {
                    self.endBackgroundDisconnectTask()
                }
            }
        }
    }

    func endBackgroundDisconnectTask() {
        guard backgroundTaskID != .invalid else { return }
        let id = backgroundTaskID
        backgroundTaskID = .invalid
        UIApplication.shared.endBackgroundTask(id)
    }
    #endif

    func armBackgroundDisconnectTimer() {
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
            self.disconnectTransport(reason: "background_timeout") { [weak self] in
                #if os(iOS)
                self?.endBackgroundDisconnectTask()
                #else
                _ = self
                #endif
            }
        }
    }

    func armUnlockTimeout() {
        cancelUnlockTimeout()
        let timeout = unlockTimeoutSeconds
        let gen = sessionGeneration
        unlockTimeoutTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: .seconds(timeout))
            } catch {
                return
            }
            guard let self, self.sessionGeneration == gen, self.unlockState == .unlocking else { return }
            self.unlockState = .failed("Unlock request timed out.")
        }
    }

    func cancelUnlockTimeout() {
        unlockTimeoutTask?.cancel()
        unlockTimeoutTask = nil
    }

    func startTransportEventLoop() {
        let transport = self.transport
        eventTask = Task { @MainActor [weak self] in
            let stream = await transport.events()
            for await event in stream {
                guard !Task.isCancelled, let self else { return }
                self.handleTransportEvent(event)
            }
        }
    }

    func handleTransportEvent(_ event: ScreenTransportEvent) {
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
                cancelRTCRetry(resetAttempts: true)
                lastError = message
                failPendingUnlockIfNeeded(message)
            } else if case .reconnecting(_, _, let reason) = status {
                cancelRTCRetry(resetAttempts: true)
                closeRTC()
                rtcStartedForConnection = false
                phoneFitPlanner.resetForReconnect()
                failPendingUnlockIfNeeded(reason ?? "Connection interrupted while unlocking.")
            } else if case .disconnected = status {
                cancelRTCRetry(resetAttempts: true)
                failPendingUnlockIfNeeded("Disconnected before unlock completed.")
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
            sendMessage(.frameAck(seq: frame.seq), surfaceErrors: false)

        case .hostMessage(let msg):
            applyHostMessage(msg)

        case .pulseStalled:
            cancelRTCRetry(resetAttempts: true)
            rtcState = .stalled
            closeRTC()
            rtcStartedForConnection = false

        case .wireError(let detail):
            lastError = detail
        }
    }

    func applyHostMessage(_ msg: ScreenHostMessage) {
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
            } else {
                lastError = nil
            }
            let wasLocked = isLocked
            isLocked = payload.locked
            if payload.locked {
                if rtcRetryTask != nil {
                    rtcRetryAttempts = max(0, rtcRetryAttempts - 1)
                    cancelRTCRetry(resetAttempts: false)
                    rtcRecoveryPendingAfterUnlock = true
                }
                awaitingPostUnlockVideoFrame = true
                if !wasLocked {
                    isUnlockPromptPresented = true
                    cancelUnlockTimeout()
                    unlockState = .idle
                }
            } else {
                isUnlockPromptPresented = false
                cancelUnlockTimeout()
                unlockState = .idle
                if wasLocked {
                    resumeDeferredRTCRecoveryAfterUnlock()
                }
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
            if state == .connected {
                cancelRTCRetry(resetAttempts: true)
            } else if state == .fallbackJpeg || state == .failed || state == .closed {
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
            cancelUnlockTimeout()
            switch status {
            case .unlocked, .notLocked:
                let wasLocked = isLocked
                isLocked = false
                unlockState = .idle
                isUnlockPromptPresented = false
                if wasLocked {
                    resumeDeferredRTCRecoveryAfterUnlock()
                }
            case .stillLocked:
                unlockState = .failed(message ?? "Incorrect password.")
            case .error:
                unlockState = .failed(message ?? "Unlock failed.")
            }
        }
    }

    func startRTCNegotiation() {
        let view: ScreenViewSize?
        if lastStageSize.width > 0, lastStageSize.height > 0 {
            let rawW = Int((lastStageSize.width * lastScreenScale).rounded())
            let rawH = Int((lastStageSize.height * lastScreenScale).rounded())
            view = ScreenViewSize(
                w: min(max(rawW, 1), Self.maxViewSide),
                h: min(max(rawH, 1), Self.maxViewSide)
            )
        } else {
            view = nil
        }
        sendMessage(.rtcStart(
            audio: true,
            view: view,
            quality: qualityTier.preset(hold: qualityHold),
            codecs: Self.supportedRTCVideoCodecs,
            hevc444: false
        ))
    }

    func handleRTCOffer(sdp: String, motionChannelId: UInt16?) {
        rtcRecoveryPendingAfterUnlock = false
        cancelRTCRetry(resetAttempts: false)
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

    func handleRTCConnectionStateChange(_ state: ScreenRtcConnectionState) {
        switch state {
        case .connected:
            rtcState = .connected
            cancelRTCRetry(resetAttempts: true)
        case .failed:
            closeRTC()
            rtcState = .fallbackJpeg
            if transportStatus.isConnected {
                sendMessage(.rtcStop(reason: "rtc_failed"), surfaceErrors: false)
                if isLocked {
                    if !didAutoDisconnectInBackground,
                       rtcRetryAttempts < rtcRetryDelaysSeconds.count
                    {
                        rtcRecoveryPendingAfterUnlock = true
                    }
                } else {
                    scheduleRTCRetryIfEligible()
                }
            }
        case .closed:
            isVideoReady = false
            rtcState = .fallbackJpeg
        default:
            rtcState = state
        }
    }

    func scheduleRTCRetryIfEligible() {
        guard rtcRetryTask == nil,
              transportStatus.isConnected,
              !isLocked,
              !didAutoDisconnectInBackground,
              !isInBackground,
              rtcRetryAttempts < rtcRetryDelaysSeconds.count
        else {
            return
        }
        let delay = max(0.01, rtcRetryDelaysSeconds[rtcRetryAttempts])
        rtcRetryAttempts += 1
        let gen = sessionGeneration
        rtcRetryTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: .seconds(delay))
            } catch {
                return
            }
            guard !Task.isCancelled, let self, self.sessionGeneration == gen else { return }
            self.rtcRetryTask = nil
            guard self.transportStatus.isConnected,
                  !self.isLocked,
                  !self.didAutoDisconnectInBackground,
                  !self.isInBackground
            else {
                return
            }
            self.rtcStartedForConnection = true
            self.startRTCNegotiation()
        }
    }

    func resumeDeferredRTCRecoveryAfterUnlock() {
        guard rtcRecoveryPendingAfterUnlock else { return }
        rtcRecoveryPendingAfterUnlock = false
        scheduleRTCRetryIfEligible()
    }

    func cancelRTCRetry(resetAttempts: Bool) {
        rtcRetryTask?.cancel()
        rtcRetryTask = nil
        if resetAttempts {
            rtcRetryAttempts = 0
            rtcRecoveryPendingAfterUnlock = false
        }
    }

    #if os(iOS)
    func handleRTCEvent(_ event: ScreenRTCClient.Event) {
        switch event {
        case .answer(let sdp):
            sendMessage(.rtcAnswer(sdp: sdp))
        case .ice(let candidate, let sdpMid, let sdpMLineIndex):
            sendMessage(.rtcIce(candidate: candidate, sdpMid: sdpMid, sdpMLineIndex: sdpMLineIndex))
        case .connectionState(let state):
            handleRTCConnectionStateChange(state)
        case .videoTrack(let track):
            videoTrack = track
            hasActiveVideoTrack = true
        case .audioTrack(let track):
            track.isEnabled = !isAudioMuted
        case .inputChannelOpen:
            break
        }
    }
    #endif

    func closeRTC() {
        #if os(iOS)
        rtcClient?.close()
        rtcClient = nil
        videoTrack = nil
        #endif
        hasActiveVideoTrack = false
        isVideoReady = false
    }

    func sendCurrentQuality(background: Bool? = nil) {
        guard transportStatus.isConnected else { return }
        sendMessage(.rtcQuality(
            quality: qualityTier.preset(hold: qualityHold),
            background: background
        ))
    }

    func schedulePhoneFitEvaluation(immediate: Bool) {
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

    func applyPhoneFitDecision() {
        guard transportStatus.isConnected else { return }
        guard let decision = phoneFitPlanner.evaluate(
            enabled: fitToPhoneEnabled,
            supported: phoneDisplay.supported,
            stageSize: lastStageSize,
            screenScale: lastScreenScale,
            keyboardVisible: lastKeyboardVisible,
            hostActive: phoneDisplay.active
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

    func showClipboardNotice() {
        clipboardNoticeVisible = true
        clipboardNoticeTask?.cancel()
        clipboardNoticeTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            self?.clipboardNoticeVisible = false
        }
    }

    func failPendingUnlockIfNeeded(_ reason: String) {
        cancelUnlockTimeout()
        if unlockState == .unlocking {
            unlockState = .failed(reason)
        }
    }

    func sendMotionInput(_ message: ScreenViewerMessage) {
        #if os(iOS)
        if rtcClient?.sendMotion(message) == true { return }
        #endif
        // Coalesce high-frequency pointer moves to latest-only over WS fallback so 60-120Hz drags
        // never build multi-second send backlogs.
        pendingMotionMessage = message
        guard motionFlushTask == nil else { return }
        let transport = self.transport
        let gen = sessionGeneration
        motionFlushTask = Task { @MainActor [weak self] in
            defer {
                if let self, self.sessionGeneration == gen {
                    self.motionFlushTask = nil
                }
            }
            while let self, !Task.isCancelled, self.sessionGeneration == gen,
                  let next = self.pendingMotionMessage
            {
                self.pendingMotionMessage = nil
                try? await transport.send(next)
            }
        }
    }

    func sendReliableInput(_ message: ScreenViewerMessage) {
        #if os(iOS)
        if rtcClient?.sendInput(message) == true { return }
        #endif
        sendMessage(message)
    }

    func sendMessage(
        _ message: ScreenViewerMessage,
        surfaceErrors: Bool = true,
        onFailure: (@MainActor (Error) -> Void)? = nil
    ) {
        sendMessagesInOrder([message], surfaceErrors: surfaceErrors, onFailure: onFailure)
    }

    func sendMessagesInOrder(
        _ messages: [ScreenViewerMessage],
        surfaceErrors: Bool = true,
        onFailure: (@MainActor (Error) -> Void)? = nil
    ) {
        let transport = self.transport
        let gen = sessionGeneration
        let previous = pendingSendTask
        pendingSendTask = Task { @MainActor [weak self] in
            if let previous {
                await previous.value
            }
            for message in messages {
                guard let self, !Task.isCancelled, self.sessionGeneration == gen else { return }
                do {
                    try await transport.send(message)
                } catch {
                    guard self.sessionGeneration == gen else { return }
                    if surfaceErrors {
                        self.lastError = error.localizedDescription
                    }
                    onFailure?(error)
                    return
                }
            }
        }
    }
}
