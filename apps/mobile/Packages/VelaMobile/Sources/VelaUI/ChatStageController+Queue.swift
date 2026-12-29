#if os(iOS)
import Foundation
import UIKit
import VelaProtocol

extension ChatStageController {
    public func activeQueueState(
        for address: String,
        session: BridgeSessionModel
    ) -> HerdrTerminalQueueState? {
        session.terminalQueueState(for: address)
    }

    public func sendQueuedMessageNow(
        id: String? = nil,
        terminal: HerdrTerminal,
        session: BridgeSessionModel
    ) async {
        let address = terminal.address
        let generation = beginOperation(for: address, session: session)
        guard !isQueueActionInFlight else { return }
        composerError = nil

        let items = session.terminalQueueState(for: address)?.items ?? []
        let isWorking = terminal.isLive && terminal.status?.state == "working"
        let target: HerdrQueuedItemSummary? = if let id {
            items.first(where: { $0.id == id })
        } else if isWorking {
            items.first
        } else {
            items.first(where: { $0.native != true }) ?? items.first
        }
        let engine = resolvedEngine(for: terminal)
        let shouldAddOptimistic =
            target != nil &&
            target?.native != true &&
            !(target!.attachments.isEmpty &&
              HerdrSlashCommandHelper.shouldSkipOptimisticBubble(text: target!.text, engine: engine))

        var optimisticId: String?
        if shouldAddOptimistic, let target, !target.text.isEmpty {
            let optId = "opt-\(UUID().uuidString)"
            optimisticId = optId
            optimisticMessages.append(
                ChatMessage(
                    id: optId,
                    sessionId: address,
                    role: .user,
                    text: target.text,
                    createdAt: ISO8601DateFormatter().string(from: Date())
                )
            )
        }

        isQueueActionInFlight = true
        defer {
            if isCurrent(generation: generation, address: address) {
                isQueueActionInFlight = false
            }
        }

        do {
            let result = try await session.sendQueuedNow(terminal: address, id: id)
            guard isCurrent(generation: generation, address: address) else { return }
            if !result.dispatched, let optimisticId {
                optimisticMessages.removeAll { $0.id == optimisticId }
            } else if result.dispatched {
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            }
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            if let optimisticId {
                optimisticMessages.removeAll { $0.id == optimisticId }
            }
            composerError = error.localizedDescription
        }
    }

    public func editQueuedMessage(
        id: String,
        terminal: HerdrTerminal,
        session: BridgeSessionModel
    ) async {
        let address = terminal.address
        let generation = beginOperation(for: address, session: session)
        guard !isQueueActionInFlight else { return }
        composerError = nil
        isQueueActionInFlight = true
        defer {
            if isCurrent(generation: generation, address: address) {
                isQueueActionInFlight = false
            }
        }

        do {
            guard let taken = try await session.takeQueuedMessage(terminal: address, id: id) else {
                return
            }
            guard isCurrent(generation: generation, address: address) else { return }
            if !taken.text.isEmpty {
                draft = HerdrQueueHelpers.restoreDraft(taken: taken.text, current: draft)
            }
            let restoredFiles = HerdrQueueHelpers.decodeRestoredAttachments(taken.attachments)
                .map { PendingChatAttachment(name: $0.name, data: $0.data) }
            if !restoredFiles.isEmpty {
                attachments = restoredFiles + attachments
            }
            if let warning = taken.warning, !warning.isEmpty {
                composerError = warning
            }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            composerError = error.localizedDescription
        }
    }

    public func removeQueuedMessage(
        id: String,
        terminal: HerdrTerminal,
        session: BridgeSessionModel
    ) async {
        let address = terminal.address
        let generation = beginOperation(for: address, session: session)
        composerError = nil
        do {
            _ = try await session.removeQueuedMessage(terminal: address, id: id)
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            composerError = error.localizedDescription
        }
    }

    public func clearQueue(
        terminal: HerdrTerminal,
        session: BridgeSessionModel
    ) async {
        let address = terminal.address
        let generation = beginOperation(for: address, session: session)
        composerError = nil
        do {
            try await session.clearQueue(terminal: address)
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            composerError = error.localizedDescription
        }
    }
}
#endif
