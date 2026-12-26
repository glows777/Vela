#if os(iOS)
import Foundation
import UIKit
import VelaProtocol

// MARK: - Wave A/B/C Parity Actions on ChatStageController (Auto-Sleep Wake, Scheduled Send, Branch, Follow-Up Approvals)

extension ChatStageController {
    func scheduleApprovalFollowUpRefresh(
        terminal: HerdrTerminal,
        generation: UInt64,
        session: BridgeSessionModel
    ) {
        let address = terminal.address
        approvalFollowUpTask?.cancel()
        approvalFollowUpTask = Task { @MainActor [weak self] in
            for delayMs in [200, 520] {
                do {
                    try await Task.sleep(for: .milliseconds(delayMs))
                } catch {
                    return
                }
                guard !Task.isCancelled, let self,
                    self.isCurrent(generation: generation, address: address)
                else { return }
                await self.refreshApproval(terminal: terminal, preserveError: true, session: session)
            }
        }
    }

    func wakeTerminalIfSleeping(
        address: String,
        generation: UInt64,
        session: BridgeSessionModel,
        onTerminalRelaunched: ((String) -> Void)?
    ) async throws -> String {
        guard session.isTerminalSleeping(address) else { return address }
        isWakingTerminal = true
        defer {
            if isCurrent(generation: generation, address: address) {
                isWakingTerminal = false
            }
        }
        let wokenAddress = try await session.wakeTerminalIfNeeded(address)
        guard isCurrent(generation: generation, address: address) else { return wokenAddress }
        if wokenAddress != address {
            onTerminalRelaunched?(wokenAddress)
        }
        return wokenAddress
    }

    public func wakeTerminal(
        terminal: HerdrTerminal,
        session: BridgeSessionModel,
        onTerminalRelaunched: ((String) -> Void)? = nil
    ) async {
        guard !isWakingTerminal else { return }
        let address = terminal.address
        let generation = beginOperation(for: address, session: session)
        composerError = nil
        isWakingTerminal = true
        defer {
            if isCurrent(generation: generation, address: address) {
                isWakingTerminal = false
            }
        }
        do {
            let wokenAddress = try await session.wakeTerminalIfNeeded(address)
            guard isCurrent(generation: generation, address: address) else { return }
            if wokenAddress != address {
                onTerminalRelaunched?(wokenAddress)
            }
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            composerError = error.localizedDescription
        }
    }

    public func activeScheduledSend(for address: String, session: BridgeSessionModel) -> HerdrScheduledSend? {
        if let fromSnapshot = session.scheduledSend(for: address) {
            return fromSnapshot
        }
        if let local = localScheduledSend, local.terminal == address {
            return local
        }
        return nil
    }

    public func sendScheduledNow(terminal: HerdrTerminal, session: BridgeSessionModel) async {
        guard !isScheduledActionInFlight else { return }
        let address = terminal.address
        let generation = beginOperation(for: address, session: session)
        isScheduledActionInFlight = true
        defer {
            if isCurrent(generation: generation, address: address) {
                isScheduledActionInFlight = false
            }
        }
        do {
            _ = try await session.sendScheduledNow(terminal: address)
            guard isCurrent(generation: generation, address: address) else { return }
            localScheduledSend = nil
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            composerError = error.localizedDescription
        }
    }

    public func cancelScheduledSend(terminal: HerdrTerminal, session: BridgeSessionModel) async {
        guard !isScheduledActionInFlight else { return }
        let address = terminal.address
        let generation = beginOperation(for: address, session: session)
        isScheduledActionInFlight = true
        defer {
            if isCurrent(generation: generation, address: address) {
                isScheduledActionInFlight = false
            }
        }
        do {
            _ = try await session.cancelScheduledSend(terminal: address)
            guard isCurrent(generation: generation, address: address) else { return }
            localScheduledSend = nil
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            composerError = error.localizedDescription
        }
    }

    public func branchFromMessage(
        messageId: String,
        terminal: HerdrTerminal,
        session: BridgeSessionModel,
        onBranched: @escaping (HerdrTerminal) -> Void
    ) async {
        let address = terminal.address
        let generation = beginOperation(for: address, session: session)
        do {
            let result = try await session.branchSession(
                HerdrBranchInput(terminal: address, messageId: messageId, mode: .after)
            )
            guard isCurrent(generation: generation, address: address) else { return }
            switch result {
            case .ok(let branched, _, _):
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                onBranched(branched)
            case .error(_, let message):
                composerError = message
            }
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            composerError = error.localizedDescription
        }
    }
}
#endif
