import Foundation

// MARK: - Cross-Platform Projects State Reduction, Grouping & Sorting Helpers

extension ProjectEngineId: CaseIterable, Identifiable {
    public static var allCases: [ProjectEngineId] {
        [.claude, .codex, .agy, .pi, .vela]
    }

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .claude: "Claude Code"
        case .codex: "Codex"
        case .agy: "Antigravity"
        case .pi: "pi"
        case .vela: "Vela"
        }
    }
}

/// Proposal and P2P approval IDs already rendered inline in host-projected transcript segments.
public struct ProjectInlineCardIds: Sendable, Equatable {
    public var proposalIds: Set<String>
    public var p2pRequestIds: Set<String>

    public init(proposalIds: Set<String> = [], p2pRequestIds: Set<String> = []) {
        self.proposalIds = proposalIds
        self.p2pRequestIds = p2pRequestIds
    }

    public mutating func collect(from segments: [CanonicalDisplaySegment]?) {
        guard let segments else { return }
        for seg in segments {
            guard case .projectInline(_, let inline) = seg else { continue }
            switch inline {
            case .proposeThreadsCard(let proposalId, _, _, _, _):
                proposalIds.insert(proposalId)
            case .p2pApprovalCard(let requestId, _, _, _, _, _, _, _):
                p2pRequestIds.insert(requestId)
            case .threadPill:
                break
            }
        }
    }
}

public struct ProjectThreadStatusGroup: Sendable, Equatable, Identifiable {
    public var status: ProjectThreadStatus
    public var threads: [ProjectThreadRef]
    public var id: String { status.rawValue }

    public init(status: ProjectThreadStatus, threads: [ProjectThreadRef]) {
        self.status = status
        self.threads = threads
    }
}

public enum ProjectsHelpers {
    public static let goalMaxChars = 8_000
    public static let instructionsMaxChars = 16_000
    public static let defaultWorktreeSetupScript = ".vela/worktree-setup.sh"
    public static let artifactsDirectoryName = "Artifacts"
    public static let memoryIndexFilename = "MEMORY.md"
    public static let defaultLibraryReadChunkBytes = 64 * 1024

    public static let statusGroupOrder: [ProjectThreadStatus] = [
        .waitingHuman,
        .working,
        .readyForReview,
        .done,
    ]

    public static func indicator(waitingCount: Int, workingCount: Int) -> ProjectRowIndicator {
        if waitingCount > 0 {
            return .blocked(waitingCount: waitingCount)
        }
        if workingCount > 0 {
            return .thinking
        }
        return .idle
    }

    /// Computes effective thread status by overlaying live blocked/error state from Herdr snapshot
    /// without overriding explicitly resolved (`done`) threads.
    public static func effectiveThreadStatus(
        for thread: ProjectThreadRef,
        snapshot: HerdrSnapshot?
    ) -> ProjectThreadStatus {
        guard thread.status != .done else { return .done }
        guard let live = snapshot?.terminals.first(where: { $0.address == thread.terminalAddress }),
            live.isLive
        else {
            return thread.status
        }
        if live.needsAttention {
            return .waitingHuman
        }
        if live.status?.state == "working" {
            return .working
        }
        return thread.status
    }

