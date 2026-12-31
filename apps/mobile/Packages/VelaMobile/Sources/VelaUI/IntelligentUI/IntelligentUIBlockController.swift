import Foundation
import Observation
import VelaProtocol

// MARK: - Cross-Platform Leading-Edge Streaming Controller & Preview-to-Commit Handoff

public struct IntelligentUIBlockSyncRequest: Sendable, Equatable {
    public let source: String
    public let isClosed: Bool
    public let mode: VelaUiCompileMode
    public let ptySoftWrap: Bool
    public let isConnected: Bool

    public init(
        source: String,
        isClosed: Bool,
        mode: VelaUiCompileMode = .fenced,
        ptySoftWrap: Bool = false,
        isConnected: Bool = true
    ) {
        self.source = source
        self.isClosed = isClosed
        self.mode = mode
        self.ptySoftWrap = ptySoftWrap
        self.isConnected = isConnected
    }

    var syncKey: String {
        "\(mode.rawValue)::\(ptySoftWrap ? 1 : 0)::\(isClosed ? 1 : 0)::\(source)"
    }
}

public enum IntelligentUISandboxHandoffRole: Sendable, Equatable {
    case none
    case livePreview(terminal: String, mode: VelaUiCompileMode)
    case committedTurn(terminal: String, mode: VelaUiCompileMode)
}

/// Carries a live `IntelligentUISandbox` (and its last valid tree) seamlessly across
/// `ChatLivePreviewView` -> `ChatAssistantTurnView` commit so mid-stream slider/input state
/// survives turn settlement with zero snap-back and bounded TTL disposal when unclaimed.
@MainActor
public final class IntelligentUISandboxHandoff {
    private struct SourceHead: Equatable {
        let raw: String
        let alnum: String

        static let maxLength = 64
        static let minPrefixMatchLength = 12

        init(_ source: String) {
            self.raw = String(source.unicodeScalars.filter { !$0.properties.isWhitespace }.prefix(Self.maxLength))
            self.alnum = String(
                source.lowercased().unicodeScalars
                    .filter { CharacterSet.alphanumerics.contains($0) }
                    .prefix(Self.maxLength)
            )
        }

        func matches(_ other: SourceHead) -> Bool {
            if !raw.isEmpty && raw == other.raw {
                return true
            }
            if raw.count >= Self.minPrefixMatchLength,
                other.raw.count >= Self.minPrefixMatchLength,
                other.raw.hasPrefix(raw) || raw.hasPrefix(other.raw)
            {
                return true
            }
            if alnum.count >= Self.minPrefixMatchLength,
                other.alnum.count >= Self.minPrefixMatchLength,
                other.alnum.hasPrefix(alnum) || alnum.hasPrefix(other.alnum)
            {
                return true
            }
            return false
        }
    }

    private final class Entry {
        let mode: VelaUiCompileMode
        let ownerId: ObjectIdentifier
        let sandbox: IntelligentUISandbox
        var sourceHead: SourceHead
        var tree: VelaUiTree?
        var claimed = false
        var parked = false
        var expiryTask: Task<Void, Never>?

        init(
            mode: VelaUiCompileMode,
            ownerId: ObjectIdentifier,
            sandbox: IntelligentUISandbox,
            sourceHead: SourceHead,
            tree: VelaUiTree?
        ) {
            self.mode = mode
            self.ownerId = ownerId
            self.sandbox = sandbox
            self.sourceHead = sourceHead
            self.tree = tree
        }
    }

    private let ttlMilliseconds: Int
    private var entries: [String: Entry] = [:]

    public init(ttlMilliseconds: Int = 5_000) {
        self.ttlMilliseconds = max(50, ttlMilliseconds)
    }

    func registerLive(
        terminal: String,
        mode: VelaUiCompileMode,
        ownerId: ObjectIdentifier,
        sandbox: IntelligentUISandbox,
        source: String,
        tree: VelaUiTree?
    ) {
        let head = SourceHead(source)
        if let existing = entries[terminal] {
            if existing.ownerId == ownerId, existing.sandbox === sandbox {
                if head.raw.count >= existing.sourceHead.raw.count {
                    existing.sourceHead = head
                }
                existing.tree = tree
                return
            }
            existing.expiryTask?.cancel()
            if existing.parked && !existing.claimed {
                existing.sandbox.disposeInBackground()
            }
        }
        entries[terminal] = Entry(
            mode: mode,
            ownerId: ownerId,
            sandbox: sandbox,
            sourceHead: head,
            tree: tree
        )
    }

