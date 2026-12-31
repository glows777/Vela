import Foundation

// MARK: - `<hc from="...">` Sub-Agent Report Extraction (`herdr-hc-reports.ts`)

public struct HerdrHcReport: Sendable, Equatable, Identifiable {
    public var id: String { "\(from)::\(body.prefix(32))" }
    public var from: String
    public var reach: String?
    public var body: String

    public init(from: String, reach: String? = nil, body: String) {
        self.from = from
        self.reach = reach
        self.body = body
    }
}

public enum HerdrHcParser {
    private static let hcXmlRegex = try! NSRegularExpression(pattern: #"<hc\b([^>]*)>([\s\S]*?)</hc>"#)
    private static let hcAttrRegex = try! NSRegularExpression(pattern: #"\b(from|reach)=(?:"([^"]*)"|'([^']*)')"#)
    private static let hcQuoteRegex = try! NSRegularExpression(
        pattern: #"^>\s+\*\*From `([^`]+)`\*\*(?:\s+\(([^)]+)\))?"#,
        options: [.anchorsMatchLines]
    )

    public static func extractReports(from text: String) -> [HerdrHcReport] {
        var reports: [HerdrHcReport] = []
        let nsText = text as NSString
        let fullRange = NSRange(location: 0, length: nsText.length)

        if text.contains("<hc") {
            for match in hcXmlRegex.matches(in: text, range: fullRange) {
                let attrs = match.range(at: 1).location != NSNotFound ? nsText.substring(with: match.range(at: 1)) : ""
                let body = match.range(at: 2).location != NSNotFound
                    ? nsText.substring(with: match.range(at: 2)).trimmingCharacters(in: .whitespacesAndNewlines)
                    : ""
                var from = ""
                var reach = ""
                let nsAttrs = attrs as NSString
                for attr in hcAttrRegex.matches(in: attrs, range: NSRange(location: 0, length: nsAttrs.length)) {
                    let key = nsAttrs.substring(with: attr.range(at: 1))
                    let val: String
                    if attr.range(at: 2).location != NSNotFound {
                        val = nsAttrs.substring(with: attr.range(at: 2)).trimmingCharacters(in: .whitespacesAndNewlines)
                    } else if attr.range(at: 3).location != NSNotFound {
                        val = nsAttrs.substring(with: attr.range(at: 3)).trimmingCharacters(in: .whitespacesAndNewlines)
                    } else {
                        val = ""
                    }
                    if key == "from" { from = val }
                    if key == "reach" { reach = val }
                }
                if !from.isEmpty {
                    reports.append(HerdrHcReport(from: from, reach: reach.isEmpty ? nil : reach, body: body))
                }
            }
            if !reports.isEmpty { return reports }
        }

        if let quote = hcQuoteRegex.firstMatch(in: text, range: fullRange),
            quote.range(at: 1).location != NSNotFound
        {
            let from = nsText.substring(with: quote.range(at: 1))
            let reach = quote.range(at: 2).location != NSNotFound ? nsText.substring(with: quote.range(at: 2)) : nil
            let tail = nsText.substring(from: quote.range.location)
            let lines = tail.components(separatedBy: "\n")
            var bodyLines: [String] = []
            for line in lines.dropFirst() {
                guard line.hasPrefix(">") else { break }
                var stripped = String(line.dropFirst())
                if stripped.hasPrefix(" ") { stripped.removeFirst() }
                bodyLines.append(stripped)
            }
            reports.append(
                HerdrHcReport(
                    from: from,
                    reach: reach,
                    body: bodyLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                )
            )
        }
        return reports
    }

    public static func strippingHcXml(from text: String) -> String {
        guard text.contains("<hc") else { return text }
        let range = NSRange(location: 0, length: (text as NSString).length)
        return hcXmlRegex.stringByReplacingMatches(in: text, range: range, withTemplate: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func strippingHcReports(from text: String) -> String {
        if text.contains("<hc") {
            let range = NSRange(location: 0, length: (text as NSString).length)
            if hcXmlRegex.firstMatch(in: text, range: range) != nil {
                return strippingHcXml(from: text)
            }
        }
        let fullRange = NSRange(location: 0, length: (text as NSString).length)
        guard let quote = hcQuoteRegex.firstMatch(in: text, range: fullRange) else { return text }
        let head = (text as NSString).substring(to: quote.range.location)
        let tailLines = (text as NSString).substring(from: quote.range.location).components(separatedBy: "\n")
        var idx = 1
        while idx < tailLines.count && tailLines[idx].hasPrefix(">") {
            idx += 1
        }
        let rest = tailLines[idx...].joined(separator: "\n")
        return [head, rest]
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .joined(separator: "\n\n")
    }
}

// MARK: - In-Chat Search Matcher (Consumes Host CanonicalTurn[])

public enum HerdrChatSearchMatcher {
    public static func matchingTurnIDs(in turns: [CanonicalTurn], query: String) -> [String] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        let needle = trimmed.lowercased()
        return turns.compactMap { turn in
            let msg = turn.message
            if let displayText = turn.displayText, displayText.lowercased().contains(needle) { return turn.id }
            if let preview = turn.plainPreview, preview.lowercased().contains(needle) { return turn.id }
            if msg.text.lowercased().contains(needle) { return turn.id }
            if let thinking = msg.thinking, thinking.lowercased().contains(needle) { return turn.id }
            for seg in turn.displaySegments ?? [] {
                switch seg {
                case .prose(_, let md, _):
                    if md.lowercased().contains(needle) { return turn.id }
                case .code(_, _, let code, _):
                    if code.lowercased().contains(needle) { return turn.id }
                case .mdx(_, let source, _, _):
                    if source.lowercased().contains(needle) { return turn.id }
                case .artifactCard(_, let card):
                    if card.title.lowercased().contains(needle) { return turn.id }
                case .projectInline(_, let inline):
                    switch inline {
                    case .threadPill(let tid, let label, _, _):
                        if tid.lowercased().contains(needle) || (label?.lowercased().contains(needle) ?? false) { return turn.id }
                    case .proposeThreadsCard(_, _, let title, _, let items):
                        if title?.lowercased().contains(needle) ?? false { return turn.id }
                        if items.contains(where: { $0.title.lowercased().contains(needle) }) { return turn.id }
                    case .p2pApprovalCard(_, let from, let to, _, let body, _, _, _):
                        if from.lowercased().contains(needle) || to.lowercased().contains(needle) || body.lowercased().contains(needle) { return turn.id }
                    }
                }
            }
            for block in msg.blocks ?? [] {
                switch block {
                case .text(let t, _, _), .thinking(let t, _, _):
                    if t.lowercased().contains(needle) { return turn.id }
                case .tool, .image:
                    break
                }
            }
            for tool in msg.tools ?? [] {
                if tool.name.lowercased().contains(needle) { return turn.id }
                if let output = tool.output, output.lowercased().contains(needle) { return turn.id }
            }
            return nil
        }
    }
}

// MARK: - Slash Commands, Side Chat (`/btw`, `/side`) & UI Helpers

public struct HerdrSlashMenuItem: Sendable, Equatable, Identifiable {
    public enum Category: String, Sendable, Equatable {
        case session
        case skill
        case prompt
        case terminal
        case builtin
    }

    public var id: String { name.lowercased() }
    public var name: String
    public var description: String
    public var category: Category
    public var argumentHint: String?
    public var opensTerminal: Bool

    public init(
        name: String,
        description: String,
        category: Category,
        argumentHint: String? = nil,
        opensTerminal: Bool = false
    ) {
        self.name = name
        self.description = description
        self.category = category
        self.argumentHint = argumentHint
        self.opensTerminal = opensTerminal
    }
}

public struct ParsedBtwCommand: Sendable, Equatable {
    public var command: String
    public var question: String

    public init(command: String, question: String) {
        self.command = command
        self.question = question
    }
}

public enum HerdrSlashCommandHelper {
    private static let defaultTuiCommands: Set<String> = [
        "login", "logout", "settings", "config", "permissions", "mcp", "doctor", "resume", "tree",
    ]
    private static let defaultVelaTuiCommands: Set<String> = [
        "new", "resume", "tree", "fork", "clone", "export", "approve", "status", "context", "usage",
        "skill", "skills", "extensions", "channel", "hooks", "hotkeys", "login", "logout", "update", "reconnect",
    ]
    private static let velaBareTuiCommands: Set<String> = ["model", "thinking", "name"]
    private static let velaNonPromptInlineCommands: Set<String> = [
        "dream", "memory", "tasks", "bashes", "compact", "name", "model", "thinking",
    ]
    private static let nonJsonlSlashCommands: Set<String> = [
        "cost", "status", "help", "usage", "context",
    ]
    private static let agyLocalPanelCommands: Set<String> = [
        "agent", "agents", "agentview", "changelog", "config", "context", "conversations",
        "copy", "cost", "debug", "doctor", "effort", "feedback", "help", "hooks",
        "hotkeys", "init", "install", "login", "mcp", "memory", "mode", "model",
        "models", "permissions", "plugin", "plugins", "remote-control", "resume",
        "rewind", "rules", "sandbox", "server", "settings", "shortcuts", "skill",
        "skills", "status", "terminal", "theme", "tools", "update", "usage",
        "version", "vim", "workflows",
    ]
    private static let shellCommandStarters: Set<Character> = Set("_./~$({[\"'`\\")
    private static let sideChatEngines: Set<String> = ["claude", "codex", "agy", "pi", "vela"]

    public static let sideChatCommands: [HerdrSlashMenuItem] = [
        HerdrSlashMenuItem(
            name: "btw",
            description: "Ask a read-only side question without interrupting chat",
            category: .session,
            argumentHint: "<question>"
        ),
        HerdrSlashMenuItem(
            name: "side",
            description: "Alias for /btw side question",
            category: .session,
            argumentHint: "<question>"
        ),
    ]

    public static func parseLeadingSlashCommand(_ text: String) -> (name: String, args: String)? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/"), trimmed.count > 1 else { return nil }
        let body = trimmed.dropFirst()
        if let splitIdx = body.firstIndex(where: { $0.isWhitespace }) {
            let name = String(body[..<splitIdx]).lowercased()
            let args = String(body[splitIdx...]).trimmingCharacters(in: .whitespacesAndNewlines)
            return name.isEmpty ? nil : (name, args)
        }
        return (String(body).lowercased(), "")
    }

    public static func isTuiCommand(
        text: String,
        engine: String?,
        loaded: Bool,
        tuiCommandNames: Set<String>
    ) -> Bool {
        guard let parsed = parseLeadingSlashCommand(text) else { return false }
        let normalized = HerdrEngine.normalize(engine)
        if normalized == "vela" {
            if parsed.args.isEmpty && velaBareTuiCommands.contains(parsed.name) { return true }
            return loaded ? tuiCommandNames.contains(parsed.name) : defaultVelaTuiCommands.contains(parsed.name)
        }
        return loaded ? tuiCommandNames.contains(parsed.name) : defaultTuiCommands.contains(parsed.name)
    }

    private static func isSingleLineClaudeBashEscape(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("!"), !trimmed.contains(where: \.isNewline) else { return false }
        var rest = trimmed.dropFirst()
        if rest.hasPrefix("!") { rest = rest.dropFirst() }
        rest = rest.drop(while: { $0 == " " || $0 == "\t" })
        guard let first = rest.first else { return false }
        return (first >= "a" && first <= "z") || (first >= "A" && first <= "Z") || shellCommandStarters.contains(first)
    }

    public static func shouldSkipOptimisticBubble(text: String, engine: String?) -> Bool {
        let normalized = HerdrEngine.normalize(engine)
        if normalized == "claude", isSingleLineClaudeBashEscape(text) {
            return true
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.contains(where: \.isNewline), let parsed = parseLeadingSlashCommand(trimmed) {
            if normalized == "vela" {
                return velaNonPromptInlineCommands.contains(parsed.name)
            }
            if nonJsonlSlashCommands.contains(parsed.name) { return true }
            if normalized == "agy", agyLocalPanelCommands.contains(parsed.name) { return true }
        }
        return false
    }

    public static func supportsSideChat(_ terminal: HerdrTerminal) -> Bool {
        let raw =
            HerdrEngine.normalize(terminal.status?.app)
            ?? HerdrEngine.normalize(terminal.engine)
            ?? HerdrEngine.normalize(terminal.foreground?.name)
            ?? HerdrEngine.normalize(terminal.argv.first)
        return raw.map { sideChatEngines.contains($0) } ?? false
    }

    public static func parseBtwQuestion(_ text: String) -> ParsedBtwCommand? {
        guard let parsed = parseLeadingSlashCommand(text),
            parsed.name == "btw" || parsed.name == "side"
        else { return nil }
        return ParsedBtwCommand(command: "/\(parsed.name)", question: parsed.args)
    }

    public static func quoteSideExchanges(_ exchanges: [(question: String, answer: String)]) -> String {
        exchanges.compactMap { item -> String? in
            let ans = item.answer.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !ans.isEmpty else { return nil }
            let qLines = item.question
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .components(separatedBy: .newlines)
                .enumerated()
                .map { idx, line in idx == 0 ? "> **Side question:** \(line)" : "> \(line)" }
            let aLines = ans
                .components(separatedBy: .newlines)
                .map { line in line.isEmpty ? ">" : "> \(line)" }
            return (qLines + [">"] + aLines).joined(separator: "\n")
        }.joined(separator: "\n\n")
    }

    public static func menuItems(
        from commands: [HerdrSlashCommand],
        supportsSideChat: Bool
    ) -> [HerdrSlashMenuItem] {
        var out = supportsSideChat ? sideChatCommands : []
        var seen = Set(out.map { $0.name.lowercased() })
        for cmd in commands {
            let key = cmd.name.lowercased()
            guard !key.isEmpty, !seen.contains(key) else { continue }
            seen.insert(key)
            let category: HerdrSlashMenuItem.Category = switch cmd.source {
            case .skill: .skill
            case .prompt: .prompt
            case .builtin: cmd.opensTerminal == true ? .terminal : .builtin
            }
            out.append(
                HerdrSlashMenuItem(
                    name: cmd.name,
                    description: cmd.description,
                    category: category,
                    opensTerminal: cmd.opensTerminal == true
                )
            )
        }
        return out
    }

    public static func activeSlashSuggestions(
        draft: String,
        items: [HerdrSlashMenuItem]
    ) -> [HerdrSlashMenuItem]? {
        guard draft.hasPrefix("/") else { return nil }
        let afterSlash = draft.dropFirst()
        guard !afterSlash.contains(where: { $0.isWhitespace }) else { return nil }
        let query = afterSlash.lowercased()
        if query.isEmpty { return items }
        return items.filter {
            $0.name.lowercased().contains(query) || $0.description.lowercased().contains(query)
        }
    }
}

public enum HerdrChatHelpers {
    private static let assistantLabels: [String: String] = [
        "claude": "Claude",
        "agy": "Antigravity",
        "pi": "pi",
        "codex": "Codex",
        "vela": "Vela",
    ]
    private static let supportedVias: Set<String> = ["claude", "agy", "pi", "codex", "vela"]

    public static func canonicalTurn(for message: ChatMessage) -> CanonicalTurn {
        CanonicalTurn(
            id: message.id,
            message: message,
            mergedMessageIds: [message.id],
            segments: []
        )
    }

    public static func assistantLabel(for engine: String?) -> String {
        let normalized = HerdrEngine.normalize(engine) ?? (engine?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? "")
        return assistantLabels[normalized] ?? (normalized.isEmpty ? "Agent" : normalized)
    }

    public static func detectModelVia(_ terminal: HerdrTerminal) -> HerdrModelVia? {
        let raw =
            HerdrEngine.normalize(terminal.status?.app)
            ?? HerdrEngine.normalize(terminal.engine)
            ?? HerdrEngine.normalize(terminal.foreground?.name)
            ?? HerdrEngine.normalize(terminal.argv.first)
        guard let raw, supportedVias.contains(raw) else { return nil }
        return HerdrModelVia(rawValue: raw)
    }

    public static func filterModels(_ models: [HerdrModelChoice], query: String) -> [HerdrModelChoice] {
        let tokens = query.trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .split(whereSeparator: { $0.isWhitespace })
            .map(String.init)
        guard !tokens.isEmpty else { return models }
        return models.filter { model in
            let haystack = "\(model.label) \(model.id)".lowercased()
            return tokens.allSatisfy { haystack.contains($0) }
        }
    }

    public static func contextUsageFraction(_ usage: HerdrContextUsage) -> Double? {
        if let pct = usage.percent, pct.isFinite {
            return max(0, min(1, pct / 100.0))
        }
        if let maxTokens = usage.maxTokens, maxTokens > 0 {
            return max(0, min(1, Double(usage.usedTokens) / Double(maxTokens)))
        }
        return nil
    }

    public static func isContextUsageHigh(_ usage: HerdrContextUsage) -> Bool {
        guard let fraction = contextUsageFraction(usage) else { return false }
        return fraction >= 0.8
    }

    public static func formatTokenCount(_ count: Int) -> String {
        if count >= 1_000_000 {
            return String(format: "%.1fM", Double(count) / 1_000_000.0)
        }
        if count >= 1_000 {
            return String(format: "%.0fk", Double(count) / 1_000.0)
        }
        return "\(count)"
    }

    public static func sanitizePutFilename(_ name: String) -> String {
        let normalized = name.replacingOccurrences(of: "\\", with: "/")
        let lastComponent = normalized.split(separator: "/", omittingEmptySubsequences: true).last.map(String.init) ?? ""
        let cleaned = String(lastComponent.unicodeScalars.map { scalar -> Character in
            let v = scalar.value
            if v <= 0x1F || v == 0x7F || scalar == "/" || scalar == "\\" {
                return "_"
            }
            return Character(scalar)
        }).trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty || cleaned == "." || cleaned == ".." {
            return "attachment"
        }
        return String(cleaned.prefix(200))
    }

    public static func joinMessageLines(body: String, extras: [String]) -> String {
        guard !extras.isEmpty else { return body }
        let joined = extras.joined(separator: "\n")
        return body.isEmpty ? joined : "\(body)\n\(joined)"
    }
}

// MARK: - Unified App + Native TUI Waiting Queue Helpers

public enum HerdrQueueHelpers {
    /// Prepends recalled/taken queue text ahead of any in-progress Composer draft (`submitted\ncurrent`),
    /// matching Desktop `restoreDraft` (`apps/desktop/src/shared/draft.ts`).
    public static func restoreDraft(taken: String, current: String) -> String {
        if taken.isEmpty { return current }
        if current.isEmpty { return taken }
        return "\(taken)\n\(current)"
    }

    /// Decodes base64 attachment payloads returned by `takeQueuedMessage` into named byte buffers
    /// ready to prepend ahead of current Composer attachments.
    public static func decodeRestoredAttachments(
        _ attachments: [HerdrQueueAttachmentInput]
    ) -> [(name: String, data: Data)] {
        attachments.compactMap { att in
            guard let data = Data(base64Encoded: att.dataBase64), !data.isEmpty else { return nil }
            let cleanName = HerdrChatHelpers.sanitizePutFilename(att.name)
            return (name: cleanName, data: data)
        }
    }

    public static func appItemCount(in queue: HerdrTerminalQueueState) -> Int {
        queue.items.filter { $0.native != true }.count
    }

    public static func shouldShowClear(in queue: HerdrTerminalQueueState) -> Bool {
        let count = appItemCount(in: queue)
        return count > 1 || (queue.paused && count > 0)
    }

    public static func canSendItemNow(
        _ item: HerdrQueuedItemSummary,
        isBlocked: Bool,
        isWorking: Bool,
        isBusy: Bool
    ) -> Bool {
        guard !isBusy else { return false }
        if item.native == true {
            return !isBlocked && item.canSendNow != false
        }
        return isWorking || !isBlocked
    }

    public static func canEditItem(
        _ item: HerdrQueuedItemSummary,
        isBlocked: Bool,
        isBusy: Bool
    ) -> Bool {
        guard !isBusy else { return false }
        if item.native == true {
            return !isBlocked && item.editable != false
        }
        return true
    }
}

// MARK: - Optimistic Bubble Deduplication (Claude `<pasted_content>` / `[Image #n]` & Send Anchor)

public struct PendingOptimisticEntry: Sendable, Equatable {
    public var id: String
    public var text: String
    public var anchorUserId: String?

    public init(id: String, text: String, anchorUserId: String?) {
        self.id = id
        self.text = text
        self.anchorUserId = anchorUserId
    }
}

public enum HerdrOptimisticMatcher {
    private static let pastedContentTagRegex = try! NSRegularExpression(
        pattern: #"</?pasted_content\b[^>]*>"#,
        options: [.caseInsensitive]
    )
    private static let codexImageTagRegex = try! NSRegularExpression(
        pattern: #"<image\s+name=\[Image #\d+\][^>]*>|</image>"#,
        options: [.caseInsensitive]
    )
    private static let imagePlaceholderRegex = try! NSRegularExpression(
        pattern: #"\[Image #\d+\]"#,
        options: [.caseInsensitive]
    )
    private static let pastedPlaceholderRegex = try! NSRegularExpression(
        pattern: #"\[(?:Pasted (?:text #\d+|Content)(?:[^\]]*)|paste #\d+(?:[^\]]*))\]"#,
        options: [.caseInsensitive]
    )
    private static let herdrFilePathRegex = try! NSRegularExpression(
        pattern: #"(?:~|/)[^\s]*?/herdr-core/(?:[^/\s]+/)?files/[^/\s]+/[^\s]+"#
    )
    private static let whitespaceRegex = try! NSRegularExpression(pattern: #"\s+"#)

    /// Normalizes `<pasted_content>` wrappers, `[Image #n]` placeholders, uploaded
    /// `herdr-core/.../files/...` paths, and whitespace runs so Claude/Codex transcript
    /// rewrites deduplicate cleanly against optimistic sent bubbles.
    public static func normalizeForDedupe(_ text: String) -> String {
        var s = replaceMatches(pastedContentTagRegex, in: text, with: " ")
        s = replaceMatches(codexImageTagRegex, in: s, with: " ")
        s = replaceMatches(imagePlaceholderRegex, in: s, with: " ")
        s = replaceMatches(pastedPlaceholderRegex, in: s, with: " ")
        s = replaceMatches(herdrFilePathRegex, in: s, with: " ")
        return collapseWhitespace(s)
    }

    public static func matches(optimisticText: String, transcriptMessage: ChatMessage) -> Bool {
        let normOpt = normalizeForDedupe(optimisticText)
        let normCand = normalizeForDedupe(transcriptMessage.text)

        if !normOpt.isEmpty && normOpt == normCand {
            return true
        }

        if normOpt.isEmpty && normCand.isEmpty {
            let optHasMedia = hasImageOrAttachmentToken(optimisticText)
            let candHasMedia =
                hasImageOrAttachmentToken(transcriptMessage.text)
                || !(transcriptMessage.images?.isEmpty ?? true)
            return optHasMedia && candHasMedia
        }

        // Handle Claude collapsing long pasted content into `[Pasted text #N ...]`.
        if hasMatch(pastedPlaceholderRegex, in: transcriptMessage.text) && !normOpt.isEmpty {
            if normCand.isEmpty {
                return true
            }
            let rawWithoutImage = replaceMatches(
                herdrFilePathRegex,
                in: replaceMatches(imagePlaceholderRegex, in: transcriptMessage.text, with: " "),
                with: " "
            )
            let nsRaw = rawWithoutImage as NSString
            let matches = pastedPlaceholderRegex.matches(
                in: rawWithoutImage,
                range: NSRange(location: 0, length: nsRaw.length)
            )
            var parts: [String] = []
            var cursor = 0
            for m in matches {
                if m.range.location > cursor {
                    let piece = collapseWhitespace(
                        nsRaw.substring(with: NSRange(location: cursor, length: m.range.location - cursor))
                    )
                    if !piece.isEmpty { parts.append(piece) }
                }
                cursor = m.range.location + m.range.length
            }
            if cursor < nsRaw.length {
                let tail = collapseWhitespace(nsRaw.substring(from: cursor))
                if !tail.isEmpty { parts.append(tail) }
            }
            guard !parts.isEmpty else { return true }
            var searchStart = normOpt.startIndex
            for part in parts {
                guard let range = normOpt.range(of: part, range: searchStart..<normOpt.endIndex) else {
                    return false
                }
                searchStart = range.upperBound
            }
            return true
        }

        return false
    }

    /// Returns optimistic entries that are still unconfirmed, matching ONLY against persisted
    /// user messages strictly after each entry's `anchorUserId` (with 1-to-1 consumption).
    public static func unconfirmedEntries(
        _ pending: [PendingOptimisticEntry],
        against incoming: [ChatMessage]
    ) -> [PendingOptimisticEntry] {
        guard !pending.isEmpty else { return [] }
        let incomingUsers = incoming.filter { $0.role == .user }
        guard !incomingUsers.isEmpty else { return pending }

        var consumed = Set<Int>()
        var remaining: [PendingOptimisticEntry] = []
        for entry in pending {
            let startIndex: Int
            if let anchor = entry.anchorUserId {
                if let anchorIdx = incomingUsers.lastIndex(where: { $0.id == anchor }) {
                    startIndex = anchorIdx + 1
                } else {
                    // Anchor scrolled out of window (compaction/reload): fall back to trailing tail.
                    startIndex = max(0, incomingUsers.count - 12)
                }
            } else {
                startIndex = 0
            }

            var matchedIndex: Int?
            if startIndex < incomingUsers.count {
                for idx in startIndex..<incomingUsers.count where !consumed.contains(idx) {
                    if matches(optimisticText: entry.text, transcriptMessage: incomingUsers[idx]) {
                        matchedIndex = idx
                        break
                    }
                }
            }

            if let idx = matchedIndex {
                consumed.insert(idx)
            } else {
                remaining.append(entry)
            }
        }
        return remaining
    }

    private static func hasImageOrAttachmentToken(_ text: String) -> Bool {
        hasMatch(imagePlaceholderRegex, in: text)
            || hasMatch(codexImageTagRegex, in: text)
            || hasMatch(herdrFilePathRegex, in: text)
    }

    private static func hasMatch(_ regex: NSRegularExpression, in text: String) -> Bool {
        let range = NSRange(location: 0, length: (text as NSString).length)
        return regex.firstMatch(in: text, range: range) != nil
    }

    private static func replaceMatches(
        _ regex: NSRegularExpression,
        in text: String,
        with template: String
    ) -> String {
        let range = NSRange(location: 0, length: (text as NSString).length)
        return regex.stringByReplacingMatches(in: text, range: range, withTemplate: template)
    }

    private static func collapseWhitespace(_ text: String) -> String {
        replaceMatches(whitespaceRegex, in: text, with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

// MARK: - Shared Scroll Bottom-Anchor Retention Policy

public struct ScrollViewportMetrics: Sendable, Equatable {
    public var distanceFromBottom: Double
    public var containerHeight: Double
    public var contentHeight: Double

    public init(distanceFromBottom: Double, containerHeight: Double, contentHeight: Double) {
        self.distanceFromBottom = distanceFromBottom
        self.containerHeight = containerHeight
        self.contentHeight = contentHeight
    }
}

public enum ScrollBottomAnchorPolicy {
    public static let bottomPinTolerance: Double = 64

    /// Returns true when late-arriving content growth or viewport shrinkage (e.g. keyboard open)
    /// drifted a previously bottom-pinned scroll view away from the bottom while idle.
    public static func shouldReanchorToBottom(
        previous: ScrollViewportMetrics,
        current: ScrollViewportMetrics,
        isIdlePhase: Bool,
        isPinnedToBottom: Bool,
        isLoadingEarlier: Bool,
        suppressAutoPin: Bool
    ) -> Bool {
        guard !suppressAutoPin,
            isIdlePhase,
            isPinnedToBottom,
            !isLoadingEarlier,
            current.distanceFromBottom > 8
        else {
            return false
        }
        let viewportShrank = current.containerHeight < previous.containerHeight - 1
        let contentGrew = current.contentHeight > previous.contentHeight + 1
        return viewportShrank || contentGrew
    }
}
