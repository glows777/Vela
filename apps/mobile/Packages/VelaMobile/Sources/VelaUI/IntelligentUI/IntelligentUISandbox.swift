import Foundation
import JavaScriptCore
import os
import VelaProtocol

// MARK: - Native Apple JavaScriptCore Sandbox (iOS 26 & macOS, Zero WKWebView, Zero Third-Party Deps)

private struct SandboxRenderPayload: Decodable {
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
            // Watchdog grace sits slightly above the cooperative JS tick budget so cooperative
            // `__velaTick()` interrupts and unwinds the VM thread cleanly first.
            timer.schedule(deadline: .now() + .milliseconds(timeoutMs + 80))
            timer.setEventHandler {
                let won = settled.withLock { already -> Bool in
                    if already { return false }
                    already = true
                    return true
                }
                timer.cancel()
                guard won else { return }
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
                    let won = settled.withLock { already -> Bool in
                        if already { return false }
                        already = true
                        return true
                    }
                    timer.cancel()
                    if won {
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

                if abortedFlag.withLock({ $0 }) {
                    coreRef.disposeOnQueue(runGuestCleanup: false)
                }

                let won = settled.withLock { already -> Bool in
                    if already { return false }
                    already = true
                    return true
                }
                timer.cancel()
                if won {
                    continuation.resume(returning: result)
                }
            }
        }
    }
}

// MARK: - Queue-Confined JSContext Core

private struct ExecutionDeadline: Sendable {
    var deadline: CFAbsoluteTime = .greatestFiniteMagnitude
    var exceeded: Bool = false
}

private final class SandboxCore: @unchecked Sendable {
    private let instanceId: String
    private let timeoutMs: Int
    private let queue: DispatchQueue
    private let abortedFlag: OSAllocatedUnfairLock<Bool>
    private let deadlineState: OSAllocatedUnfairLock<ExecutionDeadline>
    private let onTimerUpdateLock: OSAllocatedUnfairLock<IntelligentUISandbox.TimerUpdateHandler?>

    private var initialRuntimeSource: String?
    private var vm: JSVirtualMachine?
    private var context: JSContext?
    private var bridge: JSValue?
    private var lastExceptionMessage: String?
    private var timers: [Int: DispatchSourceTimer] = [:]
    private var lastGoodTree: VelaUiTree?
    private var lastCompiledCode: String?
    private var disposed = false

    init(
        instanceId: String,
        initialRuntimeSource: String?,
        timeoutMs: Int,
        queue: DispatchQueue,
        abortedFlag: OSAllocatedUnfairLock<Bool>,
        deadlineState: OSAllocatedUnfairLock<ExecutionDeadline>,
        onTimerUpdate: IntelligentUISandbox.TimerUpdateHandler?
    ) {
        self.instanceId = instanceId
        self.initialRuntimeSource = initialRuntimeSource
        self.timeoutMs = timeoutMs
        self.queue = queue
        self.abortedFlag = abortedFlag
        self.deadlineState = deadlineState
        self.onTimerUpdateLock = OSAllocatedUnfairLock(initialState: onTimerUpdate)
    }

    func setTimerUpdateHandler(_ handler: IntelligentUISandbox.TimerUpdateHandler?) {
        onTimerUpdateLock.withLock { $0 = handler }
    }

    private func emitTimerUpdate(_ result: VelaUiRenderResult) {
        let handler = onTimerUpdateLock.withLock { $0 }
        handler?(result)
    }

