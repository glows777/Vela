import Foundation
import Testing
@testable import VelaProtocol

@Suite("Remote Screen Protocol & Binary Frame Codec")
struct ScreenProtocolTests {
    @Test("Round-trips binary JPEG fallback frame with exact 9-byte big-endian wire header")
    func binaryFrameRoundTrip() throws {
        let jpeg = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0xFF, 0xD9])
        let frame = ScreenBinaryFrame(seq: 0x0102_0304, width: 1920, height: 1080, jpeg: jpeg)
        let wire = try ScreenFrameCodec.encode(frame)

        #expect(wire.count == 9 + jpeg.count)
        #expect(wire[0] == 0x01)
        #expect(wire[1] == 0x01)
        #expect(wire[2] == 0x02)
        #expect(wire[3] == 0x03)
        #expect(wire[4] == 0x04)
        #expect(wire[5] == 0x07) // 1920 >> 8
        #expect(wire[6] == 0x80) // 1920 & 0xFF
        #expect(wire[7] == 0x04) // 1080 >> 8
        #expect(wire[8] == 0x38) // 1080 & 0xFF

        let decoded = try ScreenFrameCodec.decode(wire)
        #expect(decoded == frame)
    }

    @Test("Rejects malformed binary JPEG frames loudly on encode and decode")
    func binaryFrameBoundaryErrors() {
        let validJpeg = Data([0xFF, 0xD8, 0xFF, 0xD9])

        #expect(throws: ScreenFrameError.invalidDimensions(width: 0, height: 720)) {
            _ = try ScreenFrameCodec.encode(ScreenBinaryFrame(seq: 1, width: 0, height: 720, jpeg: validJpeg))
        }
        #expect(throws: ScreenFrameError.payloadTooShort(actualBytes: 1)) {
            _ = try ScreenFrameCodec.encode(ScreenBinaryFrame(seq: 1, width: 100, height: 100, jpeg: Data([0xFF])))
        }
        #expect(throws: ScreenFrameError.invalidJpegMagic) {
            _ = try ScreenFrameCodec.encode(ScreenBinaryFrame(seq: 1, width: 100, height: 100, jpeg: Data([0x89, 0x50, 0x4E, 0x47])))
        }
        #expect(throws: ScreenFrameError.truncatedHeader(actualBytes: 8)) {
            _ = try ScreenFrameCodec.decode(Data([0x01, 0x00, 0x00, 0x00, 0x01, 0x05, 0x00, 0x02]))
        }
        #expect(throws: ScreenFrameError.unknownMagic(0x02)) {
            _ = try ScreenFrameCodec.decode(Data([0x02, 0x00, 0x00, 0x00, 0x01, 0x05, 0x00, 0x02, 0xD0, 0xFF, 0xD8]))
        }
        #expect(throws: ScreenFrameError.invalidDimensions(width: 1280, height: 0)) {
            _ = try ScreenFrameCodec.decode(Data([0x01, 0x00, 0x00, 0x00, 0x01, 0x05, 0x00, 0x00, 0x00, 0xFF, 0xD8]))
        }
        #expect(throws: ScreenFrameError.invalidJpegMagic) {
            _ = try ScreenFrameCodec.decode(Data([0x01, 0x00, 0x00, 0x00, 0x01, 0x05, 0x00, 0x02, 0xD0, 0x00, 0x00]))
        }
    }

    @Test("Decodes realistic Host -> Viewer JSON wire fixtures matching TypeScript screen-protocol.ts")
    func decodeHostMessages() throws {
        let decoder = JSONDecoder()

        let statusJson = #"""
        {
          "type": "status",
          "displayId": 1,
          "width": 3600,
          "height": 2338,
          "scale": 2,
          "mode": "display",
          "locked": false,
          "displays": [
            {
              "id": 1,
              "name": "Built-in Retina Display",
              "width": 1800,
              "height": 1169,
              "scale": 2,
              "primary": true,
              "bounds": { "x": 0, "y": 0, "width": 1800, "height": 1169 }
            }
          ],
          "windows": true,
          "window": null,
          "phoneDisplay": { "active": false, "supported": true },
          "privacyScreen": { "state": "off", "supported": true, "ttlMs": 8000 },
          "audio": true,
          "codecs": ["h265_444", "h265", "h264_conhigh", "h264_high"]
        }
        """#
        let status = try decoder.decode(ScreenHostMessage.self, from: Data(statusJson.utf8))
        guard case .status(let payload) = status else {
            Issue.record("Expected status message")
            return
        }
        #expect(payload.displayId == 1)
        #expect(payload.displays.count == 1)
        #expect(payload.codecs == [.h265444, .h265, .h264Conhigh, .h264High])
        #expect(payload.privacyScreen.ttlMs == 8000)

        let offerJson = #"{"type":"rtc_offer","sdp":"v=0\r\n","codec":"h265_444","hevc444":true,"motionChannelId":100}"#
        let offer = try decoder.decode(ScreenHostMessage.self, from: Data(offerJson.utf8))
        #expect(offer == .rtcOffer(sdp: "v=0\r\n", codec: .h265444, hevc444: true, motionChannelId: 100))

        let statsJson = #"{"type":"rtc_stats","width":1280,"height":720,"fps":58.4,"kbps":8620,"rttMs":26.1,"codec":"h264_high","captureAgeMs":12,"framesDecoded":1054,"packetsLost":0}"#
        let stats = try decoder.decode(ScreenHostMessage.self, from: Data(statsJson.utf8))
        guard case .rtcStats(let statsPayload) = stats else {
            Issue.record("Expected rtc_stats message")
            return
        }
        #expect(statsPayload.codec == .h264High)
        #expect(statsPayload.framesDecoded == 1054)

        let pulseJson = #"{"type":"pulse","seq":42,"frames":120,"captureAgeMs":16.5,"timestampMs":1798785368748}"#
        #expect(
            try decoder.decode(ScreenHostMessage.self, from: Data(pulseJson.utf8))
                == .pulse(seq: 42, frames: 120, captureAgeMs: 16.5, timestampMs: 1_798_785_368_748)
        )

        let unlockJson = #"{"type":"unlock_result","status":"still_locked","message":"Authentication failed"}"#
        #expect(
            try decoder.decode(ScreenHostMessage.self, from: Data(unlockJson.utf8))
                == .unlockResult(status: .stillLocked, message: "Authentication failed")
        )
    }

    @Test("Round-trips Viewer -> Host messages including Slice 0 hevc444 flag, input channels, and host controls")
    func roundTripViewerMessages() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let messages: [ScreenViewerMessage] = [
            .rtcStart(
                audio: true,
                view: ScreenViewSize(w: 1920, h: 1080),
                quality: ScreenQualityPreset(fps: 60, kbps: 35_000, maxShort: 1440, hold: true),
                codecs: [.h265444, .h265, .h264Conhigh, .h264High],
                hevc444: true
            ),
            .rtcAnswer(sdp: "v=0\r\n"),
            .rtcIce(candidate: "candidate:1 1 UDP 2122252543 100.64.0.1 54321 typ host", sdpMid: "0", sdpMLineIndex: 0),
            .rtcQuality(view: ScreenViewSize(w: 393, h: 852), quality: ScreenQualityPreset(fps: 30, kbps: 12_000), background: true, framesDecoded: 0),
            .rtcStop(reason: "viewer_closed"),
            .frameAck(seq: 77),
            .pointer(action: .move, x: 0.5, y: 0.25, seq: 11, fresh: false, channel: .motion),
            .pointer(action: .click, x: 0.1, y: 0.9, fresh: true, channel: .input),
            .scroll(dx: -4.5, dy: 12.0, x: 0.5, y: 0.5),
            .scrollTo(value: 0.75, axis: .vertical),
            .text("hello"),
            .key(key: "c", action: .press, modifiers: [.cmd]),
            .clipboard(text: "copied"),
            .selectDisplay(displayId: 2),
            .selectWindow(windowId: 4096),
            .selectWindow(windowId: nil),
            .focusWindow(windowId: 4096),
            .closeWindow(windowId: 4096),
            .focusPrevious,
            .phoneDisplay(enabled: true, width: 393, height: 852, scale: 2.0),
            .privacyScreen(on: true),
            .unlock(password: "canary-secret-value"),
            .lock,
        ]

        for message in messages {
            let encoded = try encoder.encode(message)
            let decoded = try decoder.decode(ScreenViewerMessage.self, from: encoded)
            #expect(decoded == message)
        }

        #expect(messages[6].isMotionChannelMessage == true)
        #expect(messages[7].isMotionChannelMessage == false)
        // selectWindow(nil) must encode explicit JSON null for TS parser parity.
        let resetWinJson = String(decoding: try encoder.encode(ScreenViewerMessage.selectWindow(windowId: nil)), as: UTF8.self)
        #expect(resetWinJson.contains("\"windowId\":null"))
        // Unlock description must never leak the password.
        let unlockDesc = String(describing: messages[21])
        #expect(!unlockDesc.contains("canary-secret-value"))
        #expect(unlockDesc.contains("[REDACTED]"))
    }

    @Test("Rejects out-of-range normalized coordinates and empty unlock password")
    func rejectInvalidViewerPayloads() {
        let decoder = JSONDecoder()

        let outOfBoundsPointer = #"{"type":"pointer","action":"move","x":1.2,"y":0.5}"#
        #expect(throws: DecodingError.self) {
            _ = try decoder.decode(ScreenViewerMessage.self, from: Data(outOfBoundsPointer.utf8))
        }

        let negativeScrollTo = #"{"type":"scroll_to","value":-0.01}"#
        #expect(throws: DecodingError.self) {
            _ = try decoder.decode(ScreenViewerMessage.self, from: Data(negativeScrollTo.utf8))
        }

        let emptyUnlock = #"{"type":"unlock","password":""}"#
        #expect(throws: DecodingError.self) {
            _ = try decoder.decode(ScreenViewerMessage.self, from: Data(emptyUnlock.utf8))
        }
    }

    @Test("Decodes zero-secret ScreenDiagSnapshot returned by GET /v1/screen/diag")
    func decodeDiagSnapshot() throws {
        let json = #"""
        {
          "ok": true,
          "hostState": "running",
          "activeViewers": 2,
          "mode": "display",
          "locked": false,
          "codec": "h265_444",
          "fps": 58.2,
          "bitrateKbps": 9200,
          "rttMs": 25.4,
          "captureAgeMs": 14,
          "privacyState": "on",
          "relockArmed": true,
          "permissions": {
            "screenRecording": "granted",
            "accessibility": "granted"
          },
          "droppedFrames": 3,
          "pulseSeq": 18,
          "stalled": false
        }
        """#
        let diag = try JSONDecoder().decode(ScreenDiagSnapshot.self, from: Data(json.utf8))
        #expect(diag.ok == true)
        #expect(diag.hostState == .running)
        #expect(diag.activeViewers == 2)
        #expect(diag.codec == .h265444)
        #expect(diag.privacyState == .on)
        #expect(diag.relockArmed == true)
        #expect(diag.permissions.screenRecording == .granted)
        #expect(diag.droppedFrames == 3)
    }
}
