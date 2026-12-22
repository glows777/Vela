#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

struct SideChatExchangeItem: Identifiable, Equatable {
    enum Status: Equatable {
        case asking
        case answered
        case failed
        case cancelled
    }

    let id: String
    let requestId: String
    let question: String
    var answer: String = ""
    var error: String?
    var status: Status = .asking
}

struct SideChatCardItem: Identifiable, Equatable {
    let id: String
    var thread: String?
    var via: HerdrSideChatVia?
    var folded: Bool = false
    var exchanges: [SideChatExchangeItem]

    var isAsking: Bool {
        exchanges.contains { $0.status == .asking }
    }

    var hasAnswered: Bool {
        exchanges.contains { $0.status == .answered && !$0.answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }
}

/// Collapsible `/btw` & `/side` floating Liquid Glass card stack above the composer.
struct ChatSideCardStackView: View {
    let cards: [SideChatCardItem]
    let textSize: ChatTextSize
    let onFollowUp: (String, String) -> Void
    let onCancel: (String) -> Void
    let onToggleFold: (String) -> Void
    let onClose: (String) -> Void
    let onAddToInput: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        if !cards.isEmpty {
            let colors = VelaMonoColors.palette(for: colorScheme)
            let folded = cards.filter(\.folded)
            let expanded = cards.filter { !$0.folded }

            VStack(alignment: .leading, spacing: 8) {
                if !folded.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(folded) { card in
                                Button {
                                    onToggleFold(card.id)
                                } label: {
                                    HStack(spacing: 5) {
                                        if card.isAsking {
                                            VelaStatusMark(state: .thinking, size: 11)
                                        } else {
                                            Image(systemName: "arrow.turn.down.right")
                                                .font(.caption2.weight(.bold))
                                                .foregroundStyle(colors.live)
                                        }
                                        Text(card.exchanges.first?.question ?? VelaL10n.tr("Side question"))
                                            .font(.caption.weight(.medium))
                                            .foregroundStyle(colors.ink)
                                            .lineLimit(1)
                                            .frame(maxWidth: 180, alignment: .leading)
                                        if card.exchanges.count > 1 {
                                            Text(verbatim: "\(card.exchanges.count)")
                                                .font(.caption2.monospaced().weight(.bold))
                                                .foregroundStyle(colors.inkSecondary)
                                        }
                                    }
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(colors.surface, in: Capsule())
                                    .overlay(
                                        Capsule().stroke(colors.hairlineStrong, style: StrokeStyle(lineWidth: 0.9, dash: [4, 3]))
                                    )
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }

                ForEach(expanded) { card in
                    ChatSideCardView(
                        card: card,
                        textSize: textSize,
                        onFollowUp: { onFollowUp(card.id, $0) },
                        onCancel: { onCancel(card.id) },
                        onToggleFold: { onToggleFold(card.id) },
                        onClose: { onClose(card.id) },
                        onAddToInput: onAddToInput
                    )
                }
            }
        }
    }
}

private struct ChatSideCardView: View {
    let card: SideChatCardItem
    let textSize: ChatTextSize
    let onFollowUp: (String) -> Void
    let onCancel: () -> Void
    let onToggleFold: () -> Void
    let onClose: () -> Void
    let onAddToInput: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var followText = ""
    @State private var expandedLongAnswer = false
    @State private var copied = false

