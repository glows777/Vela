import Foundation

// MARK: - Binary Fallback Frame Codec

/// Compact binary fallback JPEG frame matching `apps/desktop/src/shared/screen-protocol.ts`:
/// `[0x01][seq u32 BE][width u16 BE][height u16 BE][raw JPEG bytes]`
public struct ScreenBinaryFrame: Sendable, Equatable {
    public var seq: UInt32
    public var width: UInt16
    public var height: UInt16
    public var jpeg: Data

    public init(seq: UInt32, width: UInt16, height: UInt16, jpeg: Data) {
        self.seq = seq; self.width = width; self.height = height; self.jpeg = jpeg
    }
}

public enum ScreenFrameError: Error, LocalizedError, Sendable, Equatable {
    case truncatedHeader(actualBytes: Int)
    case unknownMagic(UInt8)
    case invalidDimensions(width: UInt16, height: UInt16)
    case payloadTooShort(actualBytes: Int)
    case payloadTooLarge(actualBytes: Int, limitBytes: Int)
    case invalidJpegMagic

    public var errorDescription: String? {
        switch self {
        case .truncatedHeader(let n): return "Screen binary frame is truncated: expected >= 9 bytes, got \(n)."
        case .unknownMagic(let b): return String(format: "Unknown screen binary frame magic byte 0x%02X.", b)
        case .invalidDimensions(let w, let h): return "Screen binary frame dimensions must be positive, got \(w)x\(h)."
        case .payloadTooShort(let n): return "Screen JPEG payload is too short (\(n) bytes)."
        case .payloadTooLarge(let n, let limit): return "Screen JPEG payload (\(n) bytes) exceeds \(limit)-byte limit."
        case .invalidJpegMagic: return "Screen binary frame payload does not start with JPEG SOI (0xFFD8)."
        }
    }
}

public enum ScreenFrameCodec {
    public static let kindJpeg: UInt8 = 0x01
    public static let headerByteLength = 9
    public static let maxJpegBytes = 8 * 1024 * 1024
    public static let motionChannelId: UInt16 = 100
    private static let jpegSOI0: UInt8 = 0xFF
    private static let jpegSOI1: UInt8 = 0xD8

    public static func encode(_ frame: ScreenBinaryFrame) throws -> Data {
        guard frame.width > 0 && frame.height > 0 else {
            throw ScreenFrameError.invalidDimensions(width: frame.width, height: frame.height)
        }
        try validateJpegPayload(frame.jpeg)
        var out = Data(capacity: headerByteLength + frame.jpeg.count)
        out.append(kindJpeg)
        out.append(UInt8((frame.seq >> 24) & 0xFF))
        out.append(UInt8((frame.seq >> 16) & 0xFF))
        out.append(UInt8((frame.seq >> 8) & 0xFF))
        out.append(UInt8(frame.seq & 0xFF))
        out.append(UInt8((frame.width >> 8) & 0xFF))
        out.append(UInt8(frame.width & 0xFF))
        out.append(UInt8((frame.height >> 8) & 0xFF))
        out.append(UInt8(frame.height & 0xFF))
        out.append(frame.jpeg)
        return out
    }

    public static func decode(_ data: Data) throws -> ScreenBinaryFrame {
        guard data.count >= headerByteLength else {
            throw ScreenFrameError.truncatedHeader(actualBytes: data.count)
        }
        let base = data.startIndex
        let magic = data[base]
        guard magic == kindJpeg else { throw ScreenFrameError.unknownMagic(magic) }
        let b = { (offset: Int) -> UInt8 in data[data.index(base, offsetBy: offset)] }
        let seq = (UInt32(b(1)) << 24) | (UInt32(b(2)) << 16) | (UInt32(b(3)) << 8) | UInt32(b(4))
        let width = (UInt16(b(5)) << 8) | UInt16(b(6))
        let height = (UInt16(b(7)) << 8) | UInt16(b(8))
        guard width > 0 && height > 0 else {
            throw ScreenFrameError.invalidDimensions(width: width, height: height)
        }
        let jpeg = Data(data[data.index(base, offsetBy: headerByteLength)..<data.endIndex])
        try validateJpegPayload(jpeg)
        return ScreenBinaryFrame(seq: seq, width: width, height: height, jpeg: jpeg)
    }

