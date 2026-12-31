#if os(iOS)
import Foundation
import UIKit
import VelaProtocol

// MARK: - Wave A/B/C Parity Actions on ChatStageController (Auto-Sleep Wake, Scheduled Send, Branch, Follow-Up Approvals)

extension ChatStageController {
    static func blockedObservationKey(for terminal: HerdrTerminal) -> String {
        HerdrApprovalHelpers.blockedObservationKey(for: terminal)
    }

    func noteBlockedSendRefusalIfNeeded(_ errorText: String) {
        if HerdrApprovalHelpers.isBlockedSendRefusal(errorText) {
            sendRefusedBlocked = true
        }
    }

    /// Arbitrated blocked state (`G1`): suppresses false `isBlocked` locks when `getApproval`
    /// confirmed `boxShows` (`nil` snapshot) or transcript `ChatBusy` is active, while keeping
    /// `blocked` immediately when a recognized `screenAsk` dialog is present or send was refused.
    public func isEffectivelyBlocked(terminal: HerdrTerminal, now: Date = Date()) -> Bool {
        HerdrApprovalHelpers.isEffectivelyBlocked(
            terminal: terminal,
            approvalSnapshot: approvalSnapshot,
            approvalCheckedKey: approvalCheckedKey,
            approvalError: approvalError,
            sendRefusedBlocked: sendRefusedBlocked,
            chatBusyUntilMs: transcriptState?.chatBusyUntilMs,
            optimisticMessages: optimisticMessages,
            now: now
        )
    }

    /// Arbitrated working state (`G1`): treats raw `blocked` terminals whose transcript is
    /// actively `ChatBusy` (with no recognized `screenAsk` dialog or send refusal) as working.
    public func isEffectivelyWorking(terminal: HerdrTerminal, now: Date = Date()) -> Bool {
        HerdrApprovalHelpers.isEffectivelyWorking(
            terminal: terminal,
            approvalSnapshot: approvalSnapshot,
            approvalCheckedKey: approvalCheckedKey,
            approvalError: approvalError,
            sendRefusedBlocked: sendRefusedBlocked,
            chatBusyUntilMs: transcriptState?.chatBusyUntilMs,
            optimisticMessages: optimisticMessages,
            now: now
        )
    }

    func scheduleApprovalFollowUpRefresh(
        terminal: HerdrTerminal,
        generation: GenerationGuard.Token,
        previousSnapshot: HerdrApprovalSnapshot? = nil,
        resolving: Bool = true,
        session: BridgeSessionModel
    ) {
        let address = terminal.address
        let delays = resolving
            ? HerdrApprovalHelpers.followUpPollDelaysMs
            : HerdrApprovalHelpers.inPlaceFollowUpPollDelaysMs
        approvalFollowUpTask?.cancel()
        approvalFollowUpTask = Task { @MainActor [weak self] in
            var nullReads = 0
            for delayMs in delays {
                do {
                    try await Task.sleep(for: .milliseconds(delayMs))
                } catch {
                    return
                }
                guard !Task.isCancelled, let self,
                    self.isCurrent(generation: generation, address: address)
                else { return }
                let (next, ok) = await self.refreshApproval(
                    terminal: terminal,
                    preserveError: true,
                    session: session
                )
                guard ok, resolving else { continue }
                if let next, !HerdrApprovalHelpers.isSameAskPrompt(next, previousSnapshot) {
                    return
                }
                if next == nil {
                    nullReads += 1
                    if nullReads >= 2 {
                        return
                    }
                } else {
                    nullReads = 0
                }
            }
        }
    }

    /// Stages a restored prompt draft so it survives the `resetForTerminalSwitch` triggered
    /// when a rewind or relaunch replaces the active terminal address.
    public func stageDraftForTerminalSwitch(_ text: String, targetAddress: String) {
        stageCarryoverForTerminalSwitch(
            targetAddress: targetAddress,
            draft: text,
            attachments: [],
            composerError: nil
        )
    }

    func stageCarryoverForTerminalSwitch(
        targetAddress: String,
        draft: String,
        attachments: [PendingChatAttachment],
        composerError: String?
    ) {
        pendingCarryover = StagedTerminalCarryover(
            targetAddress: targetAddress,
            draft: draft,
            attachments: attachments,
            composerError: composerError
        )
    }

