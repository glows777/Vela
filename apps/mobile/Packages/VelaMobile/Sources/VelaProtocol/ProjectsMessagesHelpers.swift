import Foundation

// MARK: - Projects v3 Pure Message Log, Subscriptions & Pending Decisions Helpers

/// Inline block splitting canonical `ProjectMessage.content` around `[[thread:<id>]]` pills
/// while delegating all Markdown rendering to `VelaMarkdownView` + `SafeMarkdownGuard`.
public enum ProjectMessageContentBlock: Sendable, Equatable {
    case markdown(String)
    case threadPill(threadId: String, label: String?)
}

/// Aggregated Pending Decisions for the top of Overview `Threads` tab:
/// pending Proposals, pending P2P Approvals, and `waiting_human` ("Needs you") threads.
public struct ProjectPendingDecisions: Sendable, Equatable {
    public let proposals: [ProjectThreadProposal]
    public let p2pApprovals: [ProjectP2PApprovalRequest]
    public let waitingThreads: [ProjectThreadRef]

    public init(
        proposals: [ProjectThreadProposal],
        p2pApprovals: [ProjectP2PApprovalRequest],
        waitingThreads: [ProjectThreadRef]
    ) {
        self.proposals = proposals
        self.p2pApprovals = p2pApprovals
        self.waitingThreads = waitingThreads
    }

    public var pendingProposalItemCount: Int {
        proposals.reduce(0) { total, proposal in
            total + proposal.items.filter { $0.status == .pending }.count
        }
    }

    public var totalCount: Int {
        pendingProposalItemCount + p2pApprovals.count + waitingThreads.count
    }

    public var isEmpty: Bool {
        proposals.isEmpty && p2pApprovals.isEmpty && waitingThreads.isEmpty
    }
}

/// Pure, cross-platform presence state machine for Projects v3 Wake suppression.
/// Prevents SwiftUI `NavigationStack` push/pop `onAppear` / `onDisappear` race conditions from
/// clobbering an active `.thread` presence with `.none` (or an active `.channel` with stale state).
public struct ProjectPresenceSnapshot: Sendable, Equatable {
    public let slug: String
    public let view: ProjectPresenceViewKind
    public let threadId: String?
    public let hasMainDraft: Bool?

    public init(
        slug: String,
        view: ProjectPresenceViewKind,
        threadId: String? = nil,
        hasMainDraft: Bool? = nil
    ) {
        self.slug = slug
        self.view = view
        self.threadId = threadId
        self.hasMainDraft = hasMainDraft
    }
}

public struct ProjectPresenceTracker: Sendable, Equatable {
    private var activeChannelSlugs: Set<String> = []
    private var activeThreadBySlug: [String: String] = [:]
    private var hasMainDraftBySlug: [String: Bool] = [:]
    private var isForeground = true
    private var lastEmittedBySlug: [String: ProjectPresenceSnapshot] = [:]

    public init() {}

    public mutating func enterChannel(slug: String, forceEmit: Bool = false) -> ProjectPresenceSnapshot? {
        activeChannelSlugs.insert(slug)
        return resolve(slug: slug, forceEmit: forceEmit)
    }

    public mutating func leaveChannel(slug: String) -> ProjectPresenceSnapshot? {
        activeChannelSlugs.remove(slug)
        hasMainDraftBySlug.removeValue(forKey: slug)
        return resolve(slug: slug, forceEmit: false)
    }

    public mutating func enterThread(
        slug: String,
        threadId: String,
        forceEmit: Bool = false
    ) -> ProjectPresenceSnapshot? {
        activeThreadBySlug[slug] = threadId
        return resolve(slug: slug, forceEmit: forceEmit)
    }

    public mutating func leaveThread(slug: String, threadId: String) -> ProjectPresenceSnapshot? {
        if activeThreadBySlug[slug] == threadId {
            activeThreadBySlug.removeValue(forKey: slug)
        }
        return resolve(slug: slug, forceEmit: false)
    }

    public mutating func setForeground(
        _ active: Bool,
        slug: String,
        forceEmit: Bool = false
    ) -> ProjectPresenceSnapshot? {
        isForeground = active
        return resolve(slug: slug, forceEmit: forceEmit)
    }

    public mutating func setMainDraft(_ hasDraft: Bool, slug: String) -> ProjectPresenceSnapshot? {
        hasMainDraftBySlug[slug] = hasDraft
        return resolve(slug: slug, forceEmit: false)
    }

