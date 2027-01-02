import CoreGraphics
import Foundation
import VelaProtocol

// MARK: - Quality Presets & Touch Modes

/// Video quality ceilings sent via `rtc_start` / `rtc_quality`.
public enum ScreenQualityTier: String, CaseIterable, Identifiable, Codable, Sendable {
    case saver
    case balanced
    case high

    public var id: String { rawValue }

    public var fps: Int {
        switch self {
        case .saver: 24
        case .balanced: 30
        case .high: 60
        }
    }

    public var kbps: Int {
        switch self {
        case .saver: 1_200
        case .balanced: 4_000
        case .high: 12_000
        }
    }

    public var maxShort: Int {
        switch self {
        case .saver: 720
        case .balanced: 1_080
        case .high: 1_440
        }
    }

    public func preset(hold: Bool) -> ScreenQualityPreset {
        ScreenQualityPreset(fps: fps, kbps: kbps, maxShort: maxShort, hold: hold ? true : nil)
    }
}

/// Primary interaction mode on the remote desktop canvas.
public enum ScreenTouchMode: String, CaseIterable, Identifiable, Codable, Sendable {
    case trackpad
    case direct

    public var id: String { rawValue }
}

/// Remote unlock flow state (never stores or logs plaintext passwords).
public enum ScreenUnlockState: Equatable, Sendable {
    case idle
    case unlocking
    case failed(String)
}

/// Background energy-saving & auto-disconnect constants aligned with spec §5.
public enum ScreenBackgroundPolicy {
    public static let backgroundFps: Int = 5
    public static let autoDisconnectSeconds: Double = 30.0

    public static var backgroundQualityPreset: ScreenQualityPreset {
        ScreenQualityPreset(fps: backgroundFps)
    }
}

// MARK: - Viewport Geometry & Coordinate Mapping

/// Pure zoom/pan transform and normalized `0...1` coordinate projection for both
/// Trackpad and Direct Touch modes.
public struct ScreenViewportTransform: Equatable, Sendable {
    public static let minScale: CGFloat = 1.0
    public static let maxScale: CGFloat = 5.0

    public var scale: CGFloat
    public var offset: CGSize

    public init(scale: CGFloat = 1.0, offset: CGSize = .zero) {
        self.scale = scale
        self.offset = offset
    }

    public static let identity = ScreenViewportTransform()

    public var isZoomed: Bool {
        scale > 1.01
    }

    /// Computes the aspect-fit frame of `content` centered inside `stage`.
    public static func aspectFitRect(content: CGSize, in stage: CGSize) -> CGRect {
        guard content.width > 0, content.height > 0, stage.width > 0, stage.height > 0 else {
            return .zero
        }
        let contentAspect = content.width / content.height
        let stageAspect = stage.width / stage.height
        let width: CGFloat
        let height: CGFloat
        if stageAspect > contentAspect {
            height = stage.height
            width = height * contentAspect
        } else {
            width = stage.width
            height = width / contentAspect
        }
        return CGRect(
            x: (stage.width - width) * 0.5,
            y: (stage.height - height) * 0.5,
            width: width,
            height: height
        )
    }

    /// Clamps `scale` to `1...5` and keeps the zoomed content covering or centered in `stage`.
    public func clamped(content: CGSize, in stage: CGSize) -> ScreenViewportTransform {
        let clampedScale = min(max(scale, Self.minScale), Self.maxScale)
        guard clampedScale > 1.001 else { return .identity }

        let fit = Self.aspectFitRect(content: content, in: stage)
        guard fit.width > 0, fit.height > 0 else {
            return ScreenViewportTransform(scale: clampedScale, offset: .zero)
        }
        let maxOffsetX = max(0, (fit.width * clampedScale - stage.width) * 0.5)
        let maxOffsetY = max(0, (fit.height * clampedScale - stage.height) * 0.5)
        let clampedX = min(max(offset.width, -maxOffsetX), maxOffsetX)
        let clampedY = min(max(offset.height, -maxOffsetY), maxOffsetY)
        return ScreenViewportTransform(
            scale: clampedScale,
            offset: CGSize(width: clampedX, height: clampedY)
        )
    }