    func renderOnQueue(
        compiledCode: String,
        runtimeSource: String?,
        streaming: Bool
    ) -> VelaUiRenderResult {
        guard !disposed, !abortedFlag.withLock({ $0 }) else {
            return errorResult(.instanceNotFound, "Interactive view session has been closed.")
        }

        if let runtimeSource, !runtimeSource.isEmpty, initialRuntimeSource == nil {
            initialRuntimeSource = runtimeSource
        }

        if bridge == nil {
            guard let source = runtimeSource ?? initialRuntimeSource, !source.isEmpty else {
                return errorResult(.runtimeError, "Interactive view runtime is not initialized.")
            }
            if let initError = bootstrapOnQueue(runtimeSource: source) {
                return VelaUiRenderResult(instanceId: instanceId, status: .error, tree: nil, error: initError)
            }
        }

        if let existing = lastGoodTree, lastCompiledCode == compiledCode {
            return VelaUiRenderResult(
                instanceId: instanceId,
                status: .ready,
                tree: existing,
                stale: false,
                evalMs: 0
            )
        }

        guard let context, let bridge else {
            return errorResult(.runtimeError, "Interactive view context is unavailable.")
        }

        let started = CFAbsoluteTimeGetCurrent()
        beginBudget(started: started)
        defer { endBudget() }
        lastExceptionMessage = nil
        context.exception = nil

        let guardedCode = IntelligentUILoopGuard.instrument(compiledCode)
        let wrappedFactory = "(function(){\n\"use strict\";\n\(guardedCode)\n})()"
        let fnValue = context.evaluateScript(wrappedFactory, withSourceURL: URL(string: "vela-ui-component.js"))
        let evalMs1 = elapsedMs(since: started)

        if checkBudgetExceeded() {
            return abortOnTimeout(evalMs: evalMs1)
        }
        if let exceptionMsg = consumeException(from: context) {
            let err = classifyJsError(exceptionMsg)
            if err.code == .timeout { return abortOnTimeout(evalMs: evalMs1) }
            return handleRenderFailure(error: err, streaming: streaming, evalMs: evalMs1)
        }
        guard let fnValue, !fnValue.isUndefined, !fnValue.isNull else {
            let err = VelaUiError(
                code: .runtimeError,
                message: "Interactive view block did not evaluate to a component function."
            )
            return handleRenderFailure(error: err, streaming: streaming, evalMs: evalMs1)
        }

        let renderOutcome = bridge.invokeMethod("setRenderFn", withArguments: [fnValue])
        let totalEvalMs = elapsedMs(since: started)

        if checkBudgetExceeded() {
            return abortOnTimeout(evalMs: totalEvalMs)
        }
        if let exceptionMsg = consumeException(from: context) {
            let err = classifyJsError(exceptionMsg)
            if err.code == .timeout { return abortOnTimeout(evalMs: totalEvalMs) }
            return handleRenderFailure(error: err, streaming: streaming, evalMs: totalEvalMs)
        }
        guard let jsonString = renderOutcome?.toString(), renderOutcome?.isString == true else {
            let err = VelaUiError(
                code: .runtimeError,
                message: "Interactive view runtime returned an unexpected render payload."
            )
            return handleRenderFailure(error: err, streaming: streaming, evalMs: totalEvalMs)
        }

        do {
            let envelope = try decodePayload(jsonString)
            _ = try validateVelaUiActions(envelope.actions, allowActions: false)
            guard let rawTree = envelope.tree else {
                throw VelaUiValidationError(
                    code: .securityError,
                    message: "SecurityError: Interactive view returned no UI tree."
                )
            }
            let validated = try validateVelaUiTree(rawTree)
            lastGoodTree = validated
            lastCompiledCode = compiledCode
            return VelaUiRenderResult(
                instanceId: instanceId,
                status: .ready,
                tree: validated,
                stale: false,
                evalMs: totalEvalMs
            )
        } catch let validationError as VelaUiValidationError {
            return handleRenderFailure(error: validationError.uiError, streaming: streaming, evalMs: totalEvalMs)
        } catch {
            let err = VelaUiError(code: .securityError, message: "SecurityError: \(error.localizedDescription)")
            return handleRenderFailure(error: err, streaming: streaming, evalMs: totalEvalMs)
        }
    }

    func dispatchOnQueue(handlerId: String, args: [VelaUiPropValue]) -> VelaUiRenderResult {
        guard !disposed, !abortedFlag.withLock({ $0 }), let context, let bridge else {
            return errorResult(.instanceNotFound, "Interactive view instance \"\(instanceId)\" is not active.")
        }

        let argsJson: String
        do {
            let encoded = try JSONEncoder().encode(args)
            guard let text = String(data: encoded, encoding: .utf8) else {
                return errorResult(.runtimeError, "Failed to serialize interaction arguments.")
            }
            argsJson = text
        } catch {
            return errorResult(.runtimeError, "Failed to serialize interaction arguments: \(error.localizedDescription)")
        }

        let started = CFAbsoluteTimeGetCurrent()
        beginBudget(started: started)
        defer { endBudget() }
        lastExceptionMessage = nil
        context.exception = nil

        let outcome = bridge.invokeMethod("dispatch", withArguments: [handlerId, argsJson])
        let evalMs = elapsedMs(since: started)

        if checkBudgetExceeded() {
            return abortOnTimeout(evalMs: evalMs)
        }
        if let exceptionMsg = consumeException(from: context) {
            let err = classifyJsError(exceptionMsg)
            if err.code == .timeout { return abortOnTimeout(evalMs: evalMs) }
            return VelaUiRenderResult(instanceId: instanceId, status: .error, tree: nil, error: err, evalMs: evalMs)
        }
        guard let jsonString = outcome?.toString(), outcome?.isString == true else {
            return errorResult(.runtimeError, "Interactive view runtime returned an unexpected dispatch payload.", evalMs: evalMs)
        }

        do {
            let envelope = try decodePayload(jsonString)
            guard let rawTree = envelope.tree else {
                throw VelaUiValidationError(
                    code: .securityError,
                    message: "SecurityError: Interactive view returned no UI tree."
                )
            }
            let validatedTree = try validateVelaUiTree(rawTree)
            let validatedActions = try validateVelaUiActions(envelope.actions, allowActions: true)
            lastGoodTree = validatedTree
            return VelaUiRenderResult(
                instanceId: instanceId,
                status: .ready,
                tree: validatedTree,
                stale: false,
                actions: validatedActions.isEmpty ? nil : validatedActions,
                evalMs: evalMs
            )
        } catch let validationError as VelaUiValidationError {
            return VelaUiRenderResult(
                instanceId: instanceId,
                status: .error,
                tree: nil,
                error: validationError.uiError,
                evalMs: evalMs
            )
        } catch {
            return errorResult(.securityError, "SecurityError: \(error.localizedDescription)", evalMs: evalMs)
        }
    }

