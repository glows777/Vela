import Foundation
import VelaProtocol

public extension VelaL10n {
    static func usagePeriodLabel(
        _ period: UsagePeriod,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch period {
        case .day: tr("Today", locale: locale, bundle: bundle)
        case .week: tr("7D", locale: locale, bundle: bundle)
        case .month: tr("30D", locale: locale, bundle: bundle)
        case .year: tr("Year", locale: locale, bundle: bundle)
        case .all: tr("All", locale: locale, bundle: bundle)
        }
    }

    static func usageMetricLabel(
        _ metric: UsageChartMetric,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch metric {
        case .tokens: tr("Tokens", locale: locale, bundle: bundle)
        case .cost: tr("Cost", locale: locale, bundle: bundle)
        case .turns: tr("Turns", locale: locale, bundle: bundle)
        }
    }

    static func usageScopeTabLabel(
        _ tab: UsageScopeTab,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch tab {
        case .projects: tr("Projects", locale: locale, bundle: bundle)
        case .machines: tr("Machines", locale: locale, bundle: bundle)
        }
    }

    static func usageEngineName(
        _ engine: UsageEngine,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch engine {
        case .claude: "Claude Code"
        case .codex: "Codex"
        case .agy: "Antigravity"
        case .pi: "pi"
        case .vela: "Vela"
        case .aux: tr("Auxiliary", locale: locale, bundle: bundle)
        }
    }

    static func usageQuotaSourceLabel(
        _ source: UsageQuotaSource,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch source {
        case .cli: "agy usage"
        case .transcript: tr("rollout", locale: locale, bundle: bundle)
        case .oauth: "OAuth"
        }
    }

    static func usageCostLabel(
        _ display: UsageCostDisplay,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch display {
        case .priced(let formatted): formatted
        case .included: tr("Included", locale: locale, bundle: bundle)
        case .unknown: "—"
        }
    }

    static func usageHostLabel(
        _ host: String,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        if host == "local" {
            return tr("This computer", locale: locale, bundle: bundle)
        }
        return host
    }

    static func usageProjectLabel(
        _ projectSlug: String,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        if projectSlug == "standalone" {
            return tr("Standalone Agents", locale: locale, bundle: bundle)
        }
        return projectSlug
    }

    static func usageRemoteStatusLabel(
        _ status: UsageRemoteSyncStatus,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch status {
        case .ok: tr("Online", locale: locale, bundle: bundle)
        case .syncing: tr("Syncing", locale: locale, bundle: bundle)
        case .timeout: tr("Timed out", locale: locale, bundle: bundle)
        case .offline: tr("Offline", locale: locale, bundle: bundle)
        case .noPython: tr("No Python", locale: locale, bundle: bundle)
        case .error: tr("Error", locale: locale, bundle: bundle)
        }
    }

    /// Formats a quota window reset timestamp as a compact countdown (`in 2h 14m` / `2小时14分后`)
    /// when within 24 hours, or a concise localized month/day + time when further out.
    /// Returns `nil` for timestamps more than 5 minutes in the past (stale rollout snapshots).
    static func usageResetCountdown(
        isoString: String?,
        now: Date = Date(),
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String? {
        guard let target = UsageFormatters.parseISO8601Date(isoString) else { return nil }
        let deltaSeconds = target.timeIntervalSince(now)
        if deltaSeconds < -300 {
            return nil
        }
        if deltaSeconds <= 60 {
            return tr("Soon", locale: locale, bundle: bundle)
        }
        let totalMinutes = Int(deltaSeconds / 60.0)
        if totalMinutes < 60 {
            return tr("in \(totalMinutes)m", locale: locale, bundle: bundle)
        }
        if totalMinutes < 24 * 60 {
            let hours = totalMinutes / 60
            let mins = totalMinutes % 60
            return tr("in \(hours)h \(mins)m", locale: locale, bundle: bundle)
        }
        let style = Date.FormatStyle(locale: locale)
            .month(.abbreviated)
            .day()
            .hour(.defaultDigits(amPM: .abbreviated))
            .minute(.twoDigits)
        return target.formatted(style)
    }
}
