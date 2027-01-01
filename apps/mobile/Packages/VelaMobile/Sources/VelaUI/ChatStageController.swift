#if os(iOS)
import Foundation
import SwiftUI
import UIKit
import VelaProtocol

/// `@MainActor` `@Observable` controller driving `ChatStageView`: structured transcript watching,
/// pagination, live streaming preview, truth-driven approvals, Model/Effort/Mode switching,
/// `/` slash commands, attachments (`herdr.put`), and `/btw` side-chat stack lifecycle.
@MainActor
@Observable
public final class ChatStageController {
    /// Matches Desktop `MAX_CONSECUTIVE_EMPTY_AUTOLOADS = 3` to prevent infinite pagination loops.
    public static let maxConsecutiveEmptyAutoloads = 3

    public private(set) var transcriptState: HerdrTranscriptState<ChatMessage>?
    public private(set) var livePreview: HerdrLivePreview?
    public private(set) var isLoadingTranscript = false
    public private(set) var isLoadingEarlier = false
    public private(set) var consecutiveEmptyAutoloads = 0
    public var transcriptError: String?

    public internal(set) var interactionState: HerdrInteractionState?
    public internal(set) var usesLegacyApprovalFallback = false
    public internal(set) var approvalSnapshot: HerdrApprovalSnapshot?
    public private(set) var isResolvingApproval = false
    public var approvalError: String?
    public internal(set) var sendRefusedBlocked = false

    public private(set) var modelState: HerdrModelState?
    public private(set) var isLoadingModel = false
    public private(set) var isApplyingModel = false
    public private(set) var modelError: String?

    public private(set) var slashCommands: [HerdrSlashCommand] = []
    public private(set) var commandsLoaded = false

    public internal(set) var replySuggestions: [String] = []
    public internal(set) var stepSummariesByKey: [String: HerdrLocalizedSummary] = [:]
    var dismissedReplyTurnKey: String?
    var activeReplyTurnHash = ""

    public private(set) var candidates: [HerdrTranscriptCandidate] = []
    public private(set) var isLoadingCandidates = false
    public private(set) var candidatesError: String?

    struct StagedTerminalCarryover {
        let targetAddress: String
        let draft: String
        let attachments: [PendingChatAttachment]
        let composerError: String?
    }

    public var draft = ""
    var attachments: [PendingChatAttachment] = []
    public private(set) var isSending = false
    public var composerError: String?
    public internal(set) var optimisticMessages: [ChatMessage] = []
    var optimisticAnchors: [String: String?] = [:]
    public internal(set) var isWakingTerminal = false
    public internal(set) var isScheduledActionInFlight = false
    public internal(set) var isQueueActionInFlight = false
    var pendingCarryover: StagedTerminalCarryover?

    var sideCards: [SideChatCardItem] = []

    /// Overridable in unit tests to verify client-side timeout cancellation quickly.
    public var sideChatTimeoutSeconds: Double = BridgeSessionModel.sideChatRPCTimeoutSeconds

    private var terminalGuard = GenerationGuard()
    private var activeTerminalAddress: String?
    private var activeWatchToken: UInt64?

    public init() {}

    public func resolvedEngine(for terminal: HerdrTerminal) -> String? {
        switch transcriptState?.binding {
        case .file(let engine, _, _), .velaRPC(let engine, _, _), .pending(let engine, _, _), .unbound(let engine, _):
            return engine
        case nil:
            return terminal.normalizedEngine ?? "shell"
        }
    }

    public var mergedTurns: [CanonicalTurn] {
        let base = transcriptState?.canonicalTurns ?? (transcriptState?.messages ?? []).map {
            HerdrChatHelpers.canonicalTurn(for: $0)
        }
        guard !optimisticMessages.isEmpty else { return base }
        return base + optimisticMessages.map { HerdrChatHelpers.canonicalTurn(for: $0) }
    }

    public func slashItems(for terminal: HerdrTerminal) -> [HerdrSlashMenuItem] {
        HerdrSlashCommandHelper.menuItems(
            from: slashCommands,
            supportsSideChat: HerdrSlashCommandHelper.supportsSideChat(terminal)
        )
    }

    public var tuiCommandNames: Set<String> {
        Set(slashCommands.filter { $0.opensTerminal == true }.map { $0.name.lowercased() })
    }