    private static func validateJpegPayload(_ jpeg: Data) throws {
        guard jpeg.count >= 2 else { throw ScreenFrameError.payloadTooShort(actualBytes: jpeg.count) }
        guard jpeg.count <= maxJpegBytes else {
            throw ScreenFrameError.payloadTooLarge(actualBytes: jpeg.count, limitBytes: maxJpegBytes)
        }
        guard jpeg[jpeg.startIndex] == jpegSOI0 && jpeg[jpeg.index(after: jpeg.startIndex)] == jpegSOI1 else {
            throw ScreenFrameError.invalidJpegMagic
        }
    }
}

// MARK: - Shared Enums & Value Models

public enum ScreenMode: String, Codable, Sendable, Equatable {
    case display, window, phone, locked
}

public enum ScreenCodecId: String, Codable, Sendable, Equatable {
    case h265444 = "h265_444", h265
    case h264High = "h264_high", h264Conhigh = "h264_conhigh"
    case h264Main = "h264_main", h264Baseline = "h264_baseline", jpeg
}

public enum ScreenPrivacyState: String, Codable, Sendable, Equatable {
    case off, proving, on, unsupported
}

public enum ScreenUnlockStatus: String, Codable, Sendable, Equatable {
    case unlocked, notLocked = "not_locked", stillLocked = "still_locked", error
}

public enum ScreenRtcConnectionState: String, Codable, Sendable, Equatable {
    case starting, connecting, connected, stalled, reconnecting
    case fallbackJpeg = "fallback_jpeg", closed, failed
}

public enum ScreenPointerAction: String, Codable, Sendable, Equatable {
    case move, down, up, click, double, right, middle
}

public enum ScreenKeyAction: String, Codable, Sendable, Equatable { case press, down, up }
public enum ScreenKeyModifier: String, Codable, Sendable, Equatable { case cmd, ctrl, alt, shift, fn }
public enum ScreenScrollAxis: String, Codable, Sendable, Equatable { case vertical, horizontal }
public enum ScreenInputChannel: String, Codable, Sendable, Equatable { case motion, input }
public enum ScreenPermissionState: String, Codable, Sendable, Equatable { case granted, denied, unknown }
public enum ScreenHostState: String, Codable, Sendable, Equatable { case idle, starting, running, degraded, stopped, error }

public struct ScreenRect: Codable, Sendable, Equatable {
    public var x: Double; public var y: Double; public var width: Double; public var height: Double
    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x; self.y = y; self.width = width; self.height = height
    }
}

public struct ScreenDisplayInfo: Codable, Sendable, Equatable {
    public var id: UInt32; public var name: String; public var width: Int; public var height: Int
    public var scale: Double; public var primary: Bool; public var virtual: Bool?; public var bounds: ScreenRect?
    public init(
        id: UInt32, name: String, width: Int, height: Int, scale: Double,
        primary: Bool, virtual: Bool? = nil, bounds: ScreenRect? = nil
    ) {
        self.id = id; self.name = name; self.width = width; self.height = height
        self.scale = scale; self.primary = primary; self.virtual = virtual; self.bounds = bounds
    }
}

public struct ScreenWindowSummary: Codable, Sendable, Equatable {
    public var id: UInt32; public var pid: UInt32; public var app: String; public var bundleId: String?
    public var title: String; public var bounds: ScreenRect; public var displayId: UInt32
    public var focused: Bool; public var icon: String?; public var thumb: String?
    public init(
        id: UInt32, pid: UInt32, app: String, bundleId: String? = nil, title: String,
        bounds: ScreenRect, displayId: UInt32, focused: Bool, icon: String? = nil, thumb: String? = nil
    ) {
        self.id = id; self.pid = pid; self.app = app; self.bundleId = bundleId; self.title = title
        self.bounds = bounds; self.displayId = displayId; self.focused = focused; self.icon = icon; self.thumb = thumb
    }
}

