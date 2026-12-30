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
            HStack(spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(colors.blocked)
                Text(verbatim: conflictNotice)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(colors.blocked)
                Spacer()
                Button(VelaL10n.r("Dismiss", locale: locale), action: onDismissConflict)
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(colors.ink)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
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
#endif
