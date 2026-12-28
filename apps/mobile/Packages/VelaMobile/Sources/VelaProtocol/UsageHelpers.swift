import Foundation

// MARK: - Cross-Platform Usage View State & Formatting Helpers

public enum UsageChartMetric: String, CaseIterable, Sendable, Identifiable {
    case tokens
    case cost
    case turns

    public var id: String { rawValue }
}

public enum UsageScopeTab: String, CaseIterable, Sendable, Identifiable {
    case projects
    case machines

    public var id: String { rawValue }
}

public enum UsageCacheHealth: Sendable, Equatable {
    case healthy
    case mid
    case low
    case empty
}

public enum UsageQuotaHealth: Sendable, Equatable {
    case critical
    case warning
    case healthy
}

public enum UsageCostDisplay: Sendable, Equatable {
    case priced(String)
    case included
    case unknown
}

public struct UsageFilterState: Sendable, Equatable {
    public var period: UsagePeriod
    public var selectedDate: String?
    public var selectedEngine: UsageEngine?
    public var selectedHost: String?
    public var selectedModel: String?
    public var metric: UsageChartMetric
    public var scopeTab: UsageScopeTab

    public init(
        period: UsagePeriod = .week,
        selectedDate: String? = nil,
        selectedEngine: UsageEngine? = nil,
        selectedHost: String? = nil,
        selectedModel: String? = nil,
        metric: UsageChartMetric = .tokens,
        scopeTab: UsageScopeTab = .projects
    ) {
        self.period = period
        self.selectedDate = selectedDate
        self.selectedEngine = selectedEngine
        self.selectedHost = selectedHost
        self.selectedModel = selectedModel
        self.metric = metric
        self.scopeTab = scopeTab
    }

    public var hasActiveFilters: Bool {
        selectedEngine != nil || selectedHost != nil || selectedModel != nil
    }

    public mutating func selectPeriod(_ next: UsagePeriod) {
        guard period != next else { return }
        period = next
        selectedDate = nil
    }

    public mutating func toggleDay(_ isoDay: String) {
        if selectedDate == isoDay {
            selectedDate = nil
        } else {
            selectedDate = isoDay
        }
    }

    public mutating func clearSelectedDay() {
        selectedDate = nil
    }

    public mutating func selectEngine(_ engine: UsageEngine?) {
        guard selectedEngine != engine else { return }
        selectedEngine = engine
        selectedModel = nil
        selectedDate = nil
    }

    public mutating func selectHost(_ host: String?) {
        guard selectedHost != host else { return }
        selectedHost = host
        selectedDate = nil
    }

    public mutating func selectModel(_ model: String?) {
        guard selectedModel != model else { return }
        selectedModel = model
        selectedDate = nil
    }

    public mutating func resetFilters() {
        selectedEngine = nil
        selectedHost = nil
        selectedModel = nil
        selectedDate = nil
    }
}

public enum UsageFormatters {
    /// Canonical bottom-to-top engine stacking order matching Desktop stacked bar charts.
    public static let chartStackOrder: [UsageEngine] = [
        .claude, .codex, .agy, .vela, .pi, .aux,
    ]

    public static func formatTokens(_ count: Int) -> String {
        let clamped = max(0, count)
        let d = Double(clamped)
        if clamped >= 1_000_000_000 {
            return String(format: "%.2fB", d / 1_000_000_000.0)
        }
        if clamped >= 100_000_000 {
            return String(format: "%.1fM", d / 1_000_000.0)
        }
        if clamped >= 1_000_000 {
            return String(format: "%.2fM", d / 1_000_000.0)
        }
        if clamped >= 100_000 {
            return String(format: "%.0fK", d / 1_000.0)
        }
        if clamped >= 1_000 {
            return String(format: "%.1fK", d / 1_000.0)
        }
        return "\(clamped)"
    }

    public static func formatCount(_ count: Int) -> String {
        formatGroupedInteger(max(0, count))
    }

