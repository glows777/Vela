import CoreGraphics
import Foundation
import VelaProtocol

#if os(iOS)
import UIKit
import WebRTC
#endif

// MARK: - Transport, WebRTC & Ordered Send Pipeline

extension ScreenLiveModel {
    func connectTransport(with credentials: BridgeCredentials) {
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

    func disconnectTransport(reason: String) {
        backgroundTimerTask?.cancel()
        backgroundTimerTask = nil
        fitDebounceTask?.cancel()
        fitDebounceTask = nil
        pendingSendTask?.cancel()
        pendingSendTask = nil
        closeRTC()
        let shouldNotifyStop = transportStatus.isConnected
        let transport = self.transport
        Task {
            if shouldNotifyStop {
                try? await transport.send(.rtcStop(reason: reason))
            }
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
            self.disconnectTransport(reason: "background_timeout")
        }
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
                lastError = message
                failPendingUnlockIfNeeded(message)
            } else if case .reconnecting(_, _, let reason) = status {
                closeRTC()
                rtcStartedForConnection = false
                phoneFitPlanner.resetForReconnect()
                failPendingUnlockIfNeeded(reason ?? "Connection interrupted while unlocking.")
            } else if case .disconnected = status {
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

    func startRTCNegotiation() {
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

    func handleRTCOffer(sdp: String, motionChannelId: UInt16?) {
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
    func handleRTCEvent(_ event: ScreenRTCClient.Event) {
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

    func closeRTC() {
        #if os(iOS)
        rtcClient?.close()
        rtcClient = nil
        videoTrack = nil
        #endif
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
        if unlockState == .unlocking {
            unlockState = .failed(reason)
        }
    }

    func sendMotionInput(_ message: ScreenViewerMessage) {
        #if os(iOS)
        if rtcClient?.sendMotion(message) == true { return }
        #endif
        sendMessage(message, surfaceErrors: false)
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
        let previous = pendingSendTask
        pendingSendTask = Task { @MainActor [weak self] in
            if let previous {
                await previous.value
            }
            for message in messages {
                guard !Task.isCancelled else { return }
                do {
                    try await transport.send(message)
                } catch {
                    if surfaceErrors {
                        self?.lastError = error.localizedDescription
                    }
                    onFailure?(error)
                    return
                }
            }
        }
    }
}