    public static func sortedProjects(
        _ projects: [ProjectRecord],
        includeArchived: Bool = false
    ) -> [ProjectRecord] {
        projects
            .filter { includeArchived || !$0.archived }
            .sorted { a, b in
                if a.archived != b.archived { return !a.archived }
                if a.pinned != b.pinned { return a.pinned }
                if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt }
                return a.slug < b.slug
            }
    }

    public static func groupedThreads(
        _ threads: [ProjectThreadRef],
        snapshot: HerdrSnapshot? = nil,
        searchQuery: String = ""
    ) -> [ProjectThreadStatusGroup] {
        let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filtered = threads.filter { thread in
            guard !trimmed.isEmpty else { return true }
            return thread.title.lowercased().contains(trimmed)
                || thread.engine.rawValue.lowercased().contains(trimmed)
                || (thread.branch?.lowercased().contains(trimmed) ?? false)
                || thread.terminalAddress.lowercased().contains(trimmed)
        }

        var buckets: [ProjectThreadStatus: [ProjectThreadRef]] = [:]
        for thread in filtered {
            let status = effectiveThreadStatus(for: thread, snapshot: snapshot)
            var adjusted = thread
            adjusted.status = status
            buckets[status, default: []].append(adjusted)
        }

        return statusGroupOrder.map { status in
            let sorted = (buckets[status] ?? []).sorted { a, b in
                if a.pinned != b.pinned { return a.pinned }
                if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt }
                return a.id < b.id
            }
            return ProjectThreadStatusGroup(status: status, threads: sorted)
        }
    }

    /// Pins `Artifacts/` first, then directories/linked folders, then files while keeping
    /// the host's sort order intact within each tier (no artificial Uploaded/Generated split).
    public static func orderedLibraryNodes(_ nodes: [ProjectLibraryNode]) -> [ProjectLibraryNode] {
        let indexed = nodes.enumerated().map { ($0.offset, $0.element) }
        return indexed.sorted { lhs, rhs in
            let lRank = libraryTierRank(lhs.1)
            let rRank = libraryTierRank(rhs.1)
            if lRank != rRank { return lRank < rRank }
            return lhs.0 < rhs.0
        }.map(\.1)
    }

    private static func libraryTierRank(_ node: ProjectLibraryNode) -> Int {
        if node.kind == .directory && node.name == artifactsDirectoryName {
            return 0
        }
        switch node.kind {
        case .directory, .linkedFolder:
            return 1
        case .file:
            return 2
        }
    }

    public static func todoPillLabel(for todo: ProjectThreadTodoSummary?) -> String? {
        guard let todo, todo.total > 0 else { return nil }
        return "\(todo.completed)/\(todo.total)"
    }

    public static func formatRepoShortLabel(_ repo: ProjectRepo) -> String {
        let base: String
        if let label = repo.label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
            base = label
        } else {
            let name = HerdrPathHelpers.pathBasename(repo.path)
            base = name.isEmpty ? repo.path : name
        }
        if let machine = repo.machine?.trimmingCharacters(in: .whitespacesAndNewlines), !machine.isEmpty {
            return "\(base) · ssh · \(machine)"
        }
        return base
    }

    public static func formatRoutineSchedule(_ trigger: ProjectRoutineTrigger) -> String {
        switch trigger {
        case .cron(let expression, let timezone):
            if let timezone, !timezone.isEmpty {
                return "\(expression) (\(timezone))"
            }
            return expression
        case .webhook(let event, let repo, let filter):
            var parts = [event]
            if let repo, !repo.isEmpty { parts.append(repo) }
            if let filter, !filter.isEmpty { parts.append(filter) }
            return parts.joined(separator: " · ")
        }
    }

    public static func isMarkdownPath(_ path: String, mimeType: String? = nil) -> Bool {
        let lower = path.lowercased()
        if lower.hasSuffix(".md") || lower.hasSuffix(".markdown") || lower.hasSuffix(".mdx") {
            return true
        }
        return mimeType?.lowercased().contains("markdown") == true
    }

    public static func peerSlug(for grant: ProjectP2PGrant, relativeTo slug: String) -> String {
        grant.projects.first(where: { $0 != slug }) ?? grant.projects.first ?? grant.key
    }

    /// Resolves the single linked-file addressing mechanism accepted by host `resolveLibraryReadTarget`:
    /// when `node.path` already has the `@linked/<id>/...` prefix emitted by `walkLinkedDir`,
    /// omit `linkedFolderId` so the host never rejects the read for passing both mechanisms.
    public static func libraryReadTarget(
        for node: ProjectLibraryNode
    ) -> (targetPath: String, linkedFolderId: String?) {
        if node.path.hasPrefix("@linked/") {
            return (node.path, nil)
        }
        return (node.path, node.linkedFolderId)
    }

    /// Applies a completed instructions save without clobbering edits made while the save RPC
    /// was in flight: records only the submitted snapshot as saved.
    public static func markInstructionsSubmitted(
        submitted: String,
        currentDraft: String
    ) -> (saved: String, isDirty: Bool) {
        (saved: submitted, isDirty: currentDraft != submitted)
    }

    /// Collects proposal and P2P approval IDs already rendered inline in host-projected
    /// `CanonicalDisplaySegment.projectInline` blocks so `ProjectMainView`'s top dock never
    /// duplicates cards already visible in the conversation transcript.
    public static func collectInlineCardIds(
        turns: [CanonicalTurn],
        livePreview: HerdrLivePreview? = nil
    ) -> ProjectInlineCardIds {
        var ids = ProjectInlineCardIds()
        for turn in turns {
            ids.collect(from: turn.displaySegments)
        }
        ids.collect(from: livePreview?.displaySegments)
        return ids
    }

    /// Constructs a `ProjectRoutineTrigger` when saving from the compact iOS routine editor,
    /// preserving optional fields (`timezone`, `repo`, `filter`) from `existing` when saving in
    /// the matching trigger mode so editing name, target, or Notify Main never drops them.
    public static func submittedRoutineTrigger(
        isCron: Bool,
        cronExpression: String,
        webhookEvent: String,
        existing: ProjectRoutineTrigger?
    ) -> ProjectRoutineTrigger {
        if isCron {
            let existingTimezone: String? = if case .cron(_, let tz) = existing { tz } else { nil }
            return .cron(
                expression: cronExpression.trimmingCharacters(in: .whitespacesAndNewlines),
                timezone: existingTimezone
            )
        }
        let existingRepo: String?
        let existingFilter: String?
        if case .webhook(_, let repo, let filter) = existing {
            existingRepo = repo
            existingFilter = filter
        } else {
            existingRepo = nil
            existingFilter = nil
        }
        return .webhook(
            event: webhookEvent.trimmingCharacters(in: .whitespacesAndNewlines),
            repo: existingRepo,
            filter: existingFilter
        )
    }
}

