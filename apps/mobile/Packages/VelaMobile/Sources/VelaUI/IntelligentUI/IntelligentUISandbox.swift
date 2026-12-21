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

/// Converts raw sandbox/compiler errors into calm user-facing copy with zero internal
/// runtime/engine jargon (`JavaScriptCore`, `QuickJS`, `sucrase`, `Sandbox trace`).
public enum VelaUiErrorPresentation {
    public struct Summary: Sendable, Equatable {
        public let title: String
        public let detail: String
        public let badge: String
    }

    public static func describe(_ error: VelaUiError) -> Summary {
        switch error.code {
        case .timeout:
            return Summary(
                title: "Interactive view paused — exceeded execution budget",
                detail: "A long-running script was stopped cleanly without freezing the app. You can inspect the code or ask the agent to fix it.",
                badge: "Interrupted"
            )
        case .memoryLimit:
            return Summary(
                title: "Interactive view paused — exceeded memory budget",
                detail: "This view required more memory than allowed for inline rendering. Inspect the code or ask the agent to simplify it.",
                badge: "Limit reached"
            )
        case .securityError:
            return Summary(
                title: "Blocked at isolation boundary",
                detail: sanitizeInternalTerms(error.message),
                badge: "Restricted"
            )
        case .nodeLimit, .depthLimit:
            return Summary(
                title: "Interactive view too complex to render inline",
                detail: sanitizeInternalTerms(error.message),
                badge: "Size limit"
            )
        case .compileError:
            return Summary(
                title: "Unable to render interactive view",
                detail: sanitizeInternalTerms(error.message),
                badge: "Syntax"
            )
        case .disabled:
            return Summary(
                title: "Interactive views are disabled",
                detail: "Enable interactive views to render this block inline.",
                badge: "Disabled"
            )
        case .runtimeError, .workerCrashed, .instanceNotFound:
            return Summary(
                title: "Interactive view could not update",
                detail: sanitizeInternalTerms(error.message),
                badge: "Paused"
            )
        }
    }

    static func sanitizeInternalTerms(_ raw: String) -> String {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty {
            return "The interactive block encountered an unexpected issue."
        }
        let replacements: [(String, String)] = [
            ("JavaScriptCore", "isolated runtime"),
            ("QuickJS-NG", "isolated runtime"),
            ("QuickJS", "isolated runtime"),
            ("sucrase", "compiler"),
            ("Sucrase", "compiler"),
            ("Sandbox trace", "diagnostics"),
            ("__VELA_NODE_LIMIT__:", ""),
            ("__VELA_DEPTH_LIMIT__:", ""),
        ]
        for (needle, replacement) in replacements {
            text = text.replacingOccurrences(of: needle, with: replacement)
        }
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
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

    public let instanceId: String
    private let timeoutMs: Int
    private let queue: DispatchQueue
    private let core: SandboxCore
    private let abortedFlag = OSAllocatedUnfairLock(initialState: false)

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
            queue: queue,
            abortedFlag: self.abortedFlag,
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

        return await withCheckedContinuation { continuation in
            let settled = OSAllocatedUnfairLock(initialState: false)
            let timer = DispatchSource.makeTimerSource(queue: Self.watchdogQueue)
            timer.schedule(deadline: .now() + .milliseconds(timeoutMs))
            timer.setEventHandler {
                let won = settled.withLock { already -> Bool in
                    if already { return false }
                    already = true
                    return true
                }
                timer.cancel()
                guard won else { return }
                abortedFlag.withLock { $0 = true }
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

private final class SandboxCore: @unchecked Sendable {
    private let instanceId: String
    private let queue: DispatchQueue
    private let abortedFlag: OSAllocatedUnfairLock<Bool>
    private let onTimerUpdate: IntelligentUISandbox.TimerUpdateHandler?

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
        queue: DispatchQueue,
        abortedFlag: OSAllocatedUnfairLock<Bool>,
        onTimerUpdate: IntelligentUISandbox.TimerUpdateHandler?
    ) {
        self.instanceId = instanceId
        self.initialRuntimeSource = initialRuntimeSource
        self.queue = queue
        self.abortedFlag = abortedFlag
        self.onTimerUpdate = onTimerUpdate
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
        lastExceptionMessage = nil
        context.exception = nil

        let wrappedFactory = "(function(){\n\"use strict\";\n\(compiledCode)\n})()"
        let fnValue = context.evaluateScript(wrappedFactory, withSourceURL: URL(string: "vela-ui-component.js"))
        let evalMs1 = elapsedMs(since: started)

        if let exceptionMsg = consumeException(from: context) {
            let err = classifyJsError(exceptionMsg)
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

        if let exceptionMsg = consumeException(from: context) {
            let err = classifyJsError(exceptionMsg)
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
        lastExceptionMessage = nil
        context.exception = nil

        let outcome = bridge.invokeMethod("dispatch", withArguments: [handlerId, argsJson])
        let evalMs = elapsedMs(since: started)

        if let exceptionMsg = consumeException(from: context) {
            let err = classifyJsError(exceptionMsg)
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
        lastExceptionMessage = nil
        context.exception = nil

        let outcome = bridge.invokeMethod("runTimer", withArguments: [id])
        let evalMs = elapsedMs(since: started)

        if let exceptionMsg = consumeException(from: context) {
            let err = classifyJsError(exceptionMsg)
            onTimerUpdate?(
                VelaUiRenderResult(instanceId: instanceId, status: .error, tree: nil, error: err, evalMs: evalMs)
            )
            return
        }
        guard let jsonString = outcome?.toString(), outcome?.isString == true else { return }

        do {
            let envelope = try decodePayload(jsonString)
            _ = try validateVelaUiActions(envelope.actions, allowActions: false)
            if envelope.changed == true, let rawTree = envelope.tree {
                let validated = try validateVelaUiTree(rawTree)
                lastGoodTree = validated
                onTimerUpdate?(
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
            onTimerUpdate?(
                VelaUiRenderResult(
                    instanceId: instanceId,
                    status: .error,
                    tree: nil,
                    error: validationError.uiError,
                    evalMs: evalMs
                )
            )
        } catch {
            onTimerUpdate?(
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

    private func classifyJsError(_ raw: String) -> VelaUiError {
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
