import Foundation
import Observation
import VelaProtocol

/// Unified `@MainActor` FIFO action queue coordinator for Intelligent UI `sendToAgent` dispatches
/// across Projects v3 Main Channel messages, Thread messages, and Thread Session steers.
/// Enforces byte/depth bounds, scope-switch cancellation, busy pausing, and fail-fast drain clearing.
@MainActor
@Observable
public final class ProjectIntelligentUiActionQueue {
    private var queue = ProjectIntelligentUiSendQueue()
    public private(set) var isDraining = false
    public private(set) var activeScopeKey = ""

    public var isEmpty: Bool { queue.isEmpty }
    public var count: Int { queue.count }

    public init() {}

    /// Synchronizes the active scope key (project slug or `slug::threadId`) and clears
    /// stale queued actions whenever the scope changes to a different target.
    @discardableResult
    public func syncScope(_ nextScopeKey: String) -> Bool {
        let changed = !activeScopeKey.isEmpty && activeScopeKey != nextScopeKey
        activeScopeKey = nextScopeKey
        if changed {
            queue.clear()
        }
        return changed
    }

    public func clear() {
        queue.clear()
    }

    /// Enqueues a single Intelligent UI action payload when `canSend` is true.
    /// Invokes `onOverflow` if the bounded queue is full and `onEnqueued` to trigger draining.
    @discardableResult
    public func enqueue(
        _ text: String,
        canSend: Bool,
        maxBytes: Int = VelaUiLimits.maxActionTextBytes,
        onOverflow: () -> Void = {},
        onEnqueued: () -> Void = {}
    ) -> ProjectIntelligentUiSendQueue.EnqueueResult? {
        guard canSend else { return nil }
        let outcome = queue.enqueue(text, maxBytes: maxBytes)
        switch outcome {
        case .enqueued:
            onEnqueued()
        case .droppedFull:
            onOverflow()
        case .ignoredEmpty, .rejectedTooLarge:
            break
        }
        return outcome
    }

    /// Starts draining queued items sequentially while the scope remains unchanged,
    /// `canSend()` holds, and `!isBusy()`. Any thrown error clears the remaining queue
    /// for the active scope and invokes `onError`.
    public func drainIfReady(
        scopeKey: String,
        canSend: @escaping @MainActor () -> Bool,
        isBusy: @escaping @MainActor () -> Bool,
        perform: @escaping @MainActor (String) async throws -> Bool,
        onError: @escaping @MainActor (Error) -> Void = { _ in },
        onDrainedStateChange: @escaping @MainActor () -> Void = {}
    ) {
        guard !isDraining, !isBusy(), canSend(), !queue.isEmpty else { return }
        isDraining = true
        activeScopeKey = scopeKey
        Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                self.isDraining = false
                onDrainedStateChange()
            }
            while self.activeScopeKey == scopeKey,
                canSend(),
                !isBusy(),
                let next = self.queue.popNext()
            {
                do {
                    let succeeded = try await perform(next)
                    if !succeeded {
                        if self.activeScopeKey == scopeKey {
                            self.queue.clear()
                        }
                        return
                    }
                } catch {
                    if self.activeScopeKey == scopeKey {
                        self.queue.clear()
                        onError(error)
                    }
                    return
                }
            }
        }
    }
}