/// Pure, cross-platform reducer state mirroring `ProjectsSessionModel`'s cached live state so
/// every `ProjectBridgeEvent` delta transition is unit-tested on both macOS and iOS Simulator.
public struct ProjectsLiveState: Sendable, Equatable {
    public var projects: [ProjectRecord] = []
    public var infoBySlug: [String: ProjectInfoResult] = [:]
    public var todoByThreadId: [String: ProjectThreadTodoSummary] = [:]
    public var proposalsById: [String: ProjectThreadProposal] = [:]
    public var p2pApprovalsById: [String: ProjectP2PApprovalRequest] = [:]
    public var routinesBySlug: [String: ProjectRoutinesListResult] = [:]
    public var subscriptionsBySlug: [String: [ProjectSubscriptionSummary]] = [:]
    public var messagesByKey: [String: [ProjectMessage]] = [:]
    public var hasMoreMessagesByKey: [String: Bool] = [:]
    public var turnStatusByKey: [String: ProjectTurnStatus] = [:]
    public var queueByKey: [String: ProjectTargetQueueState] = [:]
    public var pendingDecisionsBySlug: [String: [ProjectMessage]] = [:]
    public var lastNotification: ProjectNotificationEvent?

    public init() {}

    public mutating func setProjects(_ list: [ProjectRecord]) {
        projects = list
    }

    public mutating func setInfo(_ info: ProjectInfoResult) {
        let slug = info.project.slug
        infoBySlug[slug] = info
        upsertProject(info.project)
        for proposal in info.pendingProposals {
            proposalsById[proposal.id] = proposal
        }
        for approval in info.pendingP2PApprovals {
            p2pApprovalsById[approval.id] = approval
        }
        if let pending = info.pendingDecisions {
            pendingDecisionsBySlug[slug] = ProjectsMessagesHelpers.mergePendingDecisionMessages(
                infoPending: pending,
                channelMessages: messages(for: slug, target: ProjectsMessagesHelpers.channelTarget)
            )
        }
    }

    public mutating func setThreadsWithProposals(_ result: ProjectThreadsWithProposalsResult) {
        let slug = result.projectSlug
        for proposal in result.proposals {
            proposalsById[proposal.id] = proposal
        }
        let pendingProposals = result.proposals.filter { $0.status == .pending }
        if var existing = infoBySlug[slug] {
            existing.threads = result.threads
            existing.pendingProposals = pendingProposals
            infoBySlug[slug] = existing
        } else if let record = projects.first(where: { $0.slug == slug }) {
            infoBySlug[slug] = ProjectInfoResult(
                project: record,
                instructions: "",
                threads: result.threads,
                pendingProposals: pendingProposals,
                pendingP2PApprovals: [],
                p2pGrants: []
            )
        }
    }