    public var resolvedModelLabel: String? {
        let id = modelState?.current.model ?? transcriptState?.model
        guard let id, !id.isEmpty else { return nil }
        return modelState?.models.first(where: { $0.id == id })?.label ?? id
    }

    public var resolvedEffortLabel: String? {
        modelState?.current.effort ?? transcriptState?.effort
    }

    public var resolvedModeLabel: String? {
        let id = modelState?.current.mode ?? transcriptState?.permissionMode
        guard let id, !id.isEmpty else { return nil }
        let fallback = modelState?.modes.first(where: { $0.id == id })?.label ?? id
        return VelaL10n.modeLabel(id: id, fallback: fallback)
    }

    /// Idempotently synchronizes active terminal identity so SwiftUI `.onChange` and `.task(id:)`
    /// can never race or wipe newly started loads for the target terminal.
    public func syncActiveTerminal(to newAddress: String, session: BridgeSessionModel) {
        if let current = activeTerminalAddress {
            guard current != newAddress else { return }
            resetForTerminalSwitch(oldAddress: current, newAddress: newAddress, session: session)
        } else {
            activeTerminalAddress = newAddress
        }
    }

    public func resetForTerminalSwitch(
        oldAddress: String,
        newAddress: String? = nil,
        session: BridgeSessionModel
    ) {
        terminalGuard.invalidate()
        activeTerminalAddress = newAddress
        activeWatchToken = nil

        transcriptState = nil
        livePreview = nil
        isLoadingTranscript = false
        isLoadingEarlier = false
        consecutiveEmptyAutoloads = 0
        transcriptError = nil

        interactionState = nil
        usesLegacyApprovalFallback = false
        approvalSnapshot = nil
        isResolvingApproval = false
        approvalError = nil
        sendRefusedBlocked = false

        modelState = nil
        isLoadingModel = false
        isApplyingModel = false
        modelError = nil

        slashCommands = []
        commandsLoaded = false
        replySuggestions = []
        dismissedReplyTurnKey = nil
        activeReplyTurnHash = ""

        candidates = []
        isLoadingCandidates = false
        candidatesError = nil

        draft = ""
        attachments = []
        isSending = false
        composerError = nil
        optimisticMessages = []
        optimisticAnchors = [:]
        isWakingTerminal = false
        isScheduledActionInFlight = false
        isQueueActionInFlight = false
        if let carryover = pendingCarryover, let newAddress, carryover.targetAddress == newAddress {
            pendingCarryover = nil
            draft = carryover.draft
            attachments = carryover.attachments
            composerError = carryover.composerError
        } else {
            pendingCarryover = nil
        }
        let oldCards = sideCards
        sideCards = []
        releaseSideCards(oldCards, session: session)
        Task {
            await session.unwatchInteraction(terminal: oldAddress)
            await session.unwatchTranscript(terminal: oldAddress)
        }
    }

    public func teardown(address: String, session: BridgeSessionModel) {
        terminalGuard.invalidate()
        activeTerminalAddress = nil
        activeWatchToken = nil
        interactionState = nil
        usesLegacyApprovalFallback = false
        pendingCarryover = nil
        isWakingTerminal = false
        isScheduledActionInFlight = false
        isQueueActionInFlight = false
        let openCards = sideCards
        sideCards = []
        releaseSideCards(openCards, session: session)
        Task {
            await session.unwatchInteraction(terminal: address)
            await session.unwatchTranscript(terminal: address)
        }
    }

    public func activeLivePreview(for address: String) -> HerdrLivePreview? {
        guard let preview = livePreview,
            preview.terminal == address,
            preview.displaySegments?.isEmpty == false
                || preview.text?.isEmpty == false
                || preview.thinking?.isEmpty == false
        else { return nil }
        return preview
    }

    func beginOperation(for address: String, session: BridgeSessionModel) -> GenerationGuard.Token {
        syncActiveTerminal(to: address, session: session)
        return terminalGuard.current
    }

    func isCurrent(generation: GenerationGuard.Token, address: String) -> Bool {
        terminalGuard.isCurrent(generation) && activeTerminalAddress == address
    }

