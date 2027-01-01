#if os(iOS)
import AVFoundation
import CoreMedia
import CoreVideo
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
            guard !isClosed else { return }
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

// MARK: - Hardware-Accelerated Sample-Buffer Video Renderer

/// Pure UIKit `AVSampleBufferDisplayLayer` host view (0 WKWebView).
///
/// Replaces WebRTC's stock `RTCMTLVideoView`, whose `MTKView` drawable turns black and stays
/// blank when a remote desktop goes static (0 fps), resizes (`Fit to Phone`), or returns from
/// PiP/background. `AVSampleBufferDisplayLayer` retains the latest `CMSampleBuffer` across
/// static frames and layout changes, and re-enqueues it on window attach / foreground resume.
@MainActor
final class ScreenSampleBufferVideoHost: UIView {
    override class var layerClass: AnyClass { AVSampleBufferDisplayLayer.self }

    var displayLayer: AVSampleBufferDisplayLayer {
        // Guaranteed by `layerClass`.
        layer as! AVSampleBufferDisplayLayer
    }

    let renderer: ScreenSampleBufferRenderer
    private var attachedTrack: RTCVideoTrack?
    private nonisolated(unsafe) var foregroundObserver: NSObjectProtocol?

    var onVideoFrameRendered: (@MainActor (CGSize?) -> Void)? {
        didSet {
            renderer.setOnFrameRendered(onVideoFrameRendered)
        }
    }

    override init(frame: CGRect) {
        renderer = ScreenSampleBufferRenderer()
        super.init(frame: frame)
        let targetLayer = displayLayer
        targetLayer.videoGravity = .resizeAspect
        targetLayer.backgroundColor = UIColor.clear.cgColor
        backgroundColor = .clear
        isUserInteractionEnabled = false
        renderer.attachDisplayLayer(targetLayer)

        foregroundObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.willEnterForegroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.renderer.revive(force: true)
            }
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    deinit {
        if let foregroundObserver {
            NotificationCenter.default.removeObserver(foregroundObserver)
        }
    }

    func setWantsFrameNotification(_ wants: Bool) {
        renderer.setWantsFrameNotification(wants)
    }

    func attach(_ track: RTCVideoTrack?) {
        guard attachedTrack !== track else { return }
        if let old = attachedTrack {
            old.remove(renderer)
        }
        renderer.clearAndFlush()
        attachedTrack = track
        if let track {
            track.add(renderer)
        }
    }

    func detach() {
        attachedTrack?.remove(renderer)
        attachedTrack = nil
        renderer.clearAndFlush()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil {
            renderer.revive(force: true)
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        renderer.revive(force: false)
    }
}

/// WebRTC `RTCVideoRenderer` delivering decoded frames as immediate `CMSampleBuffer`s to an
/// `AVSampleBufferDisplayLayer`, with zero-copy `RTCCVPixelBuffer` fast path, I420 -> NV12
/// IOSurface fallback, cached last-frame recovery, and edge-triggered frame notifications.
final class ScreenSampleBufferRenderer: NSObject, RTCVideoRenderer, @unchecked Sendable {
    private static let logger = Logger(subsystem: "si.velab.Vela", category: "ScreenSampleBufferRenderer")

    private let lock = NSLock()
    private weak var displayLayer: AVSampleBufferDisplayLayer?
    private var lastSample: CMSampleBuffer?
    private var lastSize: CGSize = .zero
    private var wantsFrameNotification = false
    private var failureCount = 0
    private var onFrameRendered: (@MainActor (CGSize?) -> Void)?

    var hasCachedSample: Bool {
        lock.withLock { lastSample != nil }
    }

    func attachDisplayLayer(_ layer: AVSampleBufferDisplayLayer) {
        lock.withLock {
            displayLayer = layer
        }
    }

    func setOnFrameRendered(_ callback: (@MainActor (CGSize?) -> Void)?) {
        lock.withLock {
            onFrameRendered = callback
        }
    }

    func setWantsFrameNotification(_ wants: Bool) {
        lock.withLock {
            wantsFrameNotification = wants
        }
    }

    func clearAndFlush() {
        let layer = lock.withLock { () -> AVSampleBufferDisplayLayer? in
            lastSample = nil
            lastSize = .zero
            return displayLayer
        }
        layer?.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
    }

    func revive(force: Bool = false) {
        let (sample, layer) = lock.withLock { (lastSample, displayLayer) }
        guard let layer else { return }
        let sampleRenderer = layer.sampleBufferRenderer
        let needsFlush = sampleRenderer.status == .failed || sampleRenderer.requiresFlushToResumeDecoding
        guard force || needsFlush else { return }
        if needsFlush {
            sampleRenderer.flush()
        }
        if let sample {
            sampleRenderer.enqueue(sample)
        }
    }

    func setSize(_ size: CGSize) {}

    func renderFrame(_ frame: RTCVideoFrame?) {
        guard let frame,
              let pixels = Self.makePixelBuffer(from: frame),
              let sample = Self.makeSampleBuffer(from: pixels)
        else { return }

        let size = CGSize(width: CVPixelBufferGetWidth(pixels), height: CVPixelBufferGetHeight(pixels))
        let (layer, shouldNotify, callback) = lock.withLock {
            () -> (AVSampleBufferDisplayLayer?, Bool, (@MainActor (CGSize?) -> Void)?) in
            let sizeChanged = size != lastSize
            lastSize = size
            lastSample = sample
            let notify = sizeChanged || wantsFrameNotification
            if wantsFrameNotification {
                wantsFrameNotification = false
            }
            return (displayLayer, notify, onFrameRendered)
        }

        if let layer {
            enqueue(sample, on: layer)
        }

        if shouldNotify, let callback, size.width > 0, size.height > 0 {
            Task { @MainActor in
                callback(size)
            }
        }
    }

