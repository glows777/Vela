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

    private static let fencedCodeRegex = try! NSRegularExpression(pattern: #"```[\s\S]*?```"#)
    private static let sectionBreakRegex = try! NSRegularExpression(pattern: #"(?:^|\s)#{2,6}\s+"#)
    private static let headingPrefixRegex = try! NSRegularExpression(pattern: #"^(?:#{1,6}\s+)+"#)
    private static let listOrQuotePrefixRegex = try! NSRegularExpression(pattern: #"^(?:>\s+|[-*+]\s+|\d+[.)]\s+)+"#)
    private static let markdownLinkRegex = try! NSRegularExpression(pattern: #"\[([^\]\n]+)\]\([^)\n]+\)"#)
    private static let inlineCodeRegex = try! NSRegularExpression(pattern: #"`([^`\n]+)`"#)
    private static let boldStarRegex = try! NSRegularExpression(pattern: #"\*\*([^*\n]+)\*\*"#)
    private static let boldUnderRegex = try! NSRegularExpression(pattern: #"__([^_\n]+)__"#)
    private static let whitespaceRunRegex = try! NSRegularExpression(pattern: #"\s+"#)
    private static let sentenceBoundaryRegex = try! NSRegularExpression(pattern: #"[。！？]|(?:\.\s+(?=[A-Z0-9#]))"#)

    /// Collapses Markdown-heavy worker instructions or descriptions into a single-line
    /// plain-text excerpt matching Desktop's `stripMarkdownToPlainExcerpt`.
    static func stripProposalMarkdownToPlainExcerpt(
        _ raw: String,
        maxLength: Int = 200
    ) -> String {
        let fullRange = NSRange(raw.startIndex..<raw.endIndex, in: raw)
        let withoutFences = fencedCodeRegex
            .stringByReplacingMatches(in: raw, range: fullRange, withTemplate: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !withoutFences.isEmpty else { return "" }

        var lead = withoutFences
        let wfRange = NSRange(withoutFences.startIndex..<withoutFences.endIndex, in: withoutFences)
        if let sectionMatch = sectionBreakRegex.firstMatch(in: withoutFences, range: wfRange),
           let swiftRange = Range(sectionMatch.range, in: withoutFences),
           withoutFences.distance(from: withoutFences.startIndex, to: swiftRange.lowerBound) >= 12
        {
            lead = String(withoutFences[..<swiftRange.lowerBound])
        }

        let cleanedLines: [String] = lead.components(separatedBy: .newlines).compactMap { line in
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }
            let r1 = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
            let noHeading = headingPrefixRegex.stringByReplacingMatches(in: trimmed, range: r1, withTemplate: "")
            let r2 = NSRange(noHeading.startIndex..<noHeading.endIndex, in: noHeading)
            let noList = listOrQuotePrefixRegex
                .stringByReplacingMatches(in: noHeading, range: r2, withTemplate: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return noList.isEmpty ? nil : noList
        }

        var text = cleanedLines.joined(separator: " ")
        for (regex, template) in [
            (markdownLinkRegex, "$1"),
            (inlineCodeRegex, "$1"),
            (boldStarRegex, "$1"),
            (boldUnderRegex, "$1"),
            (whitespaceRunRegex, " "),
        ] {
            let range = NSRange(text.startIndex..<text.endIndex, in: text)
            text = regex.stringByReplacingMatches(in: text, range: range, withTemplate: template)
        }
        text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return "" }

        let limit = max(1, maxLength)
        if text.count > limit {
            let range = NSRange(text.startIndex..<text.endIndex, in: text)
            if let match = sentenceBoundaryRegex.firstMatch(in: text, range: range),
               let swiftRange = Range(match.range, in: text)
            {
                let offset = text.distance(from: text.startIndex, to: swiftRange.lowerBound)
                if offset >= 24 && offset < limit {
                    let end = text.index(after: swiftRange.lowerBound)
                    text = String(text[..<end]).trimmingCharacters(in: .whitespacesAndNewlines)
                }
            }
        }

        if text.count <= limit { return text }
        let cut = max(1, limit - 1)
        return "\(String(text.prefix(cut)).trimmingCharacters(in: .whitespacesAndNewlines))…"
    }

    /// Resolves the human-facing 1-line summary for a thread proposal item:
    /// prefers explicit `description`, falling back to a cleaned excerpt of `prompt`.
    static func proposalSummaryText(
        description: String?,
        prompt: String?,
        maxLength: Int = 200
    ) -> String? {
        if let desc = description?.trimmingCharacters(in: .whitespacesAndNewlines), !desc.isEmpty {
            let cleaned = stripProposalMarkdownToPlainExcerpt(desc, maxLength: 280)
            if !cleaned.isEmpty { return cleaned }
        }
        if let rawPrompt = prompt?.trimmingCharacters(in: .whitespacesAndNewlines), !rawPrompt.isEmpty {
            let excerpt = stripProposalMarkdownToPlainExcerpt(rawPrompt, maxLength: maxLength)
            return excerpt.isEmpty ? nil : excerpt
        }
        return nil
    }

    // MARK: - Direction 2A / 3A Message Stream Helpers (Inline Thread Pills & Attached Outputs)

    private static let threadPillSentinelScheme = "vela-thread-pill"
    private static let previewableRasterExtensions: Set<String> = ["png", "jpg", "jpeg", "gif", "webp"]
    private static let blockStarterAfterPillRegex = try! NSRegularExpression(
        pattern: #"^(?:[-*+](?:\s|$)|\d+[.)](?:\s|$)|#{1,6}(?:\s|$)|>(?:\s|$)|\|[^\n|]*\|)"#
    )
    private static let bareBlockPrefixLineRegex = try! NSRegularExpression(
        pattern: #"^[ \t]*(?:[-*+]|\d+[.)]|#{1,6}|>)$"#
    )
    private static let headingLineRegex = try! NSRegularExpression(
        pattern: #"^[ \t]*#{1,6}(?:\s|$)"#
    )
    private static let tightBeforePillChars: Set<Character> = [
        "(", "[", "（", "【", "「", "『", "“", "‘", "：", "/", "—"
    ]
    private static let tightAfterPillChars: Set<Character> = [
        ".", ",", ";", ":", "!", "?", ")", "]", "）", "】", "」", "』", "”", "’",
        "，", "。", "；", "：", "！", "？", "、", " ", "\t", "（"
    ]

    /// Returns true when a `file` attached output points to a previewable raster image uploaded via Herdr.
    /// Matches Desktop's `herdr-core/(<session>/)?files/<tid>/<filename>` path shape and checks path segments
    /// for `..` traversal without falsely rejecting legitimate filenames like `v1..v2.png`.
    static func isPreviewableRasterImageOutput(_ output: ProjectAttachedOutput) -> Bool {
        guard output.kind == .file else { return false }
        let rawPath = output.pathOrUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawPath.isEmpty, !rawPath.contains("\0") else { return false }
        let normalized = rawPath.replacingOccurrences(of: "\\", with: "/")
        guard normalized.hasPrefix("/") || normalized.hasPrefix("~/") else { return false }
        let segments = normalized.split(separator: "/").map(String.init)
        guard segments.count >= 4, !segments.contains(".."), !segments.contains(".") else {
            return false
        }
        guard let herdrIdx = segments.firstIndex(where: { $0.caseInsensitiveCompare("herdr-core") == .orderedSame }) else {
            return false
        }
        let afterHerdr = segments[(herdrIdx + 1)...]
        let hasValidFilesShape: Bool
        if afterHerdr.count == 3, afterHerdr[afterHerdr.startIndex] == "files" {
            hasValidFilesShape = true
        } else if afterHerdr.count == 4, afterHerdr[afterHerdr.index(after: afterHerdr.startIndex)] == "files" {
            hasValidFilesShape = true
        } else {
            hasValidFilesShape = false
        }
        guard hasValidFilesShape, let fileName = segments.last, !fileName.isEmpty else {
            return false
        }
        let pathExt = (fileName as NSString).pathExtension.lowercased()
        let labelExt = (output.label.trimmingCharacters(in: .whitespacesAndNewlines) as NSString).pathExtension.lowercased()
        return previewableRasterExtensions.contains(pathExt) || previewableRasterExtensions.contains(labelExt)
    }

    /// Compact host label for `.url` chips (`github.com`), returning nil for non-URL outputs.
    static func compactOutputHostLabel(for output: ProjectAttachedOutput) -> String? {
        guard output.kind == .url, let url = safeExternalURL(for: output), let host = url.host, !host.isEmpty else {
            return nil
        }
        return host
    }

    private static func isValidThreadPillId(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 128 else { return false }
        return value.allSatisfy {
            $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "." || $0 == "_" || $0 == ":" || $0 == "/" || $0 == "-")
        }
    }

    private static func escapeMarkdownLinkLabel(_ text: String) -> String {
        text
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "[", with: "\\[")
            .replacingOccurrences(of: "]", with: "\\]")
            .replacingOccurrences(of: "|", with: "\\|")
            .replacingOccurrences(of: "\r\n", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
    }

    private static func lastLine(of text: String) -> String {
        text.split(separator: "\n", omittingEmptySubsequences: false).last.map(String.init) ?? text
    }

    private static func trimTrailingHorizontalSpaces(_ text: String) -> String {
        var end = text.endIndex
        while end > text.startIndex {
            let prev = text.index(before: end)
            if text[prev] == " " || text[prev] == "\t" {
                end = prev
            } else {
                break
            }
        }
        return String(text[..<end])
    }

    private static func trimLeadingHorizontalSpaces(_ text: String) -> String {
        var start = text.startIndex
        while start < text.endIndex && (text[start] == " " || text[start] == "\t") {
            start = text.index(after: start)
        }
        return String(text[start...])
    }

    private static func countEmphasisOnLine(_ line: String, delimiter: String) -> Int {
        var count = 0
        var inCode = false
        var idx = line.startIndex
        while idx < line.endIndex {
            let ch = line[idx]
            if ch == "\\" {
                let next = line.index(after: idx)
                idx = next < line.endIndex ? line.index(after: next) : next
                continue
            }
            if ch == "`" {
                inCode.toggle()
                idx = line.index(after: idx)
                continue
            }
            if !inCode, line[idx...].hasPrefix(delimiter) {
                if delimiter == "*" {
                    let prevIsStar = idx > line.startIndex && line[line.index(before: idx)] == "*"
                    let nextIdx = line.index(after: idx)
                    let nextIsStar = nextIdx < line.endIndex && line[nextIdx] == "*"
                    if prevIsStar || nextIsStar {
                        idx = nextIdx
                        continue
                    }
                }
                count += 1
                idx = line.index(idx, offsetBy: delimiter.count)
                continue
            }
            idx = line.index(after: idx)
        }
        return count
    }

    private static func unclosedTrailingEmphasis(in markdown: String) -> String? {
        let lastLine = markdown.split(separator: "\n", omittingEmptySubsequences: false).last.map(String.init) ?? markdown
        for delim in ["**", "__", "~~", "*"] {
            if lastLine.hasSuffix(delim) && countEmphasisOnLine(lastLine, delimiter: delim) % 2 == 1 {
                return delim
            }
        }
        return nil
    }

    private enum CoalescePiece {
        case prose(String)
        case pill(String)
    }

    private static func joinCoalescedPieces(_ rawPieces: [CoalescePiece]) -> String {
        var pieces = rawPieces
        for i in pieces.indices {
            guard case .pill = pieces[i],
                  i > 0, i + 1 < pieces.count,
                  case .prose(let prevText) = pieces[i - 1],
                  case .prose(let nextText) = pieces[i + 1],
                  let delim = unclosedTrailingEmphasis(in: prevText),
                  nextText.hasPrefix(delim)
            else { continue }
            let trimmedPrev = trimTrailingHorizontalSpaces(String(prevText.dropLast(delim.count)))
            let trimmedNext = trimLeadingHorizontalSpaces(String(nextText.dropFirst(delim.count)))
            pieces[i - 1] = .prose(trimmedPrev)
            pieces[i + 1] = .prose(trimmedNext)
        }

        var out = ""
        var prevWasPill: Bool?
        for piece in pieces {
            switch piece {
            case .prose(let text):
                guard !text.isEmpty else { continue }
                if prevWasPill == true {
                    if text.hasPrefix("\n") {
                        out += text
                    } else {
                        let textRange = NSRange(text.startIndex..<text.endIndex, in: text)
                        let outLastLine = lastLine(of: out)
                        let outLineRange = NSRange(outLastLine.startIndex..<outLastLine.endIndex, in: outLastLine)
                        if blockStarterAfterPillRegex.firstMatch(in: text, range: textRange) != nil
                            || headingLineRegex.firstMatch(in: outLastLine, range: outLineRange) != nil
                        {
                            out += "\n\(text)"
                        } else if ["**", "__", "~~", "*"].contains(where: { text.hasPrefix($0) })
                            || (text.first.map { tightAfterPillChars.contains($0) } ?? false)
                        {
                            out += text
                        } else {
                            out += " \(text)"
                        }
                    }
                } else if prevWasPill == false {
                    out += text.hasPrefix("\n") ? text : "\n\n\(text)"
                } else {
                    out += text
                }
                prevWasPill = false
            case .pill(let md):
                if prevWasPill == false {
                    let outLastLine = lastLine(of: out)
                    let outLineRange = NSRange(outLastLine.startIndex..<outLastLine.endIndex, in: outLastLine)
                    if unclosedTrailingEmphasis(in: out) != nil {
                        out += md
                    } else if bareBlockPrefixLineRegex.firstMatch(in: outLastLine, range: outLineRange) != nil {
                        out += " \(md)"
                    } else if let last = outLastLine.last, tightBeforePillChars.contains(last) || last.isWhitespace {
                        out += md
                    } else {
                        out += " \(md)"
                    }
                } else if prevWasPill == true {
                    out += " \(md)"
                } else {
                    out += md
                }
                prevWasPill = true
            }
        }
        return out
    }

    /// Result of coalescing inline thread pills into nonce-scoped Markdown links so untrusted raw
    /// `[Spoofed](vela-thread-pill:...)` links in user/agent prose can never forge thread navigation.
    struct CoalescedThreadPillResult: Sendable {
        public let segments: [CanonicalTurnRenderSegment]
        public let allowedThreadPillTokens: [String: String]
    }

    /// Coalesces contiguous `.prose` + `.projectInline(.threadPill)` runs that mix prose and inline
    /// pills into single `.prose` Markdown blocks with nonce-scoped `vela-thread-pill:` links so
    /// bullets, headings, tables, and bold `**[[thread:...]]**` flow inline cleanly on iOS 26.
    /// Standalone pill-only runs remain `.projectInline(.threadPill)` for full capsule rendering.
    static func coalesceInlineThreadPillSegmentsWithTokens(
        _ segments: [CanonicalTurnRenderSegment],
        resolvePillPresentation: (String, String?, String?) -> (label: String, glyph: String)
    ) -> CoalescedThreadPillResult {
        let hasInlinePill = segments.contains { seg in
            if case .projectInline(_, .threadPill) = seg { return true }
            return false
        }
        guard hasInlinePill else {
            return CoalescedThreadPillResult(segments: segments, allowedThreadPillTokens: [:])
        }

        let nonce = UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(12)
        var tokenIdx = 0
        var allowedTokens: [String: String] = [:]
        var result: [CanonicalTurnRenderSegment] = []
        var i = 0
        while i < segments.count {
            let seg = segments[i]
            let isEligible: Bool = switch seg {
            case .prose: true
            case .projectInline(_, .threadPill): true
            default: false
            }
            if !isEligible {
                result.append(seg)
                i += 1
                continue
            }

            let start = i
            var hasProse = false
            var hasPill = false
            var hasMath = false
            var pieces: [CoalescePiece] = []
            var runTokens: [String: String] = [:]
            while i < segments.count {
                switch segments[i] {
                case .prose(_, let text, let segHasMath):
                    hasProse = true
                    if segHasMath == true { hasMath = true }
                    pieces.append(.prose(text))
                    i += 1
                case .projectInline(_, .threadPill(let threadId, let label, let status, _)):
                    hasPill = true
                    let presentation = resolvePillPresentation(threadId, label, status)
                    let escaped = escapeMarkdownLinkLabel(presentation.label)
                    if isValidThreadPillId(threadId) {
                        let tokenUrl = "\(threadPillSentinelScheme):\(nonce)-\(tokenIdx)"
                        tokenIdx += 1
                        runTokens[tokenUrl] = threadId
                        pieces.append(.pill("[\(presentation.glyph) \(escaped) ›](\(tokenUrl))"))
                    } else {
                        pieces.append(.pill(escaped))
                    }
                    i += 1
                default:
                    break
                }
                if i < segments.count {
                    switch segments[i] {
                    case .prose, .projectInline(_, .threadPill):
                        continue
                    default:
                        break
                    }
                    break
                }
            }

            if hasProse && hasPill {
                let joined = joinCoalescedPieces(pieces)
                if !joined.isEmpty {
                    for (k, v) in runTokens { allowedTokens[k] = v }
                    result.append(
                        .prose(
                            id: "\(segments[start].id):inline",
                            markdown: joined,
                            hasMath: hasMath ? true : nil
                        )
                    )
                }
            } else {
                result.append(contentsOf: segments[start..<i])
            }
        }
        return CoalescedThreadPillResult(segments: result, allowedThreadPillTokens: allowedTokens)
    }
}