public struct ScreenPhoneDisplayState: Codable, Sendable, Equatable {
    public var active: Bool; public var supported: Bool; public var displayId: UInt32?
    public var width: Int?; public var height: Int?; public var scale: Double?; public var error: String?
    public init(
        active: Bool, supported: Bool, displayId: UInt32? = nil,
        width: Int? = nil, height: Int? = nil, scale: Double? = nil, error: String? = nil
    ) {
        self.active = active; self.supported = supported; self.displayId = displayId
        self.width = width; self.height = height; self.scale = scale; self.error = error
    }
}

public struct ScreenPrivacyStatus: Codable, Sendable, Equatable {
    public var state: ScreenPrivacyState; public var supported: Bool
    public var ttlMs: Int?; public var reason: String?
    public init(state: ScreenPrivacyState, supported: Bool, ttlMs: Int? = nil, reason: String? = nil) {
        self.state = state; self.supported = supported; self.ttlMs = ttlMs; self.reason = reason
    }
}

public struct ScreenViewSize: Codable, Sendable, Equatable {
    public var w: Int; public var h: Int
    public init(w: Int, h: Int) { self.w = w; self.h = h }
}

public struct ScreenQualityPreset: Codable, Sendable, Equatable {
    public var fps: Int?; public var kbps: Int?; public var maxShort: Int?; public var hold: Bool?
    public init(fps: Int? = nil, kbps: Int? = nil, maxShort: Int? = nil, hold: Bool? = nil) {
        self.fps = fps; self.kbps = kbps; self.maxShort = maxShort; self.hold = hold
    }
}

public struct ScreenPermissionsStatus: Codable, Sendable, Equatable {
    public var screenRecording: ScreenPermissionState; public var accessibility: ScreenPermissionState
    public init(screenRecording: ScreenPermissionState, accessibility: ScreenPermissionState) {
        self.screenRecording = screenRecording; self.accessibility = accessibility
    }
}

/// Zero-secret diagnostic snapshot returned by `GET /v1/screen/diag`.
public struct ScreenDiagSnapshot: Codable, Sendable, Equatable {
    public var ok: Bool; public var hostState: ScreenHostState; public var activeViewers: Int
    public var mode: ScreenMode; public var locked: Bool; public var codec: ScreenCodecId?
    public var fps: Double; public var bitrateKbps: Double; public var rttMs: Double?
    public var captureAgeMs: Double?; public var privacyState: ScreenPrivacyState
    public var relockArmed: Bool; public var permissions: ScreenPermissionsStatus
    public var droppedFrames: Int; public var pulseSeq: UInt32; public var stalled: Bool
    public var lastError: String?

    public init(
        ok: Bool = true, hostState: ScreenHostState, activeViewers: Int, mode: ScreenMode,
        locked: Bool, codec: ScreenCodecId?, fps: Double, bitrateKbps: Double, rttMs: Double?,
        captureAgeMs: Double?, privacyState: ScreenPrivacyState, relockArmed: Bool,
        permissions: ScreenPermissionsStatus, droppedFrames: Int, pulseSeq: UInt32,
        stalled: Bool, lastError: String? = nil
    ) {
        self.ok = ok; self.hostState = hostState; self.activeViewers = activeViewers
        self.mode = mode; self.locked = locked; self.codec = codec; self.fps = fps
        self.bitrateKbps = bitrateKbps; self.rttMs = rttMs; self.captureAgeMs = captureAgeMs
        self.privacyState = privacyState; self.relockArmed = relockArmed; self.permissions = permissions
        self.droppedFrames = droppedFrames; self.pulseSeq = pulseSeq; self.stalled = stalled
        self.lastError = lastError
    }
}

