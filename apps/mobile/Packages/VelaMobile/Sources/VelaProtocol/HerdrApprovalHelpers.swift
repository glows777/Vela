import Foundation

// MARK: - AlignPrompt Helpers (Scroll Merge, Command Folding & Prompt Key Identity)
// Pure Swift counterpart to `apps/desktop/src/shared/herdr-approval-scroll.ts`.

public enum HerdrApprovalHelpers {
    public static let commandFoldLineThreshold = 12
    public static let agyWriteInOpenPrefix = "Write-in reply"
    public static let followUpPollDelaysMs: [Int] = [150, 350, 700, 1500]
    public static let inPlaceFollowUpPollDelaysMs: [Int] = [150, 350]
    public static let chatBusyStaleSeconds: TimeInterval = 10 * 60
    private static let slashEchoPrefix = "herdr-slash-echo:"
    private static let maxPromptKeyContextChars = 8_192

    /// True when `label` is an open Antigravity write-in field (`"Write-in reply..."`).
    public static func isWriteInOpenLabel(_ label: String) -> Bool {
        label.hasPrefix(agyWriteInOpenPrefix)
    }

    /// True when `label` is Antigravity's custom write-in row (`"Write-in..."`, `"Write-in…"`, or `"Write-in reply*"`).
    public static func isAgyWriteInLabel(_ label: String) -> Bool {
        label == "Write-in..." || label == "Write-in…" || isWriteInOpenLabel(label)
    }

    /// True when `label` is a placeholder label for a free-text option rather than pre-filled user text.
    public static func isFreeTextPlaceholderLabel(_ label: String) -> Bool {
        label.hasPrefix("Type something") || isAgyWriteInLabel(label)
    }

