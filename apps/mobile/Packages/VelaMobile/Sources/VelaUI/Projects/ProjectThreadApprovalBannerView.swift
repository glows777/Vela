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

/// Top error bar surfacing steer, message, or resolve failures in `ProjectThreadDetailView`.
struct ProjectThreadActionErrorBarView: View {
    let message: String
    let onDismiss: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        HStack(spacing: 8) {
            VelaStatusDot(state: .blocked, size: 7)
            Text(verbatim: message)
                .font(.caption.weight(.medium))
                .foregroundStyle(colors.blocked)
                .lineLimit(2)
            Spacer(minLength: 4)
            Button(VelaL10n.r("Dismiss", locale: locale), action: onDismiss)
                .font(.caption2.weight(.bold))
                .foregroundStyle(colors.ink)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(colors.blockedSoft)
        .accessibilityIdentifier("threadActionErrorBanner")
    }
}

/// Bottom `Steer this thread…` composer row for `ProjectThreadDetailView` `Session` mode.
struct ProjectThreadSteerComposerView: View {
    @Binding var draft: String
    let isSteering: Bool
    let isConnected: Bool
    let onSend: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let isEmpty = draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

        HStack(alignment: .bottom, spacing: 8) {
            TextField(
                VelaL10n.r("Steer this thread…", locale: locale),
                text: $draft,
                axis: .vertical
            )
            .font(.callout)
            .lineLimit(1...4)
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(colors.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(colors.hairlineStrong, lineWidth: 0.75)
            )
            .accessibilityIdentifier("threadSteerInput")

            Button(action: onSend) {
                Group {
                    if isSteering {
                        ProgressView().controlSize(.mini).tint(colors.onProminent)
                    } else {
                        Image(systemName: "arrow.up")
                            .font(.footnote.weight(.bold))
                            .foregroundStyle(colors.onProminent)
                    }
                }
                .frame(width: 36, height: 36)
                .background(isEmpty ? colors.inkTertiary : colors.prominentFill, in: Circle())
            }
            .buttonStyle(.plain)
            .disabled(isSteering || !isConnected || isEmpty)
            .accessibilityLabel(VelaL10n.r("Send guidance", locale: locale))
            .accessibilityIdentifier("threadSteerSendButton")
        }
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
            HStack(spacing: 10) {
                ProgressView()
                Text(VelaL10n.r("Loading thread…", locale: locale))
                    .font(.subheadline)
                    .foregroundStyle(colors.inkSecondary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 40)
        } else {
            Text(VelaL10n.r("No messages yet. Steer this thread below to send guidance.", locale: locale))
                .font(.subheadline)
                .foregroundStyle(colors.inkSecondary)
                .padding(.vertical, 24)
        }
    }
}
#endif
