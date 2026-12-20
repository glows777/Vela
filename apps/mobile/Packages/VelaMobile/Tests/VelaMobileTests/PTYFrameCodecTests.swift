import Foundation
import Testing
@testable import VelaProtocol

@Suite("PTY Binary Frame Codec")
struct PTYFrameCodecTests {
    @Test("Round-trips all PTYFrameKind variants with exact big-endian binary header")
    func roundTripAllKinds() throws {
        let samples: [(PTYFrameKind, String, Data)] = [
            (.ptyOut, "stream-1", Data([0x1B, 0x5B, 0x33, 0x32, 0x6D, 0x00, 0xFF])),
            (.ptyIn, "remote-mac/t9x:attach", Data("ls -la\r".utf8)),
            (.ptyAutoIn, "s-unicode-π", Data()),
        ]

        for (kind, streamId, payload) in samples {
            let original = PTYFrame(kind: kind, streamId: streamId, payload: payload)
            let wire = try PTYFrameCodec.encode(original)

            let streamBytes = Data(streamId.utf8)
            #expect(wire.count == 3 + streamBytes.count + payload.count)
            #expect(wire[0] == kind.rawValue)
            #expect(wire[1] == UInt8((streamBytes.count >> 8) & 0xFF))
            #expect(wire[2] == UInt8(streamBytes.count & 0xFF))

            let decoded = try PTYFrameCodec.decode(wire)
            #expect(decoded == original)
        }
    }

    @Test("Rejects invalid streamId during encode")
    func encodeRejectsInvalidStreamId() {
        #expect(throws: PTYFrameError.emptyStreamId) {
            _ = try PTYFrameCodec.encode(PTYFrame(kind: .ptyIn, streamId: "", payload: Data()))
        }

        let oversized = String(repeating: "a", count: 65_536)
        #expect(throws: PTYFrameError.streamIdTooLong(byteCount: 65_536)) {
            _ = try PTYFrameCodec.encode(PTYFrame(kind: .ptyIn, streamId: oversized, payload: Data()))
        }
    }

    @Test("Rejects truncated, unknown-kind, zero-length, and invalid UTF-8 frames loudly")
    func decodeRejectsMalformedFrames() {
        #expect(throws: PTYFrameError.truncatedHeader(actualBytes: 0)) {
            _ = try PTYFrameCodec.decode(Data())
        }
        #expect(throws: PTYFrameError.truncatedHeader(actualBytes: 2)) {
            _ = try PTYFrameCodec.decode(Data([0x01, 0x00]))
        }
        #expect(throws: PTYFrameError.unknownKind(0x04)) {
            _ = try PTYFrameCodec.decode(Data([0x04, 0x00, 0x01, 0x61]))
        }
        #expect(throws: PTYFrameError.emptyStreamId) {
            _ = try PTYFrameCodec.decode(Data([0x01, 0x00, 0x00, 0x41]))
        }
        #expect(throws: PTYFrameError.truncatedStreamId(expectedBytes: 5, availableBytes: 2)) {
            _ = try PTYFrameCodec.decode(Data([0x02, 0x00, 0x05, 0x61, 0x62]))
        }
        // Invalid UTF-8 continuation bytes 0xFF, 0xFE for streamId
        #expect(throws: PTYFrameError.invalidStreamIdUTF8) {
            _ = try PTYFrameCodec.decode(Data([0x01, 0x00, 0x02, 0xFF, 0xFE, 0x20]))
        }
    }
}
