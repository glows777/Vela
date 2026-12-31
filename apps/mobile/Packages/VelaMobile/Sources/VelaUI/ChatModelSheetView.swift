#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Concentric Liquid Glass modal sheet for live Model, Reasoning Effort, and Execution Mode
/// control matching Desktop `use-herdr-model.ts` (write-gated with `Switch in Terminal` fallback).
struct ChatModelSheetView: View {
    let modelState: HerdrModelState?
    let currentModel: String?
    let currentEffort: String?
    let currentMode: String?
    let isLoading: Bool
    let isApplying: Bool
    let errorMessage: String?
    let onApply: (HerdrModelChange) -> Void
    let onRefresh: () -> Void
    let onSwitchInTerminal: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if let errorMessage, !errorMessage.isEmpty {
                        VelaErrorBanner(
                            message: errorMessage,
                            showRing: false,
                            actionTitle: VelaL10n.r("Retry"),
                            onAction: onRefresh
                        )
                    }

                    if isLoading && modelState == nil {
                        VelaLoadingStateRow(
                            message: VelaL10n.r("Loading model controls…"),
                            verticalPadding: 28
                        )
                    } else if let state = modelState {
                        if let hint = state.terminalHint, !hint.isEmpty {
                            terminalHintCard(hint: hint, colors: colors)
                        }

                        if !state.models.isEmpty {
                            modelsSection(state: state, colors: colors)
                        }

                        let efforts = activeEfforts(for: state)
                        if !efforts.isEmpty {
                            effortsSection(state: state, efforts: efforts, colors: colors)
                        }

                        if !state.modes.isEmpty {
                            modesSection(state: state, colors: colors)
                        }

                        if state.capabilities.model != .live
                            || state.capabilities.effort != .live
                            || state.capabilities.mode != .live
                        {
                            Button {
                                dismiss()
                                onSwitchInTerminal()
                            } label: {
                                Label(VelaL10n.r("Switch in Terminal (>_)"), systemImage: "terminal")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(colors.ink)
                                    .frame(maxWidth: .infinity, minHeight: 44)
                            }
                            .buttonStyle(.glass)
                            .accessibilityIdentifier("modelSheetSwitchTerminal")
                        }
                    } else {
                        ContentUnavailableView(
                            VelaL10n.r("Model Control Unavailable"),
                            systemImage: "slider.horizontal.3",
                            description: Text(VelaL10n.r("This session does not expose live model controls. Use the interactive terminal to switch models."))
                        )
                        Button {
                            dismiss()
                            onSwitchInTerminal()
                        } label: {
                            Label(VelaL10n.r("Open Terminal (>_)"), systemImage: "terminal")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(colors.onProminent)
                                .frame(maxWidth: .infinity, minHeight: 44)
                        }
                        .buttonStyle(.glassProminent)
                        .tint(colors.prominentFill)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .background(colors.canvas.ignoresSafeArea())
            .scrollEdgeEffectStyle(.soft, for: .all)
            .navigationTitle(VelaL10n.r("Model & Mode"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Done")) { dismiss() }
                        .accessibilityIdentifier("modelSheetDone")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    if isApplying {
                        ProgressView().controlSize(.small)
                    } else {
                        Button {
                            onRefresh()
                        } label: {
                            Image(systemName: "arrow.clockwise")
                        }
                        .accessibilityLabel(VelaL10n.r("Refresh model options"))
                    }
                }
            }
        }
        .presentationCornerRadius(36)
        .accessibilityIdentifier("chatModelSheet")
    }

    private func modelsSection(state: HerdrModelState, colors: VelaMonoColors) -> some View {
        let filtered = HerdrChatHelpers.filterModels(state.models, query: query)
        let writable = state.capabilities.model == .live

        return VStack(alignment: .leading, spacing: 10) {
            sectionCaption(VelaL10n.tr("Model"), capability: state.capabilities.model, colors: colors)

            if state.models.count > 5 {
                TextField(VelaL10n.r("Filter models…"), text: $query)
                    .font(.callout)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .velaMonoCard(colors: colors, cornerRadius: 14)
            }

            selectableOptionCard(
                items: filtered,
                writable: writable,
                colors: colors,
                idPrefix: "modelChoice_",
                title: { $0.label },
                subtitle: { $0.label != $0.id ? $0.id : nil },
                isSelected: { currentModel == $0.id },
                dimWhenReadOnly: true,
                onSelect: { onApply(.model($0.id)) }
            )
        }
    }

    private func effortsSection(state: HerdrModelState, efforts: [String], colors: VelaMonoColors) -> some View {
        let writable = state.capabilities.effort == .live
        return VStack(alignment: .leading, spacing: 8) {
            sectionCaption(VelaL10n.tr("Reasoning Effort"), capability: state.capabilities.effort, colors: colors)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(efforts, id: \.self) { effort in
                        let selected = currentEffort == effort
                        Button {
                            guard writable, !isApplying, !selected else { return }
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onApply(.effort(effort))
                        } label: {
                            Text(VelaL10n.effortLabel(effort))
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(selected ? colors.onProminent : colors.ink)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 8)
                                .background(
                                    selected ? colors.prominentFill : colors.surface,
                                    in: Capsule()
                                )
                                .overlay(
                                    Capsule().stroke(selected ? Color.clear : colors.hairline, lineWidth: 0.75)
                                )
                        }
                        .buttonStyle(.plain)
                        .disabled(!writable || isApplying)
                        .accessibilityIdentifier("effortChoice_\(effort)")
                    }
                }
            }
        }
    }

    private func modesSection(state: HerdrModelState, colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionCaption(VelaL10n.tr("Execution Mode"), capability: state.capabilities.mode, colors: colors)
            selectableOptionCard(
                items: state.modes,
                writable: state.capabilities.mode == .live,
                colors: colors,
                idPrefix: "modeChoice_",
                title: { VelaL10n.modeLabel(id: $0.id, fallback: $0.label) },
                subtitle: { _ in nil },
                isSelected: { currentMode == $0.id },
                dimWhenReadOnly: false,
                onSelect: { onApply(.mode($0.id)) }
            )
        }
    }

    private func selectableOptionCard<Item: Identifiable>(
        items: [Item],
        writable: Bool,
        colors: VelaMonoColors,
        idPrefix: String,
        title: @escaping (Item) -> String,
        subtitle: @escaping (Item) -> String?,
        isSelected: @escaping (Item) -> Bool,
        dimWhenReadOnly: Bool,
        onSelect: @escaping (Item) -> Void
    ) -> some View where Item.ID == String {
        VStack(spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                let selected = isSelected(item)
                Button {
                    guard writable, !isApplying, !selected else { return }
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    onSelect(item)
                } label: {
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(title(item))
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(colors.ink)
                                .lineLimit(1)
                            if let sub = subtitle(item) {
                                Text(sub)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(colors.inkTertiary)
                                    .lineLimit(1)
                            }
                        }
                        Spacer()
                        if selected {
                            Image(systemName: "checkmark")
                                .font(.footnote.weight(.bold))
                                .foregroundStyle(colors.live)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 11)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!writable || isApplying)
                .opacity(dimWhenReadOnly && !writable ? 0.65 : 1.0)
                .accessibilityIdentifier("\(idPrefix)\(item.id)")

                if idx < items.count - 1 {
                    Divider().padding(.leading, 14)
                }
            }
        }
        .velaMonoCard(colors: colors, cornerRadius: 20)
    }

    private func terminalHintCard(hint: String, colors: VelaMonoColors) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "terminal")
                .font(.caption)
                .foregroundStyle(colors.inkSecondary)
            Text(hint)
                .font(.caption)
                .foregroundStyle(colors.inkSecondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .velaMonoCard(colors: colors, cornerRadius: 16)
    }

    private func sectionCaption(
        _ title: String,
        capability: HerdrControlCapability,
        colors: VelaMonoColors
    ) -> some View {
        HStack {
            Text(title.uppercased())
                .font(.caption.weight(.bold))
                .tracking(0.7)
                .foregroundStyle(colors.inkTertiary)
            Spacer()
            if capability == .terminalOnly {
                Text(VelaL10n.r("Terminal only"))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
            } else if capability == .unsupported {
                Text(VelaL10n.r("Read-only"))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(colors.inkTertiary)
            }
        }
        .padding(.horizontal, 4)
    }

    private func activeEfforts(for state: HerdrModelState) -> [String] {
        if let active = state.models.first(where: { $0.id == currentModel }),
            let efforts = active.efforts
        {
            return efforts
        }
        return state.efforts
    }
}
#endif
