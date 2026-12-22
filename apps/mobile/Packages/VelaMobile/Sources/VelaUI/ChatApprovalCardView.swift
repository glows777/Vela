#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Truth-driven `blocked` Liquid Glass approval card floating above the composer.
/// Renders verbatim `lines: 0` screen capture and submits `herdr.resolveApproval` with
/// `expectedForegroundPid` and `expectedTurn` guards.
struct ChatApprovalCardView: View {
    let snapshot: HerdrApprovalSnapshot
    let isResolving: Bool
    let errorMessage: String?
    let onSelectKeys: ([String]) -> Void
    let onSubmitText: (String) -> Void
    let onOpenTerminal: () -> Void
    let onRefresh: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var replyText = ""

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let parsed = snapshot.parsed

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                VelaStatusMark(state: .blocked, size: 14)
                Text(parsed.title.isEmpty ? VelaL10n.tr("Action Required") : parsed.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(2)
                Spacer(minLength: 6)
                Text(VelaL10n.approvalKindLabel(parsed.kind))
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(colors.blocked)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(colors.blockedSoft, in: Capsule())
            }

            if !parsed.screen.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                ScrollView(.vertical, showsIndicators: true) {
                    Text(parsed.screen)
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkSecondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                }
                .frame(maxHeight: 112)
                .padding(10)
                .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }

            if let errorMessage, !errorMessage.isEmpty {
                HStack(spacing: 6) {
                    Text(errorMessage)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(colors.blocked)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    Button(VelaL10n.r("Refresh"), action: onRefresh)
                        .font(.caption.weight(.bold))
                        .foregroundStyle(colors.ink)
                }
                .padding(8)
                .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            actionControls(parsed: parsed, colors: colors)
        }
        .padding(14)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(colors.blockedRing, lineWidth: 1.2)
        )
        .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.45 : 0.08), radius: 14, y: 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chatApprovalCard")
    }

    @ViewBuilder
    private func actionControls(parsed: HerdrParsedApproval, colors: VelaMonoColors) -> some View {
        switch parsed.mode {
        case .numbered, .confirm:
            let options = parsed.options ?? []
            if !options.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(Array(options.enumerated()), id: \.offset) { idx, option in
                            let isPrimary = option.primary == true || idx == 0
                            Button {
                                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                                onSelectKeys(option.keys)
                            } label: {
                                Text(option.label)
                                    .font(.footnote.weight(.semibold))
                                    .foregroundStyle(isPrimary ? colors.onProminent : colors.ink)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 8)
                                    .background(
                                        isPrimary ? colors.prominentFill : colors.surfaceSubtle,
                                        in: Capsule()
                                    )
                            }
                            .buttonStyle(.plain)
                            .disabled(isResolving)
                            .accessibilityIdentifier("approvalOption_\(idx)")
                        }
                    }
                }
            } else {
                terminalEscapeButton(colors: colors)
            }

        case .textInput:
            HStack(spacing: 8) {
                TextField(VelaL10n.r("Type approval reply…"), text: $replyText)
                    .font(.callout)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .accessibilityIdentifier("approvalTextInput")

                Button {
                    let trimmed = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !trimmed.isEmpty else { return }
                    replyText = ""
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    onSubmitText(trimmed)
                } label: {
                    Image(systemName: "arrow.up")
                        .font(.footnote.weight(.bold))
                        .foregroundStyle(colors.onProminent)
                        .frame(width: 34, height: 34)
                        .background(colors.prominentFill, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(isResolving || replyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityIdentifier("approvalTextSubmit")
            }

        case .inlineTerminal:
            terminalEscapeButton(colors: colors)
        }
    }

    private func terminalEscapeButton(colors: VelaMonoColors) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onOpenTerminal()
        } label: {
            Label(VelaL10n.r("Open Terminal (>_)"), systemImage: "terminal")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(colors.onProminent)
                .frame(maxWidth: .infinity, minHeight: 38)
                .background(colors.prominentFill, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("approvalOpenTerminal")
    }
}
#endif