    /// True when a parsed approval card has zero actionable controls, zero screen/title body, and no error.
    public static func isEmptyApproval(
        _ parsed: HerdrParsedApproval?,
        errorMessage: String? = nil
    ) -> Bool {
        if let errorMessage, !errorMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return false
        }
        guard let parsed else { return true }
        switch parsed.mode {
        case .numbered, .confirm:
            let hasOptions = !(parsed.options ?? []).isEmpty
            let hasScreen = !parsed.screen.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            let hasTitle = !parsed.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            return !hasOptions && !hasScreen && !hasTitle
        case .textInput, .inlineTerminal:
            return false
        }
    }

    /// Compares two parsed approval prompts for question/subject identity while ignoring checkbox
    /// tick mutations and cursor-relative movement keys, so follow-up polling detects `Question 1/2 -> 2/2`.
    public static func isSameAskPrompt(
        _ lhs: HerdrParsedApproval?,
        _ rhs: HerdrParsedApproval?
    ) -> Bool {
        guard let lhs, let rhs else { return lhs == nil && rhs == nil }
        let lhsOptions = (lhs.options ?? []).map { opt in
            let label = isAgyWriteInLabel(opt.label) ? "Write-in..." : opt.label
            return "\(opt.number ?? "")\0\(label)"
        }.joined(separator: "\u{0001}")
        let rhsOptions = (rhs.options ?? []).map { opt in
            let label = isAgyWriteInLabel(opt.label) ? "Write-in..." : opt.label
            return "\(opt.number ?? "")\0\(label)"
        }.joined(separator: "\u{0001}")

        let sameQuestion =
            (lhs.title == rhs.title
                && (lhs.submit?.label ?? "") == (rhs.submit?.label ?? "")
                && (lhs.submit?.row ?? -1) == (rhs.submit?.row ?? -1)
                && lhsOptions == rhsOptions)
            || isSameScrolledList(lhs, rhs)
        guard sameQuestion else { return false }

        let qa = lhs.context?.queue ?? ""
        let qb = rhs.context?.queue ?? ""
        if !qa.isEmpty, !qb.isEmpty, qa != qb { return false }

        let cmdA = (lhs.context?.command ?? "").filter { !$0.isWhitespace }
        let cmdB = (rhs.context?.command ?? "").filter { !$0.isWhitespace }
        if !cmdA.isEmpty || !cmdB.isEmpty { return cmdA == cmdB }
        return (lhs.context?.title ?? "") == (rhs.context?.title ?? "")
    }

    /// Transcript-first `ChatBusy` arbitration matching Desktop `chat-busy.ts` / Alma `chat_busy.go`:
    /// newest non-echo transcript message `< 10m` old is user / thinking / settled-tool with `0` pending tools.
    public static func isChatBusy(
        messages: [ChatMessage],
        now: Date = Date()
    ) -> Bool {
        guard !messages.isEmpty else { return false }
        for msg in messages.reversed() {
            if msg.role == .system && msg.id.hasPrefix(slashEchoPrefix) {
                continue
            }
            guard let ts = parseISODate(msg.createdAt),
                now.timeIntervalSince(ts) <= chatBusyStaleSeconds
            else {
                return false
            }
            switch msg.role {
            case .user:
                return true
            case .assistant:
                return isAssistantMessageBusy(msg)
            case .system:
                return false
            }
        }
        return false
    }

    public static func blockedObservationKey(for terminal: HerdrTerminal) -> String {
        "\(terminal.address)::\(terminal.turn)::\(terminal.statusMs ?? 0)::\(terminal.status?.state ?? "")"
    }

    public static func isBlockedSendRefusal(_ errorText: String) -> Bool {
        errorText.range(of: #"\bis blocked\b"#, options: [.regularExpression, .caseInsensitive]) != nil
    }

    private static func isBlockedBoxSuppressed(
        terminal: HerdrTerminal,
        approvalSnapshot: HerdrApprovalSnapshot?,
        approvalCheckedKey: String?,
        approvalError: String?
    ) -> Bool {
        approvalCheckedKey == blockedObservationKey(for: terminal)
            && approvalSnapshot == nil
            && (approvalError?.isEmpty ?? true)
    }

    /// Arbitrated blocked state (`G1`): suppresses false `isBlocked` locks when `getApproval`
    /// confirmed `boxShows` (`nil` snapshot) or transcript `ChatBusy` is active, while keeping
    /// `blocked` immediately when a recognized `screenAsk` dialog is present or send was refused.
    public static func isEffectivelyBlocked(
        terminal: HerdrTerminal,
        approvalSnapshot: HerdrApprovalSnapshot?,
        approvalCheckedKey: String?,
        approvalError: String? = nil,
        sendRefusedBlocked: Bool = false,
        messages: [ChatMessage] = [],
        now: Date = Date()
    ) -> Bool {
        guard terminal.isLive else { return false }
        if !terminal.isBlocked {
            return approvalSnapshot != nil
        }
        if sendRefusedBlocked || approvalSnapshot != nil {
            return true
        }
        if isBlockedBoxSuppressed(
            terminal: terminal,
            approvalSnapshot: approvalSnapshot,
            approvalCheckedKey: approvalCheckedKey,
            approvalError: approvalError
        ) {
            return false
        }
        return !isChatBusy(messages: messages, now: now)
    }

    /// Arbitrated working state (`G1`): treats raw `blocked` terminals whose transcript is
    /// actively `ChatBusy` (with no recognized `screenAsk` dialog or send refusal) as working.
    public static func isEffectivelyWorking(
        terminal: HerdrTerminal,
        approvalSnapshot: HerdrApprovalSnapshot?,
        approvalCheckedKey: String?,
        approvalError: String? = nil,
        sendRefusedBlocked: Bool = false,
        messages: [ChatMessage] = [],
        now: Date = Date()
    ) -> Bool {
        guard terminal.isLive else { return false }
        if terminal.status?.state == "working" {
            return true
        }
        guard terminal.isBlocked, !sendRefusedBlocked, approvalSnapshot == nil else {
            return false
        }
        guard !isBlockedBoxSuppressed(
            terminal: terminal,
            approvalSnapshot: approvalSnapshot,
            approvalCheckedKey: approvalCheckedKey,
            approvalError: approvalError
        ) else {
            return false
        }
        return isChatBusy(messages: messages, now: now)
    }

    /// Returns a stable key for an approval option row.
    public static func optionStableKey(_ option: HerdrApprovalOption, index: Int) -> String {
        if let number = option.number, !number.isEmpty {
            return "\(number):\(option.label)"
        }
        return "\(index):\(option.label)"
    }

    /// Estimates rendered display row count for a command block wrapping around `maxCols` columns.
    public static func countCommandDisplayRows(_ command: String, maxCols: Int = 56) -> Int {
        let cols = max(16, maxCols)
        var total = 0
        for line in command.split(separator: "\n", omittingEmptySubsequences: false) {
            let cells = max(1, line.count)
            total += max(1, (cells + cols - 1) / cols)
        }
        return max(1, total)
    }

    /// Formats command text with leading `⋯` indicator when host clipped the command outside a tool call.
    public static func formattedCommandText(for context: HerdrApprovalContext) -> String? {
        guard let command = context.command, !command.isEmpty else { return nil }
        let expanded = command.replacingOccurrences(of: "\t", with: "    ")
        if context.clipped == true && context.fromCall != true {
            return "⋯\n\(expanded)"
        }
        return expanded
    }

    /// Returns the terminal row index of option `index`, accounting for an inline `Submit` row.
    public static func rowOfOption(submit: HerdrApprovalSubmit?, index: Int) -> Int {
        if let submit, index >= submit.row {
            return index + 1
        }
        return index
    }

    /// Merges a newly read scrolled numbered menu window (`now`) with previously seen rows (`prev`)
    /// so long approval lists (e.g. Claude Code `/model` or multi-page options) accumulate smoothly.
    public static func mergeScrolledApproval(
        previous prev: HerdrParsedApproval?,
        current now: HerdrParsedApproval?
    ) -> HerdrParsedApproval? {
        guard let now, let prev else { return now }
        guard now.bare != true,
            now.fromCall != true,
            now.submit == nil,
            prev.submit == nil,
            let nowOptions = now.options, !nowOptions.isEmpty,
            let prevOptions = prev.options, !prevOptions.isEmpty,
            prev.title == now.title
        else { return now }

        let nowFirst = parseOptionNumber(nowOptions[0])
        let prevFirst = parseOptionNumber(prevOptions[0])
        let nowLast = nowFirst + nowOptions.count - 1
        let prevLast = prevFirst + prevOptions.count - 1
        guard nowFirst >= 1, prevFirst >= 1,
            prevLast + 1 >= nowFirst,
            nowLast + 1 >= prevFirst
        else { return now }

        for opt in nowOptions {
            let idx = parseOptionNumber(opt) - prevFirst
            if idx >= 0 && idx < prevOptions.count {
                if normalizeScrollLabel(prevOptions[idx].label) != normalizeScrollLabel(opt.label) {
                    return now
                }
            }
        }

        if nowFirst <= prevFirst && nowLast >= prevLast {
            return now
        }

        let first = min(nowFirst, prevFirst)
        let last = max(nowLast, prevLast)
        var mergedOptions: [HerdrApprovalOption] = []
        mergedOptions.reserveCapacity(last - first + 1)

        for n in first...last {
            let nowIdx = n - nowFirst
            if nowIdx >= 0 && nowIdx < nowOptions.count {
                mergedOptions.append(nowOptions[nowIdx])
            } else {
                var prevOpt = prevOptions[n - prevFirst]
                prevOpt.selected = false
                mergedOptions.append(prevOpt)
            }
        }

        let moreAbove = first - 1
        let moreBelow = max(0, nowLast + (now.moreBelow ?? 0) - last)
        var cursor = -1
        for (idx, opt) in mergedOptions.enumerated() where opt.selected == true {
            cursor = rowOfOption(submit: now.submit, index: idx)
            break
        }

        var merged = now
        merged.options = mergedOptions
        merged.moreAbove = moreAbove > 0 ? moreAbove : nil
        merged.moreBelow = moreBelow > 0 ? moreBelow : nil
        merged.cursor = cursor
        return merged
    }

    /// Merges two `HerdrApprovalSnapshot` instances for the same terminal when scrolled windows overlap.
    public static func mergeSnapshot(
        previous: HerdrApprovalSnapshot?,
        incoming: HerdrApprovalSnapshot?
    ) -> HerdrApprovalSnapshot? {
        guard let incoming else { return nil }
        guard let previous, previous.address == incoming.address else { return incoming }
        guard let mergedParsed = mergeScrolledApproval(previous: previous.parsed, current: incoming.parsed),
            mergedParsed != incoming.parsed
        else { return incoming }

        var next = incoming
        next.parsed = mergedParsed
        next.promptKey = encodeApprovalPromptKey(mergedParsed)
        return next
    }

    /// Compact serialized prompt identity matching Desktop's `encodeApprovalPromptKey`.
    public static func encodeApprovalPromptKey(_ parsed: HerdrParsedApproval) -> String {
        struct OptionPayload: Encodable {
            let number: String?
            let label: String
            let keys: [String]
        }
        struct ContextPayload: Encodable {
            let title: String
            let detail: [String]
            let notes: [String]
            let command: String?
            let queue: String?
            let clipped: Bool?
            let raw: String?
            let fromCall: Bool?
        }
        struct PromptKeyPayload: Encodable {
            let kind: HerdrApprovalKind
            let mode: HerdrApprovalMode
            let title: String
            let options: [OptionPayload]?
            let submit: HerdrApprovalSubmit?
            let context: ContextPayload?
            let bare: Bool?
            let fromCall: Bool?
            let moreAbove: Int?
            let moreBelow: Int?
        }

        let optionsPayload = parsed.options?.map { opt in
            OptionPayload(
                number: (opt.number?.isEmpty == false) ? opt.number : nil,
                label: opt.label,
                keys: opt.keys
            )
        }
        let contextPayload: ContextPayload? = parsed.context.map { ctx in
            ContextPayload(
                title: ctx.title,
                detail: ctx.detail,
                notes: ctx.notes,
                command: ctx.command.map { String($0.prefix(maxPromptKeyContextChars)) },
                queue: (ctx.queue?.isEmpty == false) ? ctx.queue : nil,
                clipped: ctx.clipped == true ? true : nil,
                raw: ctx.raw.map { String($0.prefix(maxPromptKeyContextChars)) },
                fromCall: ctx.fromCall == true ? true : nil
            )
        }
        let payload = PromptKeyPayload(
            kind: parsed.kind,
            mode: parsed.mode,
            title: parsed.title,
            options: optionsPayload,
            submit: parsed.submit,
            context: contextPayload,
            bare: parsed.bare == true ? true : nil,
            fromCall: parsed.fromCall == true ? true : nil,
            moreAbove: (parsed.moreAbove ?? 0) > 0 ? parsed.moreAbove : nil,
            moreBelow: (parsed.moreBelow ?? 0) > 0 ? parsed.moreBelow : nil
        )
        guard let data = try? JSONEncoder().encode(payload),
            let str = String(data: data, encoding: .utf8)
        else {
            return "\(parsed.kind.rawValue):\(parsed.mode.rawValue):\(parsed.title)"
        }
        return str
    }

    private static func parseOptionNumber(_ option: HerdrApprovalOption) -> Int {
        guard let raw = option.number, !raw.isEmpty, raw.allSatisfy(\.isNumber),
            let parsed = Int(raw)
        else { return -1 }
        return parsed
    }

    private static func normalizeScrollLabel(_ label: String) -> String {
        var trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasSuffix("✓") || trimmed.hasSuffix("✔") {
            trimmed.removeLast()
        }
        return trimmed.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func isSameScrolledList(_ a: HerdrParsedApproval, _ b: HerdrParsedApproval) -> Bool {
        let totalHidden = (a.moreAbove ?? 0) + (a.moreBelow ?? 0) + (b.moreAbove ?? 0) + (b.moreBelow ?? 0)
        guard totalHidden > 0 else { return false }
        return mergeScrolledApproval(previous: a, current: b) != nil
            && a.title == b.title
            && a.bare != true
            && b.bare != true
            && a.fromCall != true
            && b.fromCall != true
            && a.submit == nil
            && b.submit == nil
    }

    private static func isAssistantMessageBusy(_ msg: ChatMessage) -> Bool {
        let tools = msg.tools ?? []
        if tools.contains(where: { $0.status == .pending || $0.status == .running }) {
            return false
        }
        if let blocks = msg.blocks, !blocks.isEmpty {
            for block in blocks.reversed() {
                switch block {
                case .tool:
                    return !tools.isEmpty
                case .thinking(let text, _, _):
                    if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        return true
                    }
                case .text(let text, _, let commentary):
                    if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        continue
                    }
                    return commentary == true && !tools.isEmpty
                case .image:
                    return false
                }
            }
        }
        if !tools.isEmpty {
            return msg.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        let hasThinking = !(msg.thinking?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let hasText = !msg.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return hasThinking && !hasText
    }

    private static func parseISODate(_ raw: String) -> Date? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let parsed = fractional.date(from: trimmed) {
            return parsed
        }
        return ISO8601DateFormatter().date(from: trimmed)
    }
}
