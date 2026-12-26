#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

// MARK: - Host-Projected `project_inline` Native Mono & Liquid Glass Tokens (Ready for Slice F4)

/// Renders host-projected `CanonicalProjectInline` segments (`thread_pill`, `propose_threads_card`,
/// `p2p_approval_card`) with zero client-side regex parsing and clean F4 action hooks.
public struct ProjectInlineSegmentView: View {
    public let inline: CanonicalProjectInline
    public var onSelectThread: ((String) -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    public init(
        inline: CanonicalProjectInline,
        onSelectThread: ((String) -> Void)? = nil
    ) {
        self.inline = inline
        self.onSelectThread = onSelectThread
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        switch inline {
        case .threadPill(let threadId, let label, let status, _):
            threadPillView(threadId: threadId, label: label, status: status, colors: colors)
        case .proposeThreadsCard(let proposalId, let projectSlug, let title, let status, let items):
            proposeThreadsCardView(
                proposalId: proposalId,
                projectSlug: projectSlug,
                title: title,
                status: status,
                items: items,
                colors: colors
            )
        case .p2pApprovalCard(let requestId, let fromProject, let toProject, let mode, let messageBody, _, let hop, let status):
            p2pApprovalCardView(
                requestId: requestId,
                fromProject: fromProject,
                toProject: toProject,
                mode: mode,
                messageBody: messageBody,
                hop: hop,
                status: status,
                colors: colors
            )
        }
    }

    private func threadPillView(
        threadId: String,
        label: String?,
        status: String?,
        colors: VelaMonoColors
    ) -> some View {
        let displayLabel = (label?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? label!
            : threadId

        return Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            if let onSelectThread {
                onSelectThread(threadId)
            } else {
                UIPasteboard.general.string = threadId
            }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "bubble.left.and.text.bubble.right")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(colors.inkSecondary)
                if let status, !status.isEmpty {
                    VelaStatusDot(state: signalState(for: status), size: 6)
                }
                Text(verbatim: displayLabel)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                Image(systemName: "arrow.up.right")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(colors.inkTertiary)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background(colors.surface, in: Capsule())
            .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(VelaL10n.r("Project thread \(displayLabel)"))
        .accessibilityIdentifier("projectThreadPill_\(threadId)")
    }

    private func proposeThreadsCardView(
        proposalId: String,
        projectSlug: String?,
        title: String?,
        status: CanonicalProjectProposalStatus?,
        items: [CanonicalProjectThreadProposalItem],
        colors: VelaMonoColors
    ) -> some View {
        let heading = (title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? title!
            : VelaL10n.tr("Start new threads", locale: locale)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "square.stack.3d.up")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                Text(verbatim: heading)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                if let slug = projectSlug, !slug.isEmpty {
                    Text(verbatim: slug)
                        .font(.caption2.monospaced().weight(.medium))
                        .foregroundStyle(colors.inkSecondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(colors.surfaceSubtle, in: Capsule())
                }
                Spacer(minLength: 4)
                if let status {
                    statusCapsule(
                        VelaL10n.projectProposalStatusLabel(status, locale: locale),
                        tone: status == .started ? colors.live : colors.inkSecondary,
                        fill: status == .started ? colors.liveSoft : colors.surfaceSubtle
                    )
                }
            }

            if !items.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(items, id: \.itemId) { item in
                        HStack(alignment: .top, spacing: 8) {
                            EngineIcon(engine: item.engine, size: 15)
                                .padding(.top, 2)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: item.title)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(colors.ink)
                                    .lineLimit(2)
                                if let branch = item.branch, !branch.isEmpty {
                                    Text(verbatim: branch)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(colors.inkTertiary)
                                        .lineLimit(1)
                                }
                            }
                            Spacer(minLength: 4)
                            if let itemStatus = item.status {
                                Text(verbatim: VelaL10n.projectProposalItemStatusLabel(itemStatus, locale: locale))
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(itemStatus == .started ? colors.live : colors.inkTertiary)
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                }
            }
        }
        .padding(13)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(colors.hairlineStrong, lineWidth: 0.75)
        )
        .accessibilityIdentifier("projectProposalCard_\(proposalId)")
    }

    private func p2pApprovalCardView(
        requestId: String,
        fromProject: String,
        toProject: String,
        mode: CanonicalProjectP2PMode,
        messageBody: String,
        hop: Int?,
        status: CanonicalProjectP2PApprovalStatus?,
        colors: VelaMonoColors
    ) -> some View {
        let isPending = (status ?? .pending) == .pending
        let statusTone: Color = switch status ?? .pending {
        case .pending: colors.blocked
        case .allowedOnce, .alwaysAllowed: colors.live
        case .denied, .expired: colors.inkSecondary
        }
        let statusFill: Color = switch status ?? .pending {
        case .pending: colors.blockedSoft
        case .allowedOnce, .alwaysAllowed: colors.liveSoft
        case .denied, .expired: colors.surfaceSubtle
        }

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "arrow.left.arrow.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(isPending ? colors.blocked : colors.inkSecondary)
                Text(verbatim: "\(fromProject) → \(toProject)")
                    .font(.caption.monospaced().weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                Spacer(minLength: 4)
                statusCapsule(
                    VelaL10n.projectP2PModeLabel(mode, locale: locale),
                    tone: colors.inkSecondary,
                    fill: colors.surfaceSubtle
                )
                statusCapsule(
                    VelaL10n.projectP2PStatusLabel(status ?? .pending, locale: locale),
                    tone: statusTone,
                    fill: statusFill
                )
            }

            if !messageBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(verbatim: messageBody)
                    .font(.footnote)
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(4)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let hop, hop > 0 {
                Text(VelaL10n.r("Cross-project hop \(hop)"))
                    .font(.caption2.monospaced())
                    .monospacedDigit()
                    .foregroundStyle(colors.inkTertiary)
            }
        }
        .padding(13)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(isPending ? colors.blockedRing : colors.hairlineStrong, lineWidth: isPending ? 1 : 0.75)
        )
        .accessibilityIdentifier("projectP2PCard_\(requestId)")
    }

    private func statusCapsule(_ label: String, tone: Color, fill: Color) -> some View {
        Text(verbatim: label)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(tone)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(fill, in: Capsule())
    }

    private func signalState(for raw: String) -> VelaSignalState {
        switch raw.lowercased() {
        case "working", "running": return .running
        case "blocked", "needs_input", "error": return .blocked
        case "done", "live", "active": return .live
        default: return .idle
        }
    }
}
#endif
