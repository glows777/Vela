#if os(iOS)
import Foundation
import VelaProtocol

// MARK: - Side Chat (`/btw`, `/side`) Lifecycle

extension ChatStageController {
    public func askNewSideQuestion(_ question: String, terminal: HerdrTerminal, session: BridgeSessionModel) {
        let generation = beginOperation(for: terminal.address, session: session)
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
            generation: generation,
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
        let generation = beginOperation(for: terminal.address, session: session)
        guard let idx = sideCards.firstIndex(where: { $0.id == cardId }),
            let thread = sideCards[idx].thread,
            !sideCards[idx].isAsking
        else { return }
        let exId = "sx-\(UUID().uuidString.prefix(8))"
        let reqId = "sr-\(UUID().uuidString.prefix(8))"
        sideCards[idx].exchanges.append(SideChatExchangeItem(id: exId, requestId: reqId, question: question))
        dispatchSideAsk(
            generation: generation,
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
            sideCards[idx].exchanges[exIdx].error = VelaL10n.tr("Cancelled.")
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

    func releaseSideCards(_ cards: [SideChatCardItem], session: BridgeSessionModel) {
        for card in cards {
            for ex in card.exchanges where ex.status == .asking {
                Task { await session.cancelSideChat(requestId: ex.requestId) }
            }
            if let thread = card.thread {
                Task { await session.closeSideChat(thread: thread) }
            }
        }
    }

    private func dispatchSideAsk(
        generation: GenerationGuard.Token,
        cardId: String,
        exchangeId: String,
        requestId: String,
        question: String,
        thread: String?,
        terminal: HerdrTerminal,
        session: BridgeSessionModel
    ) {
        let address = terminal.address
        let timeoutSeconds = self.sideChatTimeoutSeconds
        Task { @MainActor [weak self] in
            do {
                let result = try await session.askSideChat(
                    HerdrSideChatAskInput(
                        terminal: address,
                        question: question,
                        requestId: requestId,
                        thread: thread
                    ),
                    timeoutSeconds: timeoutSeconds
                )
                guard let self, self.isCurrent(generation: generation, address: address) else {
                    if case .ok(_, _, let newThread) = result, let newThread {
                        Task { await session.closeSideChat(thread: newThread) }
                    }
                    return
                }
                self.settleSideExchange(cardId: cardId, exchangeId: exchangeId, result: result, session: session)
            } catch {
                let shouldCancelHostAsk: Bool = {
                    if error is CancellationError { return true }
                    if case BridgeClientError.rpcTimeout = error { return true }
                    return false
                }()
                if shouldCancelHostAsk {
                    Task { await session.cancelSideChat(requestId: requestId) }
                }
                guard let self, self.isCurrent(generation: generation, address: address) else { return }
                let isCancel = error is CancellationError
                self.settleSideExchange(
                    cardId: cardId,
                    exchangeId: exchangeId,
                    result: .error(
                        code: isCancel ? .cancelled : .failed,
                        message: isCancel ? VelaL10n.tr("Cancelled.") : error.localizedDescription
                    ),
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
}
#endif