    public mutating func clearEmittedCache() {
        lastEmittedBySlug = [:]
    }

    public mutating func clearProject(slug: String) {
        activeChannelSlugs.remove(slug)
        activeThreadBySlug.removeValue(forKey: slug)
        hasMainDraftBySlug.removeValue(forKey: slug)
        lastEmittedBySlug.removeValue(forKey: slug)
    }

    public func effectiveSnapshot(for slug: String) -> ProjectPresenceSnapshot {
        guard isForeground else {
            return ProjectPresenceSnapshot(slug: slug, view: .none)
        }
        if let threadId = activeThreadBySlug[slug] {
            return ProjectPresenceSnapshot(slug: slug, view: .thread, threadId: threadId)
        }
        if activeChannelSlugs.contains(slug) {
            return ProjectPresenceSnapshot(
                slug: slug,
                view: .channel,
                hasMainDraft: hasMainDraftBySlug[slug]
            )
        }
        return ProjectPresenceSnapshot(slug: slug, view: .none)
    }

    private mutating func resolve(slug: String, forceEmit: Bool) -> ProjectPresenceSnapshot? {
        let next = effectiveSnapshot(for: slug)
        if !forceEmit && lastEmittedBySlug[slug] == next {
            return nil
        }
        lastEmittedBySlug[slug] = next
        return next
    }
}

/// Pure, cross-platform helpers for Projects v3 message log merging, subscriptions,
/// quoted root message resolution, `attachedOutputs` targets, and Pending Decisions.
public enum ProjectsMessagesHelpers {
    public static let channelTarget = "channel"

    public static func streamKey(slug: String, target: String = channelTarget) -> String {
        let normalizedTarget = target.trimmingCharacters(in: .whitespacesAndNewlines)
        return "\(slug)::\(normalizedTarget.isEmpty ? channelTarget : normalizedTarget)"
    }

    /// Merges incoming messages with existing cached messages, deduplicating by `id` (latest wins)
    /// and enforcing deterministic chronological order `(timestamp ascending, id ascending)`.
    public static func mergeMessages(
        existing: [ProjectMessage],
        incoming: [ProjectMessage]
    ) -> [ProjectMessage] {
        var byId: [String: ProjectMessage] = [:]
        byId.reserveCapacity(existing.count + incoming.count)
        for msg in existing {
            byId[msg.id] = msg
        }
        for msg in incoming {
            byId[msg.id] = msg
        }
        return byId.values.sorted { lhs, rhs in
            if lhs.timestamp != rhs.timestamp {
                return lhs.timestamp < rhs.timestamp
            }
            return lhs.id < rhs.id
        }
    }

    /// Appends or updates a single message in chronological order without creating duplicates.
    public static func appendMessage(
        existing: [ProjectMessage],
        message: ProjectMessage
    ) -> [ProjectMessage] {
        if let idx = existing.firstIndex(where: { $0.id == message.id }) {
            var next = existing
            next[idx] = message
            if existing[idx].timestamp == message.timestamp {
                return next
            }
            return next.sorted { lhs, rhs in
                lhs.timestamp != rhs.timestamp ? lhs.timestamp < rhs.timestamp : lhs.id < rhs.id
            }
        }
        if let last = existing.last,
            last.timestamp < message.timestamp
                || (last.timestamp == message.timestamp && last.id < message.id)
        {
            return existing + [message]
        }
        return mergeMessages(existing: existing, incoming: [message])
    }

    /// Filters a project's subscriptions to a specific thread when `threadId` is non-nil.
    public static func filterSubscriptions(
        _ subscriptions: [ProjectSubscriptionSummary],
        threadId: String?
    ) -> [ProjectSubscriptionSummary] {
        guard let threadId, !threadId.isEmpty else { return subscriptions }
        return subscriptions.filter { $0.threadId == threadId }
    }

