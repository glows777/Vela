import Foundation

// MARK: - Projects v3 Turn Control, Queue Projection & Rewind State Helpers

extension ProjectsMessagesHelpers {
    /// Default delivery mode when submitting from the composer while a Project turn is running.
    /// Mirrors Desktop `PROJECT_RUNNING_ENTER_DELIVERY_MODE` (`queue` with visible Queue bar;
    /// explicit `Steer` action injects mid-turn immediately).
    public static let runningEnterDeliveryMode: ProjectMessageDeliveryMode = .queue

    /// Guards against stale `terminal.status.state == "working"` frames right after `projects.stopTurn`
    /// emitted `phase: .stopped` with a newer `updatedAt` timestamp.
    public static func isTerminalWorkingAfterTurnStatus(
        turnStatus: ProjectTurnStatus?,
        terminal: HerdrTerminal?
    ) -> Bool {
        guard let terminal, terminal.isLive, terminal.status?.state == "working" else {
            return false
        }
        if let turnStatus, turnStatus.phase == .stopped {
            let statusMs = Int(terminal.statusMs ?? 0)
            if statusMs <= turnStatus.updatedAt {
                return false
            }
        }
        return true
    }

    public static func isTurnActive(
        turnStatus: ProjectTurnStatus?,
        terminal: HerdrTerminal?
    ) -> Bool {
        if let phase = turnStatus?.phase,
            phase == .waking || phase == .working || phase == .nudging
        {
            return true
        }
        return isTerminalWorkingAfterTurnStatus(turnStatus: turnStatus, terminal: terminal)
    }

    /// Projects a `ProjectTargetQueueState` onto `HerdrTerminalQueueState` so iOS reuses
    /// `ChatQueueBarView` directly with identical ergonomics.
    public static func toHerdrQueueState(_ queue: ProjectTargetQueueState?) -> HerdrTerminalQueueState? {
        guard let queue, !queue.items.isEmpty else { return nil }
        let pauseReason: HerdrQueuePauseReason? = queue.pausedReason.map { reason in
            switch reason {
            case .interrupted: .interrupted
            case .blocked: .blocked
            case .error: .error
            }
        }
        return HerdrTerminalQueueState(
            items: queue.items.map { item in
                HerdrQueuedItemSummary(
                    id: item.id,
                    text: item.content,
                    createdAt: item.createdAt,
                    attachments: item.attachments
                )
            },
            paused: queue.paused,
            pausedReason: pauseReason,
            lastError: queue.lastError
        )
    }
}

extension ProjectsLiveState {
    public func queue(
        for slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) -> ProjectTargetQueueState? {
        queueByKey[ProjectsMessagesHelpers.streamKey(slug: slug, target: target)]
    }

    public mutating func setQueue(
        _ queue: ProjectTargetQueueState?,
        projectSlug: String,
        target: String
    ) {
        let key = ProjectsMessagesHelpers.streamKey(slug: projectSlug, target: target)
        if let queue, !queue.items.isEmpty || queue.paused {
            queueByKey[key] = queue
        } else {
            queueByKey.removeValue(forKey: key)
        }
    }

    public mutating func upsertQueuedItem(
        _ item: ProjectQueuedMessageSummary,
        projectSlug: String,
        target: String
    ) {
        let key = ProjectsMessagesHelpers.streamKey(slug: projectSlug, target: target)
        var current = queueByKey[key] ?? ProjectTargetQueueState(items: [], paused: false)
        if !current.items.contains(where: { $0.id == item.id }) {
            current.items.append(item)
            queueByKey[key] = current
        }
    }

