#if os(iOS)
import Foundation
import os
import SwiftUI
import UIKit
import VelaProtocol
import WebRTC

/// Native iOS WebRTC peer connection client for hardware-decoded H.264/HEVC video,
/// playout-only Opus audio (`ScreenAudioOut`), negotiated unordered `motion` DataChannel (id 100),
/// and ordered `input` DataChannel.
@MainActor
final class ScreenRTCClient: NSObject {
    enum Event {
        case answer(String)
        case ice(candidate: String, sdpMid: String?, sdpMLineIndex: UInt16?)
        case connectionState(ScreenRtcConnectionState)
        case videoTrack(RTCVideoTrack)
        case audioTrack(RTCAudioTrack)
        case inputChannelOpen(Bool)
    }

    private static let logger = Logger(subsystem: "si.velab.Vela", category: "ScreenRTCClient")
    private static let maxBufferedBytes: UInt64 = 65_536

    private static let factory: RTCPeerConnectionFactory = {
        RTCInitializeSSL()
        return RTCPeerConnectionFactory(
            encoderFactory: RTCDefaultVideoEncoderFactory(),
            decoderFactory: RTCDefaultVideoDecoderFactory(),
            audioDevice: ScreenAudioOut.shared
        )
    }()

    private let onEvent: @MainActor (Event) -> Void
    private let encoder = JSONEncoder()

    private var pc: RTCPeerConnection?
    private var inputChannel: RTCDataChannel?
    private var motionChannel: RTCDataChannel?
    private var remoteDescriptionSet = false
    private var pendingIce: [RTCIceCandidate] = []
    private var isClosed = false
    private var audioMuted = false

    private(set) var videoTrack: RTCVideoTrack?
    private(set) var audioTrack: RTCAudioTrack?
    private(set) var isInputChannelOpen = false

    init(onEvent: @escaping @MainActor (Event) -> Void) {
        self.onEvent = onEvent
        super.init()
    }

    func acceptOffer(sdp: String, motionChannelId: UInt16?) {
        guard !isClosed, pc == nil else { return }

        let config = RTCConfiguration()
        config.sdpSemantics = .unifiedPlan
        config.bundlePolicy = .maxBundle
        config.continualGatheringPolicy = .gatherContinually
        config.iceTransportPolicy = .all
        // Tailscale host-to-host candidates travel directly over WireGuard/sz-relay; no public STUN/TURN.
        config.iceServers = []

        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        guard let connection = Self.factory.peerConnection(with: config, constraints: constraints, delegate: self) else {
            onEvent(.connectionState(.failed))
            return
        }
        self.pc = connection

        let motionCfg = RTCDataChannelConfiguration()
        motionCfg.isOrdered = false
        motionCfg.maxRetransmits = 0
        motionCfg.isNegotiated = true
        motionCfg.channelId = Int32(motionChannelId ?? ScreenFrameCodec.motionChannelId)
        motionChannel = connection.dataChannel(forLabel: "motion", configuration: motionCfg)

        Task { [weak self] in
            await self?.negotiate(connection, offerSDP: sdp, constraints: constraints)
        }
    }

    private func negotiate(
        _ connection: RTCPeerConnection,
        offerSDP: String,
        constraints: RTCMediaConstraints
    ) async {
        do {
            let offer = RTCSessionDescription(type: .offer, sdp: offerSDP)
            try await connection.setRemoteDescription(offer)
            guard !isClosed else { return }
            remoteDescriptionSet = true
            for candidate in pendingIce {
                connection.add(candidate) { _ in }
            }
            pendingIce.removeAll()

            let answer = try await connection.answer(for: constraints)
            guard !isClosed else { return }
            try await connection.setLocalDescription(answer)
            guard !isClosed else { return }
            onEvent(.answer(answer.sdp))
        } catch {
            Self.logger.warning("WebRTC negotiation failed: \(error.localizedDescription, privacy: .public)")
            onEvent(.connectionState(.failed))
        }
    }