    func disposeOnQueue(runGuestCleanup: Bool) {
        if disposed { return }
        disposed = true
        clearAllTimersOnQueue()

        if runGuestCleanup, let context, let bridge {
            lastExceptionMessage = nil
            context.exception = nil
            _ = bridge.invokeMethod("dispose", withArguments: [])
            context.exception = nil
            lastExceptionMessage = nil
        }

        bridge = nil
        context = nil
        vm = nil
        lastGoodTree = nil
        lastCompiledCode = nil
    }

    // MARK: - Private Bootstrap, Timers & Classification

    private func bootstrapOnQueue(runtimeSource: String) -> VelaUiError? {
        guard let vm = JSVirtualMachine(), let ctx = JSContext(virtualMachine: vm) else {
            return VelaUiError(code: .runtimeError, message: "Failed to create isolated JavaScript runtime.")
        }
        ctx.name = "VelaIntelligentUI.\(instanceId)"
        ctx.exceptionHandler = { [weak self] _, exception in
            self?.lastExceptionMessage = Self.extractExceptionString(exception)
        }

        lastExceptionMessage = nil
        ctx.exception = nil

        // Install frozen non-writable, non-configurable cooperative tick guard before runtime/guest code.
        let tickCheckBlock: @convention(block) () -> Bool = { [abortedFlag, deadlineState] in
            if abortedFlag.withLock({ $0 }) { return true }
            let now = CFAbsoluteTimeGetCurrent()
            return deadlineState.withLock { state in
                if state.exceeded || now >= state.deadline {
                    state.exceeded = true
                    return true
                }
                return false
            }
        }
        let tickInstaller = ctx.evaluateScript(
            """
            (function(__hostCheckDeadline) {
              "use strict";
              const _Error = Error;
              let _ticks = 0;
              Object.defineProperty(globalThis, "__velaTick", {
                value: function __velaTick() {
                  if (((_ticks++ & 63) === 0) && __hostCheckDeadline()) {
                    throw new _Error("__VELA_TIMEOUT__: Interactive view exceeded execution budget.");
                  }
                },
                writable: false,
                configurable: false,
                enumerable: false
              });
            })
            """,
            withSourceURL: URL(string: "vela-ui-guard.js")
        )
        guard let tickCheckVal = JSValue(object: tickCheckBlock, in: ctx),
            let tickInstaller, !tickInstaller.isUndefined
        else {
            return VelaUiError(code: .runtimeError, message: "Failed to install cooperative execution guard.")
        }
        _ = tickInstaller.call(withArguments: [tickCheckVal])
        if let errMsg = consumeException(from: ctx) {
            return VelaUiError(code: .runtimeError, message: "Failed to initialize execution guard: \(errMsg)")
        }

        let factory = ctx.evaluateScript(runtimeSource, withSourceURL: URL(string: "vela-ui-runtime.js"))
        if let errMsg = consumeException(from: ctx) {
            return VelaUiError(code: .runtimeError, message: "Failed to initialize runtime: \(errMsg)")
        }
        guard let factory, !factory.isUndefined, !factory.isNull else {
            return VelaUiError(code: .runtimeError, message: "Failed to evaluate runtime factory.")
        }

        let scheduleBlock: @convention(block) (Int, Int, Bool) -> Void = { [weak self] timerId, delayMs, repeatFlag in
            self?.scheduleHostTimerOnQueue(id: timerId, delayMs: delayMs, repeats: repeatFlag)
        }
        let clearBlock: @convention(block) (Int) -> Void = { [weak self] timerId in
            self?.clearHostTimerOnQueue(id: timerId)
        }

        guard let scheduleVal = JSValue(object: scheduleBlock, in: ctx),
            let clearVal = JSValue(object: clearBlock, in: ctx)
        else {
            return VelaUiError(code: .runtimeError, message: "Failed to bind controlled timer bridge.")
        }

        // Host control bridge is retained solely in Swift; never exposed on `globalThis`.
        let bridgeVal = factory.call(withArguments: [scheduleVal, clearVal])
        if let errMsg = consumeException(from: ctx) {
            return VelaUiError(code: .runtimeError, message: "Failed to bootstrap runtime: \(errMsg)")
        }
        guard let bridgeVal, bridgeVal.isObject else {
            return VelaUiError(code: .runtimeError, message: "Runtime factory did not return a bridge object.")
        }

        self.vm = vm
        self.context = ctx
        self.bridge = bridgeVal
        return nil
    }

