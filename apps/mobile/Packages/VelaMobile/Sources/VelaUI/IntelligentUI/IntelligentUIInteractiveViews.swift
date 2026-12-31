import Foundation
import VelaProtocol

// MARK: - Cross-Platform Interactive Prop Parsers (Matching Desktop `primitives-interactive.tsx`)

public struct VelaUiParsedTabItem: Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let disabled: Bool

    public init(id: String, label: String, disabled: Bool = false) {
        self.id = id
        self.label = label
        self.disabled = disabled
    }
}

public struct VelaUiParsedChoiceOption: Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let description: String?
    public let badge: String?
    public let badgeTone: VelaUiTone?
    public let disabled: Bool

    public init(
        id: String,
        label: String,
        description: String? = nil,
        badge: String? = nil,
        badgeTone: VelaUiTone? = nil,
        disabled: Bool = false
    ) {
        self.id = id
        self.label = label
        self.description = description
        self.badge = badge
        self.badgeTone = badgeTone
        self.disabled = disabled
    }
}

public enum VelaUiInteractiveParsers {
    /// Accepts string or finite number values only; rejects `.bool`, `.null`, and containers
    /// so conditional expressions like `showRedis && { id: "redis" }` never turn into `"false"`.
    private static func nonBoolScalarString(_ value: VelaUiPropValue?) -> String? {
        guard let value else { return nil }
        switch value {
        case .string(let str):
            return str.isEmpty ? nil : str
        case .int(let num):
            return String(num)
        case .double(let num):
            return num.isFinite ? value.displayString : nil
        case .null, .bool, .array, .object:
            return nil
        }
    }

    public static func parseTabs(from props: [String: VelaUiPropValue]) -> [VelaUiParsedTabItem] {
        guard let list = (props["items"] ?? props["options"])?.arrayValue else { return [] }
        var seen = Set<String>()
        var out: [VelaUiParsedTabItem] = []
        out.reserveCapacity(list.count)
        for item in list {
            if let shorthand = nonBoolScalarString(item) {
                guard seen.insert(shorthand).inserted else { continue }
                out.append(VelaUiParsedTabItem(id: shorthand, label: shorthand, disabled: false))
                continue
            }
            guard let obj = item.objectValue,
                let id = nonBoolScalarString(obj["id"]) ?? nonBoolScalarString(obj["value"]),
                seen.insert(id).inserted
            else {
                continue
            }
            let label = nonBoolScalarString(obj["label"]) ?? id
            let disabled = obj["disabled"]?.boolValue ?? false
            out.append(VelaUiParsedTabItem(id: id, label: label, disabled: disabled))
        }
        return out
    }

    public static func parseChoices(from props: [String: VelaUiPropValue]) -> [VelaUiParsedChoiceOption] {
        guard let list = props["options"]?.arrayValue else { return [] }
        var seen = Set<String>()
        var out: [VelaUiParsedChoiceOption] = []
        out.reserveCapacity(list.count)
        for item in list {
            if let shorthand = nonBoolScalarString(item) {
                guard seen.insert(shorthand).inserted else { continue }
                out.append(
                    VelaUiParsedChoiceOption(
                        id: shorthand,
                        label: shorthand,
                        description: nil,
                        badge: nil,
                        badgeTone: nil,
                        disabled: false
                    )
                )
                continue
            }
            guard let obj = item.objectValue,
                let id = nonBoolScalarString(obj["id"]) ?? nonBoolScalarString(obj["value"]),
                seen.insert(id).inserted
            else {
                continue
            }
            let label = nonBoolScalarString(obj["label"]) ?? id
            let desc = obj["description"]?.stringValue ?? obj["desc"]?.stringValue
            let badge = obj["badge"]?.stringValue
            let badgeTone = obj["badgeTone"]?.stringValue.flatMap(VelaUiTone.init(rawValue:)) ?? .positive
            let disabled = obj["disabled"]?.boolValue ?? false
            out.append(
                VelaUiParsedChoiceOption(
                    id: id,
                    label: label,
                    description: desc,
                    badge: badge,
                    badgeTone: badgeTone,
                    disabled: disabled
                )
            )
        }
        return out
    }
}

#if os(iOS)
import SwiftUI
import UIKit

// MARK: - Interactive Native SwiftUI Primitives (`Tabs`, `Slider`, `Toggle`, `Input`, `Select`, `Choice`)

private let maxPendingEchoes = 32

struct VelaUiTabsView: View {
    let node: VelaUiNode
    let palette: VelaUiPalette
    let onDispatch: VelaUiDispatch

    private var items: [VelaUiParsedTabItem] {
        VelaUiInteractiveParsers.parseTabs(from: node.props)
    }