    /// Maps a point in stage coordinates to normalized `0...1` desktop coordinates,
    /// accounting for aspect-fit letterboxing/pillarboxing, zoom scale, and pan offset.
    public func normalizedPoint(
        fromStagePoint point: CGPoint,
        content: CGSize,
        in stage: CGSize
    ) -> CGPoint? {
        let fit = Self.aspectFitRect(content: content, in: stage)
        guard fit.width > 0, fit.height > 0 else { return nil }

        let center = CGPoint(x: stage.width * 0.5, y: stage.height * 0.5)
        let unshiftedX = (point.x - center.x - offset.width) / scale + center.x
        let unshiftedY = (point.y - center.y - offset.height) / scale + center.y

        let nx = (unshiftedX - fit.minX) / fit.width
        let ny = (unshiftedY - fit.minY) / fit.height
        guard nx.isFinite, ny.isFinite else { return nil }
        return CGPoint(x: min(max(nx, 0), 1), y: min(max(ny, 0), 1))
    }

    /// Projects a normalized `0...1` cursor back into stage view coordinates.
    public func stagePoint(
        fromNormalized norm: CGPoint,
        content: CGSize,
        in stage: CGSize
    ) -> CGPoint {
        let fit = Self.aspectFitRect(content: content, in: stage)
        guard fit.width > 0, fit.height > 0 else {
            return CGPoint(x: stage.width * 0.5, y: stage.height * 0.5)
        }
        let center = CGPoint(x: stage.width * 0.5, y: stage.height * 0.5)
        let fitX = fit.minX + min(max(norm.x, 0), 1) * fit.width
        let fitY = fit.minY + min(max(norm.y, 0), 1) * fit.height
        return CGPoint(
            x: (fitX - center.x) * scale + center.x + offset.width,
            y: (fitY - center.y) * scale + center.y + offset.height
        )
    }

    /// Applies relative finger drag delta to a normalized trackpad cursor.
    public static func applyTrackpadDelta(
        current: CGPoint,
        delta: CGSize,
        content: CGSize,
        in stage: CGSize,
        scale: CGFloat,
        sensitivity: CGFloat = 1.35
    ) -> CGPoint {
        let fit = aspectFitRect(content: content, in: stage)
        let denomX = max(1, fit.width * max(scale, 1))
        let denomY = max(1, fit.height * max(scale, 1))
        let nx = min(max(current.x + (delta.width * sensitivity) / denomX, 0), 1)
        let ny = min(max(current.y + (delta.height * sensitivity) / denomY, 0), 1)
        return CGPoint(x: nx, y: ny)
    }
}

// MARK: - Fit to Phone Planner

public struct ScreenPhoneFitTarget: Equatable, Sendable {
    public var width: Int
    public var height: Int
    public var scale: Double

    public init(width: Int, height: Int, scale: Double) {
        self.width = width
        self.height = height
        self.scale = scale
    }
}

public enum ScreenPhoneFitDecision: Equatable, Sendable {
    case enable(ScreenPhoneFitTarget)
    case disable
}

/// Pure state machine computing debounced `phone_display` requests from safe-area stage geometry.
public struct ScreenPhoneFitPlanner: Equatable, Sendable {
    public static let minLogicalSide: Int = 200
    public static let maxLogicalSide: Int = 2000
    public static let calmDebounceMs: Int = 600
    public static let busyDebounceMs: Int = 3_000
    public static let busyWindowSeconds: Double = 4.0

    public private(set) var lastSent: ScreenPhoneFitTarget??
    private var lastSentAt: Date?
    private var lastChangeAt: Date?
    private var busy = false

    public init() {}

    /// Computes an even-dimension target capped at `maxLogicalSide` (matching macOS 2x 4096px limit).
    public static func computeTarget(stageSize: CGSize, screenScale: Double) -> ScreenPhoneFitTarget? {
        guard stageSize.width.isFinite, stageSize.height.isFinite,
              stageSize.width >= CGFloat(minLogicalSide), stageSize.height >= CGFloat(minLogicalSide)
        else {
            return nil
        }
        let maxDim = max(stageSize.width, stageSize.height)
        let clampFactor = maxDim > CGFloat(maxLogicalSide) ? CGFloat(maxLogicalSide) / maxDim : 1.0
        let rawW = Int((stageSize.width * clampFactor).rounded())
        let rawH = Int((stageSize.height * clampFactor).rounded())
        let evenW = max(minLogicalSide, rawW - (rawW % 2))
        let evenH = max(minLogicalSide, rawH - (rawH % 2))
        let normalizedScale = min(max(screenScale.isFinite ? screenScale : 2.0, 1.0), 3.0)
        return ScreenPhoneFitTarget(width: evenW, height: evenH, scale: normalizedScale)
    }

