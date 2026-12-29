#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// System-turn view in `ChatStageView` rendering collapsible `"Context compacted"` dividers,
/// TUI slash-echo / Claude `:local-cmd` command cards, and clean fallback system notices.
struct ChatSystemNoticeTurnView: View {
    let turn: CanonicalTurn
    let textSize: ChatTextSize
    var onSwitchToTerminal: (() -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @State private var compactedExpanded = false
    @State private var copied = false

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let msg = turn.message

        if let compacted = HerdrTranscriptNoticeParser.parseCompacted(
            id: msg.id,
            role: msg.role,
            text: msg.text
        ) {
            compactedDivider(compacted, colors: colors)
        } else if let echo = HerdrTranscriptNoticeParser.parseCommandEcho(
            id: msg.id,
            role: msg.role,
            text: msg.text
        ) {
            commandEchoCard(echo, colors: colors)
        } else {
            let trimmed = msg.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                HStack(spacing: 8) {
                    Rectangle().fill(colors.hairline).frame(height: 0.75)
                    Text(verbatim: trimmed)
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkSecondary)
                        .lineLimit(2)
                    Rectangle().fill(colors.hairline).frame(height: 0.75)
                }
                .padding(.vertical, 4)
            }
        }
    }

    @ViewBuilder
    private func compactedDivider(_ notice: HerdrCompactedNotice, colors: VelaMonoColors) -> some View {
        if notice.summary.isEmpty {
            HStack(spacing: 10) {
                Rectangle().fill(colors.hairline).frame(height: 0.75)
                Text(VelaL10n.r("Context compacted", locale: locale))
                    .font(.caption2.monospaced())
                    .foregroundStyle(colors.inkTertiary)
                Rectangle().fill(colors.hairline).frame(height: 0.75)
            }
            .padding(.vertical, 4)
            .accessibilityIdentifier("compactedDivider_\(notice.id)")
        } else {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 10) {
                    Rectangle().fill(colors.hairline).frame(height: 0.75)
                    Button {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            compactedExpanded.toggle()
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: compactedExpanded ? "chevron.down" : "chevron.right")
                                .font(.system(size: 9, weight: .bold))
                                .foregroundStyle(colors.inkTertiary)
                            Text(VelaL10n.r("Context compacted", locale: locale))
                                .font(.caption2.monospaced().weight(.medium))
                                .foregroundStyle(colors.inkSecondary)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(colors.surface, in: Capsule())
                        .overlay(Capsule().stroke(colors.hairline, lineWidth: 0.75))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("compactedDividerToggle_\(notice.id)")
                    Rectangle().fill(colors.hairline).frame(height: 0.75)
                }

                if compactedExpanded {
                    Text(verbatim: notice.summary)
                        .font(.system(size: max(12, textSize.pointSize - 1.5)))
                        .foregroundStyle(colors.inkSecondary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                        .background(colors.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .stroke(colors.hairline, lineWidth: 0.75)
                        )
                        .accessibilityIdentifier("compactedSummary_\(notice.id)")
                }
            }
            .padding(.vertical, 4)
        }
    }

    @ViewBuilder
    private func commandEchoCard(_ echo: HerdrCommandEchoNotice, colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "terminal")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(colors.inkTertiary)
                Text(verbatim: echo.command)
                    .font(.caption.monospaced().weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                Text(VelaL10n.r("Terminal output", locale: locale))
                    .font(.caption2)
                    .foregroundStyle(colors.inkTertiary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if !echo.output.isEmpty {
                    Button {
                        UIPasteboard.general.string = echo.output
                        copied = true
                        Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(1500))
                            copied = false
                        }
                    } label: {
                        Text(copied ? VelaL10n.r("Copied", locale: locale) : VelaL10n.r("Copy", locale: locale))
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(colors.inkSecondary)
                    }
                    .buttonStyle(.plain)
                }
                if echo.isEphemeral, let onSwitchToTerminal {
                    Button(action: onSwitchToTerminal) {
                        Text(VelaL10n.r("Open Terminal", locale: locale))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(colors.inkSecondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(colors.surfaceSubtle)

            Rectangle().fill(colors.hairline).frame(height: 0.75)

            if echo.output.isEmpty {
                Text(VelaL10n.r("Command ran in terminal without visible output.", locale: locale))
                    .font(.caption)
                    .foregroundStyle(colors.inkSecondary)
                    .padding(12)
            } else {
                Text(verbatim: echo.output)
                    .font(.system(size: max(11.5, textSize.pointSize - 2), design: .monospaced))
                    .foregroundStyle(colors.ink)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(12)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
        .accessibilityIdentifier("commandEchoCard_\(echo.id)")
    }
}

/// Mono / Paper & Ink structured Q&A result card for `AskUserQuestion`, `ask_question`, and `ask`
/// tool calls on iOS 26.
struct ChatAskQuestionCardView: View {
    let card: HerdrAskCardData
    let textSize: ChatTextSize

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let singleHeader = card.rows.count == 1 ? card.rows.first?.question.header : nil
        let isWaiting = card.state == .waiting

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "questionmark.bubble")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.live)
                Text(
                    card.rows.count > 1
                        ? VelaL10n.r("Questions", locale: locale)
                        : VelaL10n.r("Question", locale: locale)
                )
                .font(.caption.weight(.bold))
                .foregroundStyle(colors.ink)
                if let singleHeader {
                    chipView(singleHeader, colors: colors)
                }
                Spacer(minLength: 6)
                stateBadge(colors: colors)
            }

            ForEach(Array(card.rows.enumerated()), id: \.offset) { idx, row in
                if idx > 0 {
                    Rectangle().fill(colors.hairline).frame(height: 0.75)
                }
                questionBlock(
                    row: row,
                    index: idx,
                    total: card.rows.count,
                    showHeader: card.rows.count > 1,
                    isWaiting: isWaiting,
                    colors: colors
                )
            }

            if let err = card.errorText, !err.isEmpty {
                Text(verbatim: err)
                    .font(.caption2)
                    .foregroundStyle(colors.inkSecondary)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(colors.hairlineStrong, lineWidth: 0.75)
        )
        .accessibilityIdentifier("askQuestionCard_\(card.id)")
    }

    @ViewBuilder
    private func stateBadge(colors: VelaMonoColors) -> some View {
        switch card.state {
        case .answered:
            HStack(spacing: 4) {
                Image(systemName: "checkmark")
                    .font(.system(size: 10, weight: .bold))
                Text(VelaL10n.r("Answered", locale: locale))
                    .font(.caption2.monospaced().weight(.semibold))
            }
            .foregroundStyle(colors.live)
        case .waiting:
            HStack(spacing: 5) {
                VelaStatusMark(state: .working, size: 11)
                Text(VelaL10n.r("Waiting…", locale: locale))
                    .font(.caption2.monospaced().weight(.medium))
                    .foregroundStyle(colors.ink)
            }
        case .dismissed:
            Text(VelaL10n.r("Dismissed", locale: locale))
                .font(.caption2.monospaced())
                .foregroundStyle(colors.inkTertiary)
        case .unanswered:
            Text(VelaL10n.r("Unanswered", locale: locale))
                .font(.caption2.monospaced())
                .foregroundStyle(colors.inkTertiary)
        }
    }

    @ViewBuilder
    private func questionBlock(
        row: HerdrAskCardQuestionRow,
        index: Int,
        total: Int,
        showHeader: Bool,
        isWaiting: Bool,
        colors: VelaMonoColors
    ) -> some View {
        let selectedSet = Set(row.selected)

        VStack(alignment: .leading, spacing: 7) {
            if total > 1 || (showHeader && row.question.header != nil) || row.question.multiSelect {
                HStack(spacing: 6) {
                    if total > 1 {
                        Text(verbatim: "\(index + 1)/\(total)")
                            .font(.caption2.monospaced())
                            .foregroundStyle(colors.inkTertiary)
                    }
                    if showHeader, let header = row.question.header {
                        chipView(header, colors: colors)
                    }
                    if row.question.multiSelect {
                        Text(VelaL10n.r("Multi-select", locale: locale))
                            .font(.caption2.monospaced())
                            .foregroundStyle(colors.inkSecondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    }
                }
            }

            Text(verbatim: row.question.question)
                .font(.system(size: max(13, textSize.pointSize - 0.5), weight: .semibold))
                .foregroundStyle(colors.ink)
                .fixedSize(horizontal: false, vertical: true)

            if !row.question.options.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(Array(row.question.options.enumerated()), id: \.offset) { optIdx, opt in
                        let isSelected = selectedSet.contains(opt.label)
                        HStack(alignment: .top, spacing: 8) {
                            Group {
                                if isSelected {
                                    Image(systemName: "checkmark")
                                        .font(.system(size: 10, weight: .bold))
                                        .foregroundStyle(colors.live)
                                } else {
                                    Text(verbatim: "\(optIdx + 1)")
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(colors.inkTertiary)
                                }
                            }
                            .frame(width: 14, alignment: .center)
                            .padding(.top, 2)

                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(verbatim: opt.displayLabel)
                                        .font(.system(size: max(12.5, textSize.pointSize - 1.5), weight: isSelected ? .semibold : .regular))
                                        .foregroundStyle(isSelected || isWaiting ? colors.ink : colors.inkSecondary)
                                    if opt.recommended {
                                        Text(VelaL10n.r("Recommended", locale: locale))
                                            .font(.system(size: 10, design: .monospaced))
                                            .foregroundStyle(colors.inkSecondary)
                                            .padding(.horizontal, 5)
                                            .padding(.vertical, 1)
                                            .background(colors.surface, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                                            .overlay(
                                                RoundedRectangle(cornerRadius: 4, style: .continuous)
                                                    .stroke(colors.hairline, lineWidth: 0.5)
                                            )
                                    }
                                }
                                if let desc = opt.description {
                                    Text(verbatim: desc)
                                        .font(.caption2)
                                        .foregroundStyle(colors.inkTertiary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(
                            isSelected ? colors.liveSoft : colors.surfaceSubtle.opacity(isWaiting ? 0.85 : 0.55),
                            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .stroke(isSelected ? colors.live.opacity(0.45) : colors.hairline.opacity(isWaiting ? 0.8 : 0.35), lineWidth: 0.75)
                        )
                    }
                }
            }

            if !row.custom.isEmpty {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "checkmark")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(colors.live)
                        .frame(width: 14, alignment: .center)
                        .padding(.top, 2)
                    Text(VelaL10n.r("Custom", locale: locale))
                        .font(.system(size: 10, weight: .semibold, design: .monospaced))
                        .foregroundStyle(colors.live)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 2)
                        .background(colors.surface, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                    Text(verbatim: row.custom)
                        .font(.system(size: max(12.5, textSize.pointSize - 1.5), weight: .semibold))
                        .foregroundStyle(colors.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(colors.liveSoft, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(colors.live.opacity(0.45), lineWidth: 0.75)
                )
            }
        }
    }

    private func chipView(_ text: String, colors: VelaMonoColors) -> some View {
        Text(verbatim: text)
            .font(.caption2.monospaced().weight(.medium))
            .foregroundStyle(colors.inkSecondary)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
    }
}
#endif
