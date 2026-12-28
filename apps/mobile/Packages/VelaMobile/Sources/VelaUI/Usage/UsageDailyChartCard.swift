#if os(iOS)
import Charts
import SwiftUI
import VelaProtocol

struct UsageDailyChartCard: View {
    let columns: [UsageChartColumn]
    @Binding var metric: UsageChartMetric
    let selectedDate: String?
    let isLoadingDayDrill: Bool
    let onSelectDate: (String?) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.accessibilityReduceMotion) private var reduced

    @State private var rawSelection: String?
    @State private var gestureStartedWithDate: String?
    @State private var gestureTouchedDates: Set<String> = []

    private var segments: [UsageChartSegment] {
        UsageFormatters.chartSegments(from: columns, metric: metric)
    }

    private var activeEngines: [UsageEngine] {
        UsageFormatters.activeChartEngines(in: columns)
    }

    private var selectedColumn: UsageChartColumn? {
        guard let selectedDate else { return nil }
        return columns.first(where: { $0.date == selectedDate })
    }

    private var visibleAxisDates: [String] {
        guard !columns.isEmpty else { return [] }
        let count = columns.count
        let strideStep: Int
        if count <= 7 {
            strideStep = 1
        } else if count <= 14 {
            strideStep = 2
        } else {
            strideStep = max(1, count / 5)
        }
        var picked: [String] = []
        for (idx, col) in columns.enumerated() where idx % strideStep == 0 || idx == count - 1 {
            picked.append(col.date)
        }
        return picked
    }

    private var labelByDate: [String: String] {
        Dictionary(uniqueKeysWithValues: columns.map { ($0.date, $0.shortLabel) })
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let motion = UsageVisualStyle.snappyAnimation(reduced: reduced)

        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(VelaL10n.r("Daily Usage", locale: locale))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(colors.ink)
                    Text(
                        columns.first?.isMonthBucket == true
                            ? VelaL10n.r("Tap a bar to inspect that month", locale: locale)
                            : VelaL10n.r("Tap a bar to inspect that day", locale: locale)
                    )
                    .font(.caption2)
                    .foregroundStyle(colors.inkTertiary)
                }
                Spacer(minLength: 8)
                Picker(VelaL10n.r("Metric", locale: locale), selection: $metric) {
                    ForEach(UsageChartMetric.allCases) { option in
                        Text(verbatim: VelaL10n.usageMetricLabel(option, locale: locale))
                            .tag(option)
                    }
                }
                .pickerStyle(.segmented)
                .frame(maxWidth: 168)
                .accessibilityIdentifier("usageMetricPicker")
            }

            engineLegend(colors: colors)

            if columns.isEmpty {
                Text(VelaL10n.r("No Usage Recorded", locale: locale))
                    .font(.footnote)
                    .foregroundStyle(colors.inkSecondary)
                    .frame(maxWidth: .infinity, minHeight: 150, alignment: .center)
            } else {
                stackedBarChart(colors: colors)
                    .frame(height: 184)
                    .animation(motion, value: metric)
                    .animation(motion, value: columns)
                    .animation(motion, value: selectedDate)
            }

            if let selected = selectedColumn {
                selectedDayInspector(column: selected, colors: colors)
                    .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .usageMonoCard(colors: colors)
        .animation(motion, value: selectedDate)
    }

    private func engineLegend(colors: VelaMonoColors) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 12) {
                ForEach(activeEngines) { engine in
                    HStack(spacing: 5) {
                        Circle()
                            .fill(UsageVisualStyle.engineColor(engine, colorScheme: colorScheme))
                            .frame(width: 7, height: 7)
                        Text(verbatim: VelaL10n.usageEngineName(engine, locale: locale))
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(colors.inkSecondary)
                    }
                }
            }
        }
    }

    private func stackedBarChart(colors: VelaMonoColors) -> some View {
        let domainKeys = UsageFormatters.chartStackOrder.map(\.rawValue)
        let domainColors = UsageFormatters.chartStackOrder.map {
            UsageVisualStyle.engineColor($0, colorScheme: colorScheme)
        }
        let barRatio: CGFloat = columns.count <= 7 ? 0.54 : (columns.count <= 14 ? 0.64 : 0.72)

        return Chart {
            ForEach(segments) { segment in
                BarMark(
                    x: .value("Date", segment.date),
                    y: .value("Value", segment.value),
                    width: .ratio(barRatio)
                )
                .foregroundStyle(by: .value("Engine", segment.engine.rawValue))
                .cornerRadius(2.5)
                .opacity(barOpacity(for: segment.date))
            }

            if let selectedDate {
                RuleMark(x: .value("Selected", selectedDate))
                    .foregroundStyle(colors.hairlineStrong)
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
                    .zIndex(-1)
            }
        }
        .chartForegroundStyleScale(domain: domainKeys, range: domainColors)
        .chartLegend(.hidden)
        .chartXScale(domain: columns.map(\.date))
        .chartXAxis {
            AxisMarks(values: visibleAxisDates) { value in
                AxisValueLabel {
                    if let raw = value.as(String.self) {
                        let isSelected = raw == selectedDate
                        Text(verbatim: labelByDate[raw] ?? raw)
                            .font(.caption2.monospacedDigit().weight(isSelected ? .semibold : .regular))
                            .foregroundStyle(isSelected ? colors.ink : colors.inkTertiary)
                    }
                }
            }
        }
        .chartYAxis {
            AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { value in
                AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5))
                    .foregroundStyle(colors.hairline)
                AxisValueLabel {
                    if let numeric = value.as(Double.self) {
                        Text(verbatim: UsageFormatters.formatAxisValue(numeric, metric: metric))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(colors.inkTertiary)
                    }
                }
            }
        }
        .chartXSelection(value: $rawSelection)
        .onChange(of: rawSelection) { oldValue, newValue in
            handleSelectionChange(previous: oldValue, current: newValue)
        }
        .accessibilityIdentifier("usageDailyChart")
    }

    private func barOpacity(for date: String) -> Double {
        guard let selectedDate else { return 1.0 }
        return date == selectedDate ? 1.0 : 0.30
    }

    private func handleSelectionChange(previous: String?, current: String?) {
        if let current {
            if previous == nil {
                gestureStartedWithDate = selectedDate
                gestureTouchedDates = [current]
            } else {
                gestureTouchedDates.insert(current)
            }
            if selectedDate != current {
                onSelectDate(current)
            }
        } else if previous != nil {
            // Single tap on the already-selected column toggles selection off;
            // dragging or tapping a different column leaves it latched for inspection.
            if gestureTouchedDates.count == 1,
                let tapped = gestureTouchedDates.first,
                tapped == gestureStartedWithDate
            {
                onSelectDate(nil)
            }
            gestureStartedWithDate = nil
            gestureTouchedDates.removeAll()
        }
    }

    private func selectedDayInspector(column: UsageChartColumn, colors: VelaMonoColors) -> some View {
        let costDisplay = UsageFormatters.costDisplay(costUsd: column.costUsd, status: column.costStatus)
        let costText = VelaL10n.usageCostLabel(costDisplay, locale: locale)

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(VelaL10n.r("Inspecting \(column.date)", locale: locale))
                    .font(.caption.weight(.semibold).monospacedDigit())
                    .foregroundStyle(colors.ink)
                if isLoadingDayDrill {
                    ProgressView()
                        .controlSize(.mini)
                }
                Spacer(minLength: 6)
                Button {
                    onSelectDate(nil)
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "xmark")
                            .font(.system(size: 9, weight: .bold))
                        Text(
                            column.isMonthBucket
                                ? VelaL10n.r("Clear", locale: locale)
                                : VelaL10n.r("Clear day", locale: locale)
                        )
                        .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(colors.inkSecondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(colors.surface, in: Capsule())
                    .overlay(Capsule().stroke(colors.hairline, lineWidth: 0.75))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("usageClearDayButton")
            }

            HStack(spacing: 14) {
                inspectorMetric(
                    label: VelaL10n.tr("Tokens", locale: locale),
                    value: UsageFormatters.formatTokens(column.totalTokens),
                    colors: colors
                )
                inspectorMetric(
                    label: VelaL10n.tr("Cache Hit Rate", locale: locale),
                    value: UsageFormatters.formatPercentRate(column.cacheHitRate),
                    colors: colors
                )
                inspectorMetric(
                    label: VelaL10n.tr("Cost", locale: locale),
                    value: costText,
                    colors: colors
                )
                inspectorMetric(
                    label: VelaL10n.tr("Turns", locale: locale),
                    value: UsageFormatters.formatCount(column.turns),
                    colors: colors
                )
            }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
        .accessibilityIdentifier("usageDayInspectorBanner")
    }

    private func inspectorMetric(label: String, value: String, colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(verbatim: label)
                .font(.caption2)
                .foregroundStyle(colors.inkTertiary)
                .lineLimit(1)
            Text(verbatim: value)
                .font(.caption.weight(.semibold).monospacedDigit())
                .foregroundStyle(colors.ink)
                .lineLimit(1)
        }
    }
}
#endif
