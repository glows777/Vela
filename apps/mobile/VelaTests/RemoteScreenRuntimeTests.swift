import AVFoundation
import CoreMedia
import CoreVideo
import SwiftUI
import VelaProtocol
@testable import VelaUI
import WebRTC
import XCTest

@MainActor
final class RemoteScreenRuntimeTests: XCTestCase {
    func testScreenAudioOutStrictlyRefusesRecordingAndTargets48kStereoPlayout() {
        let audio = ScreenAudioOut.shared
        XCTAssertFalse(audio.initializeRecording())
        XCTAssertFalse(audio.startRecording())
        XCTAssertFalse(audio.isRecordingInitialized)
        XCTAssertFalse(audio.isRecording)
        XCTAssertTrue(audio.stopRecording())
        XCTAssertEqual(audio.deviceOutputSampleRate, 48_000.0)
        XCTAssertEqual(audio.outputNumberOfChannels, 2)
    }

    func testScreenAudioOutRollsBackPlayingOnStartFailureAndStopIsIdempotent() {
        let audio = ScreenAudioOut.shared
        XCTAssertTrue(audio.terminateDevice())
        XCTAssertFalse(audio.isInitialized)
        XCTAssertFalse(audio.isPlaying)

        // Without an initialized WebRTC delegate, startPlayout must fail cleanly and roll back `isPlaying`.
        XCTAssertFalse(audio.startPlayout())
        XCTAssertFalse(audio.isPlaying)

        // Repeated stopPlayout and resumeIfPlaying while stopped are safe no-ops.
        XCTAssertTrue(audio.stopPlayout())
        XCTAssertTrue(audio.stopPlayout())
        audio.resumeIfPlaying(forceRestart: true)
        XCTAssertFalse(audio.isPlaying)
    }

    func testScreenRTCClientLifecycleAndCleanTeardown() {
        var events: [String] = []
        let client = ScreenRTCClient { event in
            switch event {
            case .connectionState(let state):
                events.append("state:\(state.rawValue)")
            default:
                break
            }
        }
        XCTAssertFalse(client.isInputChannelOpen)
        XCTAssertNil(client.videoTrack)
        XCTAssertNil(client.audioTrack)

        // Input/motion sends fail cleanly when no DataChannel is open (triggers WS fallback).
        XCTAssertFalse(client.sendMotion(.pointer(action: .move, x: 0.5, y: 0.5, seq: 1, channel: .motion)))
        XCTAssertFalse(client.sendInput(.key(key: "Escape", action: .press)))

        client.setAudioMuted(true)
        client.close()
        // Repeated close is idempotent and leak-free.
        client.close()
        XCTAssertNil(client.videoTrack)
        XCTAssertNil(client.audioTrack)
    }

    func testScreenLiveViewAndFloatingPiPHostInUIKitWithoutCrash() {
        let model = ScreenLiveModel()
        let liveHost = UIHostingController(rootView: ScreenLiveView(model: model))
        liveHost.view.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        liveHost.view.layoutIfNeeded()
        XCTAssertEqual(liveHost.view.bounds.size, CGSize(width: 393, height: 852))

        let pipHost = UIHostingController(rootView: ScreenFloatingPiPBar(model: model))
        pipHost.view.frame = CGRect(x: 0, y: 0, width: 360, height: 56)
        pipHost.view.layoutIfNeeded()
        XCTAssertEqual(pipHost.view.bounds.width, 360)
    }

    func testSampleBufferDisplayLayerRendererConvertsI420ToNV12EnqueuesAndFlushesCleanly() throws {
        let host = ScreenSampleBufferVideoHost(frame: CGRect(x: 0, y: 0, width: 320, height: 180))
        XCTAssertTrue(host.layer is AVSampleBufferDisplayLayer)
        XCTAssertEqual(host.displayLayer.videoGravity, .resizeAspect)
        XCTAssertFalse(host.isUserInteractionEnabled)

        // Build a synthetic NV12 CVPixelBuffer -> RTCCVPixelBuffer -> I420 -> NV12 -> CMSampleBuffer.
        var srcBuffer: CVPixelBuffer?
        let attrs = [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary
        let status = CVPixelBufferCreate(
            nil,
            64,
            36,
            kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            attrs,
            &srcBuffer
        )
        XCTAssertEqual(status, kCVReturnSuccess)
        let sourcePixels = try XCTUnwrap(srcBuffer)

        let rtcPixelBuffer = RTCCVPixelBuffer(pixelBuffer: sourcePixels)
        let i420 = rtcPixelBuffer.toI420()
        let convertedNV12 = try XCTUnwrap(ScreenSampleBufferRenderer.makeNV12PixelBuffer(from: i420))
        XCTAssertEqual(CVPixelBufferGetWidth(convertedNV12), 64)
        XCTAssertEqual(CVPixelBufferGetHeight(convertedNV12), 36)
        XCTAssertEqual(
            CVPixelBufferGetPixelFormatType(convertedNV12),
            kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        )
        XCTAssertNotNil(CVPixelBufferGetIOSurface(convertedNV12))

        let sample = try XCTUnwrap(ScreenSampleBufferRenderer.makeSampleBuffer(from: convertedNV12))
        let attachments = try XCTUnwrap(CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false))
        XCTAssertGreaterThan(CFArrayGetCount(attachments), 0)
        let dict = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFDictionary.self)
        let displayImmediately = CFDictionaryGetValue(
            dict,
            Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque()
        )
        XCTAssertNotNil(displayImmediately)
        XCTAssertTrue(unsafeBitCast(displayImmediately, to: CFBoolean.self) === kCFBooleanTrue)