    func updateLiveSource(terminal: String, ownerId: ObjectIdentifier, source: String) {
        guard let entry = entries[terminal], entry.ownerId == ownerId else { return }
        let head = SourceHead(source)
        if head.raw.count >= entry.sourceHead.raw.count {
            entry.sourceHead = head
        }
    }

    func updateLiveTree(terminal: String, ownerId: ObjectIdentifier, tree: VelaUiTree?) {
        guard let entry = entries[terminal], entry.ownerId == ownerId else { return }
        entry.tree = tree
    }

    func invalidateLive(terminal: String, ownerId: ObjectIdentifier) {
        guard let entry = entries[terminal], entry.ownerId == ownerId else { return }
        entry.expiryTask?.cancel()
        entry.expiryTask = nil
        entries.removeValue(forKey: terminal)
    }

    func parkOrDisposeLive(terminal: String, ownerId: ObjectIdentifier, sandbox: IntelligentUISandbox) {
        guard let entry = entries[terminal], entry.ownerId == ownerId, entry.sandbox === sandbox else {
            sandbox.disposeInBackground()
            return
        }
        if entry.claimed {
            entries.removeValue(forKey: terminal)
            return
        }
        entry.parked = true
        entry.expiryTask?.cancel()
        let ttl = self.ttlMilliseconds
        entry.expiryTask = Task { @MainActor [weak self, weak entry] in
            do {
                try await Task.sleep(for: .milliseconds(ttl))
            } catch {
                return
            }
            guard let self, let entry else { return }
            if self.entries[terminal] === entry {
                self.entries.removeValue(forKey: terminal)
                if !entry.claimed {
                    entry.sandbox.disposeInBackground()
                }
            }
        }
    }

    func claim(
        terminal: String,
        mode: VelaUiCompileMode,
        source: String
    ) -> (sandbox: IntelligentUISandbox, tree: VelaUiTree?)? {
        guard let entry = entries[terminal],
            !entry.claimed,
            entry.mode == mode,
            entry.sourceHead.matches(SourceHead(source))
        else {
            return nil
        }
        entry.claimed = true
        entry.expiryTask?.cancel()
        entry.expiryTask = nil
        if entry.parked {
            entries.removeValue(forKey: terminal)
        }
        return (entry.sandbox, entry.tree)
    }

    public func disposeAll() {
        let all = entries.values
        entries.removeAll()
        for entry in all {
            entry.expiryTask?.cancel()
            entry.expiryTask = nil
            if entry.parked && !entry.claimed {
                entry.sandbox.disposeInBackground()
            }
        }
    }
}

/// Platform-neutral `@MainActor` controller driving Intelligent UI streaming compilation,
/// leading-edge bounded throttling (matching Desktop `STREAM_COALESCE_MS = 45ms` without
/// cancelling in-flight passes on new tokens), and Apple `JavaScriptCore` execution.
@MainActor
@Observable
public final class IntelligentUIBlockController {
    public typealias CompileHandler = @MainActor (IntelligentUIBlockSyncRequest) async throws -> VelaUiCompileResult
    public typealias RuntimeProvider = @MainActor () -> String?
    public typealias ActionHandler = @MainActor ([VelaUiAction]) -> Void

    public static let defaultStreamCoalesceMs = 45

    public private(set) var status: VelaUiRenderStatus = .pending
    public private(set) var tree: VelaUiTree?
    public private(set) var stale = false
    public private(set) var error: VelaUiError?

    private let blockId: String
    private let streamCoalesceMs: Int
    private var sandbox: IntelligentUISandbox?
    private var pendingRequest: IntelligentUIBlockSyncRequest?
    private var lastSubmittedKey: String?
    private var hasStartedCompile = false
    private var lastCompileStartNs: UInt64 = 0
    private var inFlightTask: Task<Void, Never>?
    private var throttleTask: Task<Void, Never>?
    private var lifecycleGuard = GenerationGuard()
    private var stateGuard = GenerationGuard()

    private var activeCompile: CompileHandler?
    private var activeRuntimeProvider: RuntimeProvider?
    private var activeHandoff: IntelligentUISandboxHandoff?
    private var activeHandoffRole: IntelligentUISandboxHandoffRole = .none
    private var activeSource: String = ""

    public init(blockId: String, streamCoalesceMs: Int = IntelligentUIBlockController.defaultStreamCoalesceMs) {
        self.blockId = blockId
        self.streamCoalesceMs = max(0, streamCoalesceMs)
    }

