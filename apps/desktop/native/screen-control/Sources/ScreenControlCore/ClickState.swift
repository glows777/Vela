import CoreGraphics
import Foundation

public enum MouseButton: String, Codable, Equatable, Sendable {
    case left
    case right
    case middle

    public var cgButton: CGMouseButton {
        switch self {
        case .left: return .left
        case .right: return .right
        case .middle: return .center
        }
    }

    public var fieldValue: Int64 {
        switch self {
        case .left: return 0
        case .right: return 1
        case .middle: return 2
        }
    }

    public var downType: CGEventType {
        switch self {
        case .left: return .leftMouseDown
        case .right: return .rightMouseDown
        case .middle: return .otherMouseDown
        }
    }

    public var upType: CGEventType {
        switch self {
        case .left: return .leftMouseUp
        case .right: return .rightMouseUp
        case .middle: return .otherMouseUp
        }
    }

    public var draggedType: CGEventType {
        switch self {
        case .left: return .leftMouseDragged
        case .right: return .rightMouseDragged
        case .middle: return .otherMouseDragged
        }
    }
}

public enum PointerAction: String, Codable, Equatable, Sendable {
    case move
    case down
    case up
    case click
    case double
    case right
    case middle
}

/// Pure, deterministic click-state and held-button tracker.
/// Handles multi-click escalation (1 -> 2 -> 3), `fresh` sequence reset
/// (for touch tap-then-drag without triggering word selection), and stale
/// held-button cleanup when a drag ends without an explicit `.up`.
public struct ClickStateTracker: Equatable, Sendable {
    public private(set) var lastPoint: CGPoint = .zero
    public private(set) var heldButton: MouseButton?
    public private(set) var lastClickAt: TimeInterval = 0
    public private(set) var lastClickPoint: CGPoint = .zero
    public private(set) var clickState: Int = 1
    public let maxDistance: CGFloat

    public init(maxDistance: CGFloat = 4) {
        self.maxDistance = maxDistance
    }

    /// Computes next clickState (`1..3`) for a click/down at `point` and `now`.
    /// When `fresh` is true, always resets `clickState` to 1.
    public mutating func registerPress(
        at point: CGPoint,
        now: TimeInterval,
        doubleClickInterval: TimeInterval,
        fresh: Bool = false
    ) -> Int {
        if fresh {
            clickState = 1
            lastClickAt = now
            lastClickPoint = point
            return 1
        }
        let within = (now - lastClickAt) < doubleClickInterval
            && abs(point.x - lastClickPoint.x) < maxDistance
            && abs(point.y - lastClickPoint.y) < maxDistance
        clickState = within ? min(clickState + 1, 3) : 1
        lastClickAt = now
        lastClickPoint = point
        return clickState
    }

    public mutating func recordDoubleClick(at point: CGPoint, now: TimeInterval) {
        clickState = 2
        lastClickAt = now
        lastClickPoint = point
    }

    public mutating func updateLastPoint(_ point: CGPoint) {
        lastPoint = point
    }

    public mutating func setHeldButton(_ button: MouseButton?) {
        heldButton = button
    }

    /// Pops and returns any orphaned held button that needs a synthetic `.up`
    /// before starting a new press/click or on stdin EOF shutdown.
    public mutating func takeStaleHeldButton() -> (button: MouseButton, point: CGPoint, clicks: Int)? {
        guard let held = heldButton else { return nil }
        heldButton = nil
        return (held, lastPoint, clickState)
    }
}
