import Foundation

// MARK: - Structured Chat Turn Merging & Flat `Thought + Commands` Step Folding
// Exact Swift port of:
// - `apps/desktop/src/renderer/herdr/herdr-turn-merge.ts`
// - `apps/desktop/src/renderer/session/native-replies.ts`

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
    case intelligentUi(id: String, source: String, isClosed: Bool)
    case image(id: String, image: OutputImage)

    public var id: String {
        switch self {
        case .steps(let group): group.id
        case .markdown(let id, _): id
        case .intelligentUi(let id, _, _): id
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
            var seenToolIds: Set<String> = []
            for tool in tools where seenToolIds.insert(tool.id).inserted {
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
        let toolMap = Dictionary(
            (msg.tools ?? []).map { ($0.id, $0) },
            uniquingKeysWith: { existing, incoming in
                if toolStatusRank(incoming.status) > toolStatusRank(existing.status) {
                    var merged = incoming
                    if merged.input == nil { merged.input = existing.input }
                    return merged
                }
                if existing.input == nil, let input = incoming.input {
                    var merged = existing
                    merged.input = input
                    return merged
                }
                return existing
            }
        )

        var out: [HerdrDisplaySegment] = []
        var pendingSteps: [HerdrTurnStepItem] = []
        var seenToolBlockIds: Set<String> = []
        var segCounter = 0
        var iuiCounter = 0

        func flushSteps() {
            guard !pendingSteps.isEmpty else { return }
            out.append(.steps(HerdrTurnStepGroup(id: "\(msg.id):steps:\(segCounter)", items: pendingSteps)))
            segCounter += 1
            pendingSteps.removeAll()
        }

        func appendMarkdownOrUi(_ text: String) {
            let parts = VelaUiFenceSplitter.split(text)
            for part in parts {
                switch part {
                case .markdown(let md):
                    out.append(.markdown(id: "\(msg.id):md:\(segCounter)", text: md))
                    segCounter += 1
                case .intelligentUi(let source, let isClosed):
                    out.append(.intelligentUi(id: "\(msg.id):iui:\(iuiCounter)", source: source, isClosed: isClosed))
                    iuiCounter += 1
                }
            }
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
                    appendMarkdownOrUi(text)
                }
            case .tool(let id, _):
                if seenToolBlockIds.insert(id).inserted, let call = toolMap[id] {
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
                appendMarkdownOrUi(msg.text)
            }
        }
        return out
    }
}