    /// Runs a generation-guarded async operation for `terminal`, automatically swallowing
    /// `CancellationError`, discarding stale terminal completions, and toggling an optional busy flag.
    func runGuarded(
        for address: String,
        session: BridgeSessionModel,
        busyKeyPath: ReferenceWritableKeyPath<ChatStageController, Bool>? = nil,
        onError: ((Error) -> Void)? = nil,
        operation: (GenerationGuard.Token) async throws -> Void
    ) async {
        let generation = beginOperation(for: address, session: session)
        if let busyKeyPath { self[keyPath: busyKeyPath] = true }
        defer {
            if let busyKeyPath, isCurrent(generation: generation, address: address) {
                self[keyPath: busyKeyPath] = false
            }
        }
        do {
            try await operation(generation)
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            onError?(error)
        }
    }

    // MARK: - Transcript Watch & Pagination

    public func watchTranscriptLifecycle(terminal: HerdrTerminal, session: BridgeSessionModel) async {
        let address = terminal.address
        let generation = beginOperation(for: address, session: session)
        let watchToken: UInt64? = terminal.isLive ? session.claimTranscriptWatchToken(terminal: address) : nil
        activeWatchToken = watchToken
        let eventStream = await session.eventsStream()
        guard isCurrent(generation: generation, address: address) else { return }

        let listenerTask = Task { @MainActor [weak self] in
            for await event in eventStream {
                guard !Task.isCancelled, let self,
                    self.isCurrent(generation: generation, address: address)
                else { return }
                switch event {
                case .transcript(let incoming) where incoming.terminal == address:
                    self.transcriptState = incoming
                    self.hydrateStepSummaries(from: incoming)
                    self.pruneConfirmedOptimistic(against: incoming.messages)
                    self.transcriptError = incoming.error
                case .livePreview(let preview) where preview.terminal == address:
                    let hasContent = (preview.displaySegments?.isEmpty == false)
                        || (preview.text?.isEmpty == false)
                        || (preview.thinking?.isEmpty == false)
                    self.livePreview = hasContent ? preview : nil
                case .replySuggestions(let state) where state.terminal == address:
                    self.handleReplySuggestionsEvent(state)
                case .stepSummary(let update) where update.terminal == address:
                    self.handleStepSummaryEvent(update)
                case .interaction(let incoming) where incoming.terminal == address:
                    self.applyInteractionState(incoming)
                default:
                    break
                }
            }
        }
        defer { listenerTask.cancel() }

        await loadTranscriptSnapshot(terminal: terminal, watchToken: watchToken, session: session)
        guard isCurrent(generation: generation, address: address) else { return }

        if terminal.isLive {
            await startInteractionWatch(terminal: terminal, generation: generation, session: session)
            guard isCurrent(generation: generation, address: address) else { return }
        }

        await withTaskCancellationHandler {
            await listenerTask.value
        } onCancel: {
            listenerTask.cancel()
        }

        if Task.isCancelled {
            if terminal.isLive {
                await session.unwatchInteraction(terminal: address)
            }
            if let watchToken {
                await session.unwatchTranscript(terminal: address, expectedToken: watchToken)
            }
        }
    }

    public func loadTranscriptSnapshot(
        terminal: HerdrTerminal,
        watchToken: UInt64? = nil,
        session: BridgeSessionModel
    ) async {
        let address = terminal.address
        await runGuarded(for: address, session: session, busyKeyPath: \.isLoadingTranscript, onError: {
            self.transcriptError = $0.localizedDescription
        }) { generation in
            let state = try await session.getTranscript(
                terminal: address,
                watch: terminal.isLive,
                watchToken: watchToken ?? activeWatchToken
            )
            guard isCurrent(generation: generation, address: address) else { return }
            transcriptState = state
            hydrateStepSummaries(from: state)
            consecutiveEmptyAutoloads = 0
            pruneConfirmedOptimistic(against: state.messages)
            transcriptError = state.error
        }
    }

