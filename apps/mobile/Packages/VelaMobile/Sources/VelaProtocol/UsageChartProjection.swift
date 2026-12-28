import Foundation

// MARK: - Cross-Platform Usage Chart Series Projection & Monthly Rollup

public struct UsageChartColumn: Sendable, Equatable, Identifiable {
    public var id: String { date }
    public var date: String
    public var shortLabel: String
    public var totalTokens: Int
    public var costUsd: Double
    public var turns: Int
    public var cacheHitRate: Double
    public var costStatus: UsageCostStatus
    public var isMonthBucket: Bool
    public var byEngine: [UsageEngine: UsageDailyEngineSlice]

    public init(
        date: String,
        shortLabel: String,
        totalTokens: Int,
        costUsd: Double,
        turns: Int,
        cacheHitRate: Double,
        costStatus: UsageCostStatus,
        isMonthBucket: Bool,
        byEngine: [UsageEngine: UsageDailyEngineSlice]
    ) {
        self.date = date
        self.shortLabel = shortLabel
        self.totalTokens = totalTokens
        self.costUsd = costUsd
        self.turns = turns
        self.cacheHitRate = cacheHitRate
        self.costStatus = costStatus
        self.isMonthBucket = isMonthBucket
        self.byEngine = byEngine
    }

    public func metricValue(for metric: UsageChartMetric) -> Double {
        switch metric {
        case .tokens: Double(totalTokens)
        case .cost: costUsd
        case .turns: Double(turns)
        }
    }
}

public struct UsageChartSegment: Sendable, Equatable, Identifiable {
    public var id: String { "\(date)::\(engine.rawValue)" }
    public var date: String
    public var shortLabel: String
    public var engine: UsageEngine
    public var value: Double
    public var tokens: Int
    public var costUsd: Double
    public var turns: Int

    public init(
        date: String,
        shortLabel: String,
        engine: UsageEngine,
        value: Double,
        tokens: Int,
        costUsd: Double,
        turns: Int
    ) {
        self.date = date
        self.shortLabel = shortLabel
        self.engine = engine
        self.value = value
        self.tokens = tokens
        self.costUsd = costUsd
        self.turns = turns
    }
}

public extension UsageFormatters {
    static func shortDateLabel(_ dateString: String, isMonthBucket: Bool) -> String {
        let parts = dateString.split(separator: "-")
        if isMonthBucket, parts.count >= 2, let month = Int(parts[1]), (1...12).contains(month) {
            let names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
            return names[month - 1]
        }
        if parts.count == 3, let month = Int(parts[1]), let day = Int(parts[2]) {
            return "\(month)/\(day)"
        }
        return dateString
    }

