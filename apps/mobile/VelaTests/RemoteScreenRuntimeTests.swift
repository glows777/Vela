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
