import Foundation
import JavaScriptCore
import os
import VelaProtocol

// MARK: - Native Apple JavaScriptCore Sandbox (iOS 26 & macOS, Zero WKWebView, Zero Third-Party Deps)

internal struct SandboxRenderPayload: Decodable {
    let tree: VelaUiTree?
    let actions: [VelaUiAction]?
    let changed: Bool?
}

/// Executes compiled `vela-ui` ES2023 programs inside an isolated Apple `JSVirtualMachine` +
/// `JSContext` on a dedicated serial background `DispatchQueue`.
///
/// Guarantees:
/// - Zero `WKWebView`, zero third-party packages, zero host/network/filesystem globals.
/// - Runs the exact canonical `VELA_UI_RUNTIME_SOURCE` shared with Desktop.
/// - Hot-swap `useState` preservation across streaming code updates (zero slider snap-back)
///   plus Last-Known-Good fallback for transient streaming runtime errors.
/// - Strict user-gesture enforcement (`inUserEvent` gate + Swift-side `validateVelaUiActions`).
/// - Watchdog deadline protection and explicit VM + timer disposal on teardown.
public final class IntelligentUISandbox: @unchecked Sendable {
    public typealias TimerUpdateHandler = @Sendable (VelaUiRenderResult) -> Void

    private static let watchdogQueue = DispatchQueue(
        label: "si.velab.Vela.iui.watchdog",
        qos: .userInitiated,
        attributes: .concurrent
    )

    private let instanceId: String
    private let timeoutMs: Int
    private let queue: DispatchQueue
    private let core: SandboxCore
    private let abortedFlag = OSAllocatedUnfairLock(initialState: false)
    private let deadlineState = OSAllocatedUnfairLock<ExecutionDeadline>(initialState: ExecutionDeadline())

    public init(
        instanceId: String,
        runtimeSource: String? = nil,
        timeoutMs: Int = 500,
        onTimerUpdate: TimerUpdateHandler? = nil
    ) {
        self.instanceId = instanceId
        self.timeoutMs = max(25, timeoutMs)
        let queue = DispatchQueue(label: "si.velab.Vela.iui.sandbox.\(instanceId)", qos: .userInitiated)
        self.queue = queue
        self.core = SandboxCore(
            instanceId: instanceId,
            initialRuntimeSource: runtimeSource,
            timeoutMs: self.timeoutMs,
            queue: queue,
            abortedFlag: self.abortedFlag,
            deadlineState: self.deadlineState,
            onTimerUpdate: onTimerUpdate
        )
    }

    deinit {
        abortedFlag.withLock { $0 = true }
        let coreRef = self.core
        queue.async {
            coreRef.disposeOnQueue(runGuestCleanup: true)
        }
    }

    /// Evaluates compiled ES2023 component code inside the persistent VM, preserving `dirty`
    /// `useState` slots across streaming hot-swaps and latching the last valid tree when
    /// `streaming == true` encounters a transient runtime error.
    public func render(
        compiledCode: String,
        runtimeSource: String? = nil,
        streaming: Bool
    ) async -> VelaUiRenderResult {
        if isAborted {
            return VelaUiRenderResult(
                instanceId: instanceId,
                status: .error,
                tree: nil,
                error: VelaUiError(
                    code: .instanceNotFound,
                    message: "Interactive view session has been closed."
                )
            )
        }
        return await runWithWatchdog { core in
            core.renderOnQueue(
                compiledCode: compiledCode,
                runtimeSource: runtimeSource,
                streaming: streaming
            )
        }
    }

    /// Invokes a previously registered UI event handler under the explicit user-gesture gate.
    public func dispatch(
        handlerId: String,
        args: [VelaUiPropValue] = []
    ) async -> VelaUiRenderResult {
        if isAborted {
            return VelaUiRenderResult(
                instanceId: instanceId,
                status: .error,
                tree: nil,
                error: VelaUiError(
                    code: .instanceNotFound,
                    message: "Interactive view session has been closed."
                )
            )
        }
        return await runWithWatchdog { core in
            core.dispatchOnQueue(handlerId: handlerId, args: args)
        }
    }

    /// Rebinds the timer callback when sandbox ownership transfers from a live preview
    /// controller to a committed turn controller.
    public func setTimerUpdateHandler(_ handler: TimerUpdateHandler?) {
        core.setTimerUpdateHandler(handler)
    }

    /// Explicitly disposes the VM context, effect cleanups, and all active timers.
    public func dispose() async {
        abortedFlag.withLock { $0 = true }
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let coreRef = self.core
            queue.async {
                coreRef.disposeOnQueue(runGuestCleanup: true)
                continuation.resume()
            }
        }
    }

    /// Fire-and-forget teardown safe to invoke from SwiftUI `onDisappear`.
    public func disposeInBackground() {
        abortedFlag.withLock { $0 = true }
        let coreRef = self.core
        queue.async {
            coreRef.disposeOnQueue(runGuestCleanup: true)
        }
    }

    private var isAborted: Bool {
        abortedFlag.withLock { $0 }
    }

    private func runWithWatchdog(
        _ work: @escaping @Sendable (SandboxCore) -> VelaUiRenderResult
    ) async -> VelaUiRenderResult {
        let instanceId = self.instanceId
        let timeoutMs = self.timeoutMs
        let coreRef = self.core
        let abortedFlag = self.abortedFlag
        let deadlineState = self.deadlineState

        return await withCheckedContinuation { continuation in
            let settled = OSAllocatedUnfairLock(initialState: false)
            let timer = DispatchSource.makeTimerSource(queue: Self.watchdogQueue)
            let claimResult: @Sendable () -> Bool = {
                let won = settled.withLock { already -> Bool in
                    if already { return false }
                    already = true
                    return true
                }
                timer.cancel()
                return won
            }
            // Watchdog grace sits slightly above the cooperative JS tick budget so cooperative
            // `__velaTick()` interrupts and unwinds the VM thread cleanly first.
            timer.schedule(deadline: .now() + .milliseconds(timeoutMs + 80))
            timer.setEventHandler {
                guard claimResult() else { return }
                abortedFlag.withLock { $0 = true }
                deadlineState.withLock { $0.exceeded = true }
                continuation.resume(
                    returning: VelaUiRenderResult(
                        instanceId: instanceId,
                        status: .error,
                        tree: nil,
                        error: VelaUiError(
                            code: .timeout,
                            message: "Interactive view exceeded the \(timeoutMs) ms execution budget."
                        )
                    )
                )
            }
            timer.resume()

            queue.async {
                if abortedFlag.withLock({ $0 }) {
                    coreRef.disposeOnQueue(runGuestCleanup: false)
                    if claimResult() {
                        continuation.resume(
                            returning: VelaUiRenderResult(
                                instanceId: instanceId,
                                status: .error,
                                tree: nil,
                                error: VelaUiError(
                                    code: .instanceNotFound,
                                    message: "Interactive view session has been closed."
                                )
                            )
                        )
                    }
                    return
                }
                let result = work(coreRef)
                if abortedFlag.withLock({ $0 }) { coreRef.disposeOnQueue(runGuestCleanup: false) }
                if claimResult() { continuation.resume(returning: result) }
            }
        }
    }
}