    /// Enqueues a streaming or settled compile+render pass using leading-edge bounded throttling:
    /// - Frame 1 starts immediately (`0ms`).
    /// - Newer streaming tokens overwrite `pendingRequest` without cancelling an in-flight RPC/render.
    /// - Subsequent streaming starts wait only `max(0, streamCoalesceMs - elapsed)`.
    /// - Settled updates (`isClosed == true`) cancel any pending throttle wait and flush immediately.
    public func enqueue(
        _ request: IntelligentUIBlockSyncRequest,
        handoff: IntelligentUISandboxHandoff? = nil,
        handoffRole: IntelligentUISandboxHandoffRole = .none,
        compile: @escaping CompileHandler,
        cachedRuntime: @escaping RuntimeProvider
    ) {
        activeCompile = compile
        activeRuntimeProvider = cachedRuntime
        activeHandoff = handoff
        activeHandoffRole = handoffRole
        activeSource = request.source

        if case .livePreview(let terminal, _) = handoffRole {
            handoff?.updateLiveSource(terminal: terminal, ownerId: ObjectIdentifier(self), source: request.source)
        }

        if sandbox == nil,
            case .committedTurn(let terminal, let mode) = handoffRole,
            let claimed = handoff?.claim(terminal: terminal, mode: mode, source: request.source)
        {
            claimed.sandbox.setTimerUpdateHandler { [weak self] result in
                Task { @MainActor [weak self] in
                    self?.applyRenderResult(result)
                }
            }
            sandbox = claimed.sandbox
            if let handedOffTree = claimed.tree {
                tree = handedOffTree
                status = .ready
                stale = false
                error = nil
            }
        }

        if request.syncKey == lastSubmittedKey,
            pendingRequest == nil,
            inFlightTask == nil,
            (status == .ready && sandbox != nil) || status == .error
        {
            return
        }

        pendingRequest = request
        if request.isClosed {
            throttleTask?.cancel()
            throttleTask = nil
        }
        flushPending()
    }

    public func dispatch(
        handlerId: String,
        args: [VelaUiPropValue] = [],
        onActions: ActionHandler? = nil
    ) {
        guard let sandbox else { return }
        let expectedLifecycle = lifecycleGuard.current
        let expectedState = stateGuard.next()
        Task { @MainActor [weak self] in
            let result = await sandbox.dispatch(handlerId: handlerId, args: args)
            guard let self, self.lifecycleGuard.isCurrent(expectedLifecycle) else { return }
            if self.stateGuard.isCurrent(expectedState) {
                self.applyRenderResult(result)
            }
            if let actions = result.actions, !actions.isEmpty {
                onActions?(actions)
            }
        }
    }

    public func dispose() {
        lifecycleGuard.invalidate()
        stateGuard.invalidate()
        throttleTask?.cancel()
        throttleTask = nil
        inFlightTask?.cancel()
        inFlightTask = nil
        pendingRequest = nil
        lastSubmittedKey = nil
        hasStartedCompile = false
        lastCompileStartNs = 0

        if let sandbox {
            if case .livePreview(let terminal, _) = activeHandoffRole, let handoff = activeHandoff {
                handoff.parkOrDisposeLive(
                    terminal: terminal,
                    ownerId: ObjectIdentifier(self),
                    sandbox: sandbox
                )
            } else {
                sandbox.disposeInBackground()
            }
            self.sandbox = nil
        }
    }

    // MARK: - Leading-Edge Coalescing Loop