    public mutating func setRoutines(_ result: ProjectRoutinesListResult, for slug: String) {
        routinesBySlug[slug] = result
    }

    public mutating func setTodo(_ todo: ProjectThreadTodoSummary?, for threadId: String) {
        if let todo, todo.total > 0 {
            todoByThreadId[threadId] = todo
        } else {
            todoByThreadId.removeValue(forKey: threadId)
        }
    }

    /// Reconciles a fetched `ProjectMessagesPageResult` with cached stream messages.
    /// - `loadEarlier == true`: merges older page into existing history and updates `hasMore`.
    /// - `loadEarlier == false` (latest page): preserves mid-fetch live messages newer than the
    ///   page tail; merges contiguously without resurrecting `hasMore` when `existing` overlaps
    ///   `page.messages`; replaces disconnected older prefixes when `page.hasMore` is true with
    ///   zero overlap so offline gaps never become permanently unreachable.
    public mutating func setMessagesPage(
        _ page: ProjectMessagesPageResult,
        loadEarlier: Bool = false
    ) {
        let key = ProjectsMessagesHelpers.streamKey(slug: page.projectSlug, target: page.target)
        let sortedPage = ProjectsMessagesHelpers.mergeMessages(existing: [], incoming: page.messages)
        let existing = messagesByKey[key] ?? []

        if !loadEarlier {
            if let turnStatus = page.turnStatus {
                let prev = turnStatusByKey[key]
                if prev == nil || turnStatus.updatedAt >= prev!.updatedAt {
                    turnStatusByKey[key] = turnStatus
                }
            } else {
                turnStatusByKey.removeValue(forKey: key)
            }
            syncQueueFromPage(page, loadEarlier: false)
        }
        syncPendingDecisionsFromPage(page)

        if loadEarlier {
            messagesByKey[key] = ProjectsMessagesHelpers.mergeMessages(
                existing: existing,
                incoming: sortedPage
            )
            hasMoreMessagesByKey[key] = page.hasMore
            return
        }

        guard let pageFirst = sortedPage.first, let pageLast = sortedPage.last else {
            if !page.hasMore {
                hasMoreMessagesByKey[key] = false
            }
            if existing.isEmpty {
                messagesByKey[key] = []
            }
            return
        }

        let newerLive = existing.filter {
            $0.timestamp > pageLast.timestamp
                || ($0.timestamp == pageLast.timestamp && $0.id > pageLast.id)
        }

        if !page.hasMore {
            messagesByKey[key] = ProjectsMessagesHelpers.mergeMessages(
                existing: sortedPage,
                incoming: newerLive
            )
            hasMoreMessagesByKey[key] = false
            return
        }

        // Only retain cached older history when `pageFirst` itself is present in `existing`,
        // proving continuity across the older boundary (a mid-fetch live event matching only
        // the page tail cannot mask a gap before `pageFirst`).
        let existingContainsPageFirst = existing.contains { $0.id == pageFirst.id }
        if existingContainsPageFirst {
            let olderExisting = existing.filter {
                $0.timestamp < pageFirst.timestamp
                    || ($0.timestamp == pageFirst.timestamp && $0.id < pageFirst.id)
            }
            messagesByKey[key] = ProjectsMessagesHelpers.mergeMessages(
                existing: olderExisting + newerLive,
                incoming: sortedPage
            )
            // Keep `hasMore == false` if we already loaded all earlier history contiguously.
            if hasMoreMessagesByKey[key] == false {
                hasMoreMessagesByKey[key] = false
            } else {
                hasMoreMessagesByKey[key] = true
            }
        } else {
            // Gap > page size (or first load): drop unreachable stale prefix so Load Earlier can fill it.
            messagesByKey[key] = ProjectsMessagesHelpers.mergeMessages(
                existing: sortedPage,
                incoming: newerLive
            )
            hasMoreMessagesByKey[key] = true
        }
    }

    public mutating func appendMessage(_ message: ProjectMessage, projectSlug: String, target: String) {
        let key = ProjectsMessagesHelpers.streamKey(slug: projectSlug, target: target)
        let current = messagesByKey[key] ?? []
        messagesByKey[key] = ProjectsMessagesHelpers.appendMessage(existing: current, message: message)
        syncPendingDecisionOnAppend(message, projectSlug: projectSlug, target: target)
    }