    private var selectedId: String {
        if let explicit = node.props["value"]?.displayString, !explicit.isEmpty {
            return explicit
        }
        return items.first(where: { !$0.disabled })?.id ?? items.first?.id ?? ""
    }

    private var variant: String {
        node.props["variant"]?.stringValue?.lowercased() ?? "segmented"
    }

    private var onChangeHandler: String? {
        node.props["onChange"]?.handlerId
    }

    var body: some View {
        let tabItems = items
        let hasDisabled = tabItems.contains(where: \.disabled)

        if tabItems.isEmpty {
            EmptyView()
        } else if variant == "segmented" && tabItems.count <= 4 && !hasDisabled {
            let binding = Binding<String>(
                get: { selectedId },
                set: { next in
                    if let handler = onChangeHandler, next != selectedId {
                        onDispatch(handler, [.string(next)])
                    }
                }
            )
            Picker(VelaL10n.r("Options"), selection: binding) {
                ForEach(tabItems) { item in
                    Text(item.label).tag(item.id)
                }
            }
            .pickerStyle(.segmented)
        } else {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    ForEach(tabItems) { item in
                        let selected = item.id == selectedId
                        Button {
                            if let handler = onChangeHandler, !item.disabled, !selected {
                                onDispatch(handler, [.string(item.id)])
                            }
                        } label: {
                            Text(item.label)
                                .font(.system(size: 12, weight: selected ? .semibold : .medium))
                                .foregroundStyle(
                                    item.disabled
                                        ? palette.colors.inkTertiary
                                        : (selected ? palette.colors.ink : palette.colors.inkSecondary)
                                )
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(
                                    selected ? palette.colors.surface : Color.clear,
                                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                                )
                        }
                        .buttonStyle(.plain)
                        .disabled(item.disabled)
                        .opacity(item.disabled ? 0.5 : 1)
                    }
                }
                .padding(3)
                .background(palette.colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(palette.colors.hairline, lineWidth: 0.5)
                )
            }
        }
    }
}

struct VelaUiSliderView: View {
    let node: VelaUiNode
    let palette: VelaUiPalette
    let textSize: ChatTextSize
    let onDispatch: VelaUiDispatch

    @State private var localValue: Double = 0
    @State private var isDragging = false
    @State private var pendingEchoes: [Double] = []

    private var minVal: Double {
        let raw = node.props["min"]?.doubleValue ?? 0
        return raw.isFinite ? min(1e12, max(-1e12, raw)) : 0
    }
    private var maxVal: Double {
        let raw = node.props["max"]?.doubleValue ?? 100
        let clamped = raw.isFinite ? min(1e12, max(-1e12, raw)) : 100
        let minSpan = max(0.001, abs(minVal) * 1e-6)
        return max(minVal + minSpan, clamped)
    }
    private var stepVal: Double? {
        guard let step = node.props["step"]?.doubleValue,
            step.isFinite,
            step > 0,
            step <= (maxVal - minVal)
        else { return nil }
        return step
    }
    private var propValue: Double {
        min(maxVal, max(minVal, node.props["value"]?.doubleValue ?? minVal))
    }
    private var label: String { node.props["label"]?.stringValue ?? "" }
    private var unit: String { node.props["unit"]?.stringValue ?? "" }
    private var disabled: Bool { node.props["disabled"]?.boolValue ?? false }
    private var onChangeHandler: String? { node.props["onChange"]?.handlerId }

    private var effectiveValue: Double {
        (isDragging || !pendingEchoes.isEmpty) ? localValue : propValue
    }

    var body: some View {
        let displayVal = effectiveValue
        let binding = Binding<Double>(
            get: { effectiveValue },
            set: { next in
                let clamped = min(maxVal, max(minVal, next))
                localValue = clamped
                pendingEchoes.append(clamped)
                if pendingEchoes.count > maxPendingEchoes {
                    pendingEchoes.removeFirst(pendingEchoes.count - maxPendingEchoes)
                }
                if let handler = onChangeHandler {
                    onDispatch(handler, [.number(clamped)])
                }
            }
        )

        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if !label.isEmpty {
                    Text(label)
                        .font(.system(size: max(12, textSize.pointSize - 1.5), weight: .medium))
                        .foregroundStyle(palette.colors.ink)
                }
                Spacer(minLength: 4)
                Text(verbatim: "\(formattedNumber(displayVal))\(unit)")
                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(palette.colors.ink)
            }

