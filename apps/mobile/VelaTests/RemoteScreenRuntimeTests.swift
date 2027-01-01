import AVFoundation
import SwiftUI
import VelaProtocol
@testable import VelaUI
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
}
