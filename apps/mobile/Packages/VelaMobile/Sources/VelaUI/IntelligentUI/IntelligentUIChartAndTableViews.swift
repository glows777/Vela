#if os(iOS)
import Charts
import SwiftUI
import VelaProtocol

// MARK: - Data Primitives: `Table` (Sortable/Searchable) & `Chart` (Apple Native Swift Charts)

private struct ParsedTableColumn: Identifiable {
    let id: String
    let key: String
    let label: String
    let align: HorizontalAlignment
    let sortable: Bool
    let mono: Bool
}

struct VelaUiTableView: View {
    let node: VelaUiNode
    let palette: VelaUiPalette
    let textSize: ChatTextSize

    @Environment(\.velaUiStreamingReveal) private var streamingReveal

    @State private var searchQuery = ""
    @State private var sortColumnKey: String?
    @State private var sortAscending = true

    private var tableTitle: String? { node.props["title"]?.stringValue }
    private var tableSortable: Bool { node.props["sortable"]?.boolValue ?? false }
    private var tableSearchable: Bool { node.props["searchable"]?.boolValue ?? false }

    private var columns: [ParsedTableColumn] {
        guard let rawCols = node.props["columns"]?.arrayValue else { return [] }
        return rawCols.enumerated().map { idx, item in
            if let str = item.stringValue {
                return ParsedTableColumn(
                    id: "\(idx):\(str)",
                    key: str,
                    label: str,
                    align: .leading,
                    sortable: tableSortable,
                    mono: false
                )
            }
            let obj = item.objectValue ?? [:]
            let key = obj["key"]?.stringValue ?? "col_\(idx)"
            let label = obj["label"]?.stringValue ?? key
            let align: HorizontalAlignment = switch obj["align"]?.stringValue {
            case "right": .trailing
            case "center": .center
            default: .leading
            }
            return ParsedTableColumn(
                id: "\(idx):\(key)",
                key: key,
                label: label,
                align: align,
                sortable: obj["sortable"]?.boolValue ?? tableSortable,
                mono: obj["mono"]?.boolValue ?? false
            )
        }
    }

    private var rawRows: [[String: VelaUiPropValue]] {
        guard let list = node.props["rows"]?.arrayValue else { return [] }
        let cols = columns
        return list.map { rowItem in
            if let obj = rowItem.objectValue { return obj }
            if let arr = rowItem.arrayValue {
                var mapped: [String: VelaUiPropValue] = [:]
                for (i, cell) in arr.enumerated() where i < cols.count {
                    mapped[cols[i].key] = cell
                }
                return mapped
            }
            return [:]
        }
    }

    private var displayedRows: [[String: VelaUiPropValue]] {
        let cols = columns
        let needle = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var rows = rawRows
        if !needle.isEmpty {
            rows = rows.filter { row in
                cols.contains { col in
                    (row[col.key]?.displayString?.lowercased() ?? "").contains(needle)
                }
            }
        }
        if let sortKey = sortColumnKey {
            rows.sort { lhs, rhs in
                let ordered: Bool
                if let ln = lhs[sortKey]?.doubleValue, let rn = rhs[sortKey]?.doubleValue {
                    ordered = ln < rn
                } else {
                    let ls = lhs[sortKey]?.displayString ?? ""
                    let rs = rhs[sortKey]?.displayString ?? ""
                    ordered = ls.localizedStandardCompare(rs) == .orderedAscending
                }
                return sortAscending ? ordered : !ordered
            }
        }
        return rows
    }