    func addRemoteIce(candidate sdp: String, sdpMid: String?, sdpMLineIndex: UInt16?) {
        guard !isClosed else { return }
        let candidate = RTCIceCandidate(
            sdp: sdp,
            sdpMLineIndex: Int32(sdpMLineIndex ?? 0),
            sdpMid: sdpMid
        )
        guard let pc, remoteDescriptionSet else {
            pendingIce.append(candidate)
            return
        }
        pc.add(candidate) { _ in }
    }

    func setAudioMuted(_ muted: Bool) {
        audioMuted = muted
        audioTrack?.isEnabled = !muted
    }

    @discardableResult
    func sendInput(_ message: ScreenViewerMessage) -> Bool {
        sendInputBatch([message])
    }

    /// Atomically checks SCTP buffer headroom and enqueues all messages on the ordered `input`
    /// DataChannel together so dependent pairs (such as `clipboard` + `⌘V`) never split across transports.
    @discardableResult
    func sendInputBatch(_ messages: [ScreenViewerMessage]) -> Bool {
        guard !isClosed,
              let channel = inputChannel,
              channel.readyState == .open
        else {
            return false
        }
        var payloads: [Data] = []
        payloads.reserveCapacity(messages.count)
        var totalBytes: UInt64 = 0
        for message in messages {
            guard let data = try? encoder.encode(message) else { return false }
            payloads.append(data)
            totalBytes += UInt64(data.count)
        }
        guard channel.bufferedAmount + totalBytes < Self.maxBufferedBytes else {
            return false
        }
        for data in payloads {
            guard channel.sendData(RTCDataBuffer(data: data, isBinary: false)) else {
                return false
            }
        }
        return true
    }

    @discardableResult
    func sendMotion(_ message: ScreenViewerMessage) -> Bool {
        guard !isClosed,
              let channel = motionChannel,
              channel.readyState == .open,
              channel.bufferedAmount < Self.maxBufferedBytes,
              let data = try? encoder.encode(message)
        else {
            return false
        }
        return channel.sendData(RTCDataBuffer(data: data, isBinary: false))
    }

    func close() {
        guard !isClosed else { return }
        isClosed = true
        pendingIce.removeAll()
        motionChannel?.close()
        motionChannel = nil
        inputChannel?.delegate = nil
        inputChannel?.close()
        inputChannel = nil
        isInputChannelOpen = false
        audioTrack?.isEnabled = false
        audioTrack = nil
        videoTrack = nil
        pc?.close()
        pc = nil
    }

    private nonisolated static func mapState(_ state: RTCPeerConnectionState) -> ScreenRtcConnectionState {
        switch state {
        case .new: .starting
        case .connecting: .connecting
        case .connected: .connected
        case .disconnected: .reconnecting
        case .failed: .failed
        case .closed: .closed
        @unknown default: .connecting
        }
    }
}

// MARK: - RTCPeerConnectionDelegate & RTCDataChannelDelegate

extension ScreenRTCClient: RTCPeerConnectionDelegate {
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    nonisolated func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
        let mapped = Self.mapState(newState)
        Task { @MainActor [weak self] in
            guard let self, !self.isClosed else { return }
            self.onEvent(.connectionState(mapped))
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        let sdp = candidate.sdp
        let mid = candidate.sdpMid
        let lineIndex = candidate.sdpMLineIndex >= 0 ? UInt16(min(candidate.sdpMLineIndex, Int32(UInt16.max))) : nil
        Task { @MainActor [weak self] in
            guard let self, !self.isClosed else { return }
            self.onEvent(.ice(candidate: sdp, sdpMid: mid, sdpMLineIndex: lineIndex))
        }
    }

    nonisolated func peerConnection(
        _ peerConnection: RTCPeerConnection,
        didStartReceivingOn transceiver: RTCRtpTransceiver
    ) {
        handleTrack(transceiver.receiver.track)
    }