// MARK: - Host -> Viewer Messages

public struct ScreenHostStatusPayload: Codable, Sendable, Equatable {
    public var displayId: UInt32; public var width: Int; public var height: Int
    public var scale: Double; public var mode: ScreenMode; public var locked: Bool
    public var displays: [ScreenDisplayInfo]; public var windows: Bool
    public var window: ScreenWindowSummary?; public var phoneDisplay: ScreenPhoneDisplayState
    public var privacyScreen: ScreenPrivacyStatus; public var audio: Bool
    public var codecs: [ScreenCodecId]; public var error: String?

    public init(
        displayId: UInt32, width: Int, height: Int, scale: Double, mode: ScreenMode,
        locked: Bool, displays: [ScreenDisplayInfo], windows: Bool, window: ScreenWindowSummary? = nil,
        phoneDisplay: ScreenPhoneDisplayState, privacyScreen: ScreenPrivacyStatus,
        audio: Bool, codecs: [ScreenCodecId], error: String? = nil
    ) {
        self.displayId = displayId; self.width = width; self.height = height; self.scale = scale
        self.mode = mode; self.locked = locked; self.displays = displays; self.windows = windows
        self.window = window; self.phoneDisplay = phoneDisplay; self.privacyScreen = privacyScreen
        self.audio = audio; self.codecs = codecs; self.error = error
    }
}

public struct ScreenHostRtcStatsPayload: Codable, Sendable, Equatable {
    public var width: Int; public var height: Int; public var fps: Double; public var kbps: Double
    public var qp: Double?; public var rttMs: Double?; public var codec: ScreenCodecId
    public var path: String?; public var limitKbps: Double?; public var captureAgeMs: Double
    public var framesDecoded: UInt32?; public var packetsLost: UInt32?

    public init(
        width: Int, height: Int, fps: Double, kbps: Double, qp: Double? = nil, rttMs: Double? = nil,
        codec: ScreenCodecId, path: String? = nil, limitKbps: Double? = nil,
        captureAgeMs: Double, framesDecoded: UInt32? = nil, packetsLost: UInt32? = nil
    ) {
        self.width = width; self.height = height; self.fps = fps; self.kbps = kbps
        self.qp = qp; self.rttMs = rttMs; self.codec = codec; self.path = path
        self.limitKbps = limitKbps; self.captureAgeMs = captureAgeMs
        self.framesDecoded = framesDecoded; self.packetsLost = packetsLost
    }
}

public enum ScreenHostMessage: Codable, Sendable, Equatable {
    case status(ScreenHostStatusPayload)
    case rtcOffer(sdp: String, codec: ScreenCodecId?, hevc444: Bool?, motionChannelId: UInt16?)
    case rtcIce(candidate: String, sdpMid: String?, sdpMLineIndex: UInt16?)
    case rtc(state: ScreenRtcConnectionState, codec: ScreenCodecId?, reason: String?)
    case rtcStats(ScreenHostRtcStatsPayload)
    case pulse(seq: UInt32, frames: UInt32, captureAgeMs: Double, timestampMs: Double?)
    case windows([ScreenWindowSummary])
    case clipboard(text: String)
    case unlockResult(status: ScreenUnlockStatus, message: String?)