    var body: some View {
        let cols = columns
        let rows = displayedRows

        VStack(alignment: .leading, spacing: 0) {
            if tableTitle != nil || tableSearchable {
                HStack(spacing: 8) {
                    if let title = tableTitle, !title.isEmpty {
                        Text(title)
                            .font(.system(size: max(12, textSize.pointSize - 0.5), weight: .semibold))
                            .foregroundStyle(palette.colors.ink)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    if tableSearchable {
                        HStack(spacing: 5) {
                            Image(systemName: "magnifyingglass")
                                .font(.caption2)
                                .foregroundStyle(palette.colors.inkTertiary)
                            TextField(VelaL10n.r("Filter rows…"), text: $searchQuery)
                                .font(.system(size: 12))
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .frame(maxWidth: 168)
                        .background(palette.colors.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(palette.colors.hairlineStrong, lineWidth: 0.5)
                        )
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(palette.colors.surfaceSubtle)

                Rectangle().fill(palette.colors.hairline).frame(height: 0.5)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 12) {
                        ForEach(cols) { col in
                            headerCell(col)
                                .frame(minWidth: 88, alignment: Alignment(horizontal: col.align, vertical: .center))
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(palette.colors.surfaceSubtle.opacity(0.6))

                    Rectangle().fill(palette.colors.hairline).frame(height: 0.5)

                    if rows.isEmpty {
                        Text(searchQuery.isEmpty ? VelaL10n.r("No rows") : VelaL10n.r("No matching rows"))
                            .font(.caption)
                            .foregroundStyle(palette.colors.inkTertiary)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 12)
                    } else {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                                VStack(alignment: .leading, spacing: 0) {
                                    HStack(spacing: 12) {
                                        ForEach(cols) { col in
                                            let cellText = row[col.key]?.displayString ?? "—"
                                            Text(cellText)
                                                .font(
                                                    col.mono
                                                        ? .system(size: max(11, textSize.pointSize - 2), design: .monospaced)
                                                        : .system(size: max(11.5, textSize.pointSize - 1.5))
                                                )
                                                .monospacedDigit()
                                                .foregroundStyle(palette.colors.ink)
                                                .lineLimit(2)
                                                .frame(
                                                    minWidth: 88,
                                                    alignment: Alignment(horizontal: col.align, vertical: .center)
                                                )
                                        }
                                    }
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 8)

                                    if rowIdx < rows.count - 1 {
                                        Rectangle().fill(palette.colors.hairline).frame(height: 0.5)
                                    }
                                }
                                .transition(VelaUiMotion.revealTransition(enabled: streamingReveal))
                            }
                        }
                        .animation(VelaUiMotion.revealAnimation(enabled: streamingReveal), value: rows.count)
                    }
                }
            }
        }
        .background(palette.colors.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(palette.colors.hairlineStrong, lineWidth: 0.75)
        )
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    @ViewBuilder
    private func headerCell(_ col: ParsedTableColumn) -> some View {
        if col.sortable {
            Button {
                if sortColumnKey == col.key {
                    sortAscending.toggle()
                } else {
                    sortColumnKey = col.key
                    sortAscending = true
                }
            } label: {
                HStack(spacing: 4) {
                    Text(col.label)
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(sortColumnKey == col.key ? palette.colors.ink : palette.colors.inkSecondary)
                    if sortColumnKey == col.key {
                        Image(systemName: sortAscending ? "arrow.up" : "arrow.down")
                            .font(.system(size: 9, weight: .bold))
                            .foregroundStyle(palette.colors.ink)
                    }
                }
            }
            .buttonStyle(.plain)
        } else {
            Text(col.label)
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(palette.colors.inkSecondary)
        }
    }
}

// MARK: - Chart (Apple Native Swift Charts — bar / line / area / sparkline)

private struct ParsedChartSeries: Identifiable {
    let id: String
    let key: String
    let label: String
    let color: Color
}

private struct ParsedChartPoint: Identifiable {
    let id: String
    let xLabel: String
    let seriesKey: String
    let seriesLabel: String
    let value: Double
    let color: Color
}

struct VelaUiChartView: View {
    let node: VelaUiNode
    let palette: VelaUiPalette
    let textSize: ChatTextSize

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var selectedX: String?

    private var chartType: String { node.props["type"]?.stringValue?.lowercased() ?? "bar" }
    private var xKey: String { node.props["xKey"]?.stringValue ?? "x" }
    private var isInteractive: Bool { node.props["interactive"]?.boolValue ?? true }

