import Foundation

// MARK: - Structured Chat Turn Merging, Flat Step Folding, `<hc>` Reports, Search & Slash Parity
// Exact Swift port of:
// - `apps/desktop/src/renderer/herdr/herdr-turn-merge.ts`
// - `apps/desktop/src/renderer/session/native-replies.ts`
// - `apps/desktop/src/renderer/herdr/herdr-hc-reports.ts`
// - `apps/desktop/src/renderer/herdr/use-herdr-commands.ts`
// - `apps/desktop/src/renderer/herdr/use-herdr-model.ts`
// - `apps/desktop/src/renderer/herdr/herdr-side-chat-store.ts`

public struct HerdrDisplayMessage: Sendable, Equatable, Identifiable {
    public var id: String { message.id }
    public var message: ChatMessage
    public var mergedMessageIds: [String]

    public init(message: ChatMessage, mergedMessageIds: [String] = []) {
        self.message = message
        self.mergedMessageIds = mergedMessageIds.isEmpty ? [message.id] : mergedMessageIds
    }
}

public enum HerdrTurnStepItem: Sendable, Equatable, Identifiable {
    case thought(id: String, text: String)
    case commentary(id: String, text: String)
    case tool(MessageToolCall)

    public var id: String {
        switch self {
        case .thought(let id, _), .commentary(let id, _): id
        case .tool(let call): "tool:\(call.id)"
        }
    }
}

public struct HerdrTurnStepGroup: Sendable, Equatable, Identifiable {
    public var id: String
    public var items: [HerdrTurnStepItem]
    public var thoughtCount: Int
    public var commandCount: Int
    public var runningCount: Int
    public var errorCount: Int

    public init(id: String, items: [HerdrTurnStepItem]) {
        self.id = id
        self.items = items
        var thoughts = 0
        var commands = 0
        var running = 0
        var errors = 0
        for item in items {
            switch item {
            case .thought, .commentary:
                thoughts += 1
            case .tool(let call):
                commands += 1
                if call.status == .running || call.status == .pending {
                    running += 1
                } else if call.status == .error || call.isError == true {
                    errors += 1
                }
            }
        }
        self.thoughtCount = thoughts
        self.commandCount = commands
        self.runningCount = running
        self.errorCount = errors
    }

    public var isRunning: Bool { runningCount > 0 }
    public var hasError: Bool { errorCount > 0 }

    /// Concise flat summary matching Desktop's `Thought + Commands` rollup pill.
    public var summaryLabel: String {
        var parts: [String] = []
        if thoughtCount > 0 {
            parts.append(thoughtCount == 1 ? "Thought" : "\(thoughtCount) thoughts")
        }
        if commandCount > 0 {
            parts.append(commandCount == 1 ? "1 command" : "\(commandCount) commands")
        }
        if parts.isEmpty { return "Steps" }
        return parts.joined(separator: " · ")
    }
}

public enum HerdrDisplaySegment: Sendable, Equatable, Identifiable {
    case steps(HerdrTurnStepGroup)
    case markdown(id: String, text: String)
    case image(id: String, image: OutputImage)

    public var id: String {
        switch self {
        case .steps(let group): group.id
        case .markdown(let id, _): id
        case .image(let id, _): id
        }
    }
}

public enum HerdrTurnMerger {
    private static func toolStatusRank(_ status: MessageToolCall.Status) -> Int {
        switch status {
        case .pending: 0
        case .running: 1
        case .done, .error: 2
        }
    }

    private static func stepHasNonEmptyText(_ msg: ChatMessage) -> Bool {
        if let blocks = msg.blocks, !blocks.isEmpty {
            return blocks.contains { block in
                if case .text(let text, _, _) = block {
                    return !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                }
                return false
            }
        }
        return !msg.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public static func blocksOfMessage(_ msg: ChatMessage, treatTextAsCommentary: Bool) -> [ReplyBlock] {
        if let blocks = msg.blocks, !blocks.isEmpty {
            guard treatTextAsCommentary else { return blocks }
            return blocks.map { block in
                if case .text(let text, let index, _) = block {
                    return .text(text: text, index: index, commentary: true)
                }
                return block
            }
        }
        var out: [ReplyBlock] = []
        if let thinking = msg.thinking, !thinking.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            out.append(.thinking(text: thinking, index: nil, commentary: nil))
        }
        let hasText = !msg.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if hasText && treatTextAsCommentary {
            out.append(.text(text: msg.text, index: nil, commentary: true))
        }
        if let tools = msg.tools, !tools.isEmpty {
            for tool in tools {
                out.append(.tool(id: tool.id, index: nil))
            }
        }
        if hasText && !treatTextAsCommentary {
            out.append(.text(text: msg.text, index: nil, commentary: nil))
        }
        return out
    }

