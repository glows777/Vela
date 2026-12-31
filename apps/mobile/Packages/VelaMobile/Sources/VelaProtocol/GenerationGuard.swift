import Foundation

/// Monotonic generation guard for isolating async refreshes and mutations against
/// out-of-order responses, task cancellation, and target/host switches.
public struct GenerationGuard: Sendable, Equatable {
    public struct Token: Sendable, Equatable, Hashable, Comparable {
        public let rawValue: UInt64

        public init(rawValue: UInt64) {
            self.rawValue = rawValue
        }

        public static func < (lhs: Token, rhs: Token) -> Bool {
            lhs.rawValue < rhs.rawValue
        }
    }

    public private(set) var current: Token

    public init(initial: UInt64 = 0) {
        self.current = Token(rawValue: initial)
    }

    /// Advances the monotonic generation and returns the newly active token.
    @discardableResult
    public mutating func next() -> Token {
        current = Token(rawValue: current.rawValue &+ 1)
        return current
    }

    /// Invalidates all previously issued tokens without capturing the new token.
    public mutating func invalidate() {
        _ = next()
    }

    /// Returns `true` when `token` matches the active generation.
    public func isCurrent(_ token: Token) -> Bool {
        token == current
    }

    /// Returns `true` when the current task is not cancelled and `token` matches the active generation.
    public func isCurrentAndActive(_ token: Token) -> Bool {
        !Task.isCancelled && token == current
    }
}

/// Keyed collection of independent `GenerationGuard` counters (for per-terminal watch tokens, etc.).
public struct KeyedGenerationGuard<Key: Hashable & Sendable>: Sendable, Equatable {
    private var guards: [Key: GenerationGuard] = [:]

    public init() {}

    @discardableResult
    public mutating func next(for key: Key) -> GenerationGuard.Token {
        var entry = guards[key] ?? GenerationGuard()
        let token = entry.next()
        guards[key] = entry
        return token
    }

    public func current(for key: Key) -> GenerationGuard.Token? {
        guards[key]?.current
    }

    public func isCurrent(_ token: GenerationGuard.Token, for key: Key) -> Bool {
        guards[key]?.isCurrent(token) == true
    }

    public mutating func invalidate(for key: Key) {
        _ = next(for: key)
    }

    public mutating func removeAll() {
        guards.removeAll()
    }
}