    nonisolated func peerConnection(
        _ peerConnection: RTCPeerConnection,
        didAdd rtpReceiver: RTCRtpReceiver,
        streams mediaStreams: [RTCMediaStream]
    ) {
        handleTrack(rtpReceiver.track)
    }

    private nonisolated func handleTrack(_ track: RTCMediaStreamTrack?) {
        if let audio = track as? RTCAudioTrack {
            nonisolated(unsafe) let safeAudio = audio
            Task { @MainActor [weak self] in
                guard let self, !self.isClosed, self.audioTrack !== safeAudio else { return }
                safeAudio.isEnabled = !self.audioMuted
                self.audioTrack = safeAudio
                self.onEvent(.audioTrack(safeAudio))
            }
        }
        if let video = track as? RTCVideoTrack {
            nonisolated(unsafe) let safeVideo = video
            Task { @MainActor [weak self] in
                guard let self, !self.isClosed, self.videoTrack !== safeVideo else { return }
                self.videoTrack = safeVideo
                self.onEvent(.videoTrack(safeVideo))
            }
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {
        dataChannel.delegate = self
        nonisolated(unsafe) let safeChannel = dataChannel
        Task { @MainActor [weak self] in
            guard let self, !self.isClosed else { return }
            self.inputChannel = safeChannel
            let open = safeChannel.readyState == .open
            self.isInputChannelOpen = open
            self.onEvent(.inputChannelOpen(open))
        }
    }
}

extension ScreenRTCClient: RTCDataChannelDelegate {
    nonisolated func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        let open = dataChannel.readyState == .open
        Task { @MainActor [weak self] in
            guard let self, !self.isClosed else { return }
            self.isInputChannelOpen = open
            self.onEvent(.inputChannelOpen(open))
        }
    }

    nonisolated func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {}
}

// MARK: - Hardware-Accelerated Metal Video Renderer

/// Pure UIKit Metal WebRTC video renderer (`RTCMTLVideoView`, 0 WKWebView).
struct ScreenMetalVideoView: UIViewRepresentable {
    let track: RTCVideoTrack?
    let onVideoSizeChange: @MainActor (CGSize) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onVideoSizeChange: onVideoSizeChange)
    }

    func makeUIView(context: Context) -> RTCMTLVideoView {
        let view = RTCMTLVideoView(frame: .zero)
        view.videoContentMode = .scaleAspectFit
        view.backgroundColor = .clear
        view.isUserInteractionEnabled = false
        view.delegate = context.coordinator
        return view
    }

    func updateUIView(_ uiView: RTCMTLVideoView, context: Context) {
        context.coordinator.onVideoSizeChange = onVideoSizeChange
        context.coordinator.attach(track: track, to: uiView)
    }

    static func dismantleUIView(_ uiView: RTCMTLVideoView, coordinator: Coordinator) {
        coordinator.detach(from: uiView)
    }

    @MainActor
    final class Coordinator: NSObject, RTCVideoViewDelegate {
        var onVideoSizeChange: @MainActor (CGSize) -> Void
        private var attachedTrack: RTCVideoTrack?

        init(onVideoSizeChange: @escaping @MainActor (CGSize) -> Void) {
            self.onVideoSizeChange = onVideoSizeChange
        }

        func attach(track: RTCVideoTrack?, to view: RTCMTLVideoView) {
            guard attachedTrack !== track else { return }
            if let old = attachedTrack {
                old.remove(view)
            }
            attachedTrack = track
            if let track {
                track.add(view)
            }
        }

        func detach(from view: RTCMTLVideoView) {
            attachedTrack?.remove(view)
            attachedTrack = nil
            view.delegate = nil
        }

        nonisolated func videoView(_ videoView: RTCVideoRenderer, didChangeVideoSize size: CGSize) {
            Task { @MainActor [weak self] in
                guard let self, size.width > 0, size.height > 0 else { return }
                self.onVideoSizeChange(size)
            }
        }
    }
}
#endif
