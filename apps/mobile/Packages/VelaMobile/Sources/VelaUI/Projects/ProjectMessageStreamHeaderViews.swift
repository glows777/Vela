#if os(iOS)
import SwiftUI
import VelaProtocol

/// Thread header section displayed above a Thread's `ProjectMessageStreamView` containing
/// the verbatim Quoted Root Message banner and active PR / URL subscription badges.
struct ProjectThreadContextHeaderView: View {
    let quotedRoot: ProjectQuotedMessageSnapshot?
    let subscriptions: [ProjectSubscriptionSummary]

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.openURL) private var openURL

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        if quotedRoot != nil || !subscriptions.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                if let quotedRoot {
                    HStack(alignment: .top, spacing: 10) {
                        RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                            .fill(colors.inkSecondary)
                            .frame(width: 3)
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                Text(VelaL10n.r("Quoted from Project Chat", locale: locale))
                                    .font(.caption2.weight(.bold))
                                    .foregroundStyle(colors.inkTertiary)
                                Spacer(minLength: 4)
                                Text(
                                    verbatim: VelaL10n.formatRelativeTime(
                                        timestampMs: Int64(quotedRoot.timestamp),
                                        locale: locale
                                    )
                                )
                                .font(.caption2.monospaced())
                                .foregroundStyle(colors.inkTertiary)
                            }
                            Text(verbatim: quotedRoot.content)
                                .font(.footnote)
                                .foregroundStyle(colors.ink)
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(colors.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .stroke(colors.hairline, lineWidth: 0.75)
                    )
                    .accessibilityIdentifier("threadQuotedRootBanner")
                }

                if !subscriptions.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(subscriptions) { sub in
                                subscriptionBadge(sub, colors: colors)
                            }
                        }
                    }
                    .accessibilityIdentifier("threadSubscriptionsStrip")
                }
            }
        }
    }

    @ViewBuilder
    private func subscriptionBadge(
        _ sub: ProjectSubscriptionSummary,
        colors: VelaMonoColors
    ) -> some View {
        let label = ProjectsMessagesHelpers.subscriptionBadgeLabel(for: sub)
        let externalURL = ProjectsMessagesHelpers.subscriptionExternalURL(for: sub)
        switch sub {
        case .pr(_, _, _, _, _, _, _, _, _, let state, let merged, _, let ciStatus, _):
            let dotColor: Color = if merged {
                colors.live
            } else if ciStatus == "failure" || ciStatus == "error" {
                colors.blocked
            } else if ciStatus == "success" {
                colors.live
            } else if state == "open" {
                colors.running
            } else {
                colors.inkTertiary
            }
            Button {
                if let externalURL { openURL(externalURL) }
            } label: {
                HStack(spacing: 5) {
                    Circle().fill(dotColor).frame(width: 6, height: 6)
                    Text(verbatim: label)
                        .font(.caption2.monospaced().weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(colors.ink)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(colors.surface, in: Capsule())
                .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .disabled(externalURL == nil)
            .accessibilityIdentifier("threadSubscriptionBadge_\(sub.id)")

        case .url(_, _, _, _, _, _, _, _, let lastStatus, _):
            let isOk = (200..<400).contains(lastStatus)
            Button {
                if let externalURL { openURL(externalURL) }
            } label: {
                HStack(spacing: 5) {
                    Circle()
                        .fill(isOk ? colors.live : colors.blocked)
                        .frame(width: 6, height: 6)
                    Image(systemName: "globe")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(colors.inkSecondary)
                    Text(verbatim: label)
                        .font(.caption2.monospaced().weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(colors.surface, in: Capsule())
                .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .disabled(externalURL == nil)
            .accessibilityLabel(VelaL10n.r("Watched URL", locale: locale))
            .accessibilityIdentifier("threadSubscriptionBadge_\(sub.id)")
        }
    }
}
#endif
