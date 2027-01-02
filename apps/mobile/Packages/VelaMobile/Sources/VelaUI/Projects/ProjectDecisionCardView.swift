#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Native iOS 26 SwiftUI structured 80/20 decision card (`0 WKWebView`) rendered below
/// channel messages carrying `message.decisions` and inline inside Overview `Pending Decisions`.
public struct ProjectDecisionCardView: View {
    public let messageId: String
    public let decisions: [ProjectDecisionPrompt]
    public let resolution: ProjectDecisionResolution?
    public let compact: Bool
    public let isSubmitting: Bool
    public let isDisabled: Bool
    public let onSubmit: ((String, [ProjectDecisionSelection]) async throws -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    @State private var selectedById: [String: [String]] = [:]
    @State private var localBusy = false
    @State private var errorMessage: String?

    public init(
        messageId: String,
        decisions: [ProjectDecisionPrompt],
        resolution: ProjectDecisionResolution? = nil,
        compact: Bool = false,
        isSubmitting: Bool = false,
        isDisabled: Bool = false,
        onSubmit: ((String, [ProjectDecisionSelection]) async throws -> Void)? = nil
    ) {
        self.messageId = messageId
        self.decisions = decisions
        self.resolution = resolution
        self.compact = compact
        self.isSubmitting = isSubmitting
        self.isDisabled = isDisabled
        self.onSubmit = onSubmit
    }

    private var effectiveBusy: Bool {
        isSubmitting || localBusy
    }

    private var answeredCount: Int {
        decisions.reduce(0) { count, prompt in
            count + ((selectedById[prompt.id]?.isEmpty == false) ? 1 : 0)
        }
    }

    private var allAnswered: Bool {
        !decisions.isEmpty && answeredCount == decisions.count
    }

    private var selectedKeysSummary: String {
        decisions.flatMap { selectedById[$0.id] ?? [] }.joined(separator: " · ")
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        Group {
            if decisions.isEmpty {
                EmptyView()
            } else if let resolution {
                settledCard(resolution: resolution, colors: colors)
            } else {
                pendingCard(colors: colors)
            }
        }
        .onChange(of: messageId) { _, _ in
            selectedById = [:]
            errorMessage = nil
        }
    }

    // MARK: - Settled Read-Only State

    private func settledCard(
        resolution: ProjectDecisionResolution,
        colors: VelaMonoColors
    ) -> some View {
        let badges = resolvedBadges(for: resolution)
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "checkmark.circle.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.live)
                Text(VelaL10n.r("Decided", locale: locale))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.live)
                Spacer(minLength: 4)
            }