    private var chartHeight: CGFloat {
        if let raw = node.props["height"]?.doubleValue, raw >= 36, raw <= 420 {
            return CGFloat(raw)
        }
        return chartType == "sparkline" ? 56 : 168
    }

    private var seriesList: [ParsedChartSeries] {
        if let rawSeries = node.props["series"]?.arrayValue, !rawSeries.isEmpty {
            return rawSeries.enumerated().compactMap { idx, item in
                if let str = item.stringValue {
                    return ParsedChartSeries(
                        id: str,
                        key: str,
                        label: str,
                        color: palette.chartColor(index: idx, tone: nil, svgToken: nil)
                    )
                }
                guard let obj = item.objectValue, let key = obj["key"]?.stringValue else { return nil }
                return ParsedChartSeries(
                    id: "\(idx):\(key)",
                    key: key,
                    label: obj["label"]?.stringValue ?? key,
                    color: palette.chartColor(
                        index: idx,
                        tone: velaUiTone(obj["tone"]?.stringValue),
                        svgToken: obj["color"]?.stringValue
                    )
                )
            }
        }
        let fallbackKey = node.props["yKey"]?.stringValue ?? "value"
        return [
            ParsedChartSeries(
                id: fallbackKey,
                key: fallbackKey,
                label: fallbackKey,
                color: palette.chartColor(index: 0, tone: velaUiTone(node.props["tone"]?.stringValue), svgToken: nil)
            )
        ]
    }

    private var dataPoints: [ParsedChartPoint] {
        guard let rows = node.props["data"]?.arrayValue else { return [] }
        let allSeries = seriesList
        var out: [ParsedChartPoint] = []
        for (rowIdx, item) in rows.enumerated() {
            guard let row = item.objectValue else { continue }
            let xLabel = row[xKey]?.displayString
                ?? row["label"]?.displayString
                ?? row["name"]?.displayString
                ?? "\(rowIdx + 1)"
            for s in allSeries {
                if let yVal = row[s.key]?.doubleValue {
                    out.append(
                        ParsedChartPoint(
                            id: "\(rowIdx):\(s.key)",
                            xLabel: xLabel,
                            seriesKey: s.key,
                            seriesLabel: s.label,
                            value: yVal,
                            color: s.color
                        )
                    )
                }
            }
        }
        return out
    }

    private var referenceLine: (value: Double, label: String?, color: Color)? {
        guard let obj = node.props["referenceLine"]?.objectValue,
            let val = obj["value"]?.doubleValue
        else { return nil }
        let tone = velaUiTone(obj["tone"]?.stringValue) ?? .positive
        return (val, obj["label"]?.stringValue, palette.foreground(for: tone))
    }