    func wakeTerminalIfSleeping(
        address: String,
        generation: GenerationGuard.Token,
        session: BridgeSessionModel
    ) async throws -> String {
        guard session.isTerminalSleeping(address) else { return address }
        isWakingTerminal = true
        defer {
            if isCurrent(generation: generation, address: address) {
                isWakingTerminal = false
            }
        }
        return try await session.wakeTerminalIfNeeded(address)
    }

    /// Shared wake -> optional upload -> optimistic bubble -> `sendMessage` -> error/carryover
    /// dispatch pipeline unifying `submitComposer` and `sendIntelligentUiMessage`.
    func dispatchTerminalMessage(
        bodyText: String,
        outgoingAttachments: [PendingChatAttachment],
        terminal: HerdrTerminal,
        generation: GenerationGuard.Token,
        session: BridgeSessionModel,
        removeOptimisticOnCancel: Bool,
        onSwitchToTerminal: @escaping () -> Void,
        onTerminalRelaunched: ((String) -> Void)?,
        restoreStateForError: () -> (draft: String, attachments: [PendingChatAttachment])?
    ) async {
        let address = terminal.address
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

            let finalText = uploadedPaths.isEmpty
                ? bodyText
                : HerdrChatHelpers.joinMessageLines(body: bodyText, extras: uploadedPaths)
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
                optimisticId = enqueueOptimisticMessage(text: finalText, sessionId: targetAddress)
            }