    public mutating func debounceDelayMs(now: Date = Date()) -> Int {
        let sentRecently = lastSentAt.map { now.timeIntervalSince($0) < Self.busyWindowSeconds } ?? false
        let moving = busy && (lastChangeAt.map { now.timeIntervalSince($0) < Self.busyWindowSeconds } ?? false)
        busy = sentRecently || moving
        lastChangeAt = now
        return busy ? Self.busyDebounceMs : Self.calmDebounceMs
    }

    /// Returns the next `phone_display` message to transmit, or `nil` if nothing should be sent.
    public mutating func evaluate(
        enabled: Bool,
        supported: Bool,
        stageSize: CGSize,
        screenScale: Double,
        keyboardVisible: Bool,
        hostActive: Bool = false,
        now: Date = Date()
    ) -> ScreenPhoneFitDecision? {
        guard supported else { return nil }
        if !enabled {
            switch lastSent {
            case .some(.some):
                lastSent = .some(nil)
                return .disable
            case .none where hostActive:
                lastSent = .some(nil)
                return .disable
            default:
                return nil
            }
        }
        guard let target = Self.computeTarget(stageSize: stageSize, screenScale: screenScale) else {
            return nil
        }
        // When the software keyboard raises/lowers, only stage height changes; hold off reshaping
        // the Mac virtual display until the keyboard dismisses to avoid focus-loss loops.
        if keyboardVisible, case .some(.some(let previous)) = lastSent,
           abs(previous.width - target.width) <= 2
        {
            return nil
        }
        if case .some(.some(let previous)) = lastSent, previous == target {
            return nil
        }
        lastSent = .some(target)
        lastSentAt = now
        return .enable(target)
    }

    public mutating func resetForReconnect() {
        lastSent = nil
    }
}

// MARK: - Sticky Modifiers

public enum ScreenStickyHold: Equatable, Sendable {
    case off
    case once
    case locked
}

public enum ScreenModifierBarKey: String, CaseIterable, Identifiable, Sendable {
    case cmd
    case alt
    case ctrl
    case shift

    public var id: String { rawValue }

    public var glyph: String {
        switch self {
        case .cmd: "⌘"
        case .alt: "⌥"
        case .ctrl: "⌃"
        case .shift: "⇧"
        }
    }

    public var wireModifier: ScreenKeyModifier {
        switch self {
        case .cmd: .cmd
        case .alt: .alt
        case .ctrl: .ctrl
        case .shift: .shift
        }
    }
}

/// 3-state sticky modifier model (`off -> once -> locked -> off`) for `ScreenQuickRow`.
public struct ScreenStickyModifiers: Equatable, Sendable {
    private var states: [ScreenModifierBarKey: ScreenStickyHold] = [:]

    public init() {}

    public func hold(for key: ScreenModifierBarKey) -> ScreenStickyHold {
        states[key] ?? .off
    }

    public mutating func tap(_ key: ScreenModifierBarKey) {
        switch hold(for: key) {
        case .off: states[key] = .once
        case .once: states[key] = .locked
        case .locked: states[key] = .off
        }
    }

    public var activeWireModifiers: [ScreenKeyModifier] {
        ScreenModifierBarKey.allCases.compactMap { key in
            hold(for: key) == .off ? nil : key.wireModifier
        }
    }

    public var hasActive: Bool {
        !activeWireModifiers.isEmpty
    }

    public mutating func consumeOneShot() {
        for key in ScreenModifierBarKey.allCases where states[key] == .once {
            states[key] = .off
        }
    }

    public mutating func clearAll() {
        states.removeAll()
    }
}

// MARK: - Window Helpers & HUD Formatting

public enum ScreenWindowHelpers {
    public static func frontWindow(in windows: [ScreenWindowSummary]) -> ScreenWindowSummary? {
        windows.first(where: \.focused) ?? windows.first
    }

