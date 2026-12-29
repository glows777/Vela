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

    public internal(set) var approvalSnapshot: HerdrApprovalSnapshot?
    public private(set) var isResolvingApproval = false
    public var approvalError: String?
    var approvalCheckedKey: String?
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
    public internal(set) var isWakingTerminal = false
    public internal(set) var isScheduledActionInFlight = false
    public internal(set) var isQueueActionInFlight = false
    var pendingCarryover: StagedTerminalCarryover?
    var approvalFollowUpTask: Task<Void, Never>?

    var sideCards: [SideChatCardItem] = []

    /// Overridable in unit tests to verify client-side timeout cancellation quickly.
    public var sideChatTimeoutSeconds: Double = BridgeSessionModel.sideChatRPCTimeoutSeconds

    private var terminalGeneration: UInt64 = 0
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
        terminalGeneration &+= 1
        activeTerminalAddress = newAddress
        activeWatchToken = nil

        transcriptState = nil
        livePreview = nil
        isLoadingTranscript = false
        isLoadingEarlier = false
        consecutiveEmptyAutoloads = 0
        transcriptError = nil

        approvalSnapshot = nil
        isResolvingApproval = false
        approvalError = nil
        approvalCheckedKey = nil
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
        approvalFollowUpTask?.cancel()
        approvalFollowUpTask = nil

        let oldCards = sideCards
        sideCards = []
        releaseSideCards(oldCards, session: session)
        Task { await session.unwatchTranscript(terminal: oldAddress) }
    }

    public func teardown(address: String, session: BridgeSessionModel) {
        terminalGeneration &+= 1
        activeTerminalAddress = nil
        activeWatchToken = nil
        approvalFollowUpTask?.cancel()
        approvalFollowUpTask = nil
        pendingCarryover = nil
        isWakingTerminal = false
        isScheduledActionInFlight = false
        isQueueActionInFlight = false
        let openCards = sideCards
        sideCards = []
        releaseSideCards(openCards, session: session)
        Task { await session.unwatchTranscript(terminal: address) }
    }

    func beginOperation(for address: String, session: BridgeSessionModel) -> UInt64 {
        syncActiveTerminal(to: address, session: session)
        return terminalGeneration
    }

    func isCurrent(generation: UInt64, address: String) -> Bool {
        generation == terminalGeneration && activeTerminalAddress == address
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
                default:
                    break
                }
            }
        }
        defer { listenerTask.cancel() }

        await loadTranscriptSnapshot(terminal: terminal, watchToken: watchToken, session: session)
        guard isCurrent(generation: generation, address: address) else { return }

        await withTaskCancellationHandler {
            await listenerTask.value
        } onCancel: {
            listenerTask.cancel()
        }

        if Task.isCancelled, let watchToken {
            await session.unwatchTranscript(terminal: address, expectedToken: watchToken)
        }
    }

    public func loadTranscriptSnapshot(
        terminal: HerdrTerminal,
        watchToken: UInt64? = nil,
        session: BridgeSessionModel
    ) async {
        let address = terminal.address
        let generation = beginOperation(for: address, session: session)
        isLoadingTranscript = true
        defer {
            if isCurrent(generation: generation, address: address) {
                isLoadingTranscript = false
            }
        }
        do {
            let effectiveWatchToken = watchToken ?? activeWatchToken
            let state = try await session.getTranscript(
                terminal: address,
                watch: terminal.isLive,
                watchToken: effectiveWatchToken
            )
            guard isCurrent(generation: generation, address: address) else { return }
            transcriptState = state
            hydrateStepSummaries(from: state)
            consecutiveEmptyAutoloads = 0
            pruneConfirmedOptimistic(against: state.messages)
            transcriptError = state.error
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            transcriptError = error.localizedDescription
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
        let generation = beginOperation(for: address, session: session)
        isLoadingCandidates = true
        candidatesError = nil
        defer {
            if isCurrent(generation: generation, address: address) {
                isLoadingCandidates = false
            }
        }
        do {
            let list = try await session.listTranscriptCandidates(terminal: address)
            guard isCurrent(generation: generation, address: address) else { return }
            candidates = list
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            candidatesError = error.localizedDescription
        }
    }

    public func bindTranscriptCandidate(
        _ candidate: HerdrTranscriptCandidate,
        terminal: HerdrTerminal,
        session: BridgeSessionModel
    ) async {
        let address = terminal.address
        let generation = beginOperation(for: address, session: session)
        do {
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
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            transcriptError = error.localizedDescription
        }
    }

    // MARK: - Approvals

    @discardableResult
    public func refreshApproval(
        terminal: HerdrTerminal,
        preserveError: Bool = false,
        session: BridgeSessionModel
    ) async -> (snapshot: HerdrApprovalSnapshot?, ok: Bool) {
        let address = terminal.address
        let checkedKey = Self.blockedObservationKey(for: terminal)
        let generation = beginOperation(for: address, session: session)
        do {
            let next = try await session.getApproval(terminal: address)
            guard isCurrent(generation: generation, address: address) else { return (nil, false) }
            approvalSnapshot = HerdrApprovalHelpers.mergeSnapshot(previous: approvalSnapshot, incoming: next)
            approvalCheckedKey = checkedKey
            if !preserveError {
                approvalError = nil
            }
            return (approvalSnapshot, true)
        } catch is CancellationError {
            return (nil, false)
        } catch {
            guard isCurrent(generation: generation, address: address) else { return (nil, false) }
            approvalError = error.localizedDescription
            approvalCheckedKey = checkedKey
            return (nil, false)
        }
    }

    public func clearApproval() {
        approvalFollowUpTask?.cancel()
        approvalFollowUpTask = nil
        isWakingTerminal = false
        isScheduledActionInFlight = false
        isQueueActionInFlight = false
        approvalSnapshot = nil
        approvalError = nil
        approvalCheckedKey = nil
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
                let answeredPrompt = snap.parsed
                if !staysOpenForFollowUp {
                    approvalSnapshot = nil
                }
                scheduleApprovalFollowUpRefresh(
                    terminal: terminal,
                    generation: generation,
                    previousPrompt: answeredPrompt,
                    resolving: !staysOpenForFollowUp,
                    session: session
                )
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
        let generation = beginOperation(for: address, session: session)
        guard HerdrChatHelpers.detectModelVia(terminal) != nil else { return }
        isLoadingModel = true
        defer {
            if isCurrent(generation: generation, address: address) {
                isLoadingModel = false
            }
        }
        do {
            let next = try await session.getModelControl(terminal: address, refresh: refresh)
            guard isCurrent(generation: generation, address: address) else { return }
            modelState = next
            if !preserveError || next?.error != nil {
                modelError = next?.error
            }
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            modelError = error.localizedDescription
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
        let generation = beginOperation(for: address, session: session)
        do {
            let commands = try await session.listCommands(terminal: address)
            guard isCurrent(generation: generation, address: address) else { return }
            slashCommands = commands
            commandsLoaded = !commands.isEmpty
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            slashCommands = []
            commandsLoaded = false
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

        var uploadedPaths: [String] = []
        var optimisticId: String?
        var relaunchedAddress: String?
        do {
            // Wake first without triggering UI navigation yet: calling `onTerminalRelaunched`
            // mid-submission would invoke `syncActiveTerminal` and invalidate `generation`
            // before `putAttachment` / `sendMessage` finish.
            let targetAddress = try await wakeTerminalIfSleeping(
                address: address,
                generation: generation,
                session: session
            )
            guard isCurrent(generation: generation, address: address) else { return }
            if targetAddress != address {
                relaunchedAddress = targetAddress
            }

            for att in outgoingAttachments {
                let putRes = try await session.putAttachment(
                    terminal: targetAddress,
                    name: HerdrChatHelpers.sanitizePutFilename(att.name),
                    data: att.data
                )
                guard isCurrent(generation: generation, address: address) else { return }
                uploadedPaths.append(putRes.path)
            }

            let finalText = HerdrChatHelpers.joinMessageLines(body: trimmed, extras: uploadedPaths)
            let engine = resolvedEngine(for: terminal)
            let isTui = HerdrSlashCommandHelper.isTuiCommand(
                text: finalText,
                engine: engine,
                loaded: commandsLoaded,
                tuiCommandNames: tuiCommandNames
            )
            let skipOptimistic = HerdrSlashCommandHelper.shouldSkipOptimisticBubble(
                text: finalText,
                engine: engine
            )

            if !isTui && !skipOptimistic {
                let id = "opt-\(UUID().uuidString)"
                optimisticId = id
                optimisticMessages.append(
                    ChatMessage(
                        id: id,
                        sessionId: targetAddress,
                        role: .user,
                        text: finalText,
                        createdAt: ISO8601DateFormatter().string(from: Date())
                    )
                )
            }

            _ = try await session.sendMessage(terminal: targetAddress, text: finalText)
            guard isCurrent(generation: generation, address: address) else { return }
            sendRefusedBlocked = false
            if let nextAddress = relaunchedAddress {
                if !draft.isEmpty || !attachments.isEmpty {
                    stageCarryoverForTerminalSwitch(
                        targetAddress: nextAddress,
                        draft: draft,
                        attachments: attachments,
                        composerError: nil
                    )
                }
                onTerminalRelaunched?(nextAddress)
            }
            if isTui {
                onSwitchToTerminal()
            }
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            let restoredDraft = draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? submittedDraft : draft
            let restoredAttachments = outgoingAttachments.isEmpty ? attachments : (outgoingAttachments + attachments)
            let errorText = error.localizedDescription
            noteBlockedSendRefusalIfNeeded(errorText)
            if let optimisticId {
                optimisticMessages.removeAll { $0.id == optimisticId }
            }
            if let nextAddress = relaunchedAddress {
                stageCarryoverForTerminalSwitch(
                    targetAddress: nextAddress,
                    draft: restoredDraft,
                    attachments: restoredAttachments,
                    composerError: errorText
                )
                onTerminalRelaunched?(nextAddress)
            } else {
                composerError = errorText
                draft = restoredDraft
                attachments = restoredAttachments
            }
        }
    }

    private func pruneConfirmedOptimistic(against incoming: [ChatMessage]) {
        let recentUsers = Set(
            incoming.suffix(12)
                .filter { $0.role == .user }
                .map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }
        )
        optimisticMessages.removeAll { opt in
            recentUsers.contains(opt.text.trimmingCharacters(in: .whitespacesAndNewlines))
        }
    }
}
#endif
