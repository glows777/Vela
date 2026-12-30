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
/// clobbering an active `.thread` presence with `.none`, guards against late async `onDisappear`
/// via unique visit tokens, and ALWAYS emits an explicit `Bool` `hasMainDraft` so host presence
/// never gets stuck in `active_conversation` when leaving Main or backgrounding.
public struct ProjectPresenceSnapshot: Sendable, Equatable {
    public let slug: String
    public let view: ProjectPresenceViewKind
    public let threadId: String?
    public let hasMainDraft: Bool

    public init(
        slug: String,
        view: ProjectPresenceViewKind,
        threadId: String? = nil,
        hasMainDraft: Bool = false
    ) {
        self.slug = slug
        self.view = view
        self.threadId = threadId
        self.hasMainDraft = hasMainDraft
    }
}

public struct ProjectPresenceTracker: Sendable, Equatable {
    private struct ThreadVisit: Sendable, Equatable {
        let token: UInt64
        let threadId: String
    }

    private var nextToken: UInt64 = 1
    private var activeChannelTokensBySlug: [String: Set<UInt64>] = [:]
    private var activeThreadStackBySlug: [String: [ThreadVisit]] = [:]
    private var hasMainDraftBySlug: [String: Bool] = [:]
    private var isForeground = true
    private var lastEmittedBySlug: [String: ProjectPresenceSnapshot] = [:]

    public init() {}

    public mutating func beginChannelVisit(
        slug: String,
        isForeground: Bool = true,
        forceEmit: Bool = false
    ) -> (token: UInt64, snapshot: ProjectPresenceSnapshot?) {
        let token = allocateToken()
        self.isForeground = isForeground
        activeChannelTokensBySlug[slug, default: []].insert(token)
        return (token, resolve(slug: slug, forceEmit: forceEmit))
    }

    public mutating func endChannelVisit(slug: String, token: UInt64) -> ProjectPresenceSnapshot? {
        guard var tokens = activeChannelTokensBySlug[slug], tokens.remove(token) != nil else {
            return nil
        }
        if tokens.isEmpty {
            activeChannelTokensBySlug.removeValue(forKey: slug)
            hasMainDraftBySlug.removeValue(forKey: slug)
        } else {
            activeChannelTokensBySlug[slug] = tokens
        }
        return resolve(slug: slug, forceEmit: false)
    }

    public mutating func beginThreadVisit(
        slug: String,
        threadId: String,
        isForeground: Bool = true,
        forceEmit: Bool = false
    ) -> (token: UInt64, snapshot: ProjectPresenceSnapshot?) {
        let token = allocateToken()
        self.isForeground = isForeground
        activeThreadStackBySlug[slug, default: []].append(ThreadVisit(token: token, threadId: threadId))
        return (token, resolve(slug: slug, forceEmit: forceEmit))
    }