    /// Loads an earlier transcript page and returns the previous top turn ID so the caller can
    /// preserve scroll position. Caps consecutive empty autoloads at `maxConsecutiveEmptyAutoloads`.
    @discardableResult
    public func loadEarlier(
        terminal: HerdrTerminal,
        session: BridgeSessionModel,
        manual: Bool = false
    ) async -> String? {
        let address = terminal.address
        let generation = beginOperation(for: address, session: session)
        guard !isLoadingEarlier, transcriptState?.hasEarlier == true else { return nil }
        if !manual && consecutiveEmptyAutoloads >= Self.maxConsecutiveEmptyAutoloads {
            return nil
        }
        if manual {
            consecutiveEmptyAutoloads = 0
        }

        let anchorId = mergedTurns.first?.id
        let previousCount = transcriptState?.messages.count ?? 0
        isLoadingEarlier = true
        defer {
            if isCurrent(generation: generation, address: address) {
                isLoadingEarlier = false
            }
        }
        do {
            let updated = try await session.loadEarlierTranscript(terminal: address)
            guard isCurrent(generation: generation, address: address) else { return nil }
            transcriptState = updated
            hydrateStepSummaries(from: updated)
            let grew = updated.messages.count > previousCount
            if grew {
                consecutiveEmptyAutoloads = 0
                return anchorId
            }
            consecutiveEmptyAutoloads += 1
            return nil
        } catch is CancellationError {
            return nil
        } catch {
            guard isCurrent(generation: generation, address: address) else { return nil }
            transcriptError = error.localizedDescription
            return nil
        }
    }

    public func loadCandidates(terminal: HerdrTerminal, session: BridgeSessionModel) async {
        let address = terminal.address
        candidatesError = nil
        await runGuarded(for: address, session: session, busyKeyPath: \.isLoadingCandidates, onError: {
            self.candidatesError = $0.localizedDescription
        }) { generation in
            let list = try await session.listTranscriptCandidates(terminal: address)
            guard isCurrent(generation: generation, address: address) else { return }
            candidates = list
        }
    }

    public func bindTranscriptCandidate(
        _ candidate: HerdrTranscriptCandidate,
        terminal: HerdrTerminal,
        session: BridgeSessionModel
    ) async {
        let address = terminal.address
        await runGuarded(for: address, session: session, onError: {
            self.transcriptError = $0.localizedDescription
        }) { generation in
            let bound = try await session.bindTranscript(
                terminal: address,
                sessionId: candidate.sessionId,
                path: candidate.path
            )
            guard isCurrent(generation: generation, address: address) else { return }
            transcriptState = bound
            hydrateStepSummaries(from: bound)
            consecutiveEmptyAutoloads = 0
            transcriptError = bound.error
        }
    }

    // MARK: - Approvals (Host-Pushed Live Interaction State)

    public func applyInteractionState(_ incoming: HerdrInteractionState) {
        interactionState = incoming
        usesLegacyApprovalFallback = false
        approvalSnapshot = incoming.approvalSnapshot ?? incoming.unreportedSnapshot
        approvalError = incoming.approvalError
    }

    private func startInteractionWatch(
        terminal: HerdrTerminal,
        generation: GenerationGuard.Token,
        session: BridgeSessionModel
    ) async {
        let address = terminal.address
        do {
            let initial = try await session.watchInteraction(terminal: address, probeUnreported: true)
            guard isCurrent(generation: generation, address: address) else { return }
            applyInteractionState(initial)
        } catch is CancellationError {
            return
        } catch let error as BridgeClientError where error.isUnsupportedMethodError {
            guard isCurrent(generation: generation, address: address) else { return }
            usesLegacyApprovalFallback = true
            if terminal.isBlocked {
                await refreshApproval(terminal: terminal, session: session)
            }
        } catch {
            // Keep listening for reconnect/push events without spamming transient errors.
        }
    }

