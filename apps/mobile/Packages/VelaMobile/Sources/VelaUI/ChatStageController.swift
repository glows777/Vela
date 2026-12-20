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
    public private(set) var transcriptState: HerdrTranscriptState<ChatMessage>?
    public private(set) var livePreview: HerdrLivePreview?
    public private(set) var isLoadingTranscript = false
    public private(set) var isLoadingEarlier = false
    public private(set) var transcriptError: String?

    public private(set) var approvalSnapshot: HerdrApprovalSnapshot?
    public private(set) var isResolvingApproval = false
    public private(set) var approvalError: String?

    public private(set) var modelState: HerdrModelState?
    public private(set) var isLoadingModel = false
    public private(set) var isApplyingModel = false
    public private(set) var modelError: String?

    public private(set) var slashCommands: [HerdrSlashCommand] = []
    public private(set) var commandsLoaded = false

    public private(set) var candidates: [HerdrTranscriptCandidate] = []
    public private(set) var isLoadingCandidates = false
    public private(set) var candidatesError: String?

    public var draft = ""
    var attachments: [PendingChatAttachment] = []
    public private(set) var isSending = false
    public var composerError: String?
    public private(set) var optimisticMessages: [ChatMessage] = []

    var sideCards: [SideChatCardItem] = []

    public init() {}

    public func resolvedEngine(for terminal: HerdrTerminal) -> String? {
        switch transcriptState?.binding {
        case .file(let engine, _, _), .velaRPC(let engine, _, _), .pending(let engine, _, _), .unbound(let engine, _):
            return engine
        case nil:
            return HerdrTerminalClassifier.engineTag(terminal)
        }
    }

    public var mergedTurns: [HerdrDisplayMessage] {
        let base = transcriptState?.messages ?? []
        return HerdrTurnMerger.mergeAssistantTurns(base + optimisticMessages)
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
        return modelState?.modes.first(where: { $0.id == id })?.label ?? id
    }

    public func resetForTerminalSwitch(oldAddress: String, session: BridgeSessionModel) {
        transcriptState = nil
        livePreview = nil
        optimisticMessages = []
        approvalSnapshot = nil
        approvalError = nil
        modelState = nil
        modelError = nil
        slashCommands = []
        commandsLoaded = false
        composerError = nil
        let oldCards = sideCards
        sideCards = []
        releaseSideCards(oldCards, session: session)
        Task { await session.unwatchTranscript(terminal: oldAddress) }
    }

    public func teardown(address: String, session: BridgeSessionModel) {
        let openCards = sideCards
        sideCards = []
        releaseSideCards(openCards, session: session)
        Task { await session.unwatchTranscript(terminal: address) }
    }

    // MARK: - Transcript Watch & Pagination

    public func watchTranscriptLifecycle(terminal: HerdrTerminal, session: BridgeSessionModel) async {
        let address = terminal.address
        let eventStream = await session.eventsStream()

        let listenerTask = Task { @MainActor [weak self] in
            for await event in eventStream {
                guard !Task.isCancelled, let self else { return }
                switch event {
                case .transcript(let incoming) where incoming.terminal == address:
                    self.transcriptState = incoming
                    self.pruneConfirmedOptimistic(against: incoming.messages)
                    self.transcriptError = incoming.error
                case .livePreview(let preview) where preview.terminal == address:
                    let hasContent = (preview.text?.isEmpty == false) || (preview.thinking?.isEmpty == false)
                    self.livePreview = hasContent ? preview : nil
                default:
                    break
                }
            }
        }
        defer { listenerTask.cancel() }

        await loadTranscriptSnapshot(terminal: terminal, session: session)

        await withTaskCancellationHandler {
            await listenerTask.value
        } onCancel: {
            listenerTask.cancel()
        }

        if Task.isCancelled {
            await session.unwatchTranscript(terminal: address)
        }
    }

    public func loadTranscriptSnapshot(terminal: HerdrTerminal, session: BridgeSessionModel) async {
        isLoadingTranscript = true
        defer { isLoadingTranscript = false }
        do {
            let state = try await session.getTranscript(terminal: terminal.address, watch: terminal.isLive)
            transcriptState = state
            pruneConfirmedOptimistic(against: state.messages)
            transcriptError = state.error
        } catch is CancellationError {
            return
        } catch {
            transcriptError = error.localizedDescription
        }
    }

    public func loadEarlier(terminal: HerdrTerminal, session: BridgeSessionModel) async {
        guard !isLoadingEarlier, transcriptState?.hasEarlier == true else { return }
        isLoadingEarlier = true
        defer { isLoadingEarlier = false }
        do {
            let updated = try await session.loadEarlierTranscript(terminal: terminal.address)
            transcriptState = updated
        } catch {
            transcriptError = error.localizedDescription
        }
    }

    public func loadCandidates(terminal: HerdrTerminal, session: BridgeSessionModel) async {
        isLoadingCandidates = true
        candidatesError = nil
        defer { isLoadingCandidates = false }
        do {
            candidates = try await session.listTranscriptCandidates(terminal: terminal.address)
        } catch {
            candidatesError = error.localizedDescription
        }
    }

    public func bindTranscriptCandidate(
        _ candidate: HerdrTranscriptCandidate,
        terminal: HerdrTerminal,
        session: BridgeSessionModel
    ) async {
        do {
            let bound = try await session.bindTranscript(
                terminal: terminal.address,
                sessionId: candidate.sessionId,
                path: candidate.path
            )
            transcriptState = bound
            transcriptError = bound.error
        } catch {
            transcriptError = error.localizedDescription
        }
    }

    // MARK: - Approvals

    public func refreshApproval(terminal: HerdrTerminal, session: BridgeSessionModel) async {
        do {
            approvalSnapshot = try await session.getApproval(terminal: terminal.address)
            approvalError = nil
        } catch is CancellationError {
            return
        } catch {
            approvalError = error.localizedDescription
        }
    }

    public func clearApproval() {
        approvalSnapshot = nil
        approvalError = nil
    }

    public func resolveApproval(
        action: HerdrApprovalAction,
        terminal: HerdrTerminal,
        session: BridgeSessionModel
    ) async {
        guard let snap = approvalSnapshot, !isResolvingApproval else { return }
        isResolvingApproval = true
        approvalError = nil
        defer { isResolvingApproval = false }
        do {
            let result = try await session.resolveApproval(
                HerdrResolveApprovalInput(
                    terminal: terminal.address,
                    expectedForegroundPid: snap.foregroundPid,
                    expectedTurn: snap.turn,
                    action: action
                )
            )
            switch result {
            case .ok:
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                approvalSnapshot = nil
            case .rejected(let stale, let reason):
                approvalError = reason
                if stale {
                    await refreshApproval(terminal: terminal, session: session)
                }
            }
        } catch {
            approvalError = error.localizedDescription
        }
    }

    // MARK: - Model / Effort / Mode Control

    public func loadModelControl(terminal: HerdrTerminal, refresh: Bool, session: BridgeSessionModel) async {
        guard HerdrChatHelpers.detectModelVia(terminal) != nil else { return }
        isLoadingModel = true
        defer { isLoadingModel = false }
        do {
            let next = try await session.getModelControl(terminal: terminal.address, refresh: refresh)
            modelState = next
            modelError = next?.error
        } catch is CancellationError {
            return
        } catch {
            modelError = error.localizedDescription
        }
    }

    public func applyModelChange(
        _ change: HerdrModelChange,
        terminal: HerdrTerminal,
        session: BridgeSessionModel
    ) async {
        guard !isApplyingModel, let binding = modelState?.binding else { return }
        isApplyingModel = true
        modelError = nil
        defer { isApplyingModel = false }

        do {
            let result = try await withThrowingTaskGroup(of: HerdrModelChangeResult.self) { group in
                group.addTask {
                    try await session.applyModelChange(
                        HerdrModelChangeInput(terminal: terminal.address, binding: binding, change: change)
                    )
                }
                group.addTask {
                    try await Task.sleep(for: .seconds(15))
                    return .error(
                        code: .timeout,
                        message: "Model switch timed out. Try again or switch in the terminal.",
                        state: nil
                    )
                }
                let first = try await group.next()!
                group.cancelAll()
                return first
            }

            switch result {
            case .ok(_, let updated):
                modelState = updated
                modelError = updated.error
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            case .error(let code, let message, let updated):
                if let updated { modelState = updated }
                modelError = message
                if code == .stale {
                    await loadModelControl(terminal: terminal, refresh: true, session: session)
                }
            }
        } catch {
            modelError = error.localizedDescription
        }
    }

    // MARK: - Slash Commands & Composer Submit

    public func loadSlashCommands(terminal: HerdrTerminal, session: BridgeSessionModel) async {
        do {
            slashCommands = try await session.listCommands(terminal: terminal.address)
            commandsLoaded = !slashCommands.isEmpty
        } catch {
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
        onSwitchToTerminal: @escaping () -> Void
    ) async {
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty else { return }
        composerError = nil

        if let parsedBtw = HerdrSlashCommandHelper.parseBtwQuestion(trimmed) {
            if !attachments.isEmpty {
                composerError = "Side questions do not support file attachments."
                return
            }
            guard !parsedBtw.question.isEmpty else {
                composerError = "Type a question after /btw (e.g. /btw what port is configured?)."
                return
            }
            draft = ""
            askNewSideQuestion(parsedBtw.question, terminal: terminal, session: session)
            return
        }

        isSending = true
        defer { isSending = false }

        let outgoingAttachments = attachments
        var uploadedPaths: [String] = []
        do {
            for att in outgoingAttachments {
                let putRes = try await session.putAttachment(
                    terminal: terminal.address,
                    name: att.name,
                    data: att.data
                )
                uploadedPaths.append(putRes.path)
            }

            let attachmentPrefix = uploadedPaths.map { "@\($0)" }.joined(separator: " ")
            let finalText = [attachmentPrefix, trimmed].filter { !$0.isEmpty }.joined(separator: "\n")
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

            draft = ""
            attachments = []

            if !isTui && !skipOptimistic {
                optimisticMessages.append(
                    ChatMessage(
                        id: "opt-\(UUID().uuidString)",
                        sessionId: terminal.address,
                        role: .user,
                        text: finalText,
                        createdAt: ISO8601DateFormatter().string(from: Date())
                    )
                )
            }

            _ = try await session.sendMessage(terminal: terminal.address, text: finalText)
            if isTui {
                onSwitchToTerminal()
            }
        } catch {
            composerError = error.localizedDescription
            draft = trimmed
            attachments = outgoingAttachments
            optimisticMessages.removeAll()
        }
    }

    public func interruptAgent(terminal: HerdrTerminal, session: BridgeSessionModel) async {
        do {
            _ = try await session.interruptTerminal(terminal.address)
        } catch {
            composerError = error.localizedDescription
        }
    }

    // MARK: - Side Chat (`/btw`, `/side`) Lifecycle

    public func askNewSideQuestion(_ question: String, terminal: HerdrTerminal, session: BridgeSessionModel) {
        let cardId = "sc-\(UUID().uuidString.prefix(8))"
        let exId = "sx-\(UUID().uuidString.prefix(8))"
        let reqId = "sr-\(UUID().uuidString.prefix(8))"

        for idx in sideCards.indices {
            sideCards[idx].folded = true
        }
        sideCards.append(
            SideChatCardItem(
                id: cardId,
                thread: nil,
                via: nil,
                folded: false,
                exchanges: [SideChatExchangeItem(id: exId, requestId: reqId, question: question)]
            )
        )
        if sideCards.count > 5 {
            let evicted = sideCards.removeFirst()
            releaseSideCards([evicted], session: session)
        }
        dispatchSideAsk(
            cardId: cardId,
            exchangeId: exId,
            requestId: reqId,
            question: question,
            thread: nil,
            terminal: terminal,
            session: session
        )
    }

    public func askSideFollowUp(
        cardId: String,
        question: String,
        terminal: HerdrTerminal,
        session: BridgeSessionModel
    ) {
        guard let idx = sideCards.firstIndex(where: { $0.id == cardId }),
            let thread = sideCards[idx].thread,
            !sideCards[idx].isAsking
        else { return }
        let exId = "sx-\(UUID().uuidString.prefix(8))"
        let reqId = "sr-\(UUID().uuidString.prefix(8))"
        sideCards[idx].exchanges.append(SideChatExchangeItem(id: exId, requestId: reqId, question: question))
        dispatchSideAsk(
            cardId: cardId,
            exchangeId: exId,
            requestId: reqId,
            question: question,
            thread: thread,
            terminal: terminal,
            session: session
        )
    }

    public func cancelSideCard(cardId: String, session: BridgeSessionModel) {
        guard let idx = sideCards.firstIndex(where: { $0.id == cardId }) else { return }
        for exIdx in sideCards[idx].exchanges.indices where sideCards[idx].exchanges[exIdx].status == .asking {
            let reqId = sideCards[idx].exchanges[exIdx].requestId
            sideCards[idx].exchanges[exIdx].status = .cancelled
            sideCards[idx].exchanges[exIdx].error = "Cancelled."
            Task { await session.cancelSideChat(requestId: reqId) }
        }
    }

    public func toggleFoldSideCard(cardId: String) {
        guard let idx = sideCards.firstIndex(where: { $0.id == cardId }) else { return }
        let opening = sideCards[idx].folded
        for i in sideCards.indices {
            sideCards[i].folded = opening ? (i != idx) : true
        }
    }

    public func closeSideCard(cardId: String, session: BridgeSessionModel) {
        guard let idx = sideCards.firstIndex(where: { $0.id == cardId }) else { return }
        let removed = sideCards.remove(at: idx)
        releaseSideCards([removed], session: session)
    }

    private func dispatchSideAsk(
        cardId: String,
        exchangeId: String,
        requestId: String,
        question: String,
        thread: String?,
        terminal: HerdrTerminal,
        session: BridgeSessionModel
    ) {
        Task { @MainActor [weak self] in
            do {
                let result = try await session.askSideChat(
                    HerdrSideChatAskInput(
                        terminal: terminal.address,
                        question: question,
                        requestId: requestId,
                        thread: thread
                    )
                )
                self?.settleSideExchange(cardId: cardId, exchangeId: exchangeId, result: result, session: session)
            } catch {
                self?.settleSideExchange(
                    cardId: cardId,
                    exchangeId: exchangeId,
                    result: .error(code: .failed, message: error.localizedDescription),
                    session: session
                )
            }
        }
    }

    private func settleSideExchange(
        cardId: String,
        exchangeId: String,
        result: HerdrSideChatAskResult,
        session: BridgeSessionModel
    ) {
        guard let cardIdx = sideCards.firstIndex(where: { $0.id == cardId }),
            let exIdx = sideCards[cardIdx].exchanges.firstIndex(where: { $0.id == exchangeId }),
            sideCards[cardIdx].exchanges[exIdx].status == .asking
        else {
            if case .ok(_, _, let newThread) = result, let newThread {
                Task { await session.closeSideChat(thread: newThread) }
            }
            return
        }

        switch result {
        case .ok(let answer, let via, let thread):
            sideCards[cardIdx].via = via
            sideCards[cardIdx].thread = thread
            sideCards[cardIdx].exchanges[exIdx].status = .answered
            sideCards[cardIdx].exchanges[exIdx].answer = answer
        case .error(let code, let message):
            if code == .gone { sideCards[cardIdx].thread = nil }
            sideCards[cardIdx].exchanges[exIdx].status = code == .cancelled ? .cancelled : .failed
            sideCards[cardIdx].exchanges[exIdx].error = message
        }
    }

    private func releaseSideCards(_ cards: [SideChatCardItem], session: BridgeSessionModel) {
        for card in cards {
            for ex in card.exchanges where ex.status == .asking {
                Task { await session.cancelSideChat(requestId: ex.requestId) }
            }
            if let thread = card.thread {
                Task { await session.closeSideChat(thread: thread) }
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