    public static func formatCostUsd(_ cost: Double) -> String {
        guard cost.isFinite, cost > 0 else { return "$0.00" }
        if cost < 0.01 {
            return String(format: "$%.4f", cost)
        }
        if cost < 1.0 {
            return String(format: "$%.3f", cost)
        }
        if cost >= 1_000.0 {
            let roundedCents = Int64((cost * 100.0).rounded())
            let whole = roundedCents / 100
            let cents = roundedCents % 100
            return "$\(formatGroupedInteger(Int(whole))).\(String(format: "%02lld", cents))"
        }
        return String(format: "$%.2f", cost)
    }

    public static func costDisplay(costUsd: Double, status: UsageCostStatus) -> UsageCostDisplay {
        switch status {
        case .priced:
            return .priced(formatCostUsd(costUsd))
        case .included:
            return .included
        case .unknown:
            return .unknown
        }
    }

    public static func formatPercentRate(_ rate: Double) -> String {
        guard rate.isFinite else { return "0.0%" }
        let clamped = min(1.0, max(0.0, rate))
        return String(format: "%.1f%%", clamped * 100.0)
    }

    public static func formatSignedPercentDelta(_ delta: Double) -> String {
        guard delta.isFinite else { return "0%" }
        let rounded = Int((delta * 100.0).rounded())
        return rounded >= 0 ? "+\(rounded)%" : "\(rounded)%"
    }

    public static func formatAxisValue(_ value: Double, metric: UsageChartMetric) -> String {
        switch metric {
        case .tokens:
            return formatTokens(Int(max(0, value).rounded()))
        case .cost:
            if value >= 100 {
                return "$\(Int(value.rounded()))"
            }
            if value >= 1 {
                return String(format: "$%.0f", value)
            }
            return formatCostUsd(value)
        case .turns:
            return formatCount(Int(max(0, value).rounded()))
        }
    }

    public static func cacheHealth(rate: Double, totalTokens: Int) -> UsageCacheHealth {
        guard totalTokens > 0, rate.isFinite else { return .empty }
        if rate >= 0.84 { return .healthy }
        if rate < 0.70 { return .low }
        return .mid
    }

    public static func quotaHealth(remainingPercent: Int) -> UsageQuotaHealth {
        if remainingPercent <= 15 { return .critical }
        if remainingPercent <= 35 { return .warning }
        return .healthy
    }

    /// Computes relative token change vs the immediately preceding window of equal length
    /// using the 52-week `activityData` series (which carries the same engine/host/model filters).
    public static func periodTokenDelta(
        period: UsagePeriod,
        activityData: [UsageActivityDay],
        selectedDate: String?
    ) -> Double? {
        guard selectedDate == nil else { return nil }
        let windowDays: Int
        switch period {
        case .day: windowDays = 1
        case .week: windowDays = 7
        case .month: windowDays = 30
        case .year, .all: return nil
        }

        let count = activityData.count
        guard count >= windowDays * 2 else { return nil }
        let currentSlice = activityData[(count - windowDays)..<count]
        let previousSlice = activityData[(count - windowDays * 2)..<(count - windowDays)]
        let currentTotal = currentSlice.reduce(0) { $0 + max(0, $1.totalTokens) }
        let previousTotal = previousSlice.reduce(0) { $0 + max(0, $1.totalTokens) }
        guard previousTotal > 0 else { return nil }
        return Double(currentTotal - previousTotal) / Double(previousTotal)
    }

    public static func inPlanModelCount(in stats: UsageStatsResponse) -> Int {
        stats.byModel.reduce(into: 0) { count, row in
            if row.costStatus == .included { count += 1 }
        }
    }

    public static func parseISO8601Date(_ isoString: String?) -> Date? {
        guard let raw = isoString?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let parsed = fractional.date(from: raw) {
            return parsed
        }
        let standard = ISO8601DateFormatter()
        standard.formatOptions = [.withInternetDateTime]
        return standard.date(from: raw)
    }

    private static func formatGroupedInteger(_ value: Int) -> String {
        let digits = String(value)
        guard digits.count > 3 else { return digits }
        var output = ""
        output.reserveCapacity(digits.count + (digits.count - 1) / 3)
        let total = digits.count
        for (idx, ch) in digits.enumerated() {
            if idx > 0 && (total - idx) % 3 == 0 {
                output.append(",")
            }
            output.append(ch)
        }
        return output
    }
}