            _ = try await session.sendMessage(terminal: targetAddress, text: finalText)
            guard isCurrent(generation: generation, address: address) else { return }
            completeSentMessageTransition(
                isTui: isTui,
                relaunchedAddress: relaunchedAddress,
                onTerminalRelaunched: onTerminalRelaunched,
                onSwitchToTerminal: onSwitchToTerminal
            )
        } catch is CancellationError {
            if removeOptimisticOnCancel, let optimisticId {
                removeOptimisticMessage(id: optimisticId)
            }
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            let errorText = error.localizedDescription
            noteBlockedSendRefusalIfNeeded(errorText)
            if let optimisticId {
                removeOptimisticMessage(id: optimisticId)
            }
            let restored = restoreStateForError()
            if let nextAddress = relaunchedAddress {
                stageCarryoverForTerminalSwitch(
                    targetAddress: nextAddress,
                    draft: restored?.draft ?? draft,
                    attachments: restored?.attachments ?? attachments,
                    composerError: errorText
                )
                onTerminalRelaunched?(nextAddress)
            } else {
                composerError = errorText
                if let restored {
                    draft = restored.draft
                    attachments = restored.attachments
                }
            }
        }
    }

    /// Directly sends a user-initiated Intelligent UI `sendToAgent` payload without disturbing
    /// any in-progress composer draft or pending attachments. Automatically wakes sleeping 0-PTY
    /// terminals and defers terminal navigation until the send settles.
    public func sendIntelligentUiMessage(
        _ text: String,
        terminal: HerdrTerminal,
        session: BridgeSessionModel,
        onSwitchToTerminal: @escaping () -> Void,
        onTerminalRelaunched: ((String) -> Void)? = nil
    ) async {
        let generation = beginOperation(for: terminal.address, session: session)
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.utf8.count <= VelaUiLimits.maxActionTextBytes else { return }
        composerError = nil

        await dispatchTerminalMessage(
            bodyText: trimmed,
            outgoingAttachments: [],
            terminal: terminal,
            generation: generation,
            session: session,
            removeOptimisticOnCancel: true,
            onSwitchToTerminal: onSwitchToTerminal,
            onTerminalRelaunched: onTerminalRelaunched,
            restoreStateForError: { nil }
        )
    }

    public func wakeTerminal(
        terminal: HerdrTerminal,
        session: BridgeSessionModel,
        onTerminalRelaunched: ((String) -> Void)? = nil
    ) async {
        guard !isWakingTerminal else { return }
        let address = terminal.address
        composerError = nil
        await runGuarded(for: address, session: session, busyKeyPath: \.isWakingTerminal, onError: {
            self.noteBlockedSendRefusalIfNeeded($0.localizedDescription)
            self.composerError = $0.localizedDescription
        }) { generation in
            let wokenAddress = try await session.wakeTerminalIfNeeded(address)
            guard isCurrent(generation: generation, address: address), wokenAddress != address else { return }
            if !draft.isEmpty || !attachments.isEmpty {
                stageCarryoverForTerminalSwitch(targetAddress: wokenAddress, draft: draft, attachments: attachments, composerError: nil)
            }
            onTerminalRelaunched?(wokenAddress)
        }
    }

    public func activeScheduledSend(for address: String, session: BridgeSessionModel) -> HerdrScheduledSend? {
        session.scheduledSend(for: address)
    }

    internal func completeSentMessageTransition(
        isTui: Bool,
        relaunchedAddress: String?,
        onTerminalRelaunched: ((String) -> Void)?,
        onSwitchToTerminal: () -> Void
    ) {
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
    }

    public func sendScheduledNow(terminal: HerdrTerminal, session: BridgeSessionModel) async {
        await runScheduledAction(for: terminal, session: session, hapticOnSuccess: true) { address in
            _ = try await session.sendScheduledNow(terminal: address)
        }
    }

    public func cancelScheduledSend(terminal: HerdrTerminal, session: BridgeSessionModel) async {
        await runScheduledAction(for: terminal, session: session, hapticOnSuccess: false) { address in
            _ = try await session.cancelScheduledSend(terminal: address)
        }
    }

    private func runScheduledAction(
        for terminal: HerdrTerminal,
        session: BridgeSessionModel,
        hapticOnSuccess: Bool,
        operation: (String) async throws -> Void
    ) async {
        guard !isScheduledActionInFlight else { return }
        let address = terminal.address
        await runGuarded(for: address, session: session, busyKeyPath: \.isScheduledActionInFlight, onError: {
            self.noteBlockedSendRefusalIfNeeded($0.localizedDescription)
            self.composerError = $0.localizedDescription
        }) { generation in
            try await operation(address)
            guard isCurrent(generation: generation, address: address), hapticOnSuccess else { return }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        }
    }

    public func branchFromMessage(
        messageId: String,
        terminal: HerdrTerminal,
        session: BridgeSessionModel,
        onBranched: @escaping (HerdrTerminal) -> Void
    ) async {
        let address = terminal.address
        await runGuarded(for: address, session: session, onError: {
            self.composerError = $0.localizedDescription
        }) { generation in
            let result = try await session.branchSession(HerdrBranchInput(terminal: address, messageId: messageId, mode: .after))
            guard isCurrent(generation: generation, address: address) else { return }
            switch result {
            case .ok(let branched, _, _):
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                onBranched(branched)
            case .error(_, let message):
                composerError = message
            }
        }
    }

    public func interruptAgent(terminal: HerdrTerminal, session: BridgeSessionModel) async {
        let address = terminal.address
        await runGuarded(for: address, session: session, onError: {
            self.composerError = $0.localizedDescription
        }) { _ in
            await session.cancelPendingSendWaits()
            _ = try await session.interruptTerminal(address)
        }
    }

    @discardableResult
    func enqueueOptimisticMessage(text: String, sessionId: String) -> String {
        let id = "opt-\(UUID().uuidString)"
        optimisticAnchors[id] = transcriptState?.messages.last(where: { $0.role == .user })?.id
        optimisticMessages.append(
            ChatMessage(
                id: id,
                sessionId: sessionId,
                role: .user,
                text: text,
                createdAt: ISO8601DateFormatter().string(from: Date())
            )
        )
        return id
    }

    func removeOptimisticMessage(id: String) {
        optimisticMessages.removeAll { $0.id == id }
        optimisticAnchors.removeValue(forKey: id)
    }

    func pruneConfirmedOptimistic(against incoming: [ChatMessage]) {
        guard !optimisticMessages.isEmpty else { return }
        let pending = optimisticMessages.map { msg in
            PendingOptimisticEntry(
                id: msg.id,
                text: msg.text,
                anchorUserId: optimisticAnchors[msg.id] ?? nil
            )
        }
        let remainingIds = Set(
            HerdrOptimisticMatcher.unconfirmedEntries(pending, against: incoming).map(\.id)
        )
        optimisticMessages.removeAll { !remainingIds.contains($0.id) }
        optimisticAnchors = optimisticAnchors.filter { remainingIds.contains($0.key) }
    }
}
#endif
