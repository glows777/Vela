import Foundation
import VelaProtocol

/// Localization and locale-aware formatting helpers for `VelaUI`.
///
/// Because `VelaUI` is a SwiftPM library, SwiftUI's default `Text("...")` looks up strings in
/// `Bundle.main` and silently ignores `VelaUI`'s own `Localizable.xcstrings`. Every user-facing
/// string in `VelaUI` MUST flow through `VelaL10n` so lookups always target `Bundle.module`.
public enum VelaL10n {
    /// The SwiftPM resource bundle containing `VelaUI`'s `Localizable.xcstrings`.
    public static var resourceBundle: Bundle { .module }

    /// Returns a `LocalizedStringResource` bound explicitly to `VelaUI`'s `Bundle.module`.
    public static func r(
        _ keyAndValue: String.LocalizationValue,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> LocalizedStringResource {
        LocalizedStringResource(
            keyAndValue,
            table: nil,
            locale: locale,
            bundle: .atURL(bundle.bundleURL)
        )
    }

    /// Resolves a localized `String` immediately from `VelaUI`'s `Bundle.module` for `locale`.
    /// Uses `LocalizedStringResource` so `locale` controls both `.lproj` language selection and formatting.
    public static func tr(
        _ keyAndValue: String.LocalizationValue,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        String(localized: r(keyAndValue, locale: locale, bundle: bundle))
    }

    /// Returns the autonym (self-name, never translated) for the app's resolved display language.
    public static func resolvedLanguageAutonym(
        preferredLocalizations: [String] = Bundle.main.preferredLocalizations,
        fallbackLocale: Locale = .current
    ) -> String {
        let rawCode = preferredLocalizations.first ?? fallbackLocale.identifier
        let normalized = rawCode.lowercased().replacingOccurrences(of: "_", with: "-")
        if normalized.hasPrefix("zh-hans")
            || normalized == "zh-cn"
            || normalized == "zh-sg"
            || normalized == "zh"
        {
            return "简体中文"
        }
        if normalized.hasPrefix("en") {
            return "English"
        }
        let targetLocale = Locale(identifier: rawCode)
        return targetLocale.localizedString(forIdentifier: rawCode)?.localizedCapitalized ?? "English"
    }

    // MARK: - Locale-Aware Formatters

    /// Formats a millisecond epoch timestamp as a compact, locale-aware relative timestamp
    /// (e.g. `"now"` / `"刚刚"`, `"2 min. ago"` / `"2分钟前"`).
    public static func formatRelativeTime(
        timestampMs: Int64,
        now: Date = Date(),
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        let eventDate = Date(timeIntervalSince1970: Double(timestampMs) / 1000.0)
        let deltaSeconds = max(0, now.timeIntervalSince(eventDate))
        if deltaSeconds < 60 {
            return tr("now", locale: locale, bundle: bundle)
        }
        let formatter = RelativeDateTimeFormatter()
        formatter.locale = locale
        formatter.unitsStyle = .abbreviated
        formatter.dateTimeStyle = .numeric
        return formatter.localizedString(for: eventDate, relativeTo: now)
    }

    /// Formats a turn or tool duration in milliseconds using locale-aware Foundation formatting.
    public static func formatDuration(
        ms: Double?,
        minimumMs: Double = 500,
        locale: Locale = .current
    ) -> String? {
        guard let ms, ms.isFinite, ms >= minimumMs else { return nil }
        let seconds = ms / 1000.0
        if seconds < 60 {
            let measurement = Measurement(value: seconds, unit: UnitDuration.seconds)
            return measurement.formatted(
                .measurement(
                    width: .narrow,
                    usage: .asProvided,
                    numberFormatStyle: .number.precision(.fractionLength(1))
                )
                .locale(locale)
            )
        }
        guard seconds < 1e12 else { return nil }
        let wholeSeconds = Int(seconds)
        return Duration.seconds(wholeSeconds).formatted(
            .units(allowed: [.minutes, .seconds], width: .narrow)
                .locale(locale)
        )
    }

    /// Formats a file size in bytes using Foundation's locale-aware `ByteCountFormatStyle`.
    public static func formatByteSize(_ bytes: Int, locale: Locale = .current) -> String {
        Int64(max(0, bytes)).formatted(.byteCount(style: .file).locale(locale))
    }

    /// Formats a percentage integer (0–100) using Foundation's locale-aware percent format style.
    public static func formatPercent(_ percent: Int, locale: Locale = .current) -> String {
        (Double(percent) / 100.0).formatted(.percent.precision(.fractionLength(0)).locale(locale))
    }

    /// Formats a provisioning profile expiry countdown in the active locale.
    public static func formatExpiryCountdown(
        _ info: ProvisioningExpiryInfo,
        from now: Date = Date(),
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        if info.isExpired(at: now) {
            return tr("Expired", locale: locale, bundle: bundle)
        }
        let days = info.daysRemaining(from: now)
        if days >= 1 {
            return tr("\(days)d left", locale: locale, bundle: bundle)
        }
        let hours = max(1, info.hoursRemaining(from: now))
        return tr("\(hours)h left", locale: locale, bundle: bundle)
    }

    /// Formats the host connection summary badge in the Inbox toolbar with locale-aware plurals.
    public static func formatHostSummary(
        hostCount: Int,
        liveCount: Int,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        let hostPart = tr("\(hostCount) hosts", locale: locale, bundle: bundle)
        return tr("\(hostPart) · \(liveCount) live", locale: locale, bundle: bundle)
    }

    /// Formats a `CanonicalTurnStepGroup` summary: prefers a settled localized LLM summary
    /// when available (`!group.isRunning`), falling back seamlessly to deterministic plural counts.
    public static func stepGroupSummary(
        _ group: CanonicalTurnStepGroup,
        localizedSummary: HerdrLocalizedSummary? = nil,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        if !group.isRunning,
            let resolved = (localizedSummary ?? group.localizedSummary)?.localizedText(for: locale)
        {
            return resolved
        }
        var parts: [String] = []
        if group.thoughtCount > 0 {
            parts.append(tr("\(group.thoughtCount) thoughts", locale: locale, bundle: bundle))
        }
        if group.commandCount > 0 {
            parts.append(tr("\(group.commandCount) commands", locale: locale, bundle: bundle))
        }
        if parts.isEmpty {
            return group.summaryLabel
        }
        return parts.joined(separator: " · ")
    }

    // MARK: - Domain Enum & Status Localizers

    public static func sortModeLabel(_ mode: HerdrSidebarSortMode, locale: Locale = .current) -> String {
        switch mode {
        case .space: tr("By space", locale: locale)
        case .time: tr("By recent", locale: locale)
        case .status: tr("By status", locale: locale)
        case .name: tr("By name", locale: locale)
        }
    }

    public static func timeBucketLabel(_ bucket: HerdrTimeBucket, locale: Locale = .current) -> String {
        switch bucket {
        case .pinned: tr("Pinned", locale: locale)
        case .today: tr("Today", locale: locale)
        case .yesterday: tr("Yesterday", locale: locale)
        case .earlier: tr("Earlier", locale: locale)
        }
    }

    public static func statusToneLabel(_ tone: HerdrSidebarAgentTone, locale: Locale = .current) -> String {
        switch tone {
        case .waiting: tr("Needs input", locale: locale)
        case .working: tr("Working", locale: locale)
        case .unread: tr("Unread", locale: locale)
        case .idle: tr("Idle", locale: locale)
        }
    }

    public static func approvalKindLabel(_ kind: HerdrApprovalKind, locale: Locale = .current) -> String {
        switch kind {
        case .permission: tr("Permission", locale: locale)
        case .question: tr("Question", locale: locale)
        case .auth: tr("Authentication", locale: locale)
        }
    }

    public static func statusBadgeLabel(kind: String?, state: String?, locale: Locale = .current) -> String {
        let token = (kind?.isEmpty == false ? kind : state)?.lowercased() ?? "blocked"
        switch token {
        case "permission": return tr("Permission", locale: locale)
        case "question": return tr("Question", locale: locale)
        case "auth": return tr("Authentication", locale: locale)
        case "input": return tr("Input", locale: locale)
        case "blocked": return tr("Blocked", locale: locale)
        case "working": return tr("Working", locale: locale)
        case "idle": return tr("Idle", locale: locale)
        case "error": return tr("Error", locale: locale)
        case "command": return tr("Command", locale: locale)
        default:
            return (kind?.isEmpty == false ? kind : state)?.capitalized ?? tr("Blocked", locale: locale)
        }
    }

    public static func machineStateLabel(_ state: String, locale: Locale = .current) -> String {
        switch state.lowercased() {
        case "connected": return tr("Connected", locale: locale)
        case "online": return tr("Online", locale: locale)
        case "ready": return tr("Ready", locale: locale)
        case "connecting": return tr("Connecting", locale: locale)
        case "needs_login": return tr("Needs login", locale: locale)
        case "auth_required": return tr("Auth required", locale: locale)
        case "disconnected": return tr("Disconnected", locale: locale)
        case "offline": return tr("Offline", locale: locale)
        case "error": return tr("Error", locale: locale)
        default: return state
        }
    }

    public static func slashCategoryLabel(
        _ category: HerdrSlashMenuItem.Category,
        locale: Locale = .current
    ) -> String {
        switch category {
        case .session: tr("session", locale: locale)
        case .skill: tr("skill", locale: locale)
        case .prompt: tr("prompt", locale: locale)
        case .terminal: tr("terminal", locale: locale)
        case .builtin: tr("builtin", locale: locale)
        }
    }

    public static func slashCommandDescription(_ item: HerdrSlashMenuItem, locale: Locale = .current) -> String {
        switch item.name.lowercased() {
        case "btw":
            return tr("Ask a read-only side question without interrupting chat", locale: locale)
        case "side":
            return tr("Alias for /btw side question", locale: locale)
        default:
            return item.description
        }
    }

    public static func slashArgumentHint(_ hint: String?, locale: Locale = .current) -> String? {
        guard let hint, !hint.isEmpty else { return nil }
        if hint == "<question>" {
            return tr("<question>", locale: locale)
        }
        return hint
    }

    public static func effortLabel(_ effort: String, locale: Locale = .current) -> String {
        switch effort.lowercased() {
        case "none": return tr("None", locale: locale)
        case "minimal": return tr("Minimal", locale: locale)
        case "low": return tr("Low", locale: locale)
        case "medium": return tr("Medium", locale: locale)
        case "high": return tr("High", locale: locale)
        case "xhigh": return tr("XHigh", locale: locale)
        case "max": return tr("Max", locale: locale)
        default: return effort.capitalized
        }
    }

    public static func modeLabel(id: String, fallback: String, locale: Locale = .current) -> String {
        switch id.lowercased() {
        case "default": return tr("Default", locale: locale)
        case "plan": return tr("Plan Mode", locale: locale)
        case "bypass": return tr("Bypass Permissions", locale: locale)
        case "acceptedits", "accept_edits", "accept-edits": return tr("Accept Edits", locale: locale)
        default: return fallback
        }
    }

    public static func artifactKindLabel(
        _ kind: ArtifactCardKind,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch kind {
        case .html: return tr("Interactive Preview", locale: locale, bundle: bundle)
        case .svg: return tr("Vector Graphic", locale: locale, bundle: bundle)
        case .jsx, .tsx: return tr("Interactive Component", locale: locale, bundle: bundle)
        case .mermaid: return tr("Diagram", locale: locale, bundle: bundle)
        case .markdown, .document: return tr("Document", locale: locale, bundle: bundle)
        case .image: return tr("Image", locale: locale, bundle: bundle)
        case .pdf: return tr("PDF Document", locale: locale, bundle: bundle)
        case .spreadsheet: return tr("Spreadsheet", locale: locale, bundle: bundle)
        case .presentation: return tr("Presentation", locale: locale, bundle: bundle)
        case .archive: return tr("Archive", locale: locale, bundle: bundle)
        case .openArtifacts: return tr("Interactive Artifact", locale: locale, bundle: bundle)
        case .mcpApp: return tr("Interactive App", locale: locale, bundle: bundle)
        case .code: return tr("Code Snippet", locale: locale, bundle: bundle)
        }
    }

    public static func artifactMetricsSummary(
        lineCount: Int,
        byteLength: Int,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        var parts: [String] = []
        if lineCount > 0 {
            parts.append(tr("\(lineCount) lines", locale: locale, bundle: bundle))
        }
        if byteLength > 0 {
            parts.append(formatByteSize(byteLength, locale: locale))
        }
        return parts.joined(separator: " · ")
    }

    public static func rewindModeTitle(
        _ mode: HerdrRewindMode,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch mode {
        case .both: return tr("Conversation & Code", locale: locale, bundle: bundle)
        case .conversation: return tr("Conversation Only", locale: locale, bundle: bundle)
        case .code: return tr("Code Only", locale: locale, bundle: bundle)
        }
    }

    public static func rewindModeSubtitle(
        _ mode: HerdrRewindMode,
        available: Bool,
        agent: String? = nil,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        if !available {
            if mode == .conversation {
                if HerdrRewindGating.normalizedEngine(agent) == "agy" {
                    return tr(
                        "Requires a Git repository to keep workspace files while rewinding Antigravity.",
                        locale: locale,
                        bundle: bundle
                    )
                }
                return tr("Conversation rewind is unavailable for this checkpoint.", locale: locale, bundle: bundle)
            }
            return tr("No code checkpoint recorded for this turn.", locale: locale, bundle: bundle)
        }
        switch mode {
        case .both:
            return tr("Restore both chat history and workspace files to this prompt.", locale: locale, bundle: bundle)
        case .conversation:
            return tr("Rewind chat history while keeping current workspace files.", locale: locale, bundle: bundle)
        case .code:
            return tr("Restore workspace files while keeping the current conversation.", locale: locale, bundle: bundle)
        }
    }

    public static func scheduleOffsetLabel(
        minutes: Int,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        if minutes < 60 {
            return tr("+\(minutes)m", locale: locale, bundle: bundle)
        }
        let hours = minutes / 60
        return tr("+\(hours)h", locale: locale, bundle: bundle)
    }

    public static func projectProposalStatusLabel(
        _ status: CanonicalProjectProposalStatus,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch status {
        case .pending: return tr("Pending", locale: locale, bundle: bundle)
        case .started: return tr("Started", locale: locale, bundle: bundle)
        case .dismissed: return tr("Dismissed", locale: locale, bundle: bundle)
        case .partial: return tr("Partial", locale: locale, bundle: bundle)
        }
    }

    public static func projectProposalItemStatusLabel(
        _ status: CanonicalProjectThreadProposalItemStatus,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch status {
        case .pending: return tr("Pending", locale: locale, bundle: bundle)
        case .started: return tr("Started", locale: locale, bundle: bundle)
        case .dismissed: return tr("Dismissed", locale: locale, bundle: bundle)
        }
    }

    public static func projectP2PModeLabel(
        _ mode: CanonicalProjectP2PMode,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch mode {
        case .ask: return tr("Ask", locale: locale, bundle: bundle)
        case .notify: return tr("Notify", locale: locale, bundle: bundle)
        }
    }

    public static func projectP2PStatusLabel(
        _ status: CanonicalProjectP2PApprovalStatus,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch status {
        case .pending: return tr("Pending", locale: locale, bundle: bundle)
        case .allowedOnce: return tr("Allowed once", locale: locale, bundle: bundle)
        case .alwaysAllowed: return tr("Always allowed", locale: locale, bundle: bundle)
        case .denied: return tr("Denied", locale: locale, bundle: bundle)
        case .expired: return tr("Expired", locale: locale, bundle: bundle)
        }
    }

    public static func projectWireP2PStatusLabel(
        _ status: ProjectP2PApprovalStatus,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch status {
        case .pending: return tr("Pending", locale: locale, bundle: bundle)
        case .allowedOnce: return tr("Allowed once", locale: locale, bundle: bundle)
        case .alwaysAllowed: return tr("Always allowed", locale: locale, bundle: bundle)
        case .denied: return tr("Denied", locale: locale, bundle: bundle)
        case .revoked: return tr("Revoked", locale: locale, bundle: bundle)
        case .expired: return tr("Expired", locale: locale, bundle: bundle)
        }
    }

    public static func projectThreadStatusGroupLabel(
        _ status: ProjectThreadStatus,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch status {
        case .waitingHuman: return tr("Waiting on you", locale: locale, bundle: bundle)
        case .working: return tr("Working", locale: locale, bundle: bundle)
        case .readyForReview: return tr("Ready for review", locale: locale, bundle: bundle)
        case .done: return tr("Done", locale: locale, bundle: bundle)
        }
    }

    public static func projectLibraryTypeFilterLabel(
        _ filter: ProjectLibraryFileTypeFilter,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch filter {
        case .all: return tr("All types", locale: locale, bundle: bundle)
        case .folders: return tr("Folders", locale: locale, bundle: bundle)
        case .markdown: return "Markdown"
        case .json: return "JSON"
        case .code: return tr("Code", locale: locale, bundle: bundle)
        case .image: return tr("Images", locale: locale, bundle: bundle)
        case .other: return tr("Other", locale: locale, bundle: bundle)
        }
    }

    public static func projectLibrarySortLabel(
        _ field: ProjectLibrarySortField,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch field {
        case .name: return tr("Name", locale: locale, bundle: bundle)
        case .modifiedAt: return tr("Date modified", locale: locale, bundle: bundle)
        case .size: return tr("Size", locale: locale, bundle: bundle)
        }
    }

    public static func projectRoutineStatusLabel(
        _ status: ProjectRoutineRunStatus,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch status {
        case .ok: return tr("Completed", locale: locale, bundle: bundle)
        case .noOutput: return tr("(no output)", locale: locale, bundle: bundle)
        case .error: return tr("Error", locale: locale, bundle: bundle)
        }
    }

    // MARK: - Snooze & Ongoing Work Formatters

    public static func formatSnoozeCountdown(
        resumeAtMs: Int64,
        now: Date = Date(),
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        let remMs = resumeAtMs - nowMs
        if remMs <= 0 {
            return tr("soon", locale: locale, bundle: bundle)
        }
        let totalSeconds = Int((remMs + 999) / 1000)
        let days = totalSeconds / 86_400
        let hours = (totalSeconds % 86_400) / 3_600
        let minutes = (totalSeconds % 3_600) / 60
        let seconds = totalSeconds % 60
        if days > 0 {
            return tr("\(days)d \(hours)h", locale: locale, bundle: bundle)
        }
        if hours > 0 && minutes > 0 {
            return tr("\(hours)h \(minutes)m", locale: locale, bundle: bundle)
        }
        if hours > 0 {
            return tr("\(hours)h", locale: locale, bundle: bundle)
        }
        if minutes > 0 {
            return tr("\(minutes)m", locale: locale, bundle: bundle)
        }
        return tr("\(seconds)s", locale: locale, bundle: bundle)
    }

    public static func formatSnoozeResumesIn(
        resumeAtMs: Int64,
        lastError: String? = nil,
        now: Date = Date(),
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        if let err = lastError?.trimmingCharacters(in: .whitespacesAndNewlines), !err.isEmpty {
            return tr("Auto-resume failed", locale: locale, bundle: bundle)
        }
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        if resumeAtMs - nowMs <= 0 {
            return tr("resuming soon", locale: locale, bundle: bundle)
        }
        let countdown = formatSnoozeCountdown(resumeAtMs: resumeAtMs, now: now, locale: locale, bundle: bundle)
        return tr("resumes in \(countdown)", locale: locale, bundle: bundle)
    }

    public static func formatSnoozeBannerTitle(
        resumeAtMs: Int64,
        lastError: String? = nil,
        now: Date = Date(),
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        if let err = lastError?.trimmingCharacters(in: .whitespacesAndNewlines), !err.isEmpty {
            return tr("Snoozed · auto-resume failed", locale: locale, bundle: bundle)
        }
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        if resumeAtMs - nowMs <= 0 {
            return tr("Snoozed · resuming soon", locale: locale, bundle: bundle)
        }
        let countdown = formatSnoozeCountdown(resumeAtMs: resumeAtMs, now: now, locale: locale, bundle: bundle)
        return tr("Snoozed · resumes in \(countdown)", locale: locale, bundle: bundle)
    }

    public static func formatOngoingElapsed(
        sinceMs: Int64,
        now: Date = Date(),
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        let mins = Int(max(0, nowMs - sinceMs) / 60_000)
        if mins < 1 {
            return tr("<1m", locale: locale, bundle: bundle)
        }
        if mins < 60 {
            return tr("\(mins)m", locale: locale, bundle: bundle)
        }
        let hours = mins / 60
        if hours < 24 {
            let remMins = mins % 60
            return tr("\(hours)h \(remMins)m", locale: locale, bundle: bundle)
        }
        let days = hours / 24
        let remHours = hours % 24
        return tr("\(days)d \(remHours)h", locale: locale, bundle: bundle)
    }

    public static func formatOngoingInterval(
        everySeconds: Int,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        if everySeconds >= 60 && everySeconds % 60 == 0 {
            let mins = everySeconds / 60
            return tr("every \(mins)m", locale: locale, bundle: bundle)
        }
        let secs = max(1, everySeconds)
        return tr("every \(secs)s", locale: locale, bundle: bundle)
    }

    public static func formatOngoingClock(
        epochMs: Int64,
        locale: Locale = .current
    ) -> String {
        let date = Date(timeIntervalSince1970: Double(epochMs) / 1000.0)
        let formatter = DateFormatter()
        formatter.locale = locale
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: date)
    }

