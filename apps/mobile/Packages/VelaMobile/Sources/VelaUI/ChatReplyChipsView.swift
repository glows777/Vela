#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Compact tactile quick-reply suggestion chips rendered above an idle Composer.
/// Tap sends immediately; long-press context menu fills into the Composer for editing.
struct ChatReplyChipsView: View {
    let chips: [String]
    let disabled: Bool
    let onSend: (String) -> Void
    let onEdit: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(Array(chips.prefix(3).enumerated()), id: \.offset) { idx, chip in
                    Button {
                        guard !disabled else { return }
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onSend(chip)
                    } label: {
                        HStack(spacing: 5) {
                            if idx == 0 {
                                Image(systemName: "sparkles")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(colors.live)
                            }
                            Text(verbatim: chip)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(colors.ink)
                                .lineLimit(1)
                                .truncationMode(.tail)
                                .frame(maxWidth: 240, alignment: .leading)
                            Image(systemName: "arrow.up")
                                .font(.system(size: 9, weight: .bold))
                                .foregroundStyle(colors.inkTertiary)
                                .frame(width: 16, height: 16)
                                .background(colors.surfaceSubtle, in: Circle())
                        }
                        .padding(.leading, 10)
                        .padding(.trailing, 6)
                        .padding(.vertical, 6)
                        .background(colors.surface, in: Capsule())
                        .overlay(
                            Capsule()
                                .stroke(colors.hairlineStrong, lineWidth: 0.75)
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(disabled)
                    .contextMenu {
                        Button {
                            onEdit(chip)
                        } label: {
                            Label(VelaL10n.r("Edit in Composer"), systemImage: "pencil")
                        }
                    }
                    .accessibilityLabel(VelaL10n.r("Quick reply: \(chip)"))
                    .accessibilityIdentifier("replySuggestionChip_\(idx)")
                }
            }
            .padding(.horizontal, 2)
        }
        .accessibilityIdentifier("replySuggestionsBar")
    }
}
#endif
