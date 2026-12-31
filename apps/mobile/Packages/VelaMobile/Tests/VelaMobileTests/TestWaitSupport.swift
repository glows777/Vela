import Foundation

/// Deterministic deadline-based wait helper for async Swift tests, avoiding scattered blind sleeps.
enum TestWaitSupport {
    static func waitUntil(
        timeout: Duration = .seconds(2),
        pollInterval: Duration = .milliseconds(5),
        condition: @Sendable () -> Bool
    ) async throws -> Bool {
        let deadline = ContinuousClock.now + timeout
        while !condition() {
            if ContinuousClock.now >= deadline { return false }
            try await Task.sleep(for: pollInterval)
        }
        return true
    }

    @MainActor
    static func waitUntilMainActor(
        timeout: Duration = .seconds(2),
        pollInterval: Duration = .milliseconds(5),
        condition: @MainActor () -> Bool
    ) async throws -> Bool {
        let deadline = ContinuousClock.now + timeout
        while !condition() {
            if ContinuousClock.now >= deadline { return false }
            try await Task.sleep(for: pollInterval)
        }
        return true
    }
}
