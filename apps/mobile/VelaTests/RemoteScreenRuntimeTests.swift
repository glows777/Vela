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
}
