#if os(iOS)
import Foundation
import VelaProtocol

// MARK: - Background Intelligence (All-Engine ReplyChips & Settled Step-Group LLM Summaries)

extension ChatStageController {
    /// Stable task key gating idle quick-reply suggestion fetches on non-empty live sessions.
    public static func replySuggestionsTaskKey(
        terminal: HerdrTerminal,
        isConnected: Bool,
        isWorking: Bool,
        isBlocked: Bool? = nil,
        turns: [CanonicalTurn]
    ) -> String {
        let lastTurn = turns.last
        let hasAssistantTurn =
            lastTurn?.message.role == .assistant
            && !(lastTurn?.message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let blocked = isBlocked ?? terminal.isBlocked
        let eligible = isConnected && terminal.isLive && !isWorking && !blocked && hasAssistantTurn
        let lastId = lastTurn?.id ?? ""
        return "\(terminal.address)::\(eligible ? 1 : 0)::\(terminal.turn)::\(terminal.statusMs ?? 0)::\(turns.count)::\(lastId)"
    }

    static func approvalTaskKey(terminal: HerdrTerminal, isConnected: Bool) -> String {
        "\(terminal.address)::\(terminal.status?.state ?? "")::\(terminal.status?.msg ?? "")::\(terminal.statusMs ?? 0)::\(terminal.turn)::\(terminal.foreground?.pid ?? 0)::\(isConnected ? 1 : 0)"
    }

    static func modelControlTaskKey(
        terminal: HerdrTerminal,
        transcript: HerdrTranscriptState<ChatMessage>?,
        isConnected: Bool
    ) -> String {
        "\(terminal.address)::\(terminal.status?.state ?? "")::\(terminal.turn)::\(transcript?.model ?? "")::\(transcript?.effort ?? "")::\(transcript?.permissionMode ?? "")::\(isConnected ? 1 : 0)"
    }

    public func visibleReplyChips(
        terminal: HerdrTerminal,
        isWorking: Bool,
        turns: [CanonicalTurn]
    ) -> [String] {
        guard terminal.isLive, !isWorking, !isEffectivelyBlocked(terminal: terminal) else { return [] }
        guard let last = turns.last,
            last.message.role == .assistant,
            !last.message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return [] }
        let turnKey = "\(terminal.address)::\(terminal.turn)::\(last.id)"
        if dismissedReplyTurnKey == turnKey { return [] }
        return replySuggestions
    }

    public func clearReplySuggestions() {
        replySuggestions = []
        activeReplyTurnHash = ""
    }

    public func dismissReplySuggestions(terminal: HerdrTerminal, turns: [CanonicalTurn]) {
        if let lastId = turns.last?.id {
            dismissedReplyTurnKey = "\(terminal.address)::\(terminal.turn)::\(lastId)"
        }
        clearReplySuggestions()
    }

    public func hydrateStepSummaries(from state: HerdrTranscriptState<ChatMessage>) {
        guard let turns = state.canonicalTurns else { return }
        for turn in turns {
            for segment in turn.segments {
                if case .steps(_, let group) = segment,
                    let key = group.segmentKey,
                    let summary = group.localizedSummary
                {
                    stepSummariesByKey[key] = summary
                }
            }
        }
    }

    public func handleReplySuggestionsEvent(_ incoming: HerdrReplySuggestionsState) {
        if !activeReplyTurnHash.isEmpty, !incoming.turnHash.isEmpty, incoming.turnHash != activeReplyTurnHash {
            return
        }
        if !incoming.turnHash.isEmpty {
            activeReplyTurnHash = incoming.turnHash
        }
        replySuggestions = Array(incoming.chips.prefix(3))
    }

    public func handleStepSummaryEvent(_ update: HerdrStepSummaryUpdate) {
        stepSummariesByKey[update.segmentKey] = update.summary
    }

    public func loadReplySuggestions(
        terminal: HerdrTerminal,
        session: BridgeSessionModel
    ) async {
        let address = terminal.address
        let generation = beginOperation(for: address, session: session)
        let lastTurn = mergedTurns.last
        guard terminal.isLive,
            !isEffectivelyWorking(terminal: terminal),
            !isEffectivelyBlocked(terminal: terminal),
            let lastTurn,
            lastTurn.message.role == .assistant,
            !lastTurn.message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else {
            clearReplySuggestions()
            return
        }
        let turnKey = "\(address)::\(terminal.turn)::\(lastTurn.id)"
        if dismissedReplyTurnKey == turnKey {
            clearReplySuggestions()
            return
        }
        activeReplyTurnHash = ""
        do {
            let state = try await session.getReplySuggestions(terminal: address)
            guard isCurrent(generation: generation, address: address) else { return }
            guard dismissedReplyTurnKey != turnKey else { return }
            activeReplyTurnHash = state.turnHash
            replySuggestions = Array(state.chips.prefix(3))
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(generation: generation, address: address) else { return }
            clearReplySuggestions()
        }
    }
}
#endif