    public mutating func setSubscriptions(_ subscriptions: [ProjectSubscriptionSummary], for slug: String) {
        subscriptionsBySlug[slug] = subscriptions
    }

    public mutating func apply(_ event: ProjectBridgeEvent) {
        switch event {
        case .projectCreated(let project), .projectUpdated(let project):
            upsertProject(project)

        case .projectDeleted(let slug):
            projects.removeAll { $0.slug == slug }
            infoBySlug.removeValue(forKey: slug)
            pendingDecisionsBySlug.removeValue(forKey: slug)
            routinesBySlug.removeValue(forKey: slug)
            subscriptionsBySlug.removeValue(forKey: slug)
            let prefix = "\(slug)::"
            messagesByKey = messagesByKey.filter { !$0.key.hasPrefix(prefix) }
            hasMoreMessagesByKey = hasMoreMessagesByKey.filter { !$0.key.hasPrefix(prefix) }
            turnStatusByKey = turnStatusByKey.filter { !$0.key.hasPrefix(prefix) }
            queueByKey = queueByKey.filter { !$0.key.hasPrefix(prefix) }

        case .mainLaunched(_, let project, _, _, _), .mainHandedOff(_, let project, _, _, _, _):
            upsertProject(project)
            let key = ProjectsMessagesHelpers.streamKey(slug: project.slug)
            turnStatusByKey.removeValue(forKey: key)
            queueByKey.removeValue(forKey: key)

        case .threadResolved(let slug, let thread):
            upsertThread(thread, in: slug)
            let key = ProjectsMessagesHelpers.streamKey(slug: slug, target: thread.id)
            turnStatusByKey.removeValue(forKey: key)
            queueByKey.removeValue(forKey: key)

        case .threadLaunched(let slug, let thread),
             .threadAdopted(let slug, let thread),
             .threadReopened(let slug, let thread),
             .threadWorktreeCleaned(let slug, let thread),
             .threadWoken(let slug, _, let thread):
            upsertThread(thread, in: slug)

        case .threadSlept:
            break

        case .threadTodoUpdated(_, let threadId, _, let todo):
            setTodo(todo, for: threadId)

        case .proposalCreated(let proposal), .proposalUpdated(let proposal):
            proposalsById[proposal.id] = proposal
            if var info = infoBySlug[proposal.projectSlug] {
                if proposal.status == .pending {
                    if let idx = info.pendingProposals.firstIndex(where: { $0.id == proposal.id }) {
                        info.pendingProposals[idx] = proposal
                    } else {
                        info.pendingProposals.insert(proposal, at: 0)
                    }
                } else {
                    info.pendingProposals.removeAll { $0.id == proposal.id }
                }
                infoBySlug[proposal.projectSlug] = info
            }

        case .approvalResolved:
            break

        case .p2pApprovalRequested(let request):
            p2pApprovalsById[request.id] = request
            upsertPendingP2P(request)

        case .p2pApprovalResolved(let request, let grant):
            p2pApprovalsById[request.id] = request
            removePendingP2P(id: request.id)
            if let grant {
                for slug in grant.projects {
                    if var info = infoBySlug[slug],
                        !info.p2pGrants.contains(where: { $0.key == grant.key })
                    {
                        info.p2pGrants.append(grant)
                        infoBySlug[slug] = info
                    }
                }
            }

        case .p2pMessageDelivered(let receipt):
            if let req = receipt.approvalRequest {
                p2pApprovalsById[req.id] = req
                if req.status == .pending {
                    upsertPendingP2P(req)
                } else {
                    removePendingP2P(id: req.id)
                }
            }

        case .p2pGrantsRevoked(let slug, _):
            if var info = infoBySlug[slug] {
                info.p2pGrants.removeAll { $0.projects.contains(slug) }
                infoBySlug[slug] = info
            }
            for key in Array(infoBySlug.keys) where key != slug {
                if var other = infoBySlug[key] {
                    other.p2pGrants.removeAll { $0.projects.contains(slug) }
                    infoBySlug[key] = other
                }
            }

        case .routineRun(let record):
            if var list = routinesBySlug[record.projectSlug] {
                if let idx = list.routines.firstIndex(where: { $0.id == record.routineId }) {
                    list.routines[idx].lastRunAt = record.finishedAt
                    list.routines[idx].lastRunStatus = record.status
                    list.routines[idx].lastRunSummary = record.silent ? nil : (record.output ?? record.error)
                }
                list.recentRuns.removeAll { $0.id == record.id }
                list.recentRuns.insert(record, at: 0)
                if list.recentRuns.count > 50 {
                    list.recentRuns = Array(list.recentRuns.prefix(50))
                }
                routinesBySlug[record.projectSlug] = list
            }

        case .projectNotification(let notification):
            lastNotification = notification

        case .projectMessageAppended(let slug, let target, let message):
            appendMessage(message, projectSlug: slug, target: target)

        case .projectMessagesReplaced(let slug, let target, let messages, let hasMore):
            replaceMessages(messages, hasMore: hasMore, projectSlug: slug, target: target)

        case .projectQueueChanged(let slug, let target, let queue):
            setQueue(queue, projectSlug: slug, target: target)

        case .projectSubscriptionsChanged(let slug, let subscriptions):
            subscriptionsBySlug[slug] = subscriptions

        case .projectTurnStateChanged(let slug, let target, let status):
            setTurnStatus(status, projectSlug: slug, target: target)

        case .projectReconciled(
            let slug,
            _,
            let mainTerminalAddress,
            let addedThreads,
            let updatedThreads,
            let disappearedThreadIds
        ):
            if let idx = projects.firstIndex(where: { $0.slug == slug }) {
                projects[idx].mainTerminalAddress = mainTerminalAddress
            }
            if var info = infoBySlug[slug] {
                info.project.mainTerminalAddress = mainTerminalAddress
                if !disappearedThreadIds.isEmpty {
                    let gone = Set(disappearedThreadIds)
                    info.threads.removeAll { gone.contains($0.id) }
                    for tid in disappearedThreadIds {
                        todoByThreadId.removeValue(forKey: tid)
                    }
                }
                infoBySlug[slug] = info
            }
            for thread in addedThreads + updatedThreads {
                upsertThread(thread, in: slug)
            }
        }
    }