            if let stepVal {
                Slider(
                    value: binding,
                    in: minVal...maxVal,
                    step: stepVal,
                    onEditingChanged: { editing in
                        isDragging = editing
                        if !editing && pendingEchoes.isEmpty {
                            localValue = propValue
                        }
                    }
                )
                .tint(palette.colors.ink)
                .disabled(disabled || onChangeHandler == nil)
            } else {
                Slider(
                    value: binding,
                    in: minVal...maxVal,
                    onEditingChanged: { editing in
                        isDragging = editing
                        if !editing && pendingEchoes.isEmpty {
                            localValue = propValue
                        }
                    }
                )
                .tint(palette.colors.ink)
                .disabled(disabled || onChangeHandler == nil)
            }
        }
        .onAppear {
            localValue = propValue
        }
        .onChange(of: propValue) { _, updated in
            if let matchIdx = pendingEchoes.firstIndex(where: { abs($0 - updated) < 1e-9 }) {
                pendingEchoes.removeFirst(matchIdx + 1)
                if pendingEchoes.isEmpty && !isDragging {
                    localValue = updated
                }
            } else {
                // External override (e.g. Reset button): apply immediately.
                pendingEchoes.removeAll()
                if !isDragging {
                    localValue = updated
                }
            }
        }
    }

    private func formattedNumber(_ value: Double) -> String {
        guard value.isFinite else { return "0" }
        if let stepVal, stepVal >= 1, value.rounded() == value, abs(value) < 1e15 {
            return String(Int64(value))
        }
        if value.rounded(.towardZero) == value, abs(value) < 1e12 {
            return String(Int64(value))
        }
        if abs(value) >= 1e12 {
            return String(format: "%.2g", value)
        }
        return String(format: "%.2f", value)
            .replacingOccurrences(of: #"(\.\d*?[1-9])0+$"#, with: "$1", options: .regularExpression)
            .replacingOccurrences(of: #"\.0+$"#, with: "", options: .regularExpression)
    }
}

struct VelaUiToggleView: View {
    let node: VelaUiNode
    let palette: VelaUiPalette
    let textSize: ChatTextSize
    let onDispatch: VelaUiDispatch

    private var label: String { node.props["label"]?.stringValue ?? node.textContent }
    private var checked: Bool { node.props["checked"]?.boolValue ?? node.props["value"]?.boolValue ?? false }
    private var disabled: Bool { node.props["disabled"]?.boolValue ?? false }
    private var onChangeHandler: String? { node.props["onChange"]?.handlerId }

    var body: some View {
        let binding = Binding<Bool>(
            get: { checked },
            set: { next in
                if let handler = onChangeHandler {
                    onDispatch(handler, [.bool(next)])
                }
            }
        )
        Toggle(isOn: binding) {
            Text(label)
                .font(.system(size: max(12, textSize.pointSize - 1.5)))
                .foregroundStyle(palette.colors.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
        .tint(palette.colors.live)
        .disabled(disabled || onChangeHandler == nil)
    }
}

struct VelaUiInputView: View {
    let node: VelaUiNode
    let palette: VelaUiPalette
    let textSize: ChatTextSize
    let onDispatch: VelaUiDispatch

    @State private var localText: String = ""
    @State private var pendingEchoes: [String] = []

    private var propValue: String { node.props["value"]?.displayString ?? "" }
    private var label: String? { node.props["label"]?.stringValue }
    private var placeholder: String { node.props["placeholder"]?.stringValue ?? "" }
    private var inputType: String { node.props["type"]?.stringValue?.lowercased() ?? "text" }
    private var disabled: Bool { node.props["disabled"]?.boolValue ?? false }
    private var onChangeHandler: String? { node.props["onChange"]?.handlerId }
    private var onSubmitHandler: String? { node.props["onSubmit"]?.handlerId }

    var body: some View {
        let binding = Binding<String>(
            get: { localText },
            set: { next in
                localText = next
                pendingEchoes.append(next)
                if pendingEchoes.count > maxPendingEchoes {
                    pendingEchoes.removeFirst(pendingEchoes.count - maxPendingEchoes)
                }
                if let handler = onChangeHandler {
                    onDispatch(handler, [.string(next)])
                }
            }
        )

        VStack(alignment: .leading, spacing: 5) {
            if let label, !label.isEmpty {
                Text(label)
                    .font(.system(size: max(12, textSize.pointSize - 1.5), weight: .medium))
                    .foregroundStyle(palette.colors.ink)
            }
            TextField(placeholder, text: binding)
                .font(.system(size: max(12.5, textSize.pointSize - 1)))
                .keyboardType(inputType == "number" ? .decimalPad : .default)
                .textInputAutocapitalization(inputType == "search" ? .never : .sentences)
                .disabled(disabled)
                .onSubmit {
                    if let handler = onSubmitHandler {
                        onDispatch(handler, [.string(localText)])
                    }
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 8)
                .background(palette.colors.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(palette.colors.hairlineStrong, lineWidth: 0.75)
                )
        }
        .onAppear {
            localText = propValue
        }
        .onChange(of: propValue) { _, updated in
            if let matchIdx = pendingEchoes.firstIndex(of: updated) {
                pendingEchoes.removeFirst(matchIdx + 1)
                if pendingEchoes.isEmpty {
                    localText = updated
                }
            } else {
                // External override (e.g. Reset button): adopt immediately.
                pendingEchoes.removeAll()
                localText = updated
            }
        }
    }
}

private struct ParsedSelectOption: Identifiable {
    let id: String
    let value: String
    let label: String
    let disabled: Bool
}

struct VelaUiSelectView: View {
    let node: VelaUiNode
    let palette: VelaUiPalette
    let textSize: ChatTextSize
    let onDispatch: VelaUiDispatch

    private var label: String? { node.props["label"]?.stringValue }
    private var placeholder: String? { node.props["placeholder"]?.stringValue }
    private var disabled: Bool { node.props["disabled"]?.boolValue ?? false }
    private var onChangeHandler: String? { node.props["onChange"]?.handlerId }

    private var options: [ParsedSelectOption] {
        guard let list = node.props["options"]?.arrayValue else { return [] }
        return list.enumerated().map { idx, item in
            if let str = item.stringValue {
                return ParsedSelectOption(id: "\(idx):\(str)", value: str, label: str, disabled: false)
            }
            let obj = item.objectValue ?? [:]
            let value = obj["value"]?.displayString ?? obj["id"]?.displayString ?? "\(idx)"
            let label = obj["label"]?.displayString ?? value
            let disabled = obj["disabled"]?.boolValue ?? false
            return ParsedSelectOption(id: "\(idx):\(value)", value: value, label: label, disabled: disabled)
        }
    }

    private var explicitValue: String? {
        node.props["value"]?.displayString
    }

    private func selectedOption(in opts: [ParsedSelectOption]) -> ParsedSelectOption? {
        if let explicit = explicitValue {
            if let match = opts.first(where: { $0.value == explicit }) {
                return match
            }
            if explicit.isEmpty {
                return nil
            }
            return ParsedSelectOption(id: "explicit:\(explicit)", value: explicit, label: explicit, disabled: false)
        }
        if let placeholder, !placeholder.isEmpty {
            return nil
        }
        return opts.first(where: { !$0.disabled }) ?? opts.first
    }

    var body: some View {
        let opts = options
        let current = selectedOption(in: opts)
        let selectedValue: String? = current?.value
        let committedValue: String? = explicitValue ?? current?.value
        let displayText = current?.label ?? placeholder ?? VelaL10n.tr("Select")
        let isPlaceholder = current == nil
        let hasLabel = !(label?.isEmpty ?? true)
        let isInteractive = !disabled && onChangeHandler != nil && !opts.isEmpty

        Menu {
            ForEach(opts) { opt in
                Button {
                    if let handler = onChangeHandler, opt.value != committedValue, !opt.disabled {
                        onDispatch(handler, [.string(opt.value)])
                    }
                } label: {
                    if let selectedValue, opt.value == selectedValue {
                        Label(opt.label, systemImage: "checkmark")
                    } else {
                        Text(opt.label)
                    }
                }
                .disabled(opt.disabled)
            }
        } label: {
            HStack(alignment: .center, spacing: 10) {
                if let label, !label.isEmpty {
                    Text(label)
                        .font(.system(size: max(12, textSize.pointSize - 1.5), weight: .medium))
                        .foregroundStyle(palette.colors.inkSecondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 8)
                }
                Text(displayText)
                    .font(.system(size: max(13, textSize.pointSize - 0.5), weight: .medium))
                    .foregroundStyle(isPlaceholder ? palette.colors.inkTertiary : palette.colors.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if !hasLabel {
                    Spacer(minLength: 8)
                }
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(palette.colors.inkSecondary)
                    .fixedSize()
            }
            .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(palette.colors.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(palette.colors.hairlineStrong, lineWidth: 0.75)
            )
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(!isInteractive)
        .opacity(disabled ? 0.55 : 1.0)
    }
}

struct VelaUiChoiceView: View {
    let node: VelaUiNode
    let palette: VelaUiPalette
    let textSize: ChatTextSize
    let onDispatch: VelaUiDispatch

    @Environment(\.velaUiStreamingReveal) private var streamingReveal

    private var title: String? { node.props["title"]?.stringValue }
    private var isMultiple: Bool { node.props["multiple"]?.boolValue ?? false }
    private var onChangeHandler: String? { node.props["onChange"]?.handlerId }

    private var selectedIds: Set<String> {
        if let arr = node.props["value"]?.arrayValue {
            return Set(arr.compactMap(\.displayString))
        }
        if let single = node.props["value"]?.displayString {
            return [single]
        }
        return []
    }

    private var options: [VelaUiParsedChoiceOption] {
        VelaUiInteractiveParsers.parseChoices(from: node.props)
    }

    var body: some View {
        let selected = selectedIds
        let opts = options

        VStack(alignment: .leading, spacing: 8) {
            if let title, !title.isEmpty {
                Text(title)
                    .font(.system(size: max(12.5, textSize.pointSize - 0.5), weight: .semibold))
                    .foregroundStyle(palette.colors.ink)
            }

            VStack(alignment: .leading, spacing: 6) {
                ForEach(opts) { opt in
                    let isSelected = selected.contains(opt.id)
                    Button {
                        guard let handler = onChangeHandler, !opt.disabled else { return }
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        if isMultiple {
                            var next = selected
                            if next.contains(opt.id) { next.remove(opt.id) } else { next.insert(opt.id) }
                            let ordered = opts.map(\.id).filter { next.contains($0) }
                            onDispatch(handler, [.array(ordered.map { .string($0) })])
                        } else {
                            onDispatch(handler, [.string(opt.id)])
                        }
                    } label: {
                        HStack(alignment: .top, spacing: 10) {
                            choiceIndicator(selected: isSelected)
                                .padding(.top, 2)

                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 6) {
                                    Text(opt.label)
                                        .font(.system(size: max(12.5, textSize.pointSize - 1), weight: .semibold))
                                        .foregroundStyle(palette.colors.ink)
                                        .multilineTextAlignment(.leading)

                                    if let badge = opt.badge, !badge.isEmpty {
                                        Text(badge)
                                            .font(.system(size: 10.5, weight: .semibold))
                                            .foregroundStyle(palette.foreground(for: opt.badgeTone))
                                            .padding(.horizontal, 7)
                                            .padding(.vertical, 2)
                                            .background(palette.softBackground(for: opt.badgeTone), in: Capsule())
                                    }
                                }

                                if let desc = opt.description, !desc.isEmpty {
                                    Text(desc)
                                        .font(.system(size: max(11.5, textSize.pointSize - 2)))
                                        .foregroundStyle(palette.colors.inkSecondary)
                                        .multilineTextAlignment(.leading)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                            Spacer(minLength: 0)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(
                            isSelected ? palette.selectedFill : palette.colors.surface,
                            in: RoundedRectangle(cornerRadius: 11, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 11, style: .continuous)
                                .stroke(
                                    isSelected ? palette.colors.ink : palette.colors.hairline,
                                    lineWidth: isSelected ? 1.25 : 0.75
                                )
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(opt.disabled || onChangeHandler == nil)
                    .opacity(opt.disabled ? 0.45 : 1)
                    .transition(VelaUiMotion.revealTransition(enabled: streamingReveal))
                }
            }
            .animation(VelaUiMotion.revealAnimation(enabled: streamingReveal), value: opts.map(\.id))
        }
        .padding(13)
        .background(palette.colors.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(palette.colors.hairlineStrong, lineWidth: 0.75)
        )
    }

    @ViewBuilder
    private func choiceIndicator(selected: Bool) -> some View {
        if isMultiple {
            RoundedRectangle(cornerRadius: 4, style: .continuous)
                .fill(selected ? palette.colors.prominentFill : Color.clear)
                .frame(width: 16, height: 16)
                .overlay(
                    RoundedRectangle(cornerRadius: 4, style: .continuous)
                        .stroke(selected ? palette.colors.prominentFill : palette.colors.hairlineStrong, lineWidth: 1.5)
                )
                .overlay {
                    if selected {
                        Image(systemName: "checkmark")
                            .font(.system(size: 9.5, weight: .bold))
                            .foregroundStyle(palette.colors.onProminent)
                    }
                }
        } else {
            Circle()
                .fill(selected ? palette.colors.prominentFill : Color.clear)
                .frame(width: 16, height: 16)
                .overlay(
                    Circle()
                        .stroke(selected ? palette.colors.prominentFill : palette.colors.hairlineStrong, lineWidth: 1.5)
                )
                .overlay {
                    if selected {
                        Circle()
                            .fill(palette.colors.onProminent)
                            .frame(width: 5, height: 5)
                    }
                }
        }
    }
}
#endif