    private func scheduleHostTimerOnQueue(id: Int, delayMs: Int, repeats: Bool) {
        guard !disposed, !abortedFlag.withLock({ $0 }) else { return }
        if timers[id] == nil, timers.count >= VelaUiLimits.maxTimers {
            if let context {
                let err = JSValue(
                    newErrorFromMessage: "RangeError: Maximum of \(VelaUiLimits.maxTimers) active timers exceeded",
                    in: context
                )
                context.exception = err
            }
            return
        }
        clearHostTimerOnQueue(id: id)

        let clampedMs = max(VelaUiLimits.minTimerDelayMs, delayMs)
        let source = DispatchSource.makeTimerSource(queue: queue)
        if repeats {
            source.schedule(deadline: .now() + .milliseconds(clampedMs), repeating: .milliseconds(clampedMs))
        } else {
            source.schedule(deadline: .now() + .milliseconds(clampedMs), repeating: .never)
        }
        source.setEventHandler { [weak self] in
            self?.fireTimerOnQueue(id: id, repeats: repeats)
        }
        timers[id] = source
        source.resume()
    }

    private func clearHostTimerOnQueue(id: Int) {
        if let existing = timers.removeValue(forKey: id) {
            existing.cancel()
        }
    }

    private func clearAllTimersOnQueue() {
        for (_, timer) in timers {
            timer.cancel()
        }
        timers.removeAll()
    }

    private func fireTimerOnQueue(id: Int, repeats: Bool) {
        guard !disposed, !abortedFlag.withLock({ $0 }), let context, let bridge else { return }
        if !repeats {
            clearHostTimerOnQueue(id: id)
        }

        let started = CFAbsoluteTimeGetCurrent()
        beginBudget(started: started)
        defer { endBudget() }
        lastExceptionMessage = nil
        context.exception = nil

        let outcome = bridge.invokeMethod("runTimer", withArguments: [id])
        let evalMs = elapsedMs(since: started)

        if checkBudgetExceeded() {
            emitTimerUpdate(abortOnTimeout(evalMs: evalMs))
            return
        }
        if let exceptionMsg = consumeException(from: context) {
            let err = classifyJsError(exceptionMsg)
            if err.code == .timeout {
                emitTimerUpdate(abortOnTimeout(evalMs: evalMs))
            } else {
                emitTimerUpdate(
                    VelaUiRenderResult(instanceId: instanceId, status: .error, tree: nil, error: err, evalMs: evalMs)
                )
            }
            return
        }
        guard let jsonString = outcome?.toString(), outcome?.isString == true else { return }

        do {
            let envelope = try decodePayload(jsonString)
            _ = try validateVelaUiActions(envelope.actions, allowActions: false)
            if envelope.changed == true, let rawTree = envelope.tree {
                let validated = try validateVelaUiTree(rawTree)
                lastGoodTree = validated
                emitTimerUpdate(
                    VelaUiRenderResult(
                        instanceId: instanceId,
                        status: .ready,
                        tree: validated,
                        stale: false,
                        evalMs: evalMs
                    )
                )
            }
        } catch let validationError as VelaUiValidationError {
            emitTimerUpdate(
                VelaUiRenderResult(
                    instanceId: instanceId,
                    status: .error,
                    tree: nil,
                    error: validationError.uiError,
                    evalMs: evalMs
                )
            )
        } catch {
            emitTimerUpdate(
                errorResult(.securityError, "SecurityError: \(error.localizedDescription)", evalMs: evalMs)
            )
        }
    }

