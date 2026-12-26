import Foundation

// MARK: - AlignPrompt Helpers (Scroll Merge, Command Folding & Prompt Key Identity)
// Pure Swift counterpart to `apps/desktop/src/shared/herdr-approval-scroll.ts`.

public enum HerdrApprovalHelpers {
    public static let commandFoldLineThreshold = 12
    private static let maxPromptKeyContextChars = 8_192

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
}