    private func enqueue(_ sample: CMSampleBuffer, on layer: AVSampleBufferDisplayLayer) {
        let sampleRenderer = layer.sampleBufferRenderer
        if sampleRenderer.status == .failed || sampleRenderer.requiresFlushToResumeDecoding {
            let count = lock.withLock { () -> Int in
                failureCount += 1
                return failureCount
            }
            if count <= 3 || count % 100 == 0 {
                let err = sampleRenderer.error?.localizedDescription ?? "none"
                Self.logger.info("Display layer required flush (count=\(count), error=\(err, privacy: .public))")
            }
            sampleRenderer.flush()
        }
        sampleRenderer.enqueue(sample)
    }

    /// Zero-copy fast path for uncropped IOSurface-backed `RTCCVPixelBuffer`, falling back to
    /// an IOSurface-backed NV12 copy of I420 planes when cropped or software-decoded.
    static func makePixelBuffer(from frame: RTCVideoFrame) -> CVPixelBuffer? {
        if let cv = frame.buffer as? RTCCVPixelBuffer {
            let pb = cv.pixelBuffer
            let width = CVPixelBufferGetWidth(pb)
            let height = CVPixelBufferGetHeight(pb)
            if cv.cropX == 0,
               cv.cropY == 0,
               Int(cv.cropWidth) == width,
               Int(cv.cropHeight) == height,
               CVPixelBufferGetIOSurface(pb) != nil
            {
                return pb
            }
        }
        return makeNV12PixelBuffer(from: frame.buffer.toI420())
    }

    static func makeNV12PixelBuffer(from i420: RTCI420BufferProtocol) -> CVPixelBuffer? {
        let width = Int(i420.width)
        let height = Int(i420.height)
        guard width > 0, height > 0 else { return nil }

        var pixelBuffer: CVPixelBuffer?
        let attrs = [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary
        let status = CVPixelBufferCreate(
            nil,
            width,
            height,
            kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            attrs,
            &pixelBuffer
        )
        guard status == kCVReturnSuccess, let out = pixelBuffer else { return nil }

        CVPixelBufferLockBaseAddress(out, [])
        defer { CVPixelBufferUnlockBaseAddress(out, []) }

        guard let yDst = CVPixelBufferGetBaseAddressOfPlane(out, 0)?.assumingMemoryBound(to: UInt8.self),
              let uvDst = CVPixelBufferGetBaseAddressOfPlane(out, 1)?.assumingMemoryBound(to: UInt8.self)
        else { return nil }

        let yDstStride = CVPixelBufferGetBytesPerRowOfPlane(out, 0)
        let uvDstStride = CVPixelBufferGetBytesPerRowOfPlane(out, 1)
        let ySrcStride = Int(i420.strideY)
        for row in 0..<height {
            memcpy(yDst + row * yDstStride, i420.dataY + row * ySrcStride, width)
        }

        let chromaW = (width + 1) / 2
        let chromaH = (height + 1) / 2
        let uSrcStride = Int(i420.strideU)
        let vSrcStride = Int(i420.strideV)
        for row in 0..<chromaH {
            let uRow = i420.dataU + row * uSrcStride
            let vRow = i420.dataV + row * vSrcStride
            let dstRow = uvDst + row * uvDstStride
            for col in 0..<chromaW {
                dstRow[col * 2] = uRow[col]
                dstRow[col * 2 + 1] = vRow[col]
            }
        }
        return out
    }

    static func makeSampleBuffer(from pixelBuffer: CVPixelBuffer) -> CMSampleBuffer? {
        var format: CMVideoFormatDescription?
        guard CMVideoFormatDescriptionCreateForImageBuffer(
            allocator: nil,
            imageBuffer: pixelBuffer,
            formatDescriptionOut: &format
        ) == noErr, let format else { return nil }

        var timing = CMSampleTimingInfo(
            duration: .invalid,
            presentationTimeStamp: .zero,
            decodeTimeStamp: .invalid
        )
        var sample: CMSampleBuffer?
        guard CMSampleBufferCreateReadyWithImageBuffer(
            allocator: nil,
            imageBuffer: pixelBuffer,
            formatDescription: format,
            sampleTiming: &timing,
            sampleBufferOut: &sample
        ) == noErr, let sample else { return nil }

        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true),
           CFArrayGetCount(attachments) > 0
        {
            let dict = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
            CFDictionarySetValue(
                dict,
                Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
                Unmanaged.passUnretained(kCFBooleanTrue).toOpaque()
            )
        }
        return sample
    }
}

/// Pure UIKit `AVSampleBufferDisplayLayer` WebRTC video view (0 WKWebView).
struct ScreenMetalVideoView: UIViewRepresentable {
    let track: RTCVideoTrack?
    let wantsFrameNotification: Bool
    let onVideoFrameRendered: @MainActor (CGSize?) -> Void

    func makeUIView(context: Context) -> ScreenSampleBufferVideoHost {
        let host = ScreenSampleBufferVideoHost(frame: .zero)
        host.onVideoFrameRendered = onVideoFrameRendered
        host.setWantsFrameNotification(wantsFrameNotification)
        host.attach(track)
        return host
    }

    func updateUIView(_ uiView: ScreenSampleBufferVideoHost, context: Context) {
        uiView.onVideoFrameRendered = onVideoFrameRendered
        uiView.setWantsFrameNotification(wantsFrameNotification)
        uiView.attach(track)
    }

    static func dismantleUIView(_ uiView: ScreenSampleBufferVideoHost, coordinator: ()) {
        uiView.detach()
    }
}
#endif
