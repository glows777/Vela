import Foundation

// MARK: - Thin Approval UI Bindings & Host-Projected ChatBusy Arbitration
// Scroll-window merging, promptKey/askIdentityKey encoding, command row measurement,
// write-in placeholder detection, and transcript ChatBusy deadline calculation all run
// once on Desktop Host (`apps/desktop/src/shared/herdr-approval-scroll.ts` & `approval-service.ts`).

public enum HerdrApprovalHelpers {
    public static let commandFoldLineThreshold = 12
    public static let followUpPollDelaysMs: [Int] = [150, 350, 700, 1500]
    public static let inPlaceFollowUpPollDelaysMs: [Int] = [150, 350]

    /// Uses Host-projected `isFreeTextPlaceholder` (falling back gracefully on legacy hosts).
    public static func isFreeTextPlaceholder(_ option: HerdrApprovalOption) -> Bool {
        if let projected = option.isFreeTextPlaceholder { return projected }
        return option.label.hasPrefix("Type something")
            || option.label == "Write-in..."
            || option.label == "Write-in…"
            || option.label.hasPrefix("Write-in reply")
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
            return (parsed.options ?? []).isEmpty
                && parsed.screen.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                && parsed.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .textInput, .inlineTerminal:
            return false
        }
    }

    /// Compares two approval snapshots using Host-projected `askIdentityKey` (graceful fallback on legacy frames).
    public static func isSameAskPrompt(
        _ lhs: HerdrApprovalSnapshot?,
        _ rhs: HerdrApprovalSnapshot?
    ) -> Bool {
        guard let lhs, let rhs else { return lhs == nil && rhs == nil }
        if let k1 = lhs.askIdentityKey, let k2 = rhs.askIdentityKey {
            return k1 == k2
        }
        return lhs.parsed.title == rhs.parsed.title
            && (lhs.parsed.options?.count ?? 0) == (rhs.parsed.options?.count ?? 0)
            && (lhs.parsed.context?.queue ?? "") == (rhs.parsed.context?.queue ?? "")
    }

    /// O(1) `ChatBusy` check consuming Host-projected `chatBusyUntilMs` deadline + local optimistic sends.
    public static func isChatBusy(
        chatBusyUntilMs: Int64?,
        optimisticMessages: [ChatMessage] = [],
        now: Date = Date()
    ) -> Bool {
        if !optimisticMessages.isEmpty { return true }
        guard let untilMs = chatBusyUntilMs else { return false }
        return Int64(now.timeIntervalSince1970 * 1000) <= untilMs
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
    /// confirmed `boxShows` (`nil` snapshot) or Host-projected `ChatBusy` is active.
    public static func isEffectivelyBlocked(
        terminal: HerdrTerminal,
        approvalSnapshot: HerdrApprovalSnapshot?,
        approvalCheckedKey: String?,
        approvalError: String? = nil,
        sendRefusedBlocked: Bool = false,
        chatBusyUntilMs: Int64? = nil,
        optimisticMessages: [ChatMessage] = [],
        now: Date = Date()
    ) -> Bool {
        guard terminal.isLive else { return false }
        if !terminal.isBlocked { return approvalSnapshot != nil }
        if sendRefusedBlocked || approvalSnapshot != nil { return true }
        if isBlockedBoxSuppressed(terminal: terminal, approvalSnapshot: approvalSnapshot, approvalCheckedKey: approvalCheckedKey, approvalError: approvalError) {
            return false
        }
        return !isChatBusy(chatBusyUntilMs: chatBusyUntilMs, optimisticMessages: optimisticMessages, now: now)
    }

    /// Arbitrated working state (`G1`): treats raw `blocked` terminals whose transcript is
    /// actively `ChatBusy` (with no recognized `screenAsk` dialog or send refusal) as working.
    public static func isEffectivelyWorking(
        terminal: HerdrTerminal,
        approvalSnapshot: HerdrApprovalSnapshot?,
        approvalCheckedKey: String?,
        approvalError: String? = nil,
        sendRefusedBlocked: Bool = false,
        chatBusyUntilMs: Int64? = nil,
        optimisticMessages: [ChatMessage] = [],
        now: Date = Date()
    ) -> Bool {
        guard terminal.isLive else { return false }
        if terminal.status?.state == "working" { return true }
        return terminal.isBlocked
            && !sendRefusedBlocked
            && approvalSnapshot == nil
            && !isBlockedBoxSuppressed(terminal: terminal, approvalSnapshot: approvalSnapshot, approvalCheckedKey: approvalCheckedKey, approvalError: approvalError)
            && isChatBusy(chatBusyUntilMs: chatBusyUntilMs, optimisticMessages: optimisticMessages, now: now)
    }

    public static func optionStableKey(_ option: HerdrApprovalOption, index: Int) -> String {
        if let number = option.number, !number.isEmpty {
            return "\(number):\(option.label)"
        }
        return "\(index):\(option.label)"
    }

    /// Returns Host-projected formatted command text and compact display row count (with legacy fallback).
    public static func formattedCommand(for context: HerdrApprovalContext) -> (text: String, rows: Int)? {
        if let formatted = context.formattedCommand, !formatted.isEmpty {
            let rows = context.commandDisplayRows
                ?? max(1, formatted.split(separator: "\n", omittingEmptySubsequences: false).count)
            return (formatted, rows)
        }
        guard let command = context.command, !command.isEmpty else { return nil }
        let expanded = command.replacingOccurrences(of: "\t", with: "    ")
        let text = (context.clipped == true && context.fromCall != true) ? "⋯\n\(expanded)" : expanded
        let rows = max(1, text.split(separator: "\n", omittingEmptySubsequences: false).count)
        return (text, rows)
    }
}
