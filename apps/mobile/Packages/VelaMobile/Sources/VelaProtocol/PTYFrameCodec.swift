import Foundation

/// Binary PTY frame direction/kind byte matching the locked Bridge §3.1 wire layout:
/// `[u8 kind][u16 BE streamIdLen][utf8 streamId][raw payload bytes]`
public enum PTYFrameKind: UInt8, Sendable, Equatable {
    case ptyOut = 0x01
    case ptyIn = 0x02
    case ptyAutoIn = 0x03
}

public struct PTYFrame: Sendable, Equatable {
    public var kind: PTYFrameKind
    public var streamId: String
    public var payload: Data

    public init(kind: PTYFrameKind, streamId: String, payload: Data) {
        self.kind = kind
        self.streamId = streamId
        self.payload = payload
    }
}

public enum PTYFrameError: Error, LocalizedError, Sendable, Equatable {
    case emptyStreamId
    case streamIdTooLong(byteCount: Int)
    case truncatedHeader(actualBytes: Int)
    case unknownKind(UInt8)
    case truncatedStreamId(expectedBytes: Int, availableBytes: Int)
    case invalidStreamIdUTF8

    public var errorDescription: String? {
        switch self {
        case .emptyStreamId:
            return "PTY frame streamId must not be empty."
        case .streamIdTooLong(let byteCount):
            return "PTY frame streamId is \(byteCount) bytes, exceeding the 65535-byte wire limit."
        case .truncatedHeader(let actualBytes):
            return "PTY frame is truncated: expected at least 3 header bytes, got \(actualBytes)."
        case .unknownKind(let raw):
            return String(format: "Unknown PTY frame kind byte 0x%02X.", raw)
        case .truncatedStreamId(let expectedBytes, let availableBytes):
            return "PTY frame streamId is truncated: header declares \(expectedBytes) bytes but only \(availableBytes) remain."
        case .invalidStreamIdUTF8:
            return "PTY frame streamId bytes are not valid UTF-8."
        }
    }
}

public enum PTYFrameCodec {
    public static let headerByteLength = 3

    public static func encode(_ frame: PTYFrame) throws -> Data {
        let streamBytes = Data(frame.streamId.utf8)
        guard !streamBytes.isEmpty else {
            throw PTYFrameError.emptyStreamId
        }
        guard streamBytes.count <= Int(UInt16.max) else {
            throw PTYFrameError.streamIdTooLong(byteCount: streamBytes.count)
        }

        let length = UInt16(streamBytes.count)
        var output = Data(capacity: headerByteLength + streamBytes.count + frame.payload.count)
        output.append(frame.kind.rawValue)
        output.append(UInt8((length >> 8) & 0xFF))
        output.append(UInt8(length & 0xFF))
        output.append(streamBytes)
        output.append(frame.payload)
        return output
    }

    public static func decode(_ data: Data) throws -> PTYFrame {
        guard data.count >= headerByteLength else {
            throw PTYFrameError.truncatedHeader(actualBytes: data.count)
        }

        let base = data.startIndex
        let rawKind = data[base]
        guard let kind = PTYFrameKind(rawValue: rawKind) else {
            throw PTYFrameError.unknownKind(rawKind)
        }

        let high = UInt16(data[data.index(base, offsetBy: 1)])
        let low = UInt16(data[data.index(base, offsetBy: 2)])
        let streamLength = Int((high << 8) | low)

        guard streamLength > 0 else {
            throw PTYFrameError.emptyStreamId
        }

        let remainingAfterHeader = data.count - headerByteLength
        guard streamLength <= remainingAfterHeader else {
            throw PTYFrameError.truncatedStreamId(
                expectedBytes: streamLength,
                availableBytes: remainingAfterHeader
            )
        }

        let streamStart = data.index(base, offsetBy: headerByteLength)
        let streamEnd = data.index(streamStart, offsetBy: streamLength)
        let streamData = data[streamStart..<streamEnd]
        guard let streamId = String(data: streamData, encoding: .utf8) else {
            throw PTYFrameError.invalidStreamIdUTF8
        }

        let payload = Data(data[streamEnd..<data.endIndex])
        return PTYFrame(kind: kind, streamId: streamId, payload: payload)
    }
}