    private enum CodingKeys: String, CodingKey {
        case type, sdp, codec, hevc444, motionChannelId, candidate, sdpMid, sdpMLineIndex
        case state, reason, seq, frames, captureAgeMs, timestampMs, windows, text, status, message
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let type = try c.decode(String.self, forKey: .type)
        switch type {
        case "status":
            self = .status(try ScreenHostStatusPayload(from: decoder))
        case "rtc_offer":
            self = .rtcOffer(
                sdp: try c.decode(String.self, forKey: .sdp),
                codec: try c.decodeIfPresent(ScreenCodecId.self, forKey: .codec),
                hevc444: try c.decodeIfPresent(Bool.self, forKey: .hevc444),
                motionChannelId: try c.decodeIfPresent(UInt16.self, forKey: .motionChannelId)
            )
        case "rtc_ice":
            self = .rtcIce(
                candidate: try c.decode(String.self, forKey: .candidate),
                sdpMid: try c.decodeIfPresent(String.self, forKey: .sdpMid),
                sdpMLineIndex: try c.decodeIfPresent(UInt16.self, forKey: .sdpMLineIndex)
            )
        case "rtc":
            self = .rtc(
                state: try c.decode(ScreenRtcConnectionState.self, forKey: .state),
                codec: try c.decodeIfPresent(ScreenCodecId.self, forKey: .codec),
                reason: try c.decodeIfPresent(String.self, forKey: .reason)
            )
        case "rtc_stats":
            self = .rtcStats(try ScreenHostRtcStatsPayload(from: decoder))
        case "pulse":
            self = .pulse(
                seq: try c.decode(UInt32.self, forKey: .seq),
                frames: try c.decode(UInt32.self, forKey: .frames),
                captureAgeMs: try c.decode(Double.self, forKey: .captureAgeMs),
                timestampMs: try c.decodeIfPresent(Double.self, forKey: .timestampMs)
            )
        case "windows":
            self = .windows(try c.decode([ScreenWindowSummary].self, forKey: .windows))
        case "clipboard":
            self = .clipboard(text: try c.decode(String.self, forKey: .text))
        case "unlock_result":
            self = .unlockResult(
                status: try c.decode(ScreenUnlockStatus.self, forKey: .status),
                message: try c.decodeIfPresent(String.self, forKey: .message)
            )
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .type, in: c, debugDescription: "Unsupported host screen message type '\(type)'"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .status(let p):
            try c.encode("status", forKey: .type); try p.encode(to: encoder)
        case .rtcOffer(let sdp, let codec, let hevc444, let motionChannelId):
            try c.encode("rtc_offer", forKey: .type); try c.encode(sdp, forKey: .sdp)
            try c.encodeIfPresent(codec, forKey: .codec); try c.encodeIfPresent(hevc444, forKey: .hevc444)
            try c.encodeIfPresent(motionChannelId, forKey: .motionChannelId)
        case .rtcIce(let candidate, let sdpMid, let sdpMLineIndex):
            try c.encode("rtc_ice", forKey: .type); try c.encode(candidate, forKey: .candidate)
            try c.encodeIfPresent(sdpMid, forKey: .sdpMid); try c.encodeIfPresent(sdpMLineIndex, forKey: .sdpMLineIndex)
        case .rtc(let state, let codec, let reason):
            try c.encode("rtc", forKey: .type); try c.encode(state, forKey: .state)
            try c.encodeIfPresent(codec, forKey: .codec); try c.encodeIfPresent(reason, forKey: .reason)
        case .rtcStats(let p):
            try c.encode("rtc_stats", forKey: .type); try p.encode(to: encoder)
        case .pulse(let seq, let frames, let captureAgeMs, let timestampMs):
            try c.encode("pulse", forKey: .type); try c.encode(seq, forKey: .seq)
            try c.encode(frames, forKey: .frames); try c.encode(captureAgeMs, forKey: .captureAgeMs)
            try c.encodeIfPresent(timestampMs, forKey: .timestampMs)
        case .windows(let list):
            try c.encode("windows", forKey: .type); try c.encode(list, forKey: .windows)
        case .clipboard(let text):
            try c.encode("clipboard", forKey: .type); try c.encode(text, forKey: .text)
        case .unlockResult(let status, let message):
            try c.encode("unlock_result", forKey: .type); try c.encode(status, forKey: .status)
            try c.encodeIfPresent(message, forKey: .message)
        }
    }
}

// MARK: - Viewer -> Host Messages

