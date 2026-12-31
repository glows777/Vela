#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

// MARK: - Interactive Action Bridge for Host-Projected `project_inline` Segments (Slice F4)

/// Connects host-projected `CanonicalProjectInline` segments inside `ChatStageView` to live
/// `ProjectsSessionModel` state and RPC actions without duplicating any host parsing.
public struct ProjectInlineActionHandlers {
    public var liveThreadStatus: (String) -> ProjectThreadStatus?
    public var liveThreadStatusMark: (String) -> HerdrSidebarStatusMarkKind?
    public var liveProposal: (String) -> ProjectThreadProposal?
    public var liveP2PApproval: (String) -> ProjectP2PApprovalRequest?
    public var isProposalBusy: (String, String?) -> Bool
    public var isP2PBusy: (String) -> Bool
    public var onSelectThread: (String) -> Void
    public var onStartProposedItem: (String, String) -> Void
    public var onDismissProposedItem: (String, String) -> Void
    public var onStartAllProposed: (String) -> Void
    public var onResolveP2P: (String, ProjectP2PApprovalDecision) -> Void
    public var onInlineCardIdsChange: ((ProjectInlineCardIds) -> Void)?

    public init(
        liveThreadStatus: @escaping (String) -> ProjectThreadStatus? = { _ in nil },
        liveThreadStatusMark: @escaping (String) -> HerdrSidebarStatusMarkKind? = { _ in nil },
        liveProposal: @escaping (String) -> ProjectThreadProposal? = { _ in nil },
        liveP2PApproval: @escaping (String) -> ProjectP2PApprovalRequest? = { _ in nil },
        isProposalBusy: @escaping (String, String?) -> Bool = { _, _ in false },
        isP2PBusy: @escaping (String) -> Bool = { _ in false },
        onSelectThread: @escaping (String) -> Void,
        onStartProposedItem: @escaping (String, String) -> Void = { _, _ in },
        onDismissProposedItem: @escaping (String, String) -> Void = { _, _ in },
        onStartAllProposed: @escaping (String) -> Void = { _ in },
        onResolveP2P: @escaping (String, ProjectP2PApprovalDecision) -> Void = { _, _ in },
        onInlineCardIdsChange: ((ProjectInlineCardIds) -> Void)? = nil
    ) {
        self.liveThreadStatus = liveThreadStatus
        self.liveThreadStatusMark = liveThreadStatusMark
        self.liveProposal = liveProposal
        self.liveP2PApproval = liveP2PApproval
        self.isProposalBusy = isProposalBusy
        self.isP2PBusy = isP2PBusy
        self.onSelectThread = onSelectThread
        self.onStartProposedItem = onStartProposedItem
        self.onDismissProposedItem = onDismissProposedItem
        self.onStartAllProposed = onStartAllProposed
        self.onResolveP2P = onResolveP2P
        self.onInlineCardIdsChange = onInlineCardIdsChange
    }

    /// Standard live Projects v3 action handlers shared by `ProjectMainView` and `ProjectOverviewSheet`.
    @MainActor
    public static func live(
        session: BridgeSessionModel,
        projectSlug: String,
        onSelectThread: @escaping (String) -> Void,
        onInlineCardIdsChange: ((ProjectInlineCardIds) -> Void)? = nil
    ) -> ProjectInlineActionHandlers {
        let projectsModel = session.projects
        return ProjectInlineActionHandlers(
            liveThreadStatus: { threadId in
                guard let thread = projectsModel.threads(for: projectSlug).first(where: { $0.id == threadId }) else {
                    return nil
                }
                return ProjectsHelpers.effectiveThreadStatus(for: thread, snapshot: session.snapshot)
            },
            liveThreadStatusMark: { threadId in
                guard let thread = projectsModel.threads(for: projectSlug).first(where: { $0.id == threadId }) else {
                    return nil
                }
                return ProjectsHelpers.threadStatusMark(for: thread, snapshot: session.snapshot)
            },
            liveProposal: { projectsModel.liveProposal(for: $0) },
            liveP2PApproval: { projectsModel.liveP2PApproval(for: $0) },
            isProposalBusy: { projectsModel.isProposalBusy(proposalId: $0, itemId: $1) },
            isP2PBusy: { projectsModel.busyP2PApprovalIds.contains($0) },
            onSelectThread: onSelectThread,
            onStartProposedItem: { proposalId, itemId in
                Task { await projectsModel.startProposedItem(slug: projectSlug, proposalId: proposalId, itemId: itemId) }
            },
            onDismissProposedItem: { proposalId, itemId in
                Task { await projectsModel.dismissProposedItem(slug: projectSlug, proposalId: proposalId, itemId: itemId) }
            },
            onStartAllProposed: { proposalId in
                Task { await projectsModel.startAllProposed(slug: projectSlug, proposalId: proposalId) }
            },
            onResolveP2P: { requestId, decision in
                Task { await projectsModel.resolveP2PApproval(approvalId: requestId, decision: decision) }
            },
            onInlineCardIdsChange: onInlineCardIdsChange
        )
    }
}