    public mutating func endThreadVisit(slug: String, token: UInt64) -> ProjectPresenceSnapshot? {
        guard var stack = activeThreadStackBySlug[slug],
            let index = stack.firstIndex(where: { $0.token == token })
        else { return nil }
        stack.remove(at: index)
        if stack.isEmpty {
            activeThreadStackBySlug.removeValue(forKey: slug)
        } else {
            activeThreadStackBySlug[slug] = stack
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
        activeChannelTokensBySlug.removeValue(forKey: slug)
        activeThreadStackBySlug.removeValue(forKey: slug)
        hasMainDraftBySlug.removeValue(forKey: slug)
        lastEmittedBySlug.removeValue(forKey: slug)
    }

    public func effectiveSnapshot(for slug: String) -> ProjectPresenceSnapshot {
        guard isForeground else {
            return ProjectPresenceSnapshot(slug: slug, view: .none, threadId: nil, hasMainDraft: false)
        }
        if let activeThread = activeThreadStackBySlug[slug]?.last {
            return ProjectPresenceSnapshot(
                slug: slug,
                view: .thread,
                threadId: activeThread.threadId,
                hasMainDraft: false
            )
        }
        if activeChannelTokensBySlug[slug]?.isEmpty == false {
            return ProjectPresenceSnapshot(
                slug: slug,
                view: .channel,
                threadId: nil,
                hasMainDraft: hasMainDraftBySlug[slug] ?? false
            )
        }
        return ProjectPresenceSnapshot(slug: slug, view: .none, threadId: nil, hasMainDraft: false)
    }

    private mutating func allocateToken() -> UInt64 {
        let token = nextToken
        nextToken &+= 1
        if nextToken == 0 { nextToken = 1 }
        return token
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

/// Persistent unsent message draft store keyed by `(projectSlug, target)` so switching
/// between `[ Messages | Session ]` or navigating to a Thread never discards typed user input.
public struct ProjectMessageDraftStore: Sendable, Equatable {
    private var draftsByKey: [String: String] = [:]

    public init() {}

    public func draft(slug: String, target: String = ProjectsMessagesHelpers.channelTarget) -> String {
        draftsByKey[ProjectsMessagesHelpers.streamKey(slug: slug, target: target)] ?? ""
    }

    public func hasNonEmptyDraft(slug: String, target: String = ProjectsMessagesHelpers.channelTarget) -> Bool {
        !draft(slug: slug, target: target).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public mutating func setDraft(
        _ text: String,
        slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) {
        let key = ProjectsMessagesHelpers.streamKey(slug: slug, target: target)
        if text.isEmpty {
            draftsByKey.removeValue(forKey: key)
        } else {
            draftsByKey[key] = text
        }
    }

    public mutating func clearProject(slug: String) {
        let prefix = "\(slug)::"
        draftsByKey = draftsByKey.filter { !$0.key.hasPrefix(prefix) }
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
    /// 1. When `thread.rootMessageId` is non-empty, matches ONLY that exact `rootId`
    ///    (embedded `quotedMessage.id == rootId` first, then `channelMessages` lookup — never
    ///    substituting a later mid-thread quote).
    /// 2. When `thread.rootMessageId` is nil/empty AND `!hasMoreThreadMessages`, falls back ONLY
    ///    to `threadMessages.first` (embedded quote or channel lookup for `first.quotedMessageId`).
    /// 3. Otherwise returns `nil`.
    public static func quotedRootMessage(
        for thread: ProjectThreadRef?,
        threadMessages: [ProjectMessage],
        channelMessages: [ProjectMessage],
        hasMoreThreadMessages: Bool = false
    ) -> ProjectQuotedMessageSnapshot? {
        let explicitRootId = thread?.rootMessageId?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let rootId = explicitRootId, !rootId.isEmpty {
            if let embedded = threadMessages.first(where: { $0.quotedMessage?.id == rootId })?.quotedMessage {
                return embedded
            }
            return quotedSnapshotFromChannel(messageId: rootId, channelMessages: channelMessages)
        }

        guard !hasMoreThreadMessages, let firstMessage = threadMessages.first else {
            return nil
        }
        if let embedded = firstMessage.quotedMessage {
            return embedded
        }
        if let fallbackId = firstMessage.quotedMessageId?.trimmingCharacters(in: .whitespacesAndNewlines),
            !fallbackId.isEmpty
        {
            return quotedSnapshotFromChannel(messageId: fallbackId, channelMessages: channelMessages)
        }
        return nil
    }

    private static func quotedSnapshotFromChannel(
        messageId: String,
        channelMessages: [ProjectMessage]
    ) -> ProjectQuotedMessageSnapshot? {
        guard let channelMatch = channelMessages.first(where: { $0.id == messageId }) else {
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
    /// rejecting path traversal (`..`), `.`, backslashes, NUL bytes, empty segments, and absolute host paths.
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
            !normalized.contains("://"),
            !normalized.contains("\\"),
            !normalized.contains("\0")
        else { return nil }
        let components = normalized.split(separator: "/", omittingEmptySubsequences: false)
        guard !components.isEmpty,
            !components.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." })
        else { return nil }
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

    /// Returns true when a message is Main <-> Thread inter-agent communication
    /// (Coordinator -> Thread relay inside a thread, or Thread -> Main in channel)
    /// so views can collapse it by default.
    public static func isInterAgentMessage(
        target: String,
        author: ProjectMessageAuthor
    ) -> Bool {
        if target != channelTarget, case .coordinator = author {
            return true
        }
        if target == channelTarget, case .thread = author {
            return true
        }
        return false
    }

    /// Converts host-projected `ProjectMessage.displaySegments` into native render segments
    /// when non-nil and non-empty, or returns `nil` so callers gracefully fall back to
    /// `parseThreadPillBlocks(message.content)` (backward-compatible with older hosts and
    /// human/system messages).
    public static func hostRenderSegments(
        for message: ProjectMessage
    ) -> [CanonicalTurnRenderSegment]? {
        guard let segments = message.displaySegments, !segments.isEmpty else {
            return nil
        }
        return segments.map { .fromHostSegment($0) }
    }

    /// Returns true when user-initiated actions (such as Intelligent UI `sendToAgent`) may send
    /// guidance to a Project Thread: requires an active Bridge connection and a non-cleaned worktree.
    public static func canSendToThread(
        _ thread: ProjectThreadRef?,
        isConnected: Bool
    ) -> Bool {
        guard isConnected else { return false }
        if let thread, thread.worktreeCleanedAt != nil {
            return false
        }
        return true
    }

    /// Resolves the best available workspace root for a Project Channel or Thread message stream
    /// (`explicit` -> thread worktree/cwd -> live terminal foreground/cwd -> primary repo path).
    public static func resolveWorkspaceRoot(
        explicit: String? = nil,
        thread: ProjectThreadRef? = nil,
        terminal: HerdrTerminal? = nil,
        project: ProjectRecord? = nil
    ) -> String? {
        let candidates: [String?] = [
            explicit,
            thread?.worktreePath,
            thread?.cwd,
            terminal?.foreground?.cwd,
            terminal?.cwd,
            project?.repos.first?.path,
        ]
        for candidate in candidates {
            if let trimmed = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
                return trimmed
            }
        }
        return nil
    }

    /// Collects proposal and P2P approval IDs already rendered inline in host-projected
    /// `ProjectMessage.displaySegments` so `ProjectMainView`'s pending dock never duplicates them.
    public static func collectInlineCardIds(
        messages: [ProjectMessage]
    ) -> ProjectInlineCardIds {
        var proposalIds: Set<String> = []
        var p2pIds: Set<String> = []
        for message in messages {
            guard case .human = message.author else {
                guard let segments = message.displaySegments else { continue }
                for seg in segments {
                    if case .projectInline(_, let inline) = seg {
                        switch inline {
                        case .proposeThreadsCard(let proposalId, _, _, _, _):
                            proposalIds.insert(proposalId)
                        case .p2pApprovalCard(let requestId, _, _, _, _, _, _, _):
                            p2pIds.insert(requestId)
                        case .threadPill:
                            break
                        }
                    }
                }
                continue
            }
        }
        return ProjectInlineCardIds(proposalIds: proposalIds, p2pRequestIds: p2pIds)
    }

    /// Extracts a compact single-line preview snippet for collapsed inter-agent relay rows,
    /// preferring host-projected prose / MDX headings / artifact titles over raw `<vela-js>` or fences.
    public static func relayPreviewSnippet(
        for message: ProjectMessage,
        maxLength: Int = 120
    ) -> String {
        if let segments = message.displaySegments, !segments.isEmpty {
            for seg in segments {
                if case .prose(_, let markdown, _) = seg,
                    let line = firstCleanSnippetLine(in: markdown, skipMdxTags: false, maxLength: maxLength)
                {
                    return line
                }
            }
            for seg in segments {
                if case .mdx(_, let source, _, _) = seg,
                    let line = firstCleanSnippetLine(in: source, skipMdxTags: true, maxLength: maxLength)
                {
                    return line
                }
            }
            for seg in segments {
                switch seg {
                case .artifactCard(_, let card):
                    let title = card.title.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !title.isEmpty {
                        return truncateSnippet(title, maxLength: maxLength)
                    }
                case .projectInline(_, let inline):
                    switch inline {
                    case .threadPill(let threadId, let label, _, _):
                        let text = (label?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                            ? label!
                            : threadId
                        return truncateSnippet(text, maxLength: maxLength)
                    case .proposeThreadsCard(_, _, let title, _, _):
                        if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
                            return truncateSnippet(title, maxLength: maxLength)
                        }
                    case .p2pApprovalCard(_, _, _, _, let body, _, _, _):
                        if let line = firstCleanSnippetLine(in: body, skipMdxTags: false, maxLength: maxLength) {
                            return line
                        }
                    }
                case .code(_, let lang, let code, _):
                    if let line = firstCleanSnippetLine(in: code, skipMdxTags: false, maxLength: maxLength) {
                        return line
                    }
                    let trimmedLang = lang.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmedLang.isEmpty { return trimmedLang }
                case .prose, .mdx:
                    break
                }
            }
        }
        return firstCleanSnippetLine(in: message.content, skipMdxTags: false, maxLength: maxLength) ?? ""
    }

    private static func firstCleanSnippetLine(
        in text: String,
        skipMdxTags: Bool,
        maxLength: Int
    ) -> String? {
        var inVelaJs = false
        for raw in text.components(separatedBy: .newlines) {
            var cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if skipMdxTags {
                let lower = cleaned.lowercased()
                if lower.hasPrefix("<vela-js") {
                    if !lower.contains("</vela-js>") {
                        inVelaJs = true
                    }
                    continue
                }
                if inVelaJs {
                    if lower.contains("</vela-js>") {
                        inVelaJs = false
                    }
                    continue
                }
                if cleaned.hasPrefix("<") && cleaned.hasSuffix(">") {
                    continue
                }
            }
            if cleaned.hasPrefix("#") {
                let hashes = cleaned.prefix(while: { $0 == "#" })
                if hashes.count <= 6, cleaned.dropFirst(hashes.count).hasPrefix(" ") {
                    cleaned = String(cleaned.dropFirst(hashes.count)).trimmingCharacters(in: .whitespaces)
                }
            }
            if cleaned.hasPrefix("- ") || cleaned.hasPrefix("* ") || cleaned.hasPrefix("+ ") || cleaned.hasPrefix("> ") {
                cleaned = String(cleaned.dropFirst(2)).trimmingCharacters(in: .whitespaces)
            }
            let trimmed = cleaned
                .replacingOccurrences(of: "*", with: "")
                .replacingOccurrences(of: "`", with: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                return truncateSnippet(trimmed, maxLength: maxLength)
            }
        }
        return nil
    }

    private static func truncateSnippet(_ text: String, maxLength: Int) -> String {
        let limit = max(1, maxLength)
        return text.count > limit ? "\(text.prefix(limit))…" : text
    }
}

extension ProjectsLiveState {
    public func messages(
        for slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) -> [ProjectMessage] {
        messagesByKey[ProjectsMessagesHelpers.streamKey(slug: slug, target: target)] ?? []
    }

    public func hasMoreMessages(
        for slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) -> Bool {
        hasMoreMessagesByKey[ProjectsMessagesHelpers.streamKey(slug: slug, target: target)] ?? false
    }

    public func turnStatus(
        for slug: String,
        target: String = ProjectsMessagesHelpers.channelTarget
    ) -> ProjectTurnStatus? {
        turnStatusByKey[ProjectsMessagesHelpers.streamKey(slug: slug, target: target)]
    }

    public mutating func setTurnStatus(
        _ status: ProjectTurnStatus?,
        projectSlug: String,
        target: String
    ) {
        let key = ProjectsMessagesHelpers.streamKey(slug: projectSlug, target: target)
        if let status {
            turnStatusByKey[key] = status
        } else {
            turnStatusByKey.removeValue(forKey: key)
        }
    }

    public func subscriptions(for slug: String, threadId: String? = nil) -> [ProjectSubscriptionSummary] {
        ProjectsMessagesHelpers.filterSubscriptions(subscriptionsBySlug[slug] ?? [], threadId: threadId)
    }
}