    /// Projects `byDate` buckets into chart columns. For `.year` / `.all` with more than 45 days,
    /// aggregates by calendar month (`YYYY-MM`) so Swift Charts bars stay crisp and tappable on iPhone.
    static func chartColumns(
        from buckets: [UsageDailyBucket],
        period: UsagePeriod
    ) -> [UsageChartColumn] {
        guard !buckets.isEmpty else { return [] }

        let shouldRollupMonths = (period == .year || period == .all) && buckets.count > 45
        if !shouldRollupMonths {
            return buckets.map { bucket in
                var mappedEngines: [UsageEngine: UsageDailyEngineSlice] = [:]
                for (rawKey, slice) in bucket.byEngine {
                    if let eng = UsageEngine(rawValue: rawKey) {
                        mappedEngines[eng] = slice
                    }
                }
                return UsageChartColumn(
                    date: bucket.date,
                    shortLabel: shortDateLabel(bucket.date, isMonthBucket: false),
                    totalTokens: bucket.totalTokens,
                    costUsd: bucket.costUsd,
                    turns: bucket.turns,
                    cacheHitRate: bucket.cacheHitRate,
                    costStatus: bucket.costStatus,
                    isMonthBucket: false,
                    byEngine: mappedEngines
                )
            }
        }

        struct MonthAccumulator {
            var inputTokens = 0
            var cacheReadTokens = 0
            var cacheWriteTokens = 0
            var totalTokens = 0
            var costUsd = 0.0
            var turns = 0
            var pricedTurns = 0
            var includedTurns = 0
            var byEngine: [UsageEngine: UsageDailyEngineSlice] = [:]
        }

        var order: [String] = []
        var grouped: [String: MonthAccumulator] = [:]

        for bucket in buckets {
            let monthKey = String(bucket.date.prefix(7))
            if grouped[monthKey] == nil {
                order.append(monthKey)
                grouped[monthKey] = MonthAccumulator()
            }
            var acc = grouped[monthKey]!
            acc.inputTokens += bucket.inputTokens
            acc.cacheReadTokens += bucket.cacheReadTokens
            acc.cacheWriteTokens += bucket.cacheWriteTokens
            acc.totalTokens += bucket.totalTokens
            acc.costUsd += bucket.costUsd
            acc.turns += bucket.turns
            acc.pricedTurns += bucket.pricedTurns
            acc.includedTurns += bucket.includedTurns
            for (rawKey, slice) in bucket.byEngine {
                guard let eng = UsageEngine(rawValue: rawKey) else { continue }
                if var existing = acc.byEngine[eng] {
                    existing.inputTokens += slice.inputTokens
                    existing.outputTokens += slice.outputTokens
                    existing.cacheReadTokens += slice.cacheReadTokens
                    existing.cacheWriteTokens += slice.cacheWriteTokens
                    existing.tokens += slice.tokens
                    existing.turns += slice.turns
                    existing.costUsd += slice.costUsd
                    acc.byEngine[eng] = existing
                } else {
                    acc.byEngine[eng] = slice
                }
            }
            grouped[monthKey] = acc
        }

        return order.map { monthKey in
            let acc = grouped[monthKey]!
            let cacheDenom = acc.inputTokens + acc.cacheReadTokens + acc.cacheWriteTokens
            let cacheRate = cacheDenom > 0 ? min(1.0, max(0.0, Double(acc.cacheReadTokens) / Double(cacheDenom))) : 0
            let status: UsageCostStatus = acc.pricedTurns > 0
                ? .priced
                : (acc.includedTurns > 0 ? .included : (acc.turns > 0 ? .unknown : .priced))
            return UsageChartColumn(
                date: monthKey,
                shortLabel: shortDateLabel(monthKey, isMonthBucket: true),
                totalTokens: acc.totalTokens,
                costUsd: acc.costUsd,
                turns: acc.turns,
                cacheHitRate: cacheRate,
                costStatus: status,
                isMonthBucket: true,
                byEngine: acc.byEngine
            )
        }
    }

    static func chartSegments(
        from columns: [UsageChartColumn],
        metric: UsageChartMetric
    ) -> [UsageChartSegment] {
        var result: [UsageChartSegment] = []
        result.reserveCapacity(columns.count * 3)
        for col in columns {
            var addedAny = false
            for engine in chartStackOrder {
                guard let slice = col.byEngine[engine] else { continue }
                let value: Double
                switch metric {
                case .tokens: value = Double(slice.tokens)
                case .cost: value = slice.costUsd
                case .turns: value = Double(slice.turns)
                }
                guard value > 0 else { continue }
                addedAny = true
                result.append(
                    UsageChartSegment(
                        date: col.date,
                        shortLabel: col.shortLabel,
                        engine: engine,
                        value: value,
                        tokens: slice.tokens,
                        costUsd: slice.costUsd,
                        turns: slice.turns
                    )
                )
            }
            // Keep zero-activity days present on the X-axis so calendar cadence never collapses.
            if !addedAny {
                result.append(
                    UsageChartSegment(
                        date: col.date,
                        shortLabel: col.shortLabel,
                        engine: .claude,
                        value: 0,
                        tokens: 0,
                        costUsd: 0,
                        turns: 0
                    )
                )
            }
        }
        return result
    }

    static func activeChartEngines(in columns: [UsageChartColumn]) -> [UsageEngine] {
        var present = Set<UsageEngine>()
        for col in columns {
            for (engine, slice) in col.byEngine where slice.tokens > 0 || slice.turns > 0 {
                present.insert(engine)
            }
        }
        let ordered = chartStackOrder.filter { present.contains($0) }
        return ordered.isEmpty ? UsageEngine.trackedEngines : ordered
    }
}
