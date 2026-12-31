#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Collapsible Pending Decisions section rendered at the top of Overview `Threads` tab.
/// Aggregates pending Proposals, pending Cross-Project P2P Approvals, and `waiting_human` threads.
public struct ProjectPendingDecisionsSection: View {
    public let decisions: ProjectPendingDecisions
    public let handlers: ProjectInlineActionHandlers
    public let onSelectThread: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @State private var isExpanded = true

    public init(
        decisions: ProjectPendingDecisions,
        handlers: ProjectInlineActionHandlers,
        onSelectThread: @escaping (String) -> Void
    ) {
        self.decisions = decisions
        self.handlers = handlers
        self.onSelectThread = onSelectThread
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let hasBlocking = !decisions.waitingThreads.isEmpty || !decisions.p2pApprovals.isEmpty

        VStack(spacing: 0) {
            Button {
                withAnimation(.easeInOut(duration: 0.16)) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(hasBlocking ? colors.blocked : colors.inkSecondary)
                        .frame(width: 12)

                    VelaStatusDot(state: hasBlocking ? .blocked : .live, size: 7)

                    Text(VelaL10n.r("Pending Decisions", locale: locale))
                        .font(.caption.weight(.bold))
                        .foregroundStyle(hasBlocking ? colors.blocked : colors.ink)

                    Spacer()

                    Text(verbatim: "\(decisions.totalCount)")
                        .font(.caption2.monospaced().weight(.bold))
                        .monospacedDigit()
                        .foregroundStyle(hasBlocking ? colors.blocked : colors.inkSecondary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(hasBlocking ? colors.blockedSoft : colors.surfaceSubtle)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("overviewPendingDecisionsHeader")

            if isExpanded {
                Divider()
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(decisions.p2pApprovals) { req in
                        ProjectP2PApprovalCardView(
                            request: req,
                            isBusy: handlers.isP2PBusy(req.id),
                            onResolve: { decision in
                                handlers.onResolveP2P(req.id, decision)
                            }
                        )
                    }

                    ForEach(decisions.proposals) { proposal in
                        ProjectProposalCardView(
                            proposal: proposal,
                            handlers: handlers
                        )
                    }

                    if !decisions.waitingThreads.isEmpty {
                        VStack(spacing: 0) {
                            ForEach(Array(decisions.waitingThreads.enumerated()), id: \.element.id) { index, thread in
                                waitingThreadRow(thread, colors: colors)
                                if index < decisions.waitingThreads.count - 1 {
                                    Divider().padding(.leading, 36)
                                }
                            }
                        }
                        .background(colors.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .stroke(colors.blockedRing, lineWidth: 0.75)
                        )
                    }
                }
                .padding(10)
            }
        }
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(hasBlocking ? colors.blockedRing : colors.hairlineStrong, lineWidth: 0.75)
        )
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .accessibilityIdentifier("overviewPendingDecisionsSection")
    }

    private func waitingThreadRow(_ thread: ProjectThreadRef, colors: VelaMonoColors) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onSelectThread(thread.id)
        } label: {
            HStack(spacing: 10) {
                VelaStatusMark(state: .blocked, size: 13)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: thread.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    Text(VelaL10n.r("Needs your attention", locale: locale))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(colors.blocked)
                }
                Spacer(minLength: 4)
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(colors.inkTertiary)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("pendingDecisionWaitingThread_\(thread.id)")
    }
}
#endif