    public mutating func replaceMessages(
        _ messages: [ProjectMessage],
        hasMore: Bool,
        projectSlug: String,
        target: String
    ) {
        let key = ProjectsMessagesHelpers.streamKey(slug: projectSlug, target: target)
        let merged = ProjectsMessagesHelpers.mergeMessages(existing: [], incoming: messages)
        messagesByKey[key] = merged
        hasMoreMessagesByKey[key] = hasMore
        turnStatusByKey.removeValue(forKey: key)
        queueByKey.removeValue(forKey: key)
        if target == ProjectsMessagesHelpers.channelTarget {
            let base = hasMore
                ? (pendingDecisionsBySlug[projectSlug] ?? infoBySlug[projectSlug]?.pendingDecisions ?? [])
                : []
            let nextPending = ProjectsMessagesHelpers.mergePendingDecisionMessages(
                infoPending: base,
                channelMessages: merged
            )
            pendingDecisionsBySlug[projectSlug] = nextPending
            if var info = infoBySlug[projectSlug] {
                info.pendingDecisions = nextPending
                infoBySlug[projectSlug] = info
            }
        }
    }

    internal mutating func syncQueueFromPage(
        _ page: ProjectMessagesPageResult,
        loadEarlier: Bool
    ) {
        guard !loadEarlier, let queue = page.queue else { return }
        setQueue(queue, projectSlug: page.projectSlug, target: page.target)
    }

    internal mutating func syncPendingDecisionsFromPage(_ page: ProjectMessagesPageResult) {
        guard page.target == ProjectsMessagesHelpers.channelTarget,
              let pagePending = page.pendingDecisionMessages
        else { return }
        let channelMsgs = messages(for: page.projectSlug, target: ProjectsMessagesHelpers.channelTarget)
        let merged = ProjectsMessagesHelpers.mergePendingDecisionMessages(
            infoPending: pagePending,
            channelMessages: channelMsgs
        )
        pendingDecisionsBySlug[page.projectSlug] = merged
        if var info = infoBySlug[page.projectSlug] {
            info.pendingDecisions = merged
            infoBySlug[page.projectSlug] = info
        }
    }

    internal mutating func syncPendingDecisionOnAppend(
        _ message: ProjectMessage,
        projectSlug: String,
        target: String
    ) {
        guard target == ProjectsMessagesHelpers.channelTarget,
              !(message.decisions?.isEmpty ?? true) || message.decisionResolution != nil
        else { return }
        let base = pendingDecisionsBySlug[projectSlug] ?? infoBySlug[projectSlug]?.pendingDecisions ?? []
        let merged = ProjectsMessagesHelpers.mergePendingDecisionMessages(
            infoPending: base,
            channelMessages: [message]
        )
        pendingDecisionsBySlug[projectSlug] = merged
        if var info = infoBySlug[projectSlug] {
            info.pendingDecisions = merged
            infoBySlug[projectSlug] = info
        }
    }

    public func unresolvedDecisionMessages(for slug: String) -> [ProjectMessage] {
        let seeded = ProjectsMessagesHelpers.mergePendingDecisionMessages(
            infoPending: infoBySlug[slug]?.pendingDecisions ?? [],
            channelMessages: pendingDecisionsBySlug[slug] ?? []
        )
        return ProjectsMessagesHelpers.mergePendingDecisionMessages(
            infoPending: seeded,
            channelMessages: messages(for: slug, target: ProjectsMessagesHelpers.channelTarget)
        )
    }

    public func pendingDecisions(
        for slug: String,
        snapshot: HerdrSnapshot?,
        extraPendingP2P: [ProjectP2PApprovalRequest] = []
    ) -> ProjectPendingDecisions {
        let info = infoBySlug[slug]
        let projectP2P = (info?.pendingP2PApprovals ?? [])
            + extraPendingP2P.filter { $0.fromProjectSlug == slug || $0.toProjectSlug == slug }
        return ProjectsMessagesHelpers.pendingDecisions(
            infoPendingDecisions: unresolvedDecisionMessages(for: slug),
            channelMessages: messages(for: slug, target: ProjectsMessagesHelpers.channelTarget),
            proposals: info?.pendingProposals ?? [],
            p2pApprovals: projectP2P,
            threads: info?.threads ?? [],
            snapshot: snapshot
        )
    }
}