    private func handleRenderFailure(
        error: VelaUiError,
        streaming: Bool,
        evalMs: Double
    ) -> VelaUiRenderResult {
        // Latch Last-Known-Good tree across transient streaming runtime errors,
        // while never masking security violations, timeouts, or node/depth limits.
        if streaming, error.code == .runtimeError, let latched = lastGoodTree {
            return VelaUiRenderResult(
                instanceId: instanceId,
                status: .ready,
                tree: latched,
                stale: true,
                evalMs: evalMs
            )
        }
        return VelaUiRenderResult(
            instanceId: instanceId,
            status: .error,
            tree: nil,
            error: error,
            evalMs: evalMs
        )
    }

    private func decodePayload(_ jsonString: String) throws -> SandboxRenderPayload {
        guard let data = jsonString.data(using: .utf8) else {
            throw VelaUiValidationError(
                code: .securityError,
                message: "SecurityError: Invalid UTF-8 payload from interactive runtime."
            )
        }
        return try JSONDecoder().decode(SandboxRenderPayload.self, from: data)
    }

    private func consumeException(from context: JSContext) -> String? {
        let direct = context.exception.map(Self.extractExceptionString)
        let captured = lastExceptionMessage
        context.exception = nil
        lastExceptionMessage = nil
        return direct ?? captured
    }

    private static func extractExceptionString(_ value: JSValue?) -> String {
        guard let value, !value.isUndefined, !value.isNull else {
            return "Unknown runtime error"
        }
        if value.isObject {
            let name = value.forProperty("name")?.toString() ?? ""
            let msg = value.forProperty("message")?.toString() ?? ""
            if !name.isEmpty, name != "undefined", !msg.isEmpty, msg != "undefined" {
                return msg.hasPrefix("\(name):") ? msg : "\(name): \(msg)"
            }
            if !msg.isEmpty, msg != "undefined" { return msg }
        }
        return value.toString() ?? "Unknown runtime error"
    }

    private func beginBudget(started: CFAbsoluteTime) {
        let limit = started + Double(timeoutMs) / 1000.0
        deadlineState.withLock {
            $0.deadline = limit
            $0.exceeded = false
        }
    }

    private func endBudget() {
        deadlineState.withLock {
            $0.deadline = .greatestFiniteMagnitude
        }
    }

    private func checkBudgetExceeded() -> Bool {
        deadlineState.withLock { $0.exceeded }
    }

    private func abortOnTimeout(evalMs: Double) -> VelaUiRenderResult {
        abortedFlag.withLock { $0 = true }
        disposeOnQueue(runGuestCleanup: false)
        return VelaUiRenderResult(
            instanceId: instanceId,
            status: .error,
            tree: nil,
            error: VelaUiError(
                code: .timeout,
                message: "Interactive view exceeded the \(timeoutMs) ms execution budget."
            ),
            evalMs: evalMs
        )
    }

    private func classifyJsError(_ raw: String) -> VelaUiError {
        if raw.contains("__VELA_TIMEOUT__:") {
            return VelaUiError(
                code: .timeout,
                message: "Interactive view exceeded the \(timeoutMs) ms execution budget."
            )
        }
        if let range = raw.range(of: "__VELA_NODE_LIMIT__:") {
            let detail = raw[range.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines)
            return VelaUiError(code: .nodeLimit, message: detail)
        }
        if let range = raw.range(of: "__VELA_DEPTH_LIMIT__:") {
            let detail = raw[range.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines)
            return VelaUiError(code: .depthLimit, message: detail)
        }
        if let range = raw.range(of: "SecurityError:") {
            let detail = raw[range.lowerBound...].trimmingCharacters(in: .whitespacesAndNewlines)
            return VelaUiError(code: .securityError, message: detail)
        }
        return VelaUiError(code: .runtimeError, message: raw)
    }

    private func errorResult(
        _ code: VelaUiErrorCode,
        _ message: String,
        evalMs: Double? = nil
    ) -> VelaUiRenderResult {
        VelaUiRenderResult(
            instanceId: instanceId,
            status: .error,
            tree: nil,
            error: VelaUiError(code: code, message: message),
            evalMs: evalMs
        )
    }

    private func elapsedMs(since started: CFAbsoluteTime) -> Double {
        let ms = (CFAbsoluteTimeGetCurrent() - started) * 1000.0
        return (ms * 100.0).rounded() / 100.0
    }
}