    private static let maxExchanges = 20

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let latest = card.exchanges.last
        let prior = card.exchanges.dropLast()
        let latestAnswer = latest?.status == .answered ? (latest?.answer ?? "") : ""
        let isTall = latestAnswer.count > 360 || latestAnswer.components(separatedBy: .newlines).count > 6
        let canFollowUp = card.thread != nil && !card.isAsking && card.exchanges.count < Self.maxExchanges

        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "arrow.turn.down.right")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(colors.live)
                Text(VelaL10n.r("Side question"))
                    .font(.caption.weight(.bold))
                    .foregroundStyle(colors.ink)
                if card.via == .summary {
                    Text(VelaL10n.r("via summary"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(colors.inkSecondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(colors.surfaceSubtle, in: Capsule())
                }
                Spacer(minLength: 4)

                if card.isAsking {
                    Button(VelaL10n.r("Cancel"), action: onCancel)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.inkSecondary)
                        .buttonStyle(.plain)
                } else {
                    if card.hasAnswered {
                        Button {
                            let target = latestAnswer.isEmpty
                                ? (card.exchanges.last(where: { $0.status == .answered })?.answer ?? "")
                                : latestAnswer
                            guard !target.isEmpty else { return }
                            UIPasteboard.general.string = target
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            copied = true
                            Task {
                                try? await Task.sleep(for: .milliseconds(1400))
                                await MainActor.run { copied = false }
                            }
                        } label: {
                            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(copied ? colors.live : colors.inkSecondary)
                                .frame(width: 26, height: 26)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(VelaL10n.r("Copy side answer"))
                        .accessibilityIdentifier("sideChatCopy")

                        Button {
                            let answered = card.exchanges
                                .filter { $0.status == .answered }
                                .map { ($0.question, $0.answer) }
                            let quoted = HerdrSlashCommandHelper.quoteSideExchanges(answered)
                            if !quoted.isEmpty {
                                onAddToInput(quoted)
                            }
                        } label: {
                            Image(systemName: "text.insert")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(colors.inkSecondary)
                                .frame(width: 26, height: 26)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(VelaL10n.r("Add to input"))
                        .accessibilityIdentifier("sideChatAddToInput")
                    }

                    Button(action: onToggleFold) {
                        Image(systemName: "chevron.down")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(colors.inkSecondary)
                            .frame(width: 26, height: 26)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(VelaL10n.r("Fold side question"))

                    Button(action: onClose) {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(colors.inkSecondary)
                            .frame(width: 26, height: 26)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(VelaL10n.r("Close side question"))
                    .accessibilityIdentifier("sideChatClose")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(colors.surfaceSubtle.opacity(0.7))

            Divider()

            ScrollView(.vertical, showsIndicators: true) {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(prior)) { ex in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(ex.question)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(colors.inkSecondary)
                            if ex.status == .answered {
                                VelaMarkdownView(markdown: ex.answer, textSize: .small)
                            } else if let err = ex.error {
                                Text(err)
                                    .font(.caption)
                                    .foregroundStyle(colors.blocked)
                            }
                        }
                        .padding(.leading, 8)
                        .overlay(alignment: .leading) {
                            Rectangle().fill(colors.hairlineStrong).frame(width: 2)
                        }
                    }

                    if let latest {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(latest.question)
                                .font(.system(size: textSize.pointSize, weight: .semibold))
                                .foregroundStyle(colors.ink)

                            switch latest.status {
                            case .asking:
                                HStack(spacing: 7) {
                                    VelaStatusMark(state: .thinking, size: 13)
                                    Text(VelaL10n.r("Thinking…"))
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(colors.inkSecondary)
                                }
                            case .answered:
                                VelaMarkdownView(markdown: latest.answer, textSize: textSize)
                                    .frame(maxHeight: (isTall && !expandedLongAnswer) ? 140 : nil, alignment: .top)
                                    .clipped()
                                if isTall {
                                    Button(expandedLongAnswer ? VelaL10n.r("Show less") : VelaL10n.r("Show more")) {
                                        expandedLongAnswer.toggle()
                                    }
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(colors.live)
                                    .buttonStyle(.plain)
                                }
                            case .failed:
                                Text(latest.error ?? VelaL10n.tr("Side question failed."))
                                    .font(.caption)
                                    .foregroundStyle(colors.blocked)
                            case .cancelled:
                                Text(latest.error ?? VelaL10n.tr("Cancelled."))
                                    .font(.caption)
                                    .foregroundStyle(colors.inkTertiary)
                            }
                        }
                    }
                }
                .padding(12)
            }
            .frame(minHeight: 108, maxHeight: 210)

            if canFollowUp {
                Divider()
                HStack(spacing: 8) {
                    TextField(VelaL10n.r("Ask a follow-up…"), text: $followText)
                        .font(.caption)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(colors.surfaceSubtle, in: Capsule())
                        .accessibilityIdentifier("sideChatFollowUpInput")

                    Button {
                        let trimmed = followText.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmed.isEmpty else { return }
                        followText = ""
                        onFollowUp(trimmed)
                    } label: {
                        Image(systemName: "arrow.up")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(colors.onProminent)
                            .frame(width: 26, height: 26)
                            .background(colors.prominentFill, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(followText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("sideChatFollowUpSend")
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
            }
        }
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .stroke(colors.hairlineStrong, style: StrokeStyle(lineWidth: 1, dash: [5, 4]))
        )
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("sideChatCard")
    }
}
#endif