    /// Returns the most recently used window belonging to a different app (matching macOS ⌘Tab).
    public static func previousWindow(in windows: [ScreenWindowSummary]) -> ScreenWindowSummary? {
        guard let front = frontWindow(in: windows) else { return nil }
        let frontAppKey = front.bundleId ?? front.app
        return windows.first { win in
            win.id != front.id && (win.bundleId ?? win.app) != frontAppKey
        }
    }

    public static func bringForward(_ windows: [ScreenWindowSummary], windowId: UInt32) -> [ScreenWindowSummary] {
        guard let index = windows.firstIndex(where: { $0.id == windowId }) else { return windows }
        var copy = windows
        var chosen = copy.remove(at: index)
        chosen.focused = true
        for i in copy.indices { copy[i].focused = false }
        return [chosen] + copy
    }
}

/// Validates and decodes base64 PNG app icons attached to `ScreenWindowSummary.icon`.
public enum ScreenWindowIconDecoder {
    public static let pngSignature: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
    public static let ihdrChunkType: [UInt8] = [0x49, 0x48, 0x44, 0x52]
    public static let minDecodedBytes: Int = 24
    public static let maxDecodedBytes: Int = 16 * 1024
    public static let maxPixelDimension: UInt32 = 256
    public static let minBase64Length: Int = 32
    public static let maxBase64Length: Int = ((maxDecodedBytes + 2) / 3) * 4

    public static func decodePNGData(from base64: String?) -> Data? {
        guard let raw = base64 else { return nil }
        let utf8 = raw.utf8
        let utf8Count = utf8.count
        guard utf8Count >= minBase64Length,
              utf8Count <= maxBase64Length,
              utf8Count % 4 == 0
        else {
            return nil
        }
        guard utf8.allSatisfy({ b in
            (b >= 65 && b <= 90)
                || (b >= 97 && b <= 122)
                || (b >= 48 && b <= 57)
                || b == 43
                || b == 47
                || b == 61
        }) else {
            return nil
        }
        guard let data = Data(base64Encoded: raw),
              data.count >= minDecodedBytes,
              data.count <= maxDecodedBytes,
              data.starts(with: pngSignature)
        else {
            return nil
        }
        let base = data.startIndex
        guard data[data.index(base, offsetBy: 12)..<data.index(base, offsetBy: 16)]
            .elementsEqual(ihdrChunkType)
        else {
            return nil
        }
        let width = readUInt32BE(data, offset: 16)
        let height = readUInt32BE(data, offset: 20)
        guard width >= 1, width <= maxPixelDimension,
              height >= 1, height <= maxPixelDimension
        else {
            return nil
        }
        return data
    }

    private static func readUInt32BE(_ data: Data, offset: Int) -> UInt32 {
        let idx = data.index(data.startIndex, offsetBy: offset)
        return (UInt32(data[idx]) << 24)
            | (UInt32(data[data.index(idx, offsetBy: 1)]) << 16)
            | (UInt32(data[data.index(idx, offsetBy: 2)]) << 8)
            | UInt32(data[data.index(idx, offsetBy: 3)])
    }
}

public enum ScreenHudFormatter {
    public static func bitrate(_ kbps: Double) -> String {
        guard kbps.isFinite, kbps > 0 else { return "0 kbps" }
        if kbps >= 1_000 {
            return String(format: "%.1f Mbps", kbps / 1_000.0)
        }
        return "\(Int(kbps.rounded())) kbps"
    }

    public static func codecLabel(_ codec: ScreenCodecId) -> String {
        switch codec {
        case .h265444: "HEVC 4:4:4"
        case .h265: "HEVC"
        case .h264High, .h264Conhigh: "H.264 High"
        case .h264Main: "H.264 Main"
        case .h264Baseline: "H.264"
        case .jpeg: "JPEG"
        }
    }

    public static func summaryLine(
        stats: ScreenHostRtcStatsPayload?,
        fallbackCodec: ScreenCodecId = .jpeg
    ) -> String {
        guard let stats else { return codecLabel(fallbackCodec) }
        var parts: [String] = [
            "\(Int(stats.fps.rounded())) fps",
            bitrate(stats.kbps),
        ]
        if let rtt = stats.rttMs, rtt.isFinite, rtt >= 0 {
            parts.append("\(Int(rtt.rounded())) ms")
        }
        parts.append(codecLabel(stats.codec))
        return parts.joined(separator: " · ")
    }
}