    private func flushPending() {
        guard inFlightTask == nil, let next = pendingRequest else { return }

        if !next.isConnected {
            pendingRequest = nil
            throttleTask?.cancel()
            throttleTask = nil
            if tree == nil, next.isClosed {
                status = .error
                error = VelaUiError(
                    code: .runtimeError,
                    message: VelaL10n.tr("Connect to your Host Bridge to render interactive views.")
                )
            }
            return
        }

        if next.syncKey == lastSubmittedKey,
            (status == .ready && sandbox != nil) || status == .error
        {
            pendingRequest = nil
            return
        }

        if !next.isClosed, hasStartedCompile, streamCoalesceMs > 0 {
            let nowNs = DispatchTime.now().uptimeNanoseconds
            let elapsedMs = nowNs >= lastCompileStartNs ? (nowNs - lastCompileStartNs) / 1_000_000 : UInt64(streamCoalesceMs)
            if elapsedMs < UInt64(streamCoalesceMs) {
                if throttleTask == nil {
                    let remainingMs = UInt64(streamCoalesceMs) - elapsedMs
                    let capturedLifecycle = lifecycleGuard.current
                    throttleTask = Task { @MainActor [weak self] in
                        do {
                            try await Task.sleep(for: .milliseconds(remainingMs))
                        } catch {
                            return
                        }
                        guard let self, self.lifecycleGuard.isCurrentAndActive(capturedLifecycle) else { return }
                        self.throttleTask = nil
                        self.flushPending()
                    }
                }
                return
            }
        }

        throttleTask?.cancel()
        throttleTask = nil
        pendingRequest = nil
        lastSubmittedKey = next.syncKey
        hasStartedCompile = true
        lastCompileStartNs = DispatchTime.now().uptimeNanoseconds

        guard let compile = activeCompile else { return }
        let runtimeProvider = activeRuntimeProvider
        let capturedLifecycle = lifecycleGuard.current

        inFlightTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.lifecycleGuard.isCurrent(capturedLifecycle) {
                    self.inFlightTask = nil
                    self.flushPending()
                }
            }
            await self.executePass(
                next,
                capturedLifecycle: capturedLifecycle,
                compile: compile,
                runtimeProvider: runtimeProvider
            )
        }
    }

    private func executePass(
        _ request: IntelligentUIBlockSyncRequest,
        capturedLifecycle: GenerationGuard.Token,
        compile: CompileHandler,
        runtimeProvider: RuntimeProvider?
    ) async {
        let compiled: VelaUiCompileResult
        do {
            compiled = try await compile(request)
        } catch is CancellationError {
            return
        } catch {
            guard lifecycleGuard.isCurrent(capturedLifecycle) else { return }
            if !request.isClosed, tree != nil {
                stale = true
                return
            }
            status = .error
            self.error = VelaUiError(code: .runtimeError, message: error.localizedDescription)
            return
        }

        guard lifecycleGuard.isCurrent(capturedLifecycle) else { return }

        switch compiled.status {
        case .pending:
            if tree != nil {
                stale = true
            } else {
                status = .pending
                error = nil
            }
            return

        case .error:
            let compileErr = compiled.error ?? VelaUiError(
                code: .compileError,
                message: VelaL10n.tr("Unable to compile interactive view.")
            )
            if !request.isClosed, compileErr.code != .securityError {
                if tree != nil {
                    stale = true
                } else {
                    status = .pending
                }
                return
            }
            status = .error
            tree = nil
            stale = false
            error = compileErr
            return

        case .ok:
            guard let code = compiled.code else {
                status = .error
                error = VelaUiError(code: .compileError, message: VelaL10n.tr("Compiler returned empty output."))
                return
            }
            let runtimeSource = compiled.runtimeSource ?? runtimeProvider?()
            let activeSandbox = ensureSandbox(runtimeSource: runtimeSource)
            let expectedState = stateGuard.next()
            let result = await activeSandbox.render(
                compiledCode: code,
                runtimeSource: runtimeSource,
                streaming: !request.isClosed
            )
            guard lifecycleGuard.isCurrent(capturedLifecycle) else { return }
            if stateGuard.isCurrent(expectedState) {
                applyRenderResult(result)
            }
        }
    }

    private func ensureSandbox(runtimeSource: String?) -> IntelligentUISandbox {
        if let sandbox {
            return sandbox
        }
        let created = IntelligentUISandbox(
            instanceId: blockId,
            runtimeSource: runtimeSource,
            onTimerUpdate: { [weak self] result in
                Task { @MainActor [weak self] in
                    self?.applyRenderResult(result)
                }
            }
        )
        self.sandbox = created
        if case .livePreview(let terminal, let mode) = activeHandoffRole {
            activeHandoff?.registerLive(
                terminal: terminal,
                mode: mode,
                ownerId: ObjectIdentifier(self),
                sandbox: created,
                source: activeSource,
                tree: tree
            )
        }
        return created
    }

    private func applyRenderResult(_ result: VelaUiRenderResult) {
        status = result.status
        stale = result.stale ?? false
        if result.status == .ready, let renderedTree = result.tree {
            tree = renderedTree
            error = nil
            if case .livePreview(let terminal, _) = activeHandoffRole {
                activeHandoff?.updateLiveTree(
                    terminal: terminal,
                    ownerId: ObjectIdentifier(self),
                    tree: renderedTree
                )
            }
        } else if result.status == .error {
            tree = nil
            error = result.error
            if let code = result.error?.code,
                code == .timeout || code == .memoryLimit || code == .instanceNotFound
            {
                if case .livePreview(let terminal, _) = activeHandoffRole {
                    activeHandoff?.invalidateLive(terminal: terminal, ownerId: ObjectIdentifier(self))
                }
                sandbox?.disposeInBackground()
                sandbox = nil
                lastSubmittedKey = nil
            }
        }
    }
}