    var body: some View {
        let points = dataPoints
        let allSeries = seriesList
        let ref = referenceLine
        let animationSignature = points.map { "\($0.xLabel)=\($0.value)" }.joined(separator: "|")

        VStack(alignment: .leading, spacing: 8) {
            if allSeries.count > 1 && chartType != "sparkline" {
                HStack(spacing: 12) {
                    ForEach(allSeries) { s in
                        HStack(spacing: 5) {
                            Circle().fill(s.color).frame(width: 7, height: 7)
                            Text(s.label)
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(palette.colors.inkSecondary)
                        }
                    }
                    Spacer()
                }
            }

            if let selectedX, isInteractive, chartType != "sparkline" {
                let matching = points.filter { $0.xLabel == selectedX }
                if !matching.isEmpty {
                    HStack(spacing: 8) {
                        Text(selectedX)
                            .font(.caption2.monospaced().weight(.semibold))
                            .foregroundStyle(palette.colors.ink)
                        ForEach(matching) { pt in
                            HStack(spacing: 4) {
                                Circle().fill(pt.color).frame(width: 6, height: 6)
                                Text(formatChartNumber(pt.value))
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(palette.colors.inkSecondary)
                            }
                        }
                        Spacer()
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(palette.colors.surfaceSubtle, in: Capsule())
                }
            }

            if points.isEmpty {
                Text(VelaL10n.r("No chart data"))
                    .font(.caption)
                    .foregroundStyle(palette.colors.inkTertiary)
                    .frame(maxWidth: .infinity, minHeight: chartHeight, alignment: .center)
            } else {
                chartBody(points: points, ref: ref)
                    .frame(height: chartHeight)
                    .animation(reduceMotion ? nil : .easeOut(duration: 0.22), value: animationSignature)
            }
        }
    }

    @ViewBuilder
    private func chartBody(
        points: [ParsedChartPoint],
        ref: (value: Double, label: String?, color: Color)?
    ) -> some View {
        let baseChart = Chart {
            ForEach(points) { pt in
                switch chartType {
                case "line", "sparkline":
                    LineMark(
                        x: .value("X", pt.xLabel),
                        y: .value("Y", pt.value),
                        series: .value("Series", pt.seriesLabel)
                    )
                    .foregroundStyle(pt.color)
                    .interpolationMethod(.catmullRom)
                    .lineStyle(StrokeStyle(lineWidth: chartType == "sparkline" ? 2 : 2.2))

                case "area":
                    AreaMark(
                        x: .value("X", pt.xLabel),
                        y: .value("Y", pt.value),
                        series: .value("Series", pt.seriesLabel)
                    )
                    .foregroundStyle(
                        LinearGradient(
                            colors: [pt.color.opacity(0.28), pt.color.opacity(0.02)],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    )
                    .interpolationMethod(.catmullRom)

                    LineMark(
                        x: .value("X", pt.xLabel),
                        y: .value("Y", pt.value),
                        series: .value("Series", pt.seriesLabel)
                    )
                    .foregroundStyle(pt.color)
                    .interpolationMethod(.catmullRom)
                    .lineStyle(StrokeStyle(lineWidth: 2))

                default:
                    BarMark(
                        x: .value("X", pt.xLabel),
                        y: .value("Y", pt.value)
                    )
                    .foregroundStyle(barColor(for: pt, ref: ref))
                    .cornerRadius(5)
                    .position(by: .value("Series", pt.seriesLabel))
                }
            }

            if let ref {
                RuleMark(y: .value("Reference", ref.value))
                    .foregroundStyle(ref.color)
                    .lineStyle(StrokeStyle(lineWidth: 1.2, dash: [4, 4]))
                    .annotation(position: .top, alignment: .trailing) {
                        if let label = ref.label, !label.isEmpty {
                            Text(label)
                                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                .foregroundStyle(ref.color)
                        }
                    }
            }
        }
        .chartLegend(.hidden)

        if chartType == "sparkline" {
            baseChart
                .chartXAxis(.hidden)
                .chartYAxis(.hidden)
        } else if isInteractive {
            styledAxes(baseChart)
                .chartXSelection(value: $selectedX)
        } else {
            styledAxes(baseChart)
        }
    }

    private func styledAxes<C: View>(_ chart: C) -> some View {
        chart
            .chartXAxis {
                AxisMarks(values: .automatic) { _ in
                    AxisValueLabel()
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(palette.colors.inkTertiary)
                }
            }
            .chartYAxis {
                AxisMarks(position: .leading) { _ in
                    AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5))
                        .foregroundStyle(palette.colors.hairline)
                    AxisValueLabel()
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(palette.colors.inkTertiary)
                }
            }
    }

    private func barColor(
        for pt: ParsedChartPoint,
        ref: (value: Double, label: String?, color: Color)?
    ) -> Color {
        if let ref, pt.value > ref.value {
            return palette.colors.blocked
        }
        return pt.color
    }

    private func formatChartNumber(_ value: Double) -> String {
        if value.rounded(.towardZero) == value, abs(value) < 1e12 {
            return Int64(value).formatted()
        }
        return value.formatted(.number.precision(.fractionLength(0...1)))
    }
}
#endif