    /// Compact Mono badge label for a PR or URL subscription (`PR #42` or `host/path`).
    public static func subscriptionBadgeLabel(for subscription: ProjectSubscriptionSummary) -> String {
        switch subscription {
        case .pr(_, _, _, let repo, let prNumber, _, _, _, _, _, _, _, _, _):
            let shortRepo = repo.split(separator: "/").last.map(String.init) ?? repo
            return shortRepo.isEmpty ? "PR #\(prNumber)" : "\(shortRepo) #\(prNumber)"
        case .url(_, _, _, let rawUrl, _, _, _, _, _, _):
            guard let url = URL(string: rawUrl), let host = url.host, !host.isEmpty else {
                return String(rawUrl.prefix(28))
            }
            let path = url.path
            if path.isEmpty || path == "/" {
                return host
            }
            let compactPath = path.count > 16 ? "\(path.prefix(15))…" : path
            return "\(host)\(compactPath)"
        }
    }

    /// Safe external URL for a PR or URL subscription badge (`https://github.com/<owner>/<repo>/pull/<n>` or watched URL).
    public static func subscriptionExternalURL(for subscription: ProjectSubscriptionSummary) -> URL? {
        switch subscription {
        case .pr(_, _, _, let repo, let prNumber, _, _, _, _, _, _, _, _, _):
            guard prNumber > 0 else { return nil }
            let trimmed = repo.trimmingCharacters(in: .whitespacesAndNewlines)
            let parts = trimmed.split(separator: "/", omittingEmptySubsequences: false)
            guard parts.count == 2,
                parts.allSatisfy({ segment in
                    !segment.isEmpty
                        && segment.allSatisfy {
                            $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" || $0 == "."
                        }
                })
            else { return nil }
            guard let url = URL(string: "https://github.com/\(parts[0])/\(parts[1])/pull/\(prNumber)"),
                SafeMarkdownGuard.isAllowedExternalURL(url)
            else { return nil }
            return url
        case .url(_, _, _, let rawUrl, _, _, _, _, _, _):
            guard let url = URL(string: rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)),
                SafeMarkdownGuard.isAllowedExternalURL(url)
            else { return nil }
            return url
        }
    }

    /// Resolves the verbatim quoted user root message for a Thread header:
    /// 1. Leading thread message's embedded `quotedMessage` snapshot;
    /// 2. Lookup of `thread.rootMessageId` (or leading message's `quotedMessageId`) in channel messages;
    /// 3. `nil` when the thread was not spawned from a quoted channel message.
    public static func quotedRootMessage(
        for thread: ProjectThreadRef?,
        threadMessages: [ProjectMessage],
        channelMessages: [ProjectMessage]
    ) -> ProjectQuotedMessageSnapshot? {
        if let embedded = threadMessages.first(where: { $0.quotedMessage != nil })?.quotedMessage {
            return embedded
        }
        let candidateId =
            thread?.rootMessageId?.trimmingCharacters(in: .whitespacesAndNewlines)
            ?? threadMessages.first?.quotedMessageId?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let candidateId, !candidateId.isEmpty else { return nil }
        guard let channelMatch = channelMessages.first(where: { $0.id == candidateId }) else {
            return nil
        }
        let authorKind: String = switch channelMatch.author {
        case .human: "human"
        case .coordinator: "coordinator"
        case .thread: "thread"
        case .system: "system"
        }
        return ProjectQuotedMessageSnapshot(
            id: channelMatch.id,
            authorKind: authorKind,
            content: channelMatch.content,
            timestamp: channelMatch.timestamp
        )
    }

    /// Aggregates pending Proposals (with >= 1 pending item), pending P2P approvals, and
    /// `waiting_human` threads into a single deterministic Overview Pending Decisions model.
    public static func pendingDecisions(
        proposals: [ProjectThreadProposal],
        p2pApprovals: [ProjectP2PApprovalRequest],
        threads: [ProjectThreadRef],
        snapshot: HerdrSnapshot?
    ) -> ProjectPendingDecisions {
        let activeProposals = proposals
            .filter { $0.status == .pending && $0.items.contains(where: { $0.status == .pending }) }
            .sorted { $0.createdAt > $1.createdAt }
        var p2pById: [String: ProjectP2PApprovalRequest] = [:]
        for req in p2pApprovals where req.status == .pending {
            p2pById[req.id] = req
        }
        let activeP2P = p2pById.values.sorted { $0.createdAt > $1.createdAt }
        let waitingThreads = threads
            .filter { ProjectsHelpers.effectiveThreadStatus(for: $0, snapshot: snapshot) == .waitingHuman }
            .sorted { $0.updatedAt > $1.updatedAt }
        return ProjectPendingDecisions(
            proposals: activeProposals,
            p2pApprovals: activeP2P,
            waitingThreads: waitingThreads
        )
    }

    /// Splits `content` around inline `[[thread:<id>]]` (or `[[thread:<id>|label]]`) references
    /// while preserving fenced code blocks (```` ``` ````) and inline backtick code spans verbatim.
    public static func parseThreadPillBlocks(_ content: String) -> [ProjectMessageContentBlock] {
        guard content.contains("[[thread:") else {
            return content.isEmpty ? [] : [.markdown(content)]
        }
        var blocks: [ProjectMessageContentBlock] = []
        var markdownBuffer = ""
        var cursor = content.startIndex
        var inFencedCode = false
        var inInlineCode = false

        while cursor < content.endIndex {
            if !inInlineCode,
                content[cursor...].hasPrefix("```"),
                cursor == content.startIndex || content[content.index(before: cursor)] == "\n"
            {
                inFencedCode.toggle()
                let next = content.index(cursor, offsetBy: 3)
                markdownBuffer.append(contentsOf: content[cursor..<next])
                cursor = next
                continue
            }

            if !inFencedCode, content[cursor] == "`" {
                inInlineCode.toggle()
                markdownBuffer.append(content[cursor])
                cursor = content.index(after: cursor)
                continue
            }

            if !inFencedCode && !inInlineCode, content[cursor...].hasPrefix("[[thread:") {
                let idStart = content.index(cursor, offsetBy: "[[thread:".count)
                if let closeRange = content.range(of: "]]", range: idStart..<content.endIndex) {
                    let inner = String(content[idStart..<closeRange.lowerBound])
                    let parts = inner.split(separator: "|", maxSplits: 1, omittingEmptySubsequences: false)
                    let rawId = String(parts[0]).trimmingCharacters(in: .whitespacesAndNewlines)
                    let rawLabel = parts.count > 1
                        ? String(parts[1]).trimmingCharacters(in: .whitespacesAndNewlines)
                        : nil
                    let validId = !rawId.isEmpty
                        && !rawId.contains("\n")
                        && rawId.allSatisfy {
                            $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" || $0 == "."
                        }
                    if validId {
                        let flushed = markdownBuffer.trimmingCharacters(in: .newlines)
                        if !flushed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            blocks.append(.markdown(flushed))
                        }
                        markdownBuffer = ""
                        blocks.append(
                            .threadPill(
                                threadId: rawId,
                                label: rawLabel?.isEmpty == false ? rawLabel : nil
                            )
                        )
                        cursor = closeRange.upperBound
                        continue
                    }
                }
            }

            markdownBuffer.append(content[cursor])
            cursor = content.index(after: cursor)
        }

        let tail = markdownBuffer.trimmingCharacters(in: .newlines)
        if !tail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            blocks.append(.markdown(tail))
        }
        return blocks
    }

    /// Builds a `ProjectLibraryNode` target for previewable `.artifact` / library `.file` outputs,
    /// rejecting path traversal (`..`) and absolute host paths.
    public static func libraryPreviewNode(for output: ProjectAttachedOutput) -> ProjectLibraryNode? {
        guard output.kind == .artifact || output.kind == .file else { return nil }
        var normalized = output.pathOrUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        if normalized.hasPrefix("./") {
            normalized = String(normalized.dropFirst(2))
        }
        if normalized.hasPrefix("library/") {
            normalized = String(normalized.dropFirst("library/".count))
        }
        guard !normalized.isEmpty,
            !normalized.hasPrefix("/"),
            !normalized.hasPrefix("~"),
            !normalized.contains("://")
        else { return nil }
        let components = normalized.split(separator: "/", omittingEmptySubsequences: false)
        guard !components.contains("..") else { return nil }
        let fileName = components.last.map(String.init) ?? output.label
        return ProjectLibraryNode(
            path: normalized,
            name: output.label.isEmpty ? fileName : output.label,
            kind: .file,
            sizeBytes: 0,
            updatedAt: 0
        )
    }

    /// Validates an `.url` attached output for safe external opening (`http`/`https`/`mailto`).
    public static func safeExternalURL(for output: ProjectAttachedOutput) -> URL? {
        guard output.kind == .url else { return nil }
        let trimmed = output.pathOrUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed), SafeMarkdownGuard.isAllowedExternalURL(url) else {
            return nil
        }
        return url
    }
}
