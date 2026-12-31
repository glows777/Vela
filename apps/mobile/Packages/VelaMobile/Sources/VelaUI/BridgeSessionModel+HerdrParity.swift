#if os(iOS)
import Foundation
import VelaProtocol

// MARK: - Wave A/B/C Herdr Parity RPCs (Rewind, Branch, Scheduled Send, Archive, Sleep/Wake, Search, Screen)

extension BridgeSessionModel {
    private static let rewindTimeoutSeconds: Double = 45
    private static let wakeTimeoutSeconds: Double = 30

    // MARK: Sleep / Wake / Resume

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

    // MARK: Follow-Up & Native TUI Waiting Queue

    public func enqueueMessage(_ input: HerdrEnqueueMessageInput) async throws -> HerdrQueuedItemSummary {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.enqueueMessage(input: input),
            as: HerdrQueuedItemSummary.self
        )
    }

    public func steerMessage(_ input: HerdrSteerMessageInput) async throws -> HerdrSteerMessageResult {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.steerMessage(input: input),
            as: HerdrSteerMessageResult.self
        )
    }

    public func sendQueuedNow(terminal: String, id: String? = nil) async throws -> HerdrSendQueuedNowResult {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.sendQueuedNow(
                input: HerdrSendQueuedNowInput(terminal: terminal, id: id)
            ),
            as: HerdrSendQueuedNowResult.self,
            timeoutSeconds: Self.wakeTimeoutSeconds
        )
    }

    public func takeQueuedMessage(terminal: String, id: String) async throws -> HerdrTakenQueuedItem? {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.takeQueuedMessage(
                input: HerdrQueueItemInput(terminal: terminal, id: id)
            ),
            as: HerdrTakenQueuedItem?.self,
            timeoutSeconds: Self.wakeTimeoutSeconds
        )
    }

    @discardableResult
    public func removeQueuedMessage(terminal: String, id: String) async throws -> Bool {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.removeQueuedMessage(
                input: HerdrQueueItemInput(terminal: terminal, id: id)
            ),
            as: Bool.self
        )
    }

    public func clearQueue(terminal: String) async throws {
        try await client.sendVoidRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.clearQueue(terminal: terminal)
        )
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

    public func getSubagentTranscript(
        terminal: String,
        toolUseId: String,
        limit: Int? = nil
    ) async throws -> HerdrSubagentTranscriptResult {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.getSubagentTranscript(
                input: HerdrSubagentTranscriptInput(
                    terminal: terminal,
                    toolUseId: toolUseId,
                    limit: limit
                )
            ),
            as: HerdrSubagentTranscriptResult.self
        )
    }

    public func disconnectedInfo(for address: String) -> HerdrDisconnectedInfo? {
        HerdrSidebarQueries.disconnectedInfo(for: address, in: snapshot)
    }

    public func isTerminalDisconnected(_ address: String) -> Bool {
        HerdrSidebarQueries.isDisconnected(address, in: snapshot)
    }

    public func readScreen(terminal: String, styled: Bool? = nil) async throws -> HerdrReadResult {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.readScreen(terminal: terminal, styled: styled),
            as: HerdrReadResult.self
        )
    }

    public func readAttachmentImage(
        terminal: String,
        path: String,
        thumbnail: Bool = false
    ) async throws -> String? {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.readAttachmentImage(
                terminal: terminal,
                path: path,
                thumbnail: thumbnail ? true : nil
            ),
            as: String?.self
        )
    }

    public func getReplySuggestions(terminal: String) async throws -> HerdrReplySuggestionsState {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.getReplySuggestions(terminal: terminal),
            as: HerdrReplySuggestionsState.self
        )
    }

    public func getStepSummaries(
        terminal: String,
        keys: [String]
    ) async throws -> HerdrStepSummariesResult {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.getStepSummaries(terminal: terminal, keys: keys),
            as: HerdrStepSummariesResult.self
        )
    }

    public func resumeTerminal(_ terminal: String) async throws -> HerdrResumeTerminalResult {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.resumeTerminal(terminal: terminal),
            as: HerdrResumeTerminalResult.self,
            timeoutSeconds: Self.wakeTimeoutSeconds
        )
    }

    public func restartTerminal(_ terminal: String) async throws -> HerdrRestartTerminalResult {
        let result: HerdrRestartTerminalResult = try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.restartTerminal(terminal: terminal),
            as: HerdrRestartTerminalResult.self,
            timeoutSeconds: Self.wakeTimeoutSeconds
        )
        if case .true(let restarted, _) = result {
            recentlyCreatedTerminals[restarted.address] = restarted
        }
        return result
    }

    public func sleepTerminal(_ terminal: String) async throws -> HerdrSleepTerminalResult {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.sleepTerminal(terminal: terminal),
            as: HerdrSleepTerminalResult.self,
            timeoutSeconds: Self.wakeTimeoutSeconds
        )
    }

    public func wakeTerminal(_ terminal: String) async throws -> HerdrWakeTerminalResult {
        let result: HerdrWakeTerminalResult = try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.wakeTerminal(terminal: terminal),
            as: HerdrWakeTerminalResult.self,
            timeoutSeconds: Self.wakeTimeoutSeconds
        )
        if case .true(let woken) = result {
            recentlyCreatedTerminals[woken.address] = woken
        }
        return result
    }

    public func reconnectDisconnected(_ terminal: String) async throws -> HerdrReconnectDisconnectedResult {
        let result: HerdrReconnectDisconnectedResult = try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.reconnectDisconnected(terminal: terminal),
            as: HerdrReconnectDisconnectedResult.self,
            timeoutSeconds: Self.wakeTimeoutSeconds
        )
        if case .true(let resumed, _) = result {
            recentlyCreatedTerminals[resumed.address] = resumed
        }
        return result
    }

    /// Ensures a slept 0-PTY terminal is awake before viewing or sending, returning the
    /// live terminal address (which may be a newly relaunched address after wake).
    public func wakeTerminalIfNeeded(_ address: String) async throws -> String {
        guard isTerminalSleeping(address) else { return address }
        let result = try await wakeTerminal(address)
        switch result {
        case .true(let woken):
            return woken.address
        case .false(let reason):
            throw BridgeClientError.rpcError(code: "wake_failed", message: reason)
        }
    }

    // MARK: Rewind & Branch

    public func listRewindPoints(terminal: String) async throws -> HerdrRewindInfo {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.listRewindPoints(terminal: terminal),
            as: HerdrRewindInfo.self
        )
    }

    public func previewRewind(terminal: String, messageId: String) async throws -> HerdrRewindPreview {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.previewRewind(terminal: terminal, messageId: messageId),
            as: HerdrRewindPreview.self,
            timeoutSeconds: Self.rewindTimeoutSeconds
        )
    }

    public func executeRewind(_ input: HerdrRewindInput) async throws -> HerdrRewindResult {
        let result: HerdrRewindResult = try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.executeRewind(input: input),
            as: HerdrRewindResult.self,
            timeoutSeconds: Self.rewindTimeoutSeconds
        )
        if case .ok(_, let replacement, _, _, _, _) = result {
            recentlyCreatedTerminals[replacement.address] = replacement
        }
        return result
    }

    public func branchSession(_ input: HerdrBranchInput) async throws -> HerdrBranchResult {
        let result: HerdrBranchResult = try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.branchSession(input: input),
            as: HerdrBranchResult.self,
            timeoutSeconds: Self.rewindTimeoutSeconds
        )
        if case .ok(let branched, _, _) = result {
            recentlyCreatedTerminals[branched.address] = branched
        }
        return result
    }

    // MARK: Scheduled Send

    public func setScheduledSend(_ input: HerdrSetScheduledSendInput) async throws -> HerdrScheduledSend {
        let saved: HerdrScheduledSend = try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.setScheduledSend(input: input),
            as: HerdrScheduledSend.self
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
            scope: .herdr,
            payload: HerdrScopeRequest.cancelScheduledSend(terminal: terminal),
            as: Bool.self
        )
        optimisticScheduledSends.removeValue(forKey: terminal)
        return cancelled
    }

    @discardableResult
    public func sendScheduledNow(terminal: String) async throws -> Bool {
        let sent: Bool = try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.sendScheduledNow(terminal: terminal),
            as: Bool.self
        )
        optimisticScheduledSends.removeValue(forKey: terminal)
        return sent
    }

    // MARK: Snoozed Auto-Resume

    public func snoozeTerminal(_ input: HerdrSnoozeTerminalInput) async throws -> HerdrSnoozeState {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.snoozeTerminal(input: input),
            as: HerdrSnoozeState.self
        )
    }

    @discardableResult
    public func resumeSnoozedNow(terminal: String) async throws -> Bool {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.resumeSnoozedNow(terminal: terminal),
            as: Bool.self,
            timeoutSeconds: Self.wakeTimeoutSeconds
        )
    }

    @discardableResult
    public func cancelSnooze(terminal: String) async throws -> Bool {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.cancelSnooze(terminal: terminal),
            as: Bool.self
        )
    }

    // MARK: Archived Chats

    public func archiveTerminal(_ terminal: String) async throws -> HerdrArchivedChat {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.archiveTerminal(terminal: terminal),
            as: HerdrArchivedChat.self
        )
    }

    public func listArchivedChats() async throws -> [HerdrArchivedChat] {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.listArchivedChats,
            as: [HerdrArchivedChat].self
        )
    }

    public func getArchivedTranscript(archiveId: String) async throws -> HerdrTranscriptState<ChatMessage> {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.getArchivedTranscript(archiveId: archiveId),
            as: HerdrTranscriptState<ChatMessage>.self
        )
    }

    public func loadEarlierArchivedTranscript(archiveId: String) async throws -> HerdrTranscriptState<ChatMessage> {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.loadEarlierArchivedTranscript(archiveId: archiveId),
            as: HerdrTranscriptState<ChatMessage>.self
        )
    }

    public func reopenArchivedChat(archiveId: String) async throws -> HerdrResumeTerminalResult {
        let result: HerdrResumeTerminalResult = try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.reopenArchivedChat(archiveId: archiveId),
            as: HerdrResumeTerminalResult.self,
            timeoutSeconds: Self.wakeTimeoutSeconds
        )
        if case .true(let reopened, _) = result {
            recentlyCreatedTerminals[reopened.address] = reopened
        }
        return result
    }

    @discardableResult
    public func forgetArchivedChat(archiveId: String) async throws -> Bool {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.forgetArchivedChat(archiveId: archiveId),
            as: Bool.self
        )
    }

    // MARK: Cross-Machine Transcript Search

    public func searchTranscripts(
        query: String,
        limit: Int? = 25,
        includeFinished: Bool? = true
    ) async throws -> HerdrTranscriptSearchResult {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.searchTranscripts(
                input: HerdrTranscriptSearchInput(
                    query: query,
                    limit: limit,
                    includeFinished: includeFinished
                )
            ),
            as: HerdrTranscriptSearchResult.self
        )
    }
}
#endif
