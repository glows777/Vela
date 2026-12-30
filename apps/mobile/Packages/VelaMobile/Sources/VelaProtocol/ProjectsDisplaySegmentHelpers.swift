import Foundation

// MARK: - Projects v3 Host `displaySegments`, Dock Deduplication & Thread Refresh Scoping Helpers

/// Pure scoping & generation-guard helpers for `ProjectThreadDetailView` async refreshes
/// and fallback message reads so out-of-order responses or target switches never mutate
/// the wrong thread's state.
public enum ProjectThreadRefreshScoping {
    public static func threadKey(projectSlug: String, threadId: String) -> String {
        "\(projectSlug)::\(threadId)"
    }

    public static func shouldApplyReadResult(
        isCancelled: Bool,
        requestGeneration: UInt64,
        currentGeneration: UInt64,
        expectedKey: String,
        activeKey: String
    ) -> Bool {
        !isCancelled && requestGeneration == currentGeneration && expectedKey == activeKey
    }

    public static func shouldApplyThreadMutation(
        expectedKey: String,
        activeKey: String
    ) -> Bool {
        expectedKey == activeKey
    }

    public static func scopedFallbackMessages(
        _ messages: [ChatMessage],
        messagesThreadId: String?,
        activeThreadId: String
    ) -> [ChatMessage] {
        messagesThreadId == activeThreadId ? messages : []
    }
}

/// Bounded FIFO queue for Intelligent UI `sendToAgent` actions triggered while a channel or
/// thread message/steer send is already in flight, ensuring rapid taps serialize cleanly
/// instead of being silently dropped.
public struct ProjectIntelligentUiSendQueue: Sendable, Equatable {
    public enum EnqueueResult: Sendable, Equatable {
        case enqueued(count: Int)
        case ignoredEmpty
        case rejectedTooLarge
        case droppedFull
    }

    public static let defaultMaxQueued = 8

    private var pending: [String] = []

    public init() {}

    public var isEmpty: Bool { pending.isEmpty }
    public var count: Int { pending.count }

    @discardableResult
    public mutating func enqueue(
        _ rawText: String,
        maxBytes: Int,
        maxQueued: Int = ProjectIntelligentUiSendQueue.defaultMaxQueued
    ) -> EnqueueResult {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .ignoredEmpty }
        guard trimmed.utf8.count <= maxBytes else { return .rejectedTooLarge }
        guard pending.count < max(1, maxQueued) else { return .droppedFull }
        pending.append(trimmed)
        return .enqueued(count: pending.count)
    }

    public mutating func popNext() -> String? {
        guard !pending.isEmpty else { return nil }
        return pending.removeFirst()
    }

    public mutating func clear() {
        pending.removeAll()
    }
}

public extension ProjectsMessagesHelpers {
    /// Converts host-projected `ProjectMessage.displaySegments` into native render segments
    /// when non-nil and non-empty, or returns `nil` so callers gracefully fall back to
    /// `parseThreadPillBlocks(message.content)` (backward-compatible with older hosts and
    /// human/system messages).
    static func hostRenderSegments(
        for message: ProjectMessage
    ) -> [CanonicalTurnRenderSegment]? {
        guard let segments = message.displaySegments, !segments.isEmpty else {
            return nil
        }
        return segments.map { .fromHostSegment($0) }
    }

    /// Ensures every Intelligent UI block rendered inside a `ProjectMessageRowView` carries
    /// `message.id` in its `blockId` for host-agnostic uniqueness across messages.
    static func scopedIntelligentUiBlockId(
        segmentId: String,
        messageId: String
    ) -> String {
        segmentId.contains(messageId) ? segmentId : "\(messageId)::\(segmentId)"
    }

    /// Returns true when user-initiated actions (such as Intelligent UI `sendToAgent`) may send
    /// guidance to a Project Thread: requires an active Bridge connection and a non-cleaned worktree.
    static func canSendToThread(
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
    static func resolveWorkspaceRoot(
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
    static func collectInlineCardIds(
        messages: [ProjectMessage]
    ) -> ProjectInlineCardIds {
        var proposalIds: Set<String> = []
        var p2pIds: Set<String> = []
        for message in messages {
            if case .human = message.author { continue }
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
        }
        return ProjectInlineCardIds(proposalIds: proposalIds, p2pRequestIds: p2pIds)
    }

    /// Selects the active inline Proposal / P2P card IDs rendered in `ProjectMainView`
    /// without cross-mode state races:
    /// - Messages mode: derived directly from canonical channel `messages`.
    /// - Session Chat mode (with a `mainTerminal` and not showing live Terminal stage):
    ///   uses `sessionInlineCardIds` reported solely by `ChatStageView`.
    /// - Empty Starter or Terminal stage: returns empty so pending dock cards never vanish.
    static func activeMainInlineCardIds(
        isMessagesMode: Bool,
        hasMainTerminal: Bool,
        isTerminalStage: Bool,
        channelMessages: [ProjectMessage],
        sessionInlineCardIds: ProjectInlineCardIds
    ) -> ProjectInlineCardIds {
        if isMessagesMode {
            return collectInlineCardIds(messages: channelMessages)
        }
        if hasMainTerminal && !isTerminalStage {
            return sessionInlineCardIds
        }
        return ProjectInlineCardIds()
    }

    /// Extracts a compact single-line preview snippet for collapsed inter-agent relay rows,
    /// preferring host-projected prose / MDX headings / artifact titles over raw `<vela-js>` or fences.
    static func relayPreviewSnippet(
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

    private static func isJsxTagOpeningLine(_ trimmedLine: String) -> Bool {
        guard trimmedLine.hasPrefix("<") else { return false }
        var rest = trimmedLine.dropFirst()
        if rest.first == "/" {
            rest = rest.dropFirst()
        }
        guard let first = rest.first else { return false }
        return first >= "A" && first <= "Z"
    }

    private static func firstCleanSnippetLine(
        in text: String,
        skipMdxTags: Bool,
        maxLength: Int
    ) -> String? {
        var inVelaJs = false
        var inMultiLineJsxOpenTag = false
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
                if inMultiLineJsxOpenTag {
                    if cleaned.contains(">") {
                        inMultiLineJsxOpenTag = false
                    }
                    continue
                }
                if cleaned.hasPrefix("<") && cleaned.hasSuffix(">") {
                    continue
                }
                if isJsxTagOpeningLine(cleaned) {
                    if !cleaned.contains(">") {
                        inMultiLineJsxOpenTag = true
                    }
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