            VStack(alignment: .leading, spacing: 4) {
                ForEach(badges, id: \.id) { badge in
                    HStack(spacing: 6) {
                        Text(verbatim: badge.key)
                            .font(.caption2.monospaced().weight(.bold))
                            .foregroundStyle(colors.inkSecondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .velaCapsulePill(
                                fill: colors.surfaceSubtle,
                                border: colors.hairline,
                                lineWidth: 0.5
                            )
                        if badge.label != badge.key {
                            Text(verbatim: badge.label)
                                .font(.caption)
                                .foregroundStyle(colors.ink)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            }
        }
        .padding(.horizontal, compact ? 10 : 12)
        .padding(.vertical, compact ? 8 : 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .velaMonoCard(colors: colors, cornerRadius: compact ? 10 : 14, fill: colors.surfaceSubtle, lineWidth: 0.5)
        .accessibilityIdentifier("projectDecisionCardResolved_\(messageId)")
    }

    private func resolvedBadges(
        for resolution: ProjectDecisionResolution
    ) -> [(id: String, key: String, label: String)] {
        decisions.flatMap { prompt in
            let chosen = resolution.selections[prompt.id] ?? []
            let byKey = Dictionary(
                prompt.options.map { ($0.key, $0) },
                uniquingKeysWith: { first, _ in first }
            )
            return chosen.map { key in
                (id: "\(prompt.id):\(key)", key: key, label: byKey[key]?.label ?? key)
            }
        }
    }

    // MARK: - Active Pending State

    private func pendingCard(colors: VelaMonoColors) -> some View {
        let cardContent = VStack(alignment: .leading, spacing: compact ? 10 : 12) {
            if !compact {
                HStack(spacing: 6) {
                    Image(systemName: "checklist")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.inkSecondary)
                    Text(VelaL10n.r("Decision needed", locale: locale))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.ink)
                    Spacer(minLength: 4)
                    if decisions.count > 1 {
                        Text(verbatim: "\(answeredCount)/\(decisions.count)")
                            .font(.caption2.monospaced().weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(colors.inkTertiary)
                    }
                }
            }

            ForEach(decisions) { prompt in
                questionBlock(prompt, colors: colors)
            }

            if let errorMessage {
                VelaErrorBanner(message: errorMessage, layout: .compactCard, showDot: false)
            }

            HStack(spacing: 10) {
                Group {
                    if !selectedKeysSummary.isEmpty {
                        Text(
                            verbatim: compact && decisions.count > 1 && !allAnswered
                                ? "\(selectedKeysSummary) · \(answeredCount)/\(decisions.count)"
                                : selectedKeysSummary
                        )
                            .font(.caption.monospaced().weight(.medium))
                            .foregroundStyle(colors.inkSecondary)
                    } else if decisions.count > 1 {
                        Text(VelaL10n.r("\(answeredCount) of \(decisions.count) selected", locale: locale))
                            .font(.caption)
                            .foregroundStyle(colors.inkTertiary)
                    } else {
                        Text(VelaL10n.r("Select an option to confirm", locale: locale))
                            .font(.caption)
                            .foregroundStyle(colors.inkTertiary)
                    }
                }
                .lineLimit(1)

                Spacer(minLength: 4)

                Button {
                    Task { await submitSelections() }
                } label: {
                    HStack(spacing: 6) {
                        if effectiveBusy {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(colors.onProminent)
                        }
                        Text(VelaL10n.r("Confirm", locale: locale))
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(colors.onProminent)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 7)
                    .background(
                        allAnswered && !effectiveBusy && !isDisabled && onSubmit != nil
                            ? colors.prominentFill
                            : colors.hairlineStrong,
                        in: Capsule()
                    )
                }
                .buttonStyle(.plain)
                .disabled(!allAnswered || effectiveBusy || isDisabled || onSubmit == nil)
                .accessibilityIdentifier("projectDecisionConfirm_\(messageId)")
            }
        }

        return Group {
            if compact {
                cardContent
            } else {
                cardContent
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .velaMonoCard(colors: colors, cornerRadius: 16, border: colors.hairlineStrong)
            }
        }
        .accessibilityIdentifier("projectDecisionCard_\(messageId)")
    }

    private func questionBlock(_ prompt: ProjectDecisionPrompt, colors: VelaMonoColors) -> some View {
        let chosen = selectedById[prompt.id] ?? []
        return VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(verbatim: prompt.question)
                    .font((compact ? Font.caption : Font.subheadline).weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                if prompt.multiSelect == true {
                    Text(VelaL10n.r("Multi-select", locale: locale))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(colors.inkTertiary)
                }
            }

            VStack(spacing: 6) {
                ForEach(prompt.options) { option in
                    let isSelected = chosen.contains(option.key)
                    Button {
                        toggleOption(prompt: prompt, key: option.key)
                    } label: {
                        HStack(spacing: 8) {
                            Text(verbatim: option.key)
                                .font(.caption2.monospaced().weight(.bold))
                                .foregroundStyle(isSelected ? colors.onProminent : colors.inkSecondary)
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(
                                    isSelected ? colors.prominentFill : colors.surfaceSubtle,
                                    in: Capsule()
                                )

                            Text(verbatim: option.label)
                                .font(compact ? .caption : .subheadline)
                                .foregroundStyle(colors.ink)
                                .multilineTextAlignment(.leading)
                                .fixedSize(horizontal: false, vertical: true)

                            Spacer(minLength: 4)

                            if option.recommended == true {
                                Text(VelaL10n.r("Recommended", locale: locale))
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(colors.inkSecondary)
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .velaCapsulePill(
                                        fill: colors.surfaceSubtle,
                                        border: colors.hairline,
                                        lineWidth: 0.5
                                    )
                            }

                            if isSelected {
                                Image(systemName: "checkmark")
                                    .font(.caption.weight(.bold))
                                    .foregroundStyle(colors.ink)
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, compact ? 7 : 9)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .velaMonoCard(
                            colors: colors,
                            cornerRadius: 12,
                            fill: isSelected ? colors.surfaceSubtle : colors.surface,
                            border: isSelected ? colors.ink : colors.hairline,
                            lineWidth: isSelected ? 1 : 0.75
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(effectiveBusy || isDisabled || onSubmit == nil)
                    .accessibilityIdentifier("projectDecisionOption_\(prompt.id)_\(option.key)")
                }
            }
        }
    }

    private func toggleOption(prompt: ProjectDecisionPrompt, key: String) {
        guard !effectiveBusy, !isDisabled, resolution == nil else { return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        errorMessage = nil
        var current = selectedById[prompt.id] ?? []
        if prompt.multiSelect == true {
            if let idx = current.firstIndex(of: key) {
                current.remove(at: idx)
            } else {
                current.append(key)
            }
        } else {
            current = [key]
        }
        selectedById[prompt.id] = current
    }

    private func submitSelections() async {
        guard let onSubmit, allAnswered, !effectiveBusy, !isDisabled, resolution == nil else { return }
        let payload = decisions.map { prompt in
            ProjectDecisionSelection(
                decisionId: prompt.id,
                optionKeys: selectedById[prompt.id] ?? []
            )
        }
        localBusy = true
        errorMessage = nil
        defer { localBusy = false }
        do {
            try await onSubmit(messageId, payload)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            let trimmed = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
            errorMessage = trimmed.isEmpty
                ? VelaL10n.tr("Failed to submit decision.", locale: locale)
                : trimmed
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }
}
#endif
