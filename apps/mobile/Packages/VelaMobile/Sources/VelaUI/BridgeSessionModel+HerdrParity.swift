#if os(iOS)
import Foundation
import VelaProtocol

// MARK: - Stateful Herdr Parity Queries & Cache-Updating RPCs
// Stateless Herdr RPC methods are generated onto `BridgeRPCClientHost`
// in `HerdrProtocol.generated.swift`.

extension BridgeSessionModel {
    private static let rewindTimeoutSeconds: Double = 45
    private static let wakeTimeoutSeconds: Double = 30

    // MARK: Snapshot Queries

    public func sleepState(for address: String) -> HerdrSleepState? {
        HerdrSidebarQueries.sleepState(for: address, in: snapshot)
    }

    public func isTerminalSleeping(_ address: String) -> Bool {
        HerdrSidebarQueries.isSleeping(address, in: snapshot)
    }

    public func scheduledSend(for address: String) -> HerdrScheduledSend? {
        if let optimistic = optimisticScheduledSends[address] {
            return optimistic
        }
        return HerdrSidebarQueries.scheduledSend(for: address, in: snapshot)
    }

    public func terminalQueueState(for address: String) -> HerdrTerminalQueueState? {
        HerdrSidebarQueries.queueState(for: address, in: snapshot)
    }

    public var archivedChats: [HerdrArchivedChat] {
        HerdrSidebarQueries.archivedChats(in: snapshot)
    }

    public var totalPastAndArchivedCount: Int {
        HerdrSidebarQueries.totalPastAndArchivedCount(in: snapshot)
    }

    public func snoozeState(for address: String) -> HerdrSnoozeState? {
        HerdrSidebarQueries.snoozeState(for: address, in: snapshot)
    }

    public var snoozedEntries: [HerdrSnoozeState] {
        HerdrSidebarQueries.snoozedEntries(in: snapshot, excludingProjectTerminals: true)
    }

    public func ongoingState(for address: String) -> HerdrOngoingState? {
        HerdrSidebarQueries.ongoingState(for: address, in: snapshot)
    }

    public func activeSubagents(for address: String) -> HerdrActiveSubagentsState? {
        HerdrSidebarQueries.activeSubagents(for: address, in: snapshot)
    }

    public func activeSubagentKeepAlive(for terminal: HerdrTerminal) -> HerdrActiveSubagentsState? {
        guard terminal.isLive,
            !isTerminalSleeping(terminal.address),
            !isTerminalDisconnected(terminal.address),
            snoozeState(for: terminal.address) == nil,
            !terminal.needsAttention,
            let state = activeSubagents(for: terminal.address),
            state.count > 0
        else { return nil }
        return state
    }

    public func disconnectedInfo(for address: String) -> HerdrDisconnectedInfo? {
        HerdrSidebarQueries.disconnectedInfo(for: address, in: snapshot)
    }

    public func isTerminalDisconnected(_ address: String) -> Bool {
        HerdrSidebarQueries.isDisconnected(address, in: snapshot)
    }

    // MARK: Stateful Lifecycle RPCs (Update `recentlyCreatedTerminals` / `optimisticScheduledSends`)

    private func sendHerdrTerminalRequest<R: Decodable & Sendable>(
        _ payload: HerdrScopeRequest,
        timeoutSeconds: Double,
        createdTerminal: (R) -> HerdrTerminal?
    ) async throws -> R {
        let result: R = try await client.sendRequest(
            scope: .herdr,
            payload: payload,
            as: R.self,
            timeoutSeconds: timeoutSeconds
        )
        if let terminal = createdTerminal(result) {
            recentlyCreatedTerminals[terminal.address] = terminal
        }
        return result
    }

    public func restartTerminal(_ terminal: String) async throws -> HerdrRestartTerminalResult {
        try await sendHerdrTerminalRequest(.restartTerminal(terminal: terminal), timeoutSeconds: Self.wakeTimeoutSeconds) {
            if case .true(let t, _) = $0 { return t }; return nil
        }
    }

    public func wakeTerminal(_ terminal: String) async throws -> HerdrWakeTerminalResult {
        try await sendHerdrTerminalRequest(.wakeTerminal(terminal: terminal), timeoutSeconds: Self.wakeTimeoutSeconds) {
            if case .true(let t) = $0 { return t }; return nil
        }
    }

    public func reconnectDisconnected(_ terminal: String) async throws -> HerdrReconnectDisconnectedResult {
        try await sendHerdrTerminalRequest(.reconnectDisconnected(terminal: terminal), timeoutSeconds: Self.wakeTimeoutSeconds) {
            if case .true(let t, _) = $0 { return t }; return nil
        }
    }

    /// Ensures a slept 0-PTY terminal is awake before viewing or sending, returning the
    /// live terminal address (which may be a newly relaunched address after wake).
    public func wakeTerminalIfNeeded(_ address: String) async throws -> String {
        guard isTerminalSleeping(address) else { return address }
        switch try await wakeTerminal(address) {
        case .true(let woken): return woken.address
        case .false(let reason): throw BridgeClientError.rpcError(code: "wake_failed", message: reason)
        }
    }

    public func executeRewind(_ input: HerdrRewindInput) async throws -> HerdrRewindResult {
        try await sendHerdrTerminalRequest(.executeRewind(input: input), timeoutSeconds: Self.rewindTimeoutSeconds) {
            if case .ok(_, let t, _, _, _, _) = $0 { return t }; return nil
        }
    }

    public func branchSession(_ input: HerdrBranchInput) async throws -> HerdrBranchResult {
        try await sendHerdrTerminalRequest(.branchSession(input: input), timeoutSeconds: Self.rewindTimeoutSeconds) {
            if case .ok(let t, _, _) = $0 { return t }; return nil
        }
    }

    public func setScheduledSend(_ input: HerdrSetScheduledSendInput) async throws -> HerdrScheduledSend {
        let saved: HerdrScheduledSend = try await client.sendRequest(
            scope: .herdr, payload: HerdrScopeRequest.setScheduledSend(input: input), as: HerdrScheduledSend.self
        )
        if HerdrSidebarQueries.scheduledSend(for: saved.terminal, in: snapshot) == saved {
            optimisticScheduledSends.removeValue(forKey: saved.terminal)
        } else {
            optimisticScheduledSends[saved.terminal] = saved
        }
        return saved
    }

    @discardableResult
    public func cancelScheduledSend(terminal: String) async throws -> Bool {
        let cancelled: Bool = try await client.sendRequest(
            scope: .herdr, payload: HerdrScopeRequest.cancelScheduledSend(terminal: terminal), as: Bool.self
        )
        optimisticScheduledSends.removeValue(forKey: terminal)
        return cancelled
    }

    @discardableResult
    public func sendScheduledNow(terminal: String) async throws -> Bool {
        let sent: Bool = try await client.sendRequest(
            scope: .herdr, payload: HerdrScopeRequest.sendScheduledNow(terminal: terminal), as: Bool.self
        )
        optimisticScheduledSends.removeValue(forKey: terminal)
        return sent
    }

    public func reopenArchivedChat(archiveId: String) async throws -> HerdrResumeTerminalResult {
        try await sendHerdrTerminalRequest(.reopenArchivedChat(archiveId: archiveId), timeoutSeconds: Self.wakeTimeoutSeconds) {
            if case .true(let t, _) = $0 { return t }; return nil
        }
    }
}
#endif