    private static func parseISO8601Ms(_ raw: String) -> Double? {
        guard !raw.isEmpty else { return nil }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = fractional.date(from: raw) {
            return d.timeIntervalSince1970 * 1000
        }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        if let d = plain.date(from: raw) {
            return d.timeIntervalSince1970 * 1000
        }
        return nil
    }

    private static func mergeSpanDuration(_ span: [ChatMessage], spanDuration: Double?) -> Double? {
        var sum: Double = 0
        var count = 0
        for msg in span {
            if let dur = msg.durationMs, dur.isFinite, dur >= 0 {
                sum += dur
                count += 1
            }
        }
        if count == span.count { return sum }
        if count > 0, let spanDuration { return max(sum, spanDuration) }
        return count > 0 ? sum : spanDuration
    }

    private static func mergeAssistantSpan(_ span: [ChatMessage]) -> HerdrDisplayMessage {
        let first = span[0]
        let last = span[span.count - 1]

        var toolIndex: [String: Int] = [:]
        var tools: [MessageToolCall] = []
        for msg in span {
            for tool in msg.tools ?? [] {
                if let existingIdx = toolIndex[tool.id] {
                    let existing = tools[existingIdx]
                    if toolStatusRank(tool.status) > toolStatusRank(existing.status) {
                        var merged = tool
                        if merged.input == nil { merged.input = existing.input }
                        tools[existingIdx] = merged
                    }
                } else {
                    toolIndex[tool.id] = tools.count
                    tools.append(tool)
                }
            }
        }

        var seenToolIds: Set<String> = []
        let stepHasNewTool: [Bool] = span.map { msg in
            var added = false
            for block in msg.blocks ?? [] {
                if case .tool(let id, _) = block, !seenToolIds.contains(id) {
                    seenToolIds.insert(id)
                    added = true
                }
            }
            for tool in msg.tools ?? [] {
                if !seenToolIds.contains(tool.id) {
                    seenToolIds.insert(tool.id)
                    added = true
                }
            }
            return added
        }

        var hasLaterTextOrTool = Array(repeating: false, count: span.count)
        var seenLater = false
        for idx in stride(from: span.count - 1, through: 0, by: -1) {
            hasLaterTextOrTool[idx] = seenLater
            if stepHasNonEmptyText(span[idx]) || stepHasNewTool[idx] {
                seenLater = true
            }
        }

        var nextImageIndex = 0
        var seenToolBlocks: Set<String> = []
        var blocks: [ReplyBlock] = []
        for idx in 0..<span.count {
            let stepBlocks = blocksOfMessage(span[idx], treatTextAsCommentary: hasLaterTextOrTool[idx])
            for block in stepBlocks {
                switch block {
                case .tool(let id, _):
                    if seenToolBlocks.contains(id) { continue }
                    seenToolBlocks.insert(id)
                    blocks.append(block)
                case .image(let image, _):
                    blocks.append(.image(image: image, index: nextImageIndex))
                    nextImageIndex += 1
                case .text, .thinking:
                    blocks.append(block)
                }
            }
        }

        var finalText = ""
        for idx in stride(from: span.count - 1, through: 0, by: -1) {
            let candidate = span[idx].text
            if !candidate.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                finalText = candidate
                break
            }
        }

        let thinking = span
            .compactMap(\.thinking)
            .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            .joined(separator: "\n\n")

        let createdAt = !first.createdAt.isEmpty
            ? first.createdAt
            : (span.first(where: { !$0.createdAt.isEmpty })?.createdAt ?? "")
        let lastCreatedAt = !last.createdAt.isEmpty
            ? last.createdAt
            : (span.last(where: { !$0.createdAt.isEmpty })?.createdAt ?? "")
        let spanDuration: Double? = {
            guard let startMs = parseISO8601Ms(createdAt),
                let endMs = parseISO8601Ms(lastCreatedAt),
                endMs > startMs
            else { return nil }
            return endMs - startMs
        }()
        let durationMs = mergeSpanDuration(span, spanDuration: spanDuration)

