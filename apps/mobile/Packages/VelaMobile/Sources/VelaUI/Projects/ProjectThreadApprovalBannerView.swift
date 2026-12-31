#if os(iOS)
import SwiftUI
import VelaProtocol

/// Renders the `409` optimistic-lock conflict notice and versioned `Ask` approval card
/// for `ProjectThreadDetailView` (shared between `Messages` overlay and `Session` dock).
struct ProjectThreadApprovalBannerView: View {
    let conflictNotice: String?
    let approval: ProjectThreadApproval?
    let isResolvingApproval: Bool
    let approvalError: String?
    let onDismissConflict: () -> Void
    let onAction: (HerdrApprovalAction) -> Void
    let onOpenTerminal: () -> Void
    let onRefresh: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        if let conflictNotice {
            VelaErrorBanner(
                message: conflictNotice,
                layout: .compactCard,
                showDot: false,
                leadingSystemImage: "exclamationmark.triangle.fill",
                onDismiss: onDismissConflict
            )
            .accessibilityIdentifier("threadApprovalConflictBanner")
        }

        if let approval {
            VStack(alignment: .trailing, spacing: 4) {
                Text(verbatim: "v\(approval.version)")
                    .font(.caption2.monospaced().weight(.semibold))
                    .monospacedDigit()
                    .foregroundStyle(colors.inkTertiary)
                    .padding(.horizontal, 6)

                ChatApprovalCardView(
                    snapshot: approval.snapshot,
                    isResolving: isResolvingApproval,
                    errorMessage: approvalError,
                    onAction: onAction,
                    onOpenTerminal: onOpenTerminal,
                    onRefresh: onRefresh
                )
            }
        }
    }
}

/// Bottom `Steer this thread…` composer row for `ProjectThreadDetailView` `Session` mode.
struct ProjectThreadSteerComposerView: View {
    @Binding var draft: String
    let isSteering: Bool
    let isConnected: Bool
    let onSend: () -> Void

    @Environment(\.locale) private var locale

    var body: some View {
        VelaInlinePromptComposer(
            draft: $draft,
            placeholder: VelaL10n.r("Steer this thread…", locale: locale),
            isSubmitting: isSteering,
            isDisabled: !isConnected,
            inputAccessibilityId: "threadSteerInput",
            sendAccessibilityLabel: VelaL10n.r("Send guidance", locale: locale),
            sendAccessibilityId: "threadSteerSendButton",
            onSend: onSend
        )
    }
}

/// Compact native Todo progress pill (`○ N/M`) displayed above `Session` transcript turns.
struct ProjectThreadTodoPillRowView: View {
    let pillText: String
    let onTap: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        HStack {
            Button(action: onTap) {
                HStack(spacing: 5) {
                    Image(systemName: "circle")
                        .font(.system(size: 8, weight: .bold))
                    Text(VelaL10n.r("Tasks \(pillText)", locale: locale))
                        .font(.caption.monospaced().weight(.semibold))
                        .monospacedDigit()
                }
                .foregroundStyle(colors.inkSecondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(colors.surface, in: Capsule())
                .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("threadDetailTodoPill")
            Spacer()
        }
    }
}

/// Loading / empty placeholder for `ProjectThreadDetailView` `Session` mode.
struct ProjectThreadEmptySessionView: View {
    let isLoading: Bool

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        if isLoading {
            VelaLoadingStateRow(
                message: VelaL10n.r("Loading thread…", locale: locale),
                verticalPadding: 40
            )
        } else {
            Text(VelaL10n.r("No messages yet. Steer this thread below to send guidance.", locale: locale))
                .font(.subheadline)
                .foregroundStyle(colors.inkSecondary)
                .padding(.vertical, 24)
        }
    }
}
#endif