public enum ScreenViewerMessage: Codable, Sendable, Equatable, CustomStringConvertible, CustomDebugStringConvertible {
    case rtcStart(audio: Bool? = nil, view: ScreenViewSize? = nil, quality: ScreenQualityPreset? = nil, codecs: [ScreenCodecId]? = nil, hevc444: Bool? = nil)
    case rtcAnswer(sdp: String)
    case rtcIce(candidate: String, sdpMid: String? = nil, sdpMLineIndex: UInt16? = nil)
    case rtcQuality(view: ScreenViewSize? = nil, quality: ScreenQualityPreset? = nil, background: Bool? = nil, framesDecoded: UInt32? = nil)
    case rtcStop(reason: String? = nil)
    case frameAck(seq: UInt32)
    case pointer(action: ScreenPointerAction, x: Double, y: Double, seq: UInt32? = nil, fresh: Bool? = nil, channel: ScreenInputChannel? = nil)
    case scroll(dx: Double, dy: Double, x: Double? = nil, y: Double? = nil)
    case scrollTo(value: Double, axis: ScreenScrollAxis? = nil)
    case text(String)
    case key(key: String, action: ScreenKeyAction? = nil, modifiers: [ScreenKeyModifier]? = nil)
    case clipboard(text: String)
    case selectDisplay(displayId: UInt32)
    case selectWindow(windowId: UInt32?)
    case focusWindow(windowId: UInt32)
    case closeWindow(windowId: UInt32)
    case focusPrevious
    case phoneDisplay(enabled: Bool, width: Int? = nil, height: Int? = nil, scale: Double? = nil)
    case privacyScreen(on: Bool)
    case unlock(password: String)
    case lock

    public var isMotionChannelMessage: Bool {
        if case .pointer(let action, _, _, _, _, let channel) = self {
            return channel == .motion || (channel == nil && action == .move)
        }
        return false
    }

    public var description: String {
        if case .unlock = self { return "ScreenViewerMessage.unlock(password: [REDACTED])" }
        return "ScreenViewerMessage.\(wireTypeName)"
    }

    public var debugDescription: String { description }

    private var wireTypeName: String {
        switch self {
        case .rtcStart: return "rtc_start"
        case .rtcAnswer: return "rtc_answer"
        case .rtcIce: return "rtc_ice"
        case .rtcQuality: return "rtc_quality"
        case .rtcStop: return "rtc_stop"
        case .frameAck: return "frame_ack"
        case .pointer: return "pointer"
        case .scroll: return "scroll"
        case .scrollTo: return "scroll_to"
        case .text: return "text"
        case .key: return "key"
        case .clipboard: return "clipboard"
        case .selectDisplay: return "select_display"
        case .selectWindow: return "select_window"
        case .focusWindow: return "focus_window"
        case .closeWindow: return "close_window"
        case .focusPrevious: return "focus_previous"
        case .phoneDisplay: return "phone_display"
        case .privacyScreen: return "privacy_screen"
        case .unlock: return "unlock"
        case .lock: return "lock"
        }
    }

    private enum CodingKeys: String, CodingKey {
        case type, audio, view, quality, codecs, hevc444, sdp, candidate, sdpMid, sdpMLineIndex
        case background, framesDecoded, reason, seq, action, x, y, fresh, channel
        case dx, dy, value, axis, text, key, modifiers, displayId, windowId
        case enabled, width, height, scale, on, password
    }