    @discardableResult
    public func refreshApproval(
        terminal: HerdrTerminal,
        preserveError: Bool = false,
        session: BridgeSessionModel
    ) async -> (snapshot: HerdrApprovalSnapshot?, ok: Bool) {
        let address = terminal.address
        let generation = beginOperation(for: address, session: session)
        if !usesLegacyApprovalFallback {
            do {
                let fresh = try await session.refreshInteraction(terminal: address)
                guard isCurrent(generation: generation, address: address) else { return (nil, false) }
                let priorError = approvalError
                applyInteractionState(fresh)
                if preserveError, approvalError == nil {
                    approvalError = priorError
                }
                return (approvalSnapshot, true)
            } catch is CancellationError {
                return (nil, false)
            } catch let error as BridgeClientError where error.isUnsupportedMethodError {
                guard isCurrent(generation: generation, address: address) else { return (nil, false) }
                usesLegacyApprovalFallback = true
            } catch {
                guard isCurrent(generation: generation, address: address) else { return (nil, false) }
                approvalError = error.localizedDescription
                return (nil, false)
            }
        }
        do {
            let next = try await session.getApproval(terminal: address)
            guard isCurrent(generation: generation, address: address) else { return (nil, false) }
            approvalSnapshot = next
            if !preserveError {
                approvalError = nil
            }
            return (approvalSnapshot, true)
        } catch is CancellationError {
            return (nil, false)
        } catch {
            guard isCurrent(generation: generation, address: address) else { return (nil, false) }
            approvalError = error.localizedDescription
            return (nil, false)
        }
    }

    public func clearApproval() {
        isWakingTerminal = false
        isScheduledActionInFlight = false
        isQueueActionInFlight = false
        interactionState = nil
        approvalSnapshot = nil
        approvalError = nil
        sendRefusedBlocked = false
    }

    public func resolveApproval(
        action: HerdrApprovalAction,
        terminal: HerdrTerminal,
        session: BridgeSessionModel
    ) async {
        let address = terminal.address
        let generation = beginOperation(for: address, session: session)
        guard let snap = approvalSnapshot, !isResolvingApproval else { return }
        isResolvingApproval = true
        approvalError = nil
        defer {
            if isCurrent(generation: generation, address: address) {
                isResolvingApproval = false
            }
        }
        do {
            let result = try await session.resolveApproval(
                HerdrResolveApprovalInput(
                    terminal: address,
                    expectedForegroundPid: snap.foregroundPid,
                    expectedTurn: snap.turn,
                    expectedPromptKey: snap.promptKey,
                    allowUnreported: snap.unreported == true ? true : nil,
                    action: action
                )
            )
            guard isCurrent(generation: generation, address: address) else { return }
            switch result {
            case .ok:
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                let staysOpenForFollowUp: Bool = switch action {
                case .toggle, .cycle, .scroll: true
                case .keys, .text, .select, .inlineText, .submit, .cancel: false
                }
                if !staysOpenForFollowUp {
                    approvalSnapshot = nil
                }
                // Host LiveInteractionService drives the [150, 350, 700, 1500]ms / [150, 350]ms
                // follow-up schedule and pushes HerdrInteractionState automatically; only legacy
                // hosts without interaction push need a single one-shot refresh.
                if usesLegacyApprovalFallback {
                    await refreshApproval(terminal: terminal, preserveError: true, session: session)
                }
            case .rejected(let stale, let reason):
                approvalError = reason
                if stale {
                    await refreshApproval(terminal: terminal, preserveError: true, session: session)
                }
            }
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            approvalError = error.localizedDescription
        }
    }

    // MARK: - Model / Effort / Mode Control

    public func loadModelControl(
        terminal: HerdrTerminal,
        refresh: Bool,
        preserveError: Bool = false,
        session: BridgeSessionModel
    ) async {
        let address = terminal.address
        guard HerdrChatHelpers.detectModelVia(terminal) != nil else {
            _ = beginOperation(for: address, session: session)
            return
        }
        await runGuarded(for: address, session: session, busyKeyPath: \.isLoadingModel, onError: {
            self.modelError = $0.localizedDescription
        }) { generation in
            let next = try await session.getModelControl(terminal: address, refresh: refresh)
            guard isCurrent(generation: generation, address: address) else { return }
            modelState = next
            if !preserveError || next?.error != nil {
                modelError = next?.error
            }
        }
    }