    public func waitingThreadCount(for slug: String, snapshot: HerdrSnapshot?) -> Int {
        guard let threads = infoBySlug[slug]?.threads else { return 0 }
        return threads.reduce(into: 0) { count, thread in
            if ProjectsHelpers.effectiveThreadStatus(for: thread, snapshot: snapshot) == .waitingHuman {
                count += 1
            }
        }
    }

    public func workingThreadCount(for slug: String, snapshot: HerdrSnapshot?) -> Int {
        guard let threads = infoBySlug[slug]?.threads else { return 0 }
        return threads.reduce(into: 0) { count, thread in
            if ProjectsHelpers.effectiveThreadStatus(for: thread, snapshot: snapshot) == .working {
                count += 1
            }
        }
    }

    /// Reconciles cached pending P2P approvals against the authoritative server snapshot.
    public mutating func reconcilePendingP2P(_ latest: [ProjectP2PApprovalRequest]) {
        let pending = latest.filter { $0.status == .pending }
        let livePendingIds = Set(pending.map(\.id))
        for (id, existing) in p2pApprovalsById
        where existing.status == .pending && !livePendingIds.contains(id) {
            p2pApprovalsById.removeValue(forKey: id)
        }
        for slug in Array(infoBySlug.keys) {
            if var info = infoBySlug[slug] {
                info.pendingP2PApprovals.removeAll { !livePendingIds.contains($0.id) }
                infoBySlug[slug] = info
            }
        }
        for req in pending {
            p2pApprovalsById[req.id] = req
            upsertPendingP2P(req)
        }
    }

    /// Deduplicated pending outgoing cross-project P2P approvals for `slug` (`fromProjectSlug == slug`).
    public func pendingOutgoingP2PCount(
        for slug: String,
        extraPending: [ProjectP2PApprovalRequest] = []
    ) -> Int {
        var ids: Set<String> = []
        for req in infoBySlug[slug]?.pendingP2PApprovals ?? []
        where req.status == .pending && req.fromProjectSlug == slug {
            ids.insert(req.id)
        }
        for req in p2pApprovalsById.values
        where req.status == .pending && req.fromProjectSlug == slug {
            ids.insert(req.id)
        }
        for req in extraPending
        where req.status == .pending && req.fromProjectSlug == slug {
            ids.insert(req.id)
        }
        return ids.count
    }