    private static func validateUnitCoord(_ value: Double, key: CodingKeys, in c: KeyedDecodingContainer<CodingKeys>) throws -> Double {
        guard value.isFinite && value >= 0.0 && value <= 1.0 else {
            throw DecodingError.dataCorruptedError(forKey: key, in: c, debugDescription: "Normalized coordinate '\(key.stringValue)' must be in 0...1.")
        }
        return value
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let type = try c.decode(String.self, forKey: .type)
        switch type {
        case "rtc_start":
            self = .rtcStart(
                audio: try c.decodeIfPresent(Bool.self, forKey: .audio),
                view: try c.decodeIfPresent(ScreenViewSize.self, forKey: .view),
                quality: try c.decodeIfPresent(ScreenQualityPreset.self, forKey: .quality),
                codecs: try c.decodeIfPresent([ScreenCodecId].self, forKey: .codecs),
                hevc444: try c.decodeIfPresent(Bool.self, forKey: .hevc444)
            )
        case "rtc_answer":
            self = .rtcAnswer(sdp: try c.decode(String.self, forKey: .sdp))
        case "rtc_ice":
            self = .rtcIce(
                candidate: try c.decode(String.self, forKey: .candidate),
                sdpMid: try c.decodeIfPresent(String.self, forKey: .sdpMid),
                sdpMLineIndex: try c.decodeIfPresent(UInt16.self, forKey: .sdpMLineIndex)
            )
        case "rtc_quality":
            self = .rtcQuality(
                view: try c.decodeIfPresent(ScreenViewSize.self, forKey: .view),
                quality: try c.decodeIfPresent(ScreenQualityPreset.self, forKey: .quality),
                background: try c.decodeIfPresent(Bool.self, forKey: .background),
                framesDecoded: try c.decodeIfPresent(UInt32.self, forKey: .framesDecoded)
            )
        case "rtc_stop":
            self = .rtcStop(reason: try c.decodeIfPresent(String.self, forKey: .reason))
        case "frame_ack":
            self = .frameAck(seq: try c.decode(UInt32.self, forKey: .seq))
        case "pointer":
            let x = try Self.validateUnitCoord(try c.decode(Double.self, forKey: .x), key: .x, in: c)
            let y = try Self.validateUnitCoord(try c.decode(Double.self, forKey: .y), key: .y, in: c)
            self = .pointer(
                action: try c.decode(ScreenPointerAction.self, forKey: .action),
                x: x, y: y,
                seq: try c.decodeIfPresent(UInt32.self, forKey: .seq),
                fresh: try c.decodeIfPresent(Bool.self, forKey: .fresh),
                channel: try c.decodeIfPresent(ScreenInputChannel.self, forKey: .channel)
            )
        case "scroll":
            let rawX = try c.decodeIfPresent(Double.self, forKey: .x)
            let rawY = try c.decodeIfPresent(Double.self, forKey: .y)
            self = .scroll(
                dx: try c.decode(Double.self, forKey: .dx),
                dy: try c.decode(Double.self, forKey: .dy),
                x: try rawX.map { try Self.validateUnitCoord($0, key: .x, in: c) },
                y: try rawY.map { try Self.validateUnitCoord($0, key: .y, in: c) }
            )
        case "scroll_to":
            let v = try Self.validateUnitCoord(try c.decode(Double.self, forKey: .value), key: .value, in: c)
            self = .scrollTo(value: v, axis: try c.decodeIfPresent(ScreenScrollAxis.self, forKey: .axis))
        case "text":
            self = .text(try c.decode(String.self, forKey: .text))
        case "key":
            self = .key(
                key: try c.decode(String.self, forKey: .key),
                action: try c.decodeIfPresent(ScreenKeyAction.self, forKey: .action),
                modifiers: try c.decodeIfPresent([ScreenKeyModifier].self, forKey: .modifiers)
            )
        case "clipboard":
            self = .clipboard(text: try c.decode(String.self, forKey: .text))
        case "select_display":
            self = .selectDisplay(displayId: try c.decode(UInt32.self, forKey: .displayId))
        case "select_window":
            self = .selectWindow(windowId: try c.decodeIfPresent(UInt32.self, forKey: .windowId))
        case "focus_window":
            self = .focusWindow(windowId: try c.decode(UInt32.self, forKey: .windowId))
        case "close_window":
            self = .closeWindow(windowId: try c.decode(UInt32.self, forKey: .windowId))
        case "focus_previous":
            self = .focusPrevious
        case "phone_display":
            self = .phoneDisplay(
                enabled: try c.decode(Bool.self, forKey: .enabled),
                width: try c.decodeIfPresent(Int.self, forKey: .width),
                height: try c.decodeIfPresent(Int.self, forKey: .height),
                scale: try c.decodeIfPresent(Double.self, forKey: .scale)
            )
        case "privacy_screen":
            self = .privacyScreen(on: try c.decode(Bool.self, forKey: .on))
        case "unlock":
            let password = try c.decode(String.self, forKey: .password)
            guard !password.isEmpty else {
                throw DecodingError.dataCorruptedError(forKey: .password, in: c, debugDescription: "Screen unlock password must not be empty.")
            }
            self = .unlock(password: password)
        case "lock":
            self = .lock
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .type, in: c, debugDescription: "Unsupported viewer screen message type '\(type)'"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(wireTypeName, forKey: .type)
        switch self {
        case .rtcStart(let audio, let view, let quality, let codecs, let hevc444):
            try c.encodeIfPresent(audio, forKey: .audio); try c.encodeIfPresent(view, forKey: .view)
            try c.encodeIfPresent(quality, forKey: .quality); try c.encodeIfPresent(codecs, forKey: .codecs)
            try c.encodeIfPresent(hevc444, forKey: .hevc444)
        case .rtcAnswer(let sdp): try c.encode(sdp, forKey: .sdp)
        case .rtcIce(let cand, let mid, let idx):
            try c.encode(cand, forKey: .candidate); try c.encodeIfPresent(mid, forKey: .sdpMid)
            try c.encodeIfPresent(idx, forKey: .sdpMLineIndex)
        case .rtcQuality(let view, let quality, let bg, let frames):
            try c.encodeIfPresent(view, forKey: .view); try c.encodeIfPresent(quality, forKey: .quality)
            try c.encodeIfPresent(bg, forKey: .background); try c.encodeIfPresent(frames, forKey: .framesDecoded)
        case .rtcStop(let reason): try c.encodeIfPresent(reason, forKey: .reason)
        case .frameAck(let seq): try c.encode(seq, forKey: .seq)
        case .pointer(let action, let x, let y, let seq, let fresh, let ch):
            try c.encode(action, forKey: .action); try c.encode(x, forKey: .x); try c.encode(y, forKey: .y)
            try c.encodeIfPresent(seq, forKey: .seq); try c.encodeIfPresent(fresh, forKey: .fresh)
            try c.encodeIfPresent(ch, forKey: .channel)
        case .scroll(let dx, let dy, let x, let y):
            try c.encode(dx, forKey: .dx); try c.encode(dy, forKey: .dy)
            try c.encodeIfPresent(x, forKey: .x); try c.encodeIfPresent(y, forKey: .y)
        case .scrollTo(let value, let axis):
            try c.encode(value, forKey: .value); try c.encodeIfPresent(axis, forKey: .axis)
        case .text(let text): try c.encode(text, forKey: .text)
        case .key(let key, let action, let mods):
            try c.encode(key, forKey: .key); try c.encodeIfPresent(action, forKey: .action)
            try c.encodeIfPresent(mods, forKey: .modifiers)
        case .clipboard(let text): try c.encode(text, forKey: .text)
        case .selectDisplay(let id): try c.encode(id, forKey: .displayId)
        case .selectWindow(let id):
            if let id { try c.encode(id, forKey: .windowId) } else { try c.encodeNil(forKey: .windowId) }
        case .focusWindow(let id): try c.encode(id, forKey: .windowId)
        case .closeWindow(let id): try c.encode(id, forKey: .windowId)
        case .focusPrevious, .lock: break
        case .phoneDisplay(let enabled, let w, let h, let scale):
            try c.encode(enabled, forKey: .enabled); try c.encodeIfPresent(w, forKey: .width)
            try c.encodeIfPresent(h, forKey: .height); try c.encodeIfPresent(scale, forKey: .scale)
        case .privacyScreen(let on): try c.encode(on, forKey: .on)
        case .unlock(let password): try c.encode(password, forKey: .password)
        }
    }
}