        // Deliver frame through renderer: caches sample, notifies on first frame & post-unlock edge,
        // revives safely, and clears cached sample on detach.
        let firstFrameExp = expectation(description: "first frame callback")
        let unlockFrameExp = expectation(description: "same-resolution unlock frame callback")
        var observedSizes: [CGSize] = []
        host.onVideoFrameRendered = { size in
            if let size { observedSizes.append(size) }
            if observedSizes.count == 1 {
                firstFrameExp.fulfill()
            } else if observedSizes.count == 2 {
                unlockFrameExp.fulfill()
            }
        }

        let frame = RTCVideoFrame(buffer: rtcPixelBuffer, rotation: ._0, timeStampNs: 1_000_000)
        host.setWantsFrameNotification(true)
        host.renderer.renderFrame(frame)
        wait(for: [firstFrameExp], timeout: 2.0)
        XCTAssertTrue(host.renderer.hasCachedSample)

        // Same resolution after unlock: setting wantsFrameNotification triggers callback on next frame.
        host.setWantsFrameNotification(true)
        host.renderer.renderFrame(frame)
        wait(for: [unlockFrameExp], timeout: 2.0)
        XCTAssertEqual(observedSizes, [CGSize(width: 64, height: 36), CGSize(width: 64, height: 36)])