    /// Total waiting count for a project row and Inbox aggregation: waiting child threads plus a
    /// live blocked/errored Main Coordinator terminal plus pending outgoing P2P approvals.
    public func waitingCount(
        for slug: String,
        snapshot: HerdrSnapshot?,
        extraPendingP2P: [ProjectP2PApprovalRequest] = []
    ) -> Int {
        var count = waitingThreadCount(for: slug, snapshot: snapshot)
        if let main = liveMainTerminal(for: slug, snapshot: snapshot),
            main.isBlocked || main.status?.state == "error"
        {
            count += 1
        }
        count += pendingOutgoingP2PCount(for: slug, extraPending: extraPendingP2P)
        return count
    }

    /// Total working count for a project row: working child threads plus an actively working Main
    /// Coordinator terminal so freshly launched projects still surface the quiet working dot.
    public func workingCount(for slug: String, snapshot: HerdrSnapshot?) -> Int {
        var count = workingThreadCount(for: slug, snapshot: snapshot)
        if let main = liveMainTerminal(for: slug, snapshot: snapshot),
            main.status?.state == "working"
        {
            count += 1
        }
        return count
    }

    public func indicator(
        for slug: String,
        snapshot: HerdrSnapshot?,
        extraPendingP2P: [ProjectP2PApprovalRequest] = []
    ) -> ProjectRowIndicator {
        ProjectsHelpers.projectRowIndicator(
            threads: infoBySlug[slug]?.threads ?? [],
            mainTerminal: liveMainTerminal(for: slug, snapshot: snapshot),
            snapshot: snapshot,
            waitingCount: waitingCount(for: slug, snapshot: snapshot, extraPendingP2P: extraPendingP2P),
            pendingP2PCount: pendingOutgoingP2PCount(for: slug, extraPending: extraPendingP2P)
        )
    }

    private func liveMainTerminal(for slug: String, snapshot: HerdrSnapshot?) -> HerdrTerminal? {
        let project = infoBySlug[slug]?.project ?? projects.first(where: { $0.slug == slug })
        guard let mainAddress = project?.mainTerminalAddress, !mainAddress.isEmpty else {
            return nil
        }
        let threadAddresses = Set((infoBySlug[slug]?.threads ?? []).map(\.terminalAddress))
        guard !threadAddresses.contains(mainAddress) else { return nil }
        guard let live = snapshot?.terminals.first(where: { $0.address == mainAddress }), live.isLive else {
            return nil
        }
        return live
    }

    private mutating func upsertProject(_ project: ProjectRecord) {
        if let idx = projects.firstIndex(where: { $0.slug == project.slug || $0.id == project.id }) {
            projects[idx] = project
        } else {
            projects.append(project)
        }
        if var info = infoBySlug[project.slug] {
            info.project = project
            infoBySlug[project.slug] = info
        }
    }

    private mutating func upsertThread(_ thread: ProjectThreadRef, in slug: String) {
        if var info = infoBySlug[slug] {
            if let idx = info.threads.firstIndex(where: { $0.id == thread.id }) {
                info.threads[idx] = thread
            } else {
                info.threads.insert(thread, at: 0)
            }
            infoBySlug[slug] = info
        } else if let record = projects.first(where: { $0.slug == slug }) {
            infoBySlug[slug] = ProjectInfoResult(
                project: record,
                instructions: "",
                threads: [thread],
                pendingProposals: [],
                pendingP2PApprovals: [],
                p2pGrants: []
            )
        }
    }

    private mutating func upsertPendingP2P(_ request: ProjectP2PApprovalRequest) {
        for slug in Set([request.fromProjectSlug, request.toProjectSlug]) {
            if var info = infoBySlug[slug] {
                if let idx = info.pendingP2PApprovals.firstIndex(where: { $0.id == request.id }) {
                    info.pendingP2PApprovals[idx] = request
                } else {
                    info.pendingP2PApprovals.insert(request, at: 0)
                }
                infoBySlug[slug] = info
            }
        }
    }

    private mutating func removePendingP2P(id: String) {
        for slug in Array(infoBySlug.keys) {
            if var info = infoBySlug[slug] {
                info.pendingP2PApprovals.removeAll { $0.id == id }
                infoBySlug[slug] = info
            }
        }
    }
}