        var merged = first
        merged.createdAt = createdAt
        merged.text = finalText
        merged.blocks = blocks.isEmpty ? nil : blocks
        merged.thinking = thinking.isEmpty ? nil : thinking
        merged.tools = tools.isEmpty ? nil : tools
        merged.durationMs = durationMs

        return HerdrDisplayMessage(message: merged, mergedMessageIds: span.map(\.id))
    }

    /// Merges consecutive assistant turns identically to Desktop `mergeHerdrAssistantTurns`.
    public static func mergeAssistantTurns(_ messages: [ChatMessage]) -> [HerdrDisplayMessage] {
        var result: [HerdrDisplayMessage] = []
        var i = 0
        while i < messages.count {
            let first = messages[i]
            if first.role != .assistant {
                result.append(HerdrDisplayMessage(message: first))
                i += 1
                continue
            }
            var j = i + 1
            while j < messages.count && messages[j].role == .assistant {
                j += 1
            }
            if j - i == 1 {
                result.append(HerdrDisplayMessage(message: first))
            } else {
                result.append(mergeAssistantSpan(Array(messages[i..<j])))
            }
            i = j
        }
        return result
    }

    /// Splits a merged assistant turn into flat collapsible `Thought + Commands` step groups,
    /// full-bleed Markdown blocks, and output image blocks.
    public static func segments(for display: HerdrDisplayMessage) -> [HerdrDisplaySegment] {
        let msg = display.message
        let blocks = blocksOfMessage(msg, treatTextAsCommentary: false)
        let toolMap = Dictionary(uniqueKeysWithValues: (msg.tools ?? []).map { ($0.id, $0) })

        var out: [HerdrDisplaySegment] = []
        var pendingSteps: [HerdrTurnStepItem] = []
        var segCounter = 0

        func flushSteps() {
            guard !pendingSteps.isEmpty else { return }
            out.append(.steps(HerdrTurnStepGroup(id: "\(msg.id):steps:\(segCounter)", items: pendingSteps)))
            segCounter += 1
            pendingSteps.removeAll()
        }

        for (idx, block) in blocks.enumerated() {
            switch block {
            case .thinking(let text, _, _):
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    pendingSteps.append(.thought(id: "\(msg.id):th:\(idx)", text: trimmed))
                }
            case .text(let text, _, let commentary):
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty else { continue }
                if commentary == true {
                    pendingSteps.append(.commentary(id: "\(msg.id):cm:\(idx)", text: trimmed))
                } else {
                    flushSteps()
                    out.append(.markdown(id: "\(msg.id):md:\(segCounter)", text: text))
                    segCounter += 1
                }
            case .tool(let id, _):
                if let call = toolMap[id] {
                    pendingSteps.append(.tool(call))
                }
            case .image(let image, let imgIndex):
                flushSteps()
                out.append(.image(id: "\(msg.id):img:\(imgIndex):\(segCounter)", image: image))
                segCounter += 1
            }
        }
        flushSteps()

        if out.isEmpty {
            let trimmed = msg.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                out.append(.markdown(id: "\(msg.id):md:0", text: msg.text))
            }
        }
        return out
    }
}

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

    /// Removes `<hc ...>...</hc>` blocks so remaining user prompt prose renders cleanly alongside jump cards.
    public static func strippingHcXml(from text: String) -> String {
        guard text.contains("<hc") else { return text }
        let range = NSRange(location: 0, length: (text as NSString).length)
        return hcXmlRegex.stringByReplacingMatches(in: text, range: range, withTemplate: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

// MARK: - In-Chat Search Matcher

public enum HerdrChatSearchMatcher {
    public static func matchingTurnIDs(in turns: [HerdrDisplayMessage], query: String) -> [String] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        let needle = trimmed.lowercased()
        return turns.compactMap { turn in
            let msg = turn.message
            if msg.text.lowercased().contains(needle) { return turn.id }
            if let thinking = msg.thinking, thinking.lowercased().contains(needle) { return turn.id }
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

// MARK: - Slash Commands, Side Chat (`/btw`, `/side`) & Model Helpers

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

    public static func shouldSkipOptimisticBubble(text: String, engine: String?) -> Bool {
        guard HerdrEngine.normalize(engine) == "vela",
            let parsed = parseLeadingSlashCommand(text)
        else { return false }
        return velaNonPromptInlineCommands.contains(parsed.name)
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

    /// Returns filtered menu items when `draft` is a leading slash token (no whitespace yet), or `nil` otherwise.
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
}