        host.renderer.revive(force: true)
        host.layoutSubviews()
        host.detach()
        XCTAssertFalse(host.renderer.hasCachedSample)
    }

    func testScreenTouchStageRemovesDoubleTapDelayAndEmitsImmediateClicks() throws {
        var pointerEvents: [(action: ScreenPointerAction, point: CGPoint?, fresh: Bool?)] = []
        let captureView = ScreenGestureCaptureView(
            stageSize: CGSize(width: 400, height: 800),
            contentSize: CGSize(width: 1920, height: 1080),
            touchMode: .trackpad,
            viewport: .identity,
            onViewportChange: { _ in },
            onTrackpadMove: { _ in },
            onPointer: { action, point, fresh in
                pointerEvents.append((action, point, fresh))
            },
            onScroll: { _, _, _ in }
        )

        let hostView = UIView(frame: CGRect(x: 0, y: 0, width: 400, height: 800))
        let coordinator = captureView.makeCoordinator()
        coordinator.attach(to: hostView)

        let tapRecognizers = (hostView.gestureRecognizers ?? []).compactMap { $0 as? UITapGestureRecognizer }
        // Must have NO 2-tap recognizer that forces UIKit's ~300ms single-tap failure wait.
        XCTAssertTrue(tapRecognizers.allSatisfy { $0.numberOfTapsRequired == 1 })
        XCTAssertEqual(tapRecognizers.filter { $0.numberOfTouchesRequired == 1 }.count, 1)
        XCTAssertEqual(tapRecognizers.filter { $0.numberOfTouchesRequired == 2 }.count, 1)

        // Trackpad mode: single, rapid double, and rapid triple taps all emit immediate `.click` synchronously.
        let syntheticTap = SyntheticTapGestureRecognizer(location: CGPoint(x: 200, y: 400))
        hostView.addGestureRecognizer(syntheticTap)
        syntheticTap.forcedState = .ended

        coordinator.handleSingleTap(syntheticTap)
        coordinator.handleSingleTap(syntheticTap)
        coordinator.handleSingleTap(syntheticTap)

        XCTAssertEqual(pointerEvents.map(\.action), [.click, .click, .click])
        XCTAssertTrue(pointerEvents.allSatisfy { $0.point == nil })

        // Two-finger tap still emits `.right`.
        coordinator.handleTwoFingerTap(syntheticTap)
        XCTAssertEqual(pointerEvents.last?.action, .right)

        // Direct touch mode: consecutive taps emit immediate `.click` with normalized coordinates (never `.double`).
        pointerEvents.removeAll()
        coordinator.parent = ScreenGestureCaptureView(
            stageSize: CGSize(width: 400, height: 800),
            contentSize: CGSize(width: 1920, height: 1080),
            touchMode: .direct,
            viewport: .identity,
            onViewportChange: { _ in },
            onTrackpadMove: { _ in },
            onPointer: { action, point, fresh in
                pointerEvents.append((action, point, fresh))
            },
            onScroll: { _, _, _ in }
        )

        coordinator.handleSingleTap(syntheticTap)
        coordinator.handleSingleTap(syntheticTap)
        XCTAssertEqual(pointerEvents.map(\.action), [.click, .click])
        let firstPoint = try XCTUnwrap(pointerEvents.first?.point)
        XCTAssertEqual(firstPoint.x, 0.5, accuracy: 0.001)
        XCTAssertEqual(firstPoint.y, 0.5, accuracy: 0.001)
    }

    func testScreenWindowOrbHighContrastSurfaceTokensAndHosting() throws {
        XCTAssertGreaterThan(ScreenGlassTokens.highContrastBackdropOpacity, ScreenGlassTokens.backdropOpacity)
        XCTAssertGreaterThan(ScreenGlassTokens.orbHairlineOpacity, ScreenGlassTokens.hairlineOpacity)
        XCTAssertGreaterThanOrEqual(ScreenGlassTokens.orbIdleOpacity, 0.65)

        ScreenWindowIconImageCache.resetForTesting()
        let validPngBase64 = try XCTUnwrap(
            UIGraphicsImageRenderer(size: CGSize(width: 48, height: 48)).pngData { ctx in
                UIColor.systemBlue.setFill()
                ctx.fill(CGRect(x: 0, y: 0, width: 48, height: 48))
            }.base64EncodedString()
        )
        let svgBase64 = Data("<svg></svg>".utf8).base64EncodedString()

        let img1 = try XCTUnwrap(ScreenWindowIconImageCache.image(for: validPngBase64))
        let img2 = try XCTUnwrap(ScreenWindowIconImageCache.image(for: validPngBase64))
        XCTAssertTrue(img1 === img2)
        XCTAssertEqual(ScreenWindowIconImageCache.cachedEntryCount, 1)
        // Invalid icon string is negatively cached so repeated SwiftUI renders skip decoding.
        XCTAssertNil(ScreenWindowIconImageCache.image(for: svgBase64))
        XCTAssertEqual(ScreenWindowIconImageCache.cachedEntryCount, 2)
        XCTAssertNil(ScreenWindowIconImageCache.image(for: svgBase64))
        XCTAssertEqual(ScreenWindowIconImageCache.cachedEntryCount, 2)
        XCTAssertNil(ScreenWindowIconImageCache.image(for: nil))

        let rect = ScreenRect(x: 0, y: 0, width: 1200, height: 800)
        let model = ScreenLiveModel()
        model.windows = [
            ScreenWindowSummary(
                id: 1, pid: 10, app: "Safari", bundleId: "com.apple.Safari",
                title: "Docs", bounds: rect, displayId: 1, focused: true, icon: validPngBase64
            ),
            ScreenWindowSummary(
                id: 2, pid: 20, app: "Terminal", bundleId: "com.apple.Terminal",
                title: "zsh", bounds: rect, displayId: 1, focused: false, icon: nil
            ),
            ScreenWindowSummary(
                id: 3, pid: 30, app: "BadIconApp", bundleId: "com.example.bad",
                title: "Fallback", bounds: rect, displayId: 1, focused: false, icon: svgBase64
            ),
        ]

        let orbHost = UIHostingController(
            rootView: ScreenWindowOrb(model: model, bounds: CGRect(x: 0, y: 0, width: 393, height: 852))
        )
        orbHost.view.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        orbHost.view.layoutIfNeeded()
        XCTAssertEqual(orbHost.view.bounds.size, CGSize(width: 393, height: 852))

        let pickerHost = UIHostingController(rootView: ScreenWindowPickerSheet(model: model))
        pickerHost.view.frame = CGRect(x: 0, y: 0, width: 393, height: 640)
        pickerHost.view.layoutIfNeeded()
        XCTAssertEqual(pickerHost.view.bounds.size, CGSize(width: 393, height: 640))
    }
}

private final class SyntheticTapGestureRecognizer: UITapGestureRecognizer {
    var forcedState: UIGestureRecognizer.State = .possible
    private let syntheticLocation: CGPoint

    init(location: CGPoint) {
        self.syntheticLocation = location
        super.init(target: nil, action: nil)
    }

    override var state: UIGestureRecognizer.State {
        get { forcedState }
        set { forcedState = newValue }
    }

    override func location(in view: UIView?) -> CGPoint {
        syntheticLocation
    }
}