    public static func ongoingGoalStatusLabel(
        _ status: HerdrOngoingGoalStatus,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch status {
        case .active: return tr("Active", locale: locale, bundle: bundle)
        case .met: return tr("Met", locale: locale, bundle: bundle)
        case .failed: return tr("Failed", locale: locale, bundle: bundle)
        case .paused: return tr("Paused", locale: locale, bundle: bundle)
        case .blocked: return tr("Blocked", locale: locale, bundle: bundle)
        case .usageLimited: return tr("Rate limited", locale: locale, bundle: bundle)
        case .budgetLimited: return tr("Budget cap", locale: locale, bundle: bundle)
        case .complete: return tr("Complete", locale: locale, bundle: bundle)
        }
    }

    // MARK: - Disconnected Bare-Shell Recovery & Past/Archived Formatters

    public static func engineDisplayName(
        _ raw: String,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch HerdrEngine.normalize(raw) ?? raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "claude": return "Claude Code"
        case "codex": return "Codex"
        case "pi": return "pi"
        case "agy": return "Antigravity"
        case "vela": return "Vela"
        case "shell", "zsh", "bash", "sh", "fish":
            return tr("Terminal", locale: locale, bundle: bundle)
        default:
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? tr("Other", locale: locale, bundle: bundle) : trimmed
        }
    }

    public static func archivedChatRemovalLabel(
        _ action: HerdrArchivedChatRemovalAction,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch action {
        case .hide: return tr("Hide", locale: locale, bundle: bundle)
        case .forget: return tr("Forget", locale: locale, bundle: bundle)
        }
    }

    public static func archivedChatRemovalAccessibilityLabel(
        _ action: HerdrArchivedChatRemovalAction,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch action {
        case .hide: return tr("Hide past session", locale: locale, bundle: bundle)
        case .forget: return tr("Forget archived chat", locale: locale, bundle: bundle)
        }
    }

    public static func disconnectedAgentDisplayName(_ raw: String) -> String {
        switch HerdrEngine.normalize(raw) ?? raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "claude": return "Claude Code"
        case "codex": return "Codex"
        case "pi": return "pi"
        case "agy": return "Antigravity"
        case "vela": return "Vela"
        default:
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? "Agent" : trimmed
        }
    }

    public static func formatDisconnectedTitle(
        agent: String,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        let agentName = disconnectedAgentDisplayName(agent)
        return tr("\(agentName) exited to shell", locale: locale, bundle: bundle)
    }

    public static func disconnectedReconnectError(
        reason: String,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch reason {
        case "no_session":
            return tr("No resumable session ID was found. Open Terminal to continue manually.", locale: locale, bundle: bundle)
        case "reconnect_timeout":
            return tr("Reconnect timed out waiting for the agent to start. Check Terminal for details.", locale: locale, bundle: bundle)
        default:
            return tr("Could not reconnect this session. Open Terminal to inspect the shell.", locale: locale, bundle: bundle)
        }
    }

    // MARK: - Unified Follow-Up & Native TUI Queue Formatters

    public static func queueHeaderTitle(
        _ queue: HerdrTerminalQueueState,
        isBlocked: Bool = false,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        let count = queue.items.count
        guard queue.paused else {
            return tr("Queued · \(count)", locale: locale, bundle: bundle)
        }
        switch queue.pausedReason {
        case .blocked where isBlocked:
            return tr("Paused (approval needed) · \(count) queued", locale: locale, bundle: bundle)
        case .error:
            return tr("Paused (send failed) · \(count) queued", locale: locale, bundle: bundle)
        case .interrupted:
            return tr("Paused (stopped) · \(count) queued", locale: locale, bundle: bundle)
        default:
            return tr("Paused · \(count) queued", locale: locale, bundle: bundle)
        }
    }

    public static func queueAttachmentBadgeLabel(
        _ attachments: [HerdrQueueAttachmentMeta],
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> (label: String, allImages: Bool) {
        let count = attachments.count
        let allImages = count > 0 && attachments.allSatisfy(\.isImage)
        if allImages {
            return (tr("\(count) images", locale: locale, bundle: bundle), true)
        }
        return (tr("\(count) files", locale: locale, bundle: bundle), false)
    }
}
