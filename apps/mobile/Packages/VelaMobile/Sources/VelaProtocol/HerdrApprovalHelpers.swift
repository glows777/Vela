import Foundation

// MARK: - Thin Approval UI Bindings & Host-Pushed Interaction Arbitration
// Live screen polling, scroll-window merging, G1 false-blocked arbitration,
// post-resolve [150, 350, 700, 1500]ms follow-ups, promptKey/askIdentityKey
// encoding, command row measurement, and write-in placeholder detection all
// run once on Desktop Host (`HerdrLiveInteractionService` & `herdr-approval-scroll.ts`).

public enum HerdrApprovalHelpers {
    public static let commandFoldLineThreshold = 12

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

    /// O(1) `ChatBusy` check consuming Host-projected `chatBusyUntilMs` deadline + local optimistic sends
    /// (retained for legacy-Host graceful fallback and projection benchmarks).
    public static func isChatBusy(
        chatBusyUntilMs: Int64?,
        optimisticMessages: [ChatMessage] = [],
        now: Date = Date()
    ) -> Bool {
        if !optimisticMessages.isEmpty { return true }
        guard let untilMs = chatBusyUntilMs else { return false }
        return Int64(now.timeIntervalSince1970 * 1000) <= untilMs
    }

    public static func isBlockedSendRefusal(_ errorText: String) -> Bool {
        errorText.range(of: #"\bis blocked\b"#, options: [.regularExpression, .caseInsensitive]) != nil
    }

    /// Resolves the active approval/unreported card snapshot from Host-pushed `HerdrInteractionState`
    /// (falling back gracefully to a legacy one-shot snapshot when connected to an older Host).
    public static func activeApprovalSnapshot(
        terminal: HerdrTerminal,
        interaction: HerdrInteractionState?,
        legacySnapshot: HerdrApprovalSnapshot? = nil
    ) -> HerdrApprovalSnapshot? {
        if let interaction, interaction.terminal == terminal.address {
            return terminal.isBlocked
                ? (interaction.approvalSnapshot ?? interaction.unreportedSnapshot)
                : interaction.unreportedSnapshot
        }
        return legacySnapshot
    }

    /// Authoritative G1 blocked check consuming Host-pushed `HerdrInteractionState.arbitratedState`,
    /// preserving graceful fallback when older Host frames omit interaction push.
    public static func isEffectivelyBlocked(
        terminal: HerdrTerminal,
        interaction: HerdrInteractionState?,
        sendRefusedBlocked: Bool = false,
        legacySnapshot: HerdrApprovalSnapshot? = nil
    ) -> Bool {
        guard terminal.isLive else { return false }
        if let interaction, interaction.terminal == terminal.address {
            if !terminal.isBlocked {
                return interaction.unreportedSnapshot != nil
            }
            if sendRefusedBlocked || interaction.approvalSnapshot != nil {
                return true
            }
            if let arbitrated = interaction.arbitratedState {
                return arbitrated == .blocked
            }
            return true
        }
        if !terminal.isBlocked { return legacySnapshot != nil }
        return true
    }

    /// Authoritative G1 working check consuming Host-pushed `HerdrInteractionState.arbitratedState`,
    /// preserving graceful fallback when older Host frames omit interaction push.
    public static func isEffectivelyWorking(
        terminal: HerdrTerminal,
        interaction: HerdrInteractionState?,
        sendRefusedBlocked: Bool = false,
        legacyChatBusyUntilMs: Int64? = nil,
        optimisticMessages: [ChatMessage] = [],
        now: Date = Date()
    ) -> Bool {
        guard terminal.isLive else { return false }
        if terminal.status?.state == "working" { return true }
        if let interaction, interaction.terminal == terminal.address {
            guard terminal.isBlocked, !sendRefusedBlocked else { return false }
            return interaction.arbitratedState == .working
        }
        return terminal.isBlocked
            && !sendRefusedBlocked
            && isChatBusy(
                chatBusyUntilMs: legacyChatBusyUntilMs,
                optimisticMessages: optimisticMessages,
                now: now
            )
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