/// Shared connected-repositories list card used by `ProjectMainView` and `ProjectMessageStreamView`.
struct ProjectReposListView: View {
    let repos: [ProjectRepo]
    var rowVerticalPadding: CGFloat = 8

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        VStack(alignment: .leading, spacing: 6) {
            ForEach(repos) { repo in
                HStack(spacing: 8) {
                    Image(systemName: "folder")
                        .font(.caption)
                        .foregroundStyle(colors.inkSecondary)
                    Text(verbatim: repo.path)
                        .font(.caption.monospaced())
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer()
                    Text(verbatim: repo.machine.map { "ssh · \($0)" } ?? VelaL10n.tr("local", locale: locale))
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, rowVerticalPadding)
                .velaMonoCard(colors: colors, cornerRadius: 12)
            }
        }
    }
}

/// Renders host-projected `CanonicalProjectInline` segments (`thread_pill`, `propose_threads_card`,
/// `p2p_approval_card`) with zero client-side regex parsing and full interactive Slice F4 actions.
public struct ProjectInlineSegmentView: View {
    public let inline: CanonicalProjectInline
    public var onSelectThread: ((String) -> Void)?
    public var handlers: ProjectInlineActionHandlers?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    public init(
        inline: CanonicalProjectInline,
        onSelectThread: ((String) -> Void)? = nil,
        handlers: ProjectInlineActionHandlers? = nil
    ) {
        self.inline = inline
        self.onSelectThread = onSelectThread
        self.handlers = handlers
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        switch inline {
        case .threadPill(let threadId, let label, let status, _):
            threadPillView(threadId: threadId, label: label, status: status, colors: colors)
        case .proposeThreadsCard(let proposalId, let projectSlug, let title, let status, let items):
            let live = handlers?.liveProposal(proposalId)
            ProjectProposalCardView(
                proposalId: proposalId,
                projectSlug: live?.projectSlug ?? projectSlug,
                title: title ?? live?.summary,
                liveProposal: live,
                fallbackStatus: status,
                fallbackItems: items,
                handlers: handlers
            )
        case .p2pApprovalCard(let requestId, let fromProject, let toProject, let mode, let messageBody, _, let hop, let status):
            let live = handlers?.liveP2PApproval(requestId)
            ProjectP2PApprovalCardView(
                requestId: requestId,
                fromProject: live?.fromProjectSlug ?? fromProject,
                toProject: live?.toProjectSlug ?? toProject,
                mode: live.map { $0.mode == .ask ? .ask : .notify } ?? mode,
                messageBody: live?.body ?? messageBody,
                hop: live?.hop ?? hop,
                resolvedWireStatus: live?.status,
                fallbackStatus: status,
                isBusy: handlers?.isP2PBusy(requestId) ?? false,
                onResolve: handlers.map { h in { decision in h.onResolveP2P(requestId, decision) } }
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
        let liveStatus = handlers?.liveThreadStatus(threadId)
        let liveMark = handlers?.liveThreadStatusMark(threadId)?.statusMarkState
        let markState = liveMark
            ?? liveStatus.map(statusMarkState(for:))
            ?? status.map(statusMarkState(for:))
            ?? .working
        return Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            if let handlers {
                handlers.onSelectThread(threadId)
            } else if let onSelectThread {
                onSelectThread(threadId)
            } else {
                UIPasteboard.general.string = threadId
            }
        } label: {
            ProjectThreadPillCapsuleLabel(label: displayLabel, markState: markState, colors: colors)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(VelaL10n.r("Project thread \(displayLabel)", locale: locale))
        .accessibilityIdentifier("projectThreadPill_\(threadId)")
    }

    private func statusMarkState(for status: ProjectThreadStatus) -> HerdrStatusMarkState {
        switch status {
        case .waitingHuman: .blocked
        case .working: .working
        case .readyForReview, .done: .done
        }
    }

    private func statusMarkState(for raw: String) -> HerdrStatusMarkState {
        switch raw.lowercased() {
        case "blocked", "waiting", "waiting_human", "needs_input", "error": .blocked
        case "thinking": .thinking
        case "ready_for_review", "ready", "done": .done
        default: .working
        }
    }
}

/// Shared Direction 2A semantic capsule label for Project thread pills across
/// `ProjectInlineSegmentView` and `ProjectMessageRowView`.
struct ProjectThreadPillCapsuleLabel: View {
    let label: String
    let markState: HerdrStatusMarkState
    let colors: VelaMonoColors

    private var isWaiting: Bool { markState == .blocked }
    private var isLive: Bool { markState == .working || markState == .thinking }

    var body: some View {
        HStack(spacing: 5) {
            VelaStatusMark(state: markState, size: 11)
            Text(verbatim: label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(isWaiting ? colors.blocked : colors.ink)
                .lineLimit(1)
            Image(systemName: "chevron.right")
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(isWaiting ? colors.blocked.opacity(0.85) : colors.inkTertiary)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(
            isWaiting ? colors.blockedSoft : (isLive ? colors.liveSoft.opacity(0.6) : colors.surface),
            in: Capsule()
        )
        .overlay(
            Capsule().stroke(
                isWaiting ? colors.blockedRing : (isLive ? colors.live.opacity(0.32) : colors.hairlineStrong),
                lineWidth: 0.75
            )
        )
    }
}

// MARK: - Interactive Cross-Project 3-Button P2P Approval Card

public struct ProjectP2PApprovalCardView: View {
    public let requestId: String
    public let fromProject: String
    public let toProject: String
    public let mode: CanonicalProjectP2PMode
    public let messageBody: String
    public let hop: Int?
    public let resolvedWireStatus: ProjectP2PApprovalStatus?
    public let fallbackStatus: CanonicalProjectP2PApprovalStatus?
    public let isBusy: Bool
    public let onResolve: ((ProjectP2PApprovalDecision) -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    public init(
        requestId: String,
        fromProject: String,
        toProject: String,
        mode: CanonicalProjectP2PMode,
        messageBody: String,
        hop: Int? = nil,
        resolvedWireStatus: ProjectP2PApprovalStatus? = nil,
        fallbackStatus: CanonicalProjectP2PApprovalStatus? = nil,
        isBusy: Bool = false,
        onResolve: ((ProjectP2PApprovalDecision) -> Void)? = nil
    ) {
        self.requestId = requestId
        self.fromProject = fromProject
        self.toProject = toProject
        self.mode = mode
        self.messageBody = messageBody
        self.hop = hop
        self.resolvedWireStatus = resolvedWireStatus
        self.fallbackStatus = fallbackStatus
        self.isBusy = isBusy
        self.onResolve = onResolve
    }

    public init(
        request: ProjectP2PApprovalRequest,
        isBusy: Bool,
        onResolve: @escaping (ProjectP2PApprovalDecision) -> Void
    ) {
        self.init(
            requestId: request.id,
            fromProject: request.fromProjectSlug,
            toProject: request.toProjectSlug,
            mode: request.mode == .ask ? .ask : .notify,
            messageBody: request.body,
            hop: request.hop,
            resolvedWireStatus: request.status,
            fallbackStatus: nil,
            isBusy: isBusy,
            onResolve: onResolve
        )
    }

    private var isPending: Bool {
        if let resolvedWireStatus {
            return resolvedWireStatus == .pending
        }
        return (fallbackStatus ?? .pending) == .pending
    }

    private var isAllowed: Bool {
        if let resolvedWireStatus {
            return resolvedWireStatus == .allowedOnce || resolvedWireStatus == .alwaysAllowed
        }
        return fallbackStatus == .allowedOnce || fallbackStatus == .alwaysAllowed
    }

    private var statusText: String {
        if let resolvedWireStatus {
            return VelaL10n.projectWireP2PStatusLabel(resolvedWireStatus, locale: locale)
        }
        return VelaL10n.projectP2PStatusLabel(fallbackStatus ?? .pending, locale: locale)
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let statusTone: Color = isPending ? colors.blocked : (isAllowed ? colors.live : colors.inkSecondary)
        let statusFill: Color = isPending ? colors.blockedSoft : (isAllowed ? colors.liveSoft : colors.surfaceSubtle)

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "arrow.left.arrow.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(isPending ? colors.blocked : colors.inkSecondary)
                Text(verbatim: "\(fromProject) → \(toProject)")
                    .font(.caption.monospaced().weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                Spacer(minLength: 4)
                statusBadge(
                    VelaL10n.projectP2PModeLabel(mode, locale: locale),
                    tone: colors.inkSecondary,
                    fill: colors.surfaceSubtle
                )
                statusBadge(statusText, tone: statusTone, fill: statusFill)
            }

            if !messageBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(verbatim: messageBody)
                    .font(.footnote)
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(5)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(10)
                    .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            }

            if let hop, hop > 0 {
                Text(VelaL10n.r("Cross-project hop \(hop)", locale: locale))
                    .font(.caption2.monospaced())
                    .monospacedDigit()
                    .foregroundStyle(colors.inkTertiary)
            }

            if isPending, let onResolve {
                HStack(spacing: 7) {
                    Button {
                        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                        onResolve(.allowOnce)
                    } label: {
                        Text(VelaL10n.r("Allow once", locale: locale))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(colors.ink)
                            .frame(maxWidth: .infinity, minHeight: 34)
                            .velaCapsulePill(fill: colors.surfaceSubtle, border: colors.hairlineStrong)
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy)
                    .accessibilityIdentifier("p2pAllowOnce_\(requestId)")

                    Button {
                        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                        onResolve(.alwaysAllow)
                    } label: {
                        Text(VelaL10n.r("Always allow", locale: locale))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(colors.onProminent)
                            .frame(maxWidth: .infinity, minHeight: 34)
                            .background(colors.prominentFill, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy)
                    .accessibilityIdentifier("p2pAlwaysAllow_\(requestId)")

                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onResolve(.deny)
                    } label: {
                        Text(VelaL10n.r("Deny", locale: locale))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(colors.blocked)
                            .padding(.horizontal, 12)
                            .frame(minHeight: 34)
                            .velaCapsulePill(fill: colors.blockedSoft, border: colors.blockedRing)
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy)
                    .accessibilityIdentifier("p2pDeny_\(requestId)")
                }
            }
        }
        .padding(13)
        .frame(maxWidth: .infinity, alignment: .leading)
        .velaMonoCard(
            colors: colors,
            cornerRadius: 16,
            border: isPending ? colors.blockedRing : colors.hairline,
            lineWidth: isPending ? 1 : 0.75
        )
        .accessibilityIdentifier("projectP2PCard_\(requestId)")
    }

    private func statusBadge(_ label: String, tone: Color, fill: Color) -> some View {
        Text(verbatim: label)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(tone)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(fill, in: Capsule())
    }
}

/// Shared Project starter header (name + optional goal + connected repositories) used in
/// `ProjectMainView` and `ProjectMessageStreamView`.
struct ProjectStarterHeaderView: View {
    let project: ProjectRecord?
    let fallbackSlug: String
    var showReposSectionTitle: Bool = false
    var rowVerticalPadding: CGFloat = 8

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        VStack(alignment: .leading, spacing: showReposSectionTitle ? 16 : 10) {
            VStack(alignment: .leading, spacing: showReposSectionTitle ? 6 : 10) {
                Text(verbatim: project?.name ?? fallbackSlug)
                    .font(.title3.weight(.bold))
                    .foregroundStyle(colors.ink)
                if let goal = project?.goal, !goal.isEmpty {
                    Text(verbatim: goal)
                        .font(.subheadline)
                        .foregroundStyle(colors.inkSecondary)
                }
            }
            if let repos = project?.repos, !repos.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    if showReposSectionTitle {
                        VelaSectionHeader(
                            title: VelaL10n.tr("Connected Repositories", locale: locale),
                            tracking: 0.6,
                            horizontalPadding: 0
                        )
                    }
                    ProjectReposListView(repos: repos, rowVerticalPadding: rowVerticalPadding)
                }
                .padding(.top, showReposSectionTitle ? 0 : 4)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
#endif
