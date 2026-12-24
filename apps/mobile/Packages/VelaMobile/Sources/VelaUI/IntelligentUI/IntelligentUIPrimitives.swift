#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

// MARK: - Core Native SwiftUI Primitives Dispatcher (Layout, Information, Button)

struct VelaUiNodeView: View {
    let node: VelaUiNode
    let palette: VelaUiPalette
    let textSize: ChatTextSize
    let onDispatch: VelaUiDispatch

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.velaUiStreamingReveal) private var streamingReveal

    var body: some View {
        switch node.nodeType {
        // Layout (4)
        case .stack:
            stackView
        case .row:
            rowView
        case .grid:
            gridView
        case .divider:
            Rectangle()
                .fill(palette.colors.hairline)
                .frame(height: 0.5)
                .padding(.vertical, 2)

        // Information (6)
        case .card:
            cardView
        case .heading:
            headingView
        case .text:
            textView
        case .markdown:
            VelaUiMarkdownView(node: node, palette: palette, textSize: textSize)
        case .metric:
            metricView
        case .badge:
            badgeView

        // Data & Visualization (4 + Svg)
        case .table:
            VelaUiTableView(node: node, palette: palette, textSize: textSize)
        case .chart:
            VelaUiChartView(node: node, palette: palette, textSize: textSize)
        case .diff:
            VelaUiDiffView(node: node, palette: palette, textSize: textSize, onDispatch: onDispatch)
        case .steps:
            VelaUiStepsView(node: node, palette: palette, textSize: textSize, onDispatch: onDispatch)
        case .svg:
            VelaUiSvgView(node: node, palette: palette, onDispatch: onDispatch)

        // Interaction & Decision (7 node types across 5 slots)
        case .tabs:
            VelaUiTabsView(node: node, palette: palette, onDispatch: onDispatch)
        case .slider:
            VelaUiSliderView(node: node, palette: palette, textSize: textSize, onDispatch: onDispatch)
        case .toggle:
            VelaUiToggleView(node: node, palette: palette, textSize: textSize, onDispatch: onDispatch)
        case .input:
            VelaUiInputView(node: node, palette: palette, textSize: textSize, onDispatch: onDispatch)
        case .select:
            VelaUiSelectView(node: node, palette: palette, textSize: textSize, onDispatch: onDispatch)
        case .choice:
            VelaUiChoiceView(node: node, palette: palette, textSize: textSize, onDispatch: onDispatch)
        case .button:
            buttonView

        // SVG sub-elements are rendered exclusively inside `<Svg>`.
        case .g, .rect, .circle, .line, .path, .svgText, nil:
            EmptyView()
        }
    }

    // MARK: - Layout Primitives

    private var stackView: some View {
        let spacing = velaUiSpacing(for: node.props["gap"]?.stringValue, default: .md)
        let align: HorizontalAlignment = switch node.props["align"]?.stringValue {
        case "center": .center
        case "end", "trailing": .trailing
        default: .leading
        }
        let entries = identifiableChildren(node.children)
        return VStack(alignment: align, spacing: spacing) {
            renderChildEntries(entries)
        }
        .frame(maxWidth: .infinity, alignment: Alignment(horizontal: align, vertical: .top))
        .animation(VelaUiMotion.revealAnimation(enabled: streamingReveal), value: entries.map(\.id))
    }

    @ViewBuilder
    private var rowView: some View {
        let spacing = velaUiSpacing(for: node.props["gap"]?.stringValue, default: .sm)
        let wrap = node.props["wrap"]?.boolValue ?? false
        let justify = node.props["justify"]?.stringValue ?? "start"
        let align: VerticalAlignment = switch node.props["align"]?.stringValue {
        case "start", "top": .top
        case "end", "bottom": .bottom
        case "baseline": .firstTextBaseline
        default: .center
        }
        let entries = identifiableChildren(node.children)
        let childIds = entries.map(\.id)

        if wrap {
            VelaUiFlowLayout(spacing: spacing, lineSpacing: spacing) {
                renderChildEntries(entries)
            }
            .frame(
                maxWidth: .infinity,
                alignment: justify == "end" ? .trailing : (justify == "center" ? .center : .leading)
            )
            .animation(VelaUiMotion.revealAnimation(enabled: streamingReveal), value: childIds)
        } else {
            HStack(alignment: align, spacing: spacing) {
                if justify == "end" || justify == "center" {
                    Spacer(minLength: 0)
                }
                if justify == "between" && entries.count > 1 {
                    let lastId = entries.last?.id
                    ForEach(entries) { entry in
                        renderChild(entry.child)
                            .transition(VelaUiMotion.revealTransition(enabled: streamingReveal))
                        if entry.id != lastId {
                            Spacer(minLength: spacing)
                        }
                    }
                } else {
                    renderChildEntries(entries)
                }
                if justify == "center" {
                    Spacer(minLength: 0)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .animation(VelaUiMotion.revealAnimation(enabled: streamingReveal), value: childIds)
        }
    }

    private var gridView: some View {
        let rawCols = node.props["cols"]?.intValue ?? node.props["columns"]?.intValue ?? 2
        let requestedCols = max(1, min(4, rawCols))
        let spacing = velaUiSpacing(for: node.props["gap"]?.stringValue, default: .sm)
        let hasWideChildren = node.childNodes.contains { child in
            switch child.nodeType {
            case .card, .choice, .table, .chart, .diff, .markdown:
                return true
            default:
                return false
            }
        }
        // Narrow-screen folding matching approved iOS 26 prototype:
        // Compact iPhone folds wide cards/choices to 1 column and 3+ metric grids to 2 columns.
        let effectiveCols: Int = {
            guard horizontalSizeClass == .compact else { return requestedCols }
            if hasWideChildren { return 1 }
            return min(requestedCols, 2)
        }()
        let gridCols = Array(repeating: GridItem(.flexible(), spacing: spacing, alignment: .top), count: effectiveCols)
        let entries = identifiableChildren(node.children)

        return LazyVGrid(columns: gridCols, alignment: .leading, spacing: spacing) {
            renderChildEntries(entries)
        }
        .animation(VelaUiMotion.revealAnimation(enabled: streamingReveal), value: entries.map(\.id))
    }

    // MARK: - Information Primitives

    private var cardView: some View {
        let tone = velaUiTone(node.props["tone"]?.stringValue)
        let paddingVal: CGFloat = switch VelaUiGap(rawValue: node.props["padding"]?.stringValue ?? "") {
        case .sm: 10
        case .lg: 16
        default: 13
        }
        let title = node.props["title"]?.stringValue
        let subtitle = node.props["subtitle"]?.stringValue
        let entries = identifiableChildren(node.children)

        return VStack(alignment: .leading, spacing: 10) {
            if title != nil || subtitle != nil {
                VStack(alignment: .leading, spacing: 2) {
                    if let title, !title.isEmpty {
                        Text(title)
                            .font(.system(size: max(12.5, textSize.pointSize - 0.5), weight: .semibold))
                            .foregroundStyle(palette.colors.ink)
                    }
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.system(size: max(11, textSize.pointSize - 2)))
                            .foregroundStyle(palette.colors.inkSecondary)
                    }
                }
            }
            renderChildEntries(entries)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(paddingVal)
        .background(
            palette.softBackground(for: tone),
            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(palette.borderColor(for: tone), lineWidth: 0.75)
        )
        .animation(VelaUiMotion.revealAnimation(enabled: streamingReveal), value: entries.map(\.id))
    }

    private var headingView: some View {
        let level = max(1, min(3, node.props["level"]?.intValue ?? 2))
        let tone = velaUiTone(node.props["tone"]?.stringValue)
        let content = resolvedText(fallbackKeys: ["text", "title", "label"])
        let size: CGFloat = switch level {
        case 1: textSize.pointSize + 4
        case 2: textSize.pointSize + 2
        default: textSize.pointSize + 0.5
        }
        return Text(content)
            .font(.system(size: size, weight: level == 1 ? .bold : .semibold))
            .foregroundStyle(palette.foreground(for: tone))
            .fixedSize(horizontal: false, vertical: true)
    }

    private var textView: some View {
        let tone = velaUiTone(node.props["tone"]?.stringValue)
        let isMono = node.props["mono"]?.boolValue ?? false
        let sizeToken = node.props["size"]?.stringValue
        let pt: CGFloat = switch sizeToken {
        case "sm": max(11, textSize.pointSize - 2)
        case "lg": textSize.pointSize + 1.5
        default: max(12, textSize.pointSize - 0.5)
        }
        let content = resolvedText(fallbackKeys: ["text", "value"])
        return Text(content)
            .font(isMono ? .system(size: pt, design: .monospaced) : .system(size: pt))
            .foregroundStyle(palette.foreground(for: tone))
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
    }

    private var metricView: some View {
        let label = node.props["label"]?.displayString ?? ""
        let value = node.props["value"]?.displayString ?? "—"
        let delta = node.props["delta"]?.displayString
        let tone = velaUiTone(node.props["tone"]?.stringValue)

        return VStack(alignment: .leading, spacing: 4) {
            Text(label)
                .font(.system(size: 11.5))
                .foregroundStyle(palette.colors.inkTertiary)
                .lineLimit(1)

            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(value)
                    .font(.system(size: textSize.pointSize + 5, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(palette.colors.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)

                if let delta, !delta.isEmpty {
                    Text(delta)
                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .foregroundStyle(palette.foreground(for: tone ?? .muted))
                        .lineLimit(1)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(palette.colors.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(palette.colors.hairlineStrong, lineWidth: 0.75)
        )
    }

    private var badgeView: some View {
        let tone = velaUiTone(node.props["tone"]?.stringValue)
        let label = resolvedText(fallbackKeys: ["label", "text", "value"])
        let bg: Color = (tone == nil || tone == .neutral) ? palette.colors.surfaceSubtle : palette.softBackground(for: tone)
        let fg: Color = (tone == nil || tone == .neutral) ? palette.colors.inkSecondary : palette.foreground(for: tone)

        return Text(label)
            .font(.system(size: 11, weight: .semibold))
            .monospacedDigit()
            .foregroundStyle(fg)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(bg, in: Capsule())
    }

    // MARK: - Button Primitive

    @ViewBuilder
    private var buttonView: some View {
        let label = resolvedText(fallbackKeys: ["label", "title", "text"])
        let variant = node.props["variant"]?.stringValue?.lowercased() ?? "secondary"
        let disabled = node.props["disabled"]?.boolValue ?? false
        let clickHandler = node.props["onClick"]?.handlerId

        let action = {
            guard let clickHandler, !disabled else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onDispatch(clickHandler, [])
        }

        switch variant {
        case "primary":
            Button(action: action) {
                Text(label)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.colors.onProminent)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 7)
                    .background(palette.colors.prominentFill, in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(disabled || clickHandler == nil)
            .opacity(disabled ? 0.45 : 1)

        case "ghost":
            Button(action: action) {
                Text(label)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.colors.inkSecondary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
            }
            .buttonStyle(.plain)
            .disabled(disabled || clickHandler == nil)
            .opacity(disabled ? 0.45 : 1)

        default:
            Button(action: action) {
                Text(label)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.colors.ink)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 7)
                    .background(palette.colors.surfaceSubtle, in: Capsule())
                    .overlay(Capsule().stroke(palette.colors.hairlineStrong, lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .disabled(disabled || clickHandler == nil)
            .opacity(disabled ? 0.45 : 1)
        }
    }

    // MARK: - Helpers

    private func resolvedText(fallbackKeys: [String]) -> String {
        if !node.textContent.isEmpty {
            return node.textContent
        }
        for key in fallbackKeys {
            if let str = node.props[key]?.displayString, !str.isEmpty {
                return str
            }
        }
        return ""
    }

    private struct IdentifiableUiChild: Identifiable {
        let id: String
        let child: VelaUiChild
    }

    private func identifiableChildren(_ children: [VelaUiChild]) -> [IdentifiableUiChild] {
        var textOrdinal = 0
        var seenNodeKeys: [String: Int] = [:]
        return children.map { child in
            switch child {
            case .text:
                defer { textOrdinal += 1 }
                return IdentifiableUiChild(id: "text:\(textOrdinal)", child: child)
            case .node(let childNode):
                let occurrence = seenNodeKeys[childNode.key, default: 0]
                seenNodeKeys[childNode.key] = occurrence + 1
                let id = occurrence == 0 ? childNode.key : "\(childNode.key)#\(occurrence)"
                return IdentifiableUiChild(id: id, child: child)
            }
        }
    }

    @ViewBuilder
    private func renderChildEntries(_ entries: [IdentifiableUiChild]) -> some View {
        ForEach(entries) { entry in
            renderChild(entry.child)
                .transition(VelaUiMotion.revealTransition(enabled: streamingReveal))
        }
    }

    @ViewBuilder
    private func renderChild(_ child: VelaUiChild) -> some View {
        switch child {
        case .text(let str):
            if !str.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(str)
                    .font(.system(size: max(12, textSize.pointSize - 0.5)))
                    .foregroundStyle(palette.colors.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
        case .node(let childNode):
            VelaUiNodeView(
                node: childNode,
                palette: palette,
                textSize: textSize,
                onDispatch: onDispatch
            )
        }
    }
}
#endif