    public func applyModelChange(
        _ change: HerdrModelChange,
        terminal: HerdrTerminal,
        session: BridgeSessionModel
    ) async {
        let address = terminal.address
        let generation = beginOperation(for: address, session: session)
        guard !isApplyingModel, let binding = modelState?.binding else { return }
        isApplyingModel = true
        modelError = nil
        defer {
            if isCurrent(generation: generation, address: address) {
                isApplyingModel = false
            }
        }

        do {
            let result = try await withThrowingTaskGroup(of: HerdrModelChangeResult.self) { group in
                group.addTask {
                    try await session.applyModelChange(
                        HerdrModelChangeInput(terminal: address, binding: binding, change: change)
                    )
                }
                group.addTask {
                    try await Task.sleep(for: .seconds(15))
                    return .error(
                        code: .timeout,
                        message: VelaL10n.tr("Model switch timed out. Try again or switch in the terminal."),
                        state: nil
                    )
                }
                let first = try await group.next()!
                group.cancelAll()
                return first
            }

            guard isCurrent(generation: generation, address: address) else { return }
            switch result {
            case .ok(_, let updated):
                modelState = updated
                modelError = updated.error
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            case .error(let code, let message, let updated):
                if let updated { modelState = updated }
                modelError = message
                if code == .stale {
                    await loadModelControl(terminal: terminal, refresh: true, preserveError: true, session: session)
                }
            }
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            modelError = error.localizedDescription
        }
    }

    // MARK: - Slash Commands & Composer Submit

    public func loadSlashCommands(terminal: HerdrTerminal, session: BridgeSessionModel) async {
        let address = terminal.address
        await runGuarded(for: address, session: session, onError: { _ in
            self.slashCommands = []
            self.commandsLoaded = false
        }) { generation in
            let commands = try await session.listCommands(terminal: address)
            guard isCurrent(generation: generation, address: address) else { return }
            slashCommands = commands
            commandsLoaded = !commands.isEmpty
        }
    }

    public func handleSlashSelection(
        _ item: HerdrSlashMenuItem,
        terminal: HerdrTerminal,
        session: BridgeSessionModel,
        onSwitchToTerminal: @escaping () -> Void
    ) {
        if item.name == "btw" || item.name == "side" {
            draft = "/\(item.name) "
            return
        }
        if item.opensTerminal {
            draft = "/\(item.name)"
            Task {
                await submitComposer(
                    terminal: terminal,
                    session: session,
                    onSwitchToTerminal: onSwitchToTerminal
                )
            }
            return
        }
        draft = "/\(item.name) "
    }

    public func submitComposer(
        terminal: HerdrTerminal,
        session: BridgeSessionModel,
        onSwitchToTerminal: @escaping () -> Void,
        onOpenRewind: (() -> Void)? = nil,
        onTerminalRelaunched: ((String) -> Void)? = nil
    ) async {
        let address = terminal.address
        let generation = beginOperation(for: address, session: session)
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty else { return }
        composerError = nil

        if let slash = HerdrSlashCommandHelper.parseLeadingSlashCommand(trimmed),
            slash.name == "rewind",
            slash.args.isEmpty,
            let onOpenRewind
        {
            draft = ""
            onOpenRewind()
            return
        }

        if let parsedBtw = HerdrSlashCommandHelper.parseBtwQuestion(trimmed) {
            if !attachments.isEmpty {
                composerError = VelaL10n.tr("Side questions do not support file attachments.")
                return
            }
            guard !parsedBtw.question.isEmpty else {
                composerError = VelaL10n.tr("Type a question after /btw (e.g. /btw what port is configured?).")
                return
            }
            draft = ""
            askNewSideQuestion(parsedBtw.question, terminal: terminal, session: session)
            return
        }

        isSending = true
        defer {
            if isCurrent(generation: generation, address: address) {
                isSending = false
            }
        }

        // Consume submitted draft & attachments immediately before awaiting uploads so any
        // follow-up edits or newly picked files typed during upload are never overwritten.
        let submittedDraft = draft
        let outgoingAttachments = attachments
        draft = ""
        attachments = []

        await dispatchTerminalMessage(
            bodyText: trimmed,
            outgoingAttachments: outgoingAttachments,
            terminal: terminal,
            generation: generation,
            session: session,
            removeOptimisticOnCancel: false,
            onSwitchToTerminal: onSwitchToTerminal,
            onTerminalRelaunched: onTerminalRelaunched,
            restoreStateForError: {
                let restoredDraft = draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ? submittedDraft
                    : draft
                let restoredAttachments = outgoingAttachments.isEmpty
                    ? attachments
                    : (outgoingAttachments + attachments)
                return (restoredDraft, restoredAttachments)
            }
        )
    }
}
#endif
