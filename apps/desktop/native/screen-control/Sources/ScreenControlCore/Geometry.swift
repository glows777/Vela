import CoreGraphics
import Foundation

public struct RectDTO: Codable, Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }

    public init(_ rect: CGRect) {
        self.x = Double(rect.origin.x)
        self.y = Double(rect.origin.y)
        self.width = Double(rect.size.width)
        self.height = Double(rect.size.height)
    }

    public var cgRect: CGRect {
        CGRect(x: x, y: y, width: width, height: height)
    }
}

public struct TargetBounds: Equatable, Sendable {
    public let displayId: CGDirectDisplayID
    public let bounds: CGRect
    public let isWindow: Bool

    public init(displayId: CGDirectDisplayID, bounds: CGRect, isWindow: Bool = false) {
        self.displayId = displayId
        self.bounds = bounds
        self.isWindow = isWindow
    }
}

/// Pure normalized coordinate geometry mapper (0...1 -> global CoreGraphics points).
public enum CoordinateMapper {
    public static func clampUnit(_ value: Double) -> Double {
        guard value.isFinite else { return 0 }
        return min(max(value, 0), 1)
    }

    public static func isValidBounds(_ rect: CGRect) -> Bool {
        rect.origin.x.isFinite &&
            rect.origin.y.isFinite &&
            rect.size.width.isFinite &&
            rect.size.height.isFinite &&
            rect.size.width > 0 &&
            rect.size.height > 0
    }

    /// Resolves effective bounds in strict precedence:
    /// 1. Explicit valid `windowBounds` (single-window remote control mode)
    /// 2. Requested `displayBounds` when positive and finite
    /// 3. Fallback `mainDisplayBounds` (guards against unplugged / removed displays reporting CGRect.zero)
    public static func resolveBounds(
        windowBounds: CGRect?,
        requestedDisplayId: CGDirectDisplayID?,
        displayBoundsLookup: (CGDirectDisplayID) -> CGRect,
        mainDisplayId: CGDirectDisplayID,
        mainDisplayBounds: CGRect
    ) -> TargetBounds {
        if let wb = windowBounds, isValidBounds(wb) {
            return TargetBounds(
                displayId: requestedDisplayId ?? mainDisplayId,
                bounds: wb,
                isWindow: true
            )
        }
        if let reqId = requestedDisplayId, reqId != 0 {
            let db = displayBoundsLookup(reqId)
            if isValidBounds(db) {
                return TargetBounds(displayId: reqId, bounds: db, isWindow: false)
            }
        }
        return TargetBounds(displayId: mainDisplayId, bounds: mainDisplayBounds, isWindow: false)
    }

    /// Maps normalized `(fx, fy)` in `0...1` to global CG points (top-left origin).
    public static func mapNormalized(fx: Double, fy: Double, into bounds: CGRect) -> CGPoint {
        let cx = clampUnit(fx)
        let cy = clampUnit(fy)
        return CGPoint(
            x: bounds.minX + cx * bounds.width,
            y: bounds.minY + cy * bounds.height
        )
    }

    /// Safely clamps an arbitrary `Double` into `Int32` range without trapping on
    /// NaN, infinity, or out-of-Int64 values (e.g. `1e20`).
    public static func clampInt32(_ value: Double) -> Int32 {
        guard value.isFinite else { return 0 }
        let rounded = value.rounded()
        if rounded >= Double(Int32.max) { return Int32.max }
        if rounded <= Double(Int32.min) { return Int32.min }
        return Int32(rounded)
    }
}
