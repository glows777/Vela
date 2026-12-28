#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

// MARK: - Interactive Action Bridge for Host-Projected `project_inline` Segments (Slice F4)

/// Connects host-projected `CanonicalProjectInline` segments inside `ChatStageView` to live
/// `ProjectsSessionModel` state and RPC actions without duplicating any host parsing.
public struct ProjectInlineActionHandlers {
    public var liveThreadStatus: (String) -> ProjectThreadStatus?
    public var liveProposal: (String) -> ProjectThreadProposal?
    public var liveP2PApproval: (String) -> ProjectP2PApprovalRequest?
    public var isProposalBusy: (String, String?) -> Bool
    public var isP2PBusy: (String) -> Bool
    public var onSelectThread: (String) -> Void
    public var onStartProposedItem: (String, String, Bool?) -> Void
    public var onDismissProposedItem: (String, String) -> Void
    public var onStartAllProposed: (String, Bool?) -> Void
    public var onResolveP2P: (String, ProjectP2PApprovalDecision) -> Void
    public var onInlineCardIdsChange: ((ProjectInlineCardIds) -> Void)?
    public var pendingUpdates: ProjectPendingUpdatesBarState?

    public init(
        liveThreadStatus: @escaping (String) -> ProjectThreadStatus? = { _ in nil },
        liveProposal: @escaping (String) -> ProjectThreadProposal? = { _ in nil },
        liveP2PApproval: @escaping (String) -> ProjectP2PApprovalRequest? = { _ in nil },
        isProposalBusy: @escaping (String, String?) -> Bool = { _, _ in false },
        isP2PBusy: @escaping (String) -> Bool = { _ in false },
        onSelectThread: @escaping (String) -> Void,
        onStartProposedItem: @escaping (String, String, Bool?) -> Void = { _, _, _ in },
        onDismissProposedItem: @escaping (String, String) -> Void = { _, _ in },
        onStartAllProposed: @escaping (String, Bool?) -> Void = { _, _ in },
        onResolveP2P: @escaping (String, ProjectP2PApprovalDecision) -> Void = { _, _ in },
        onInlineCardIdsChange: ((ProjectInlineCardIds) -> Void)? = nil,
        pendingUpdates: ProjectPendingUpdatesBarState? = nil
    ) {
        self.liveThreadStatus = liveThreadStatus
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
        self.pendingUpdates = pendingUpdates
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
        let effectiveState = liveStatus.map(signalState(for:)) ?? status.map(signalState(for:))
        let isWaiting = effectiveState == .blocked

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
            HStack(spacing: 6) {
                VelaStatusDot(state: effectiveState ?? .idle, size: 6.5)
                Text(verbatim: displayLabel)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(isWaiting ? colors.blocked : colors.ink)
                    .lineLimit(1)
                Image(systemName: "arrow.up.right")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(isWaiting ? colors.blocked.opacity(0.8) : colors.inkTertiary)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background(isWaiting ? colors.blockedSoft : colors.surface, in: Capsule())
            .overlay(
                Capsule().stroke(isWaiting ? colors.blockedRing : colors.hairlineStrong, lineWidth: 0.75)
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(VelaL10n.r("Project thread \(displayLabel)", locale: locale))
        .accessibilityIdentifier("projectThreadPill_\(threadId)")
    }

    private func signalState(for status: ProjectThreadStatus) -> VelaSignalState {
        switch status {
        case .waitingHuman: .blocked
        case .working: .live
        case .readyForReview: .unread
        case .done: .idle
        }
    }

    private func signalState(for raw: String) -> VelaSignalState {
        switch raw.lowercased() {
        case "working", "running": return .live
        case "blocked", "waiting", "waiting_human", "needs_input", "error": return .blocked
        case "ready_for_review": return .unread
        case "done": return .idle
        default: return .idle
        }
    }
}

// MARK: - Interactive `Start new threads` Batch Proposal Card

public struct ProjectProposalCardView: View {
    public struct DisplayItem: Identifiable {
        public let id: String
        public let title: String
        public let prompt: String?
        public let engine: String?
        public let branch: String?
        public let machine: String?
        public let status: ProjectThreadProposalItemStatus
        public let threadId: String?
        public let error: String?
    }

    public let proposalId: String
    public let projectSlug: String?
    public let title: String?
    public let items: [DisplayItem]
    public let overallStatusLabel: String?
    public let isOverallStarted: Bool
    public let initialNotifyMain: Bool
    public let handlers: ProjectInlineActionHandlers?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    @State private var notifyMain: Bool
    @State private var userEditedNotifyMain = false

    public init(
        proposalId: String,
        projectSlug: String?,
        title: String?,
        liveProposal: ProjectThreadProposal?,
        fallbackStatus: CanonicalProjectProposalStatus?,
        fallbackItems: [CanonicalProjectThreadProposalItem],
        handlers: ProjectInlineActionHandlers?
    ) {
        self.proposalId = proposalId
        self.projectSlug = projectSlug
        self.title = title
        self.handlers = handlers
        let defaultNotifyMain = liveProposal?.notifyMain ?? false
        self.initialNotifyMain = defaultNotifyMain
        _notifyMain = State(initialValue: defaultNotifyMain)

        if let liveProposal {
            self.items = liveProposal.items.map {
                DisplayItem(
                    id: $0.id,
                    title: $0.title,
                    prompt: $0.prompt,
                    engine: $0.engine?.engine.rawValue,
                    branch: $0.branchName,
                    machine: $0.machine,
                    status: $0.status,
                    threadId: $0.threadId,
                    error: $0.error
                )
            }
            self.isOverallStarted = liveProposal.status == .resolved
            self.overallStatusLabel = Self.mapWireProposalStatus(liveProposal.status)
        } else {
            self.items = fallbackItems.map { item in
                let mapped: ProjectThreadProposalItemStatus = switch item.status ?? .pending {
                case .pending: .pending
                case .started: .started
                case .dismissed: .dismissed
                }
                return DisplayItem(
                    id: item.itemId,
                    title: item.title,
                    prompt: item.prompt,
                    engine: item.engine,
                    branch: item.branch,
                    machine: nil,
                    status: mapped,
                    threadId: item.threadId,
                    error: nil
                )
            }
            self.isOverallStarted = fallbackStatus == .started
            self.overallStatusLabel = fallbackStatus.map { Self.mapCanonicalStatus($0) }
        }
    }

    public init(
        proposal: ProjectThreadProposal,
        handlers: ProjectInlineActionHandlers?
    ) {
        self.init(
            proposalId: proposal.id,
            projectSlug: proposal.projectSlug,
            title: proposal.summary,
            liveProposal: proposal,
            fallbackStatus: nil,
            fallbackItems: [],
            handlers: handlers
        )
    }

    private var pendingItems: [DisplayItem] {
        items.filter { $0.status == .pending }
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let heading = (title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? title!
            : VelaL10n.tr("Start new threads", locale: locale)
        let allBusy = handlers?.isProposalBusy(proposalId, nil) ?? false

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "square.stack.3d.up")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                Text(verbatim: heading)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(2)
                Spacer(minLength: 4)
                if let statusKey = overallStatusLabel {
                    statusPill(
                        localizedStatus(statusKey),
                        tone: isOverallStarted ? colors.live : colors.inkSecondary,
                        fill: isOverallStarted ? colors.liveSoft : colors.surfaceSubtle
                    )
                }
            }

            if !items.isEmpty {
                VStack(alignment: .leading, spacing: 7) {
                    ForEach(items) { item in
                        proposalItemRow(item, allBusy: allBusy, colors: colors)
                    }
                }
            }

            if let handlers, !pendingItems.isEmpty {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    userEditedNotifyMain = true
                    notifyMain.toggle()
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: notifyMain ? "checkmark.square.fill" : "square")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(notifyMain ? colors.ink : colors.inkTertiary)
                        Text(VelaL10n.r("Report to Main when done", locale: locale))
                            .font(.caption.weight(.medium))
                            .foregroundStyle(colors.inkSecondary)
                        Spacer(minLength: 4)
                    }
                    .contentShape(Rectangle())
                    .padding(.vertical, 2)
                }
                .buttonStyle(.plain)
                .disabled(allBusy)
                .accessibilityAddTraits(notifyMain ? [.isSelected] : [])
                .accessibilityIdentifier("projectProposalNotifyMain_\(proposalId)")

                Button {
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    handlers.onStartAllProposed(proposalId, notifyMain)
                } label: {
                    HStack(spacing: 6) {
                        if allBusy {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(colors.onProminent)
                        }
                        Text(VelaL10n.r("Start \(pendingItems.count) threads", locale: locale))
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(colors.onProminent)
                    }
                    .frame(maxWidth: .infinity, minHeight: 38)
                    .background(colors.prominentFill, in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(allBusy)
                .accessibilityIdentifier("projectProposalStartAll_\(proposalId)")
            }
        }
        .onChange(of: initialNotifyMain) { _, next in
            if !userEditedNotifyMain {
                notifyMain = next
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

    private func proposalItemRow(
        _ item: DisplayItem,
        allBusy: Bool,
        colors: VelaMonoColors
    ) -> some View {
        let itemBusy = allBusy || (handlers?.isProposalBusy(proposalId, item.id) ?? false)
        let meta = [item.machine.map { "ssh · \($0)" }, item.branch]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
            .joined(separator: " · ")

        return VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .top, spacing: 8) {
                EngineIcon(engine: item.engine, size: 16)
                    .padding(.top, 2)

                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: item.title)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(item.status == .dismissed ? colors.inkTertiary : colors.ink)
                        .strikethrough(item.status == .dismissed)
                        .lineLimit(2)
                    if let prompt = item.prompt?.trimmingCharacters(in: .whitespacesAndNewlines), !prompt.isEmpty {
                        Text(verbatim: prompt)
                            .font(.caption2)
                            .foregroundStyle(colors.inkSecondary)
                            .lineLimit(2)
                    }
                    if !meta.isEmpty {
                        Text(verbatim: meta)
                            .font(.caption2.monospaced())
                            .foregroundStyle(colors.inkTertiary)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 4)

                trailingControls(for: item, busy: itemBusy, colors: colors)
            }

            if let err = item.error, !err.isEmpty {
                Text(verbatim: err)
                    .font(.caption2)
                    .foregroundStyle(colors.blocked)
                    .lineLimit(2)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    @ViewBuilder
    private func trailingControls(
        for item: DisplayItem,
        busy: Bool,
        colors: VelaMonoColors
    ) -> some View {
        switch item.status {
        case .pending:
            if let handlers {
                HStack(spacing: 5) {
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        handlers.onStartProposedItem(proposalId, item.id, notifyMain)
                    } label: {
                        Group {
                            if busy {
                                ProgressView().controlSize(.mini)
                            } else {
                                Text(VelaL10n.r("Start", locale: locale))
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(colors.ink)
                            }
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(colors.surface, in: Capsule())
                        .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)
                    .accessibilityIdentifier("proposalStartItem_\(item.id)")

                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        handlers.onDismissProposedItem(proposalId, item.id)
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(colors.inkTertiary)
                            .frame(width: 24, height: 24)
                            .background(colors.surface, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)
                    .accessibilityLabel(VelaL10n.r("Dismiss proposal", locale: locale))
                    .accessibilityIdentifier("proposalDismissItem_\(item.id)")
                }
            } else {
                Text(VelaL10n.r("Pending", locale: locale))
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(colors.inkTertiary)
            }

        case .started:
            if let threadId = item.threadId, let handlers {
                Button {
                    handlers.onSelectThread(threadId)
                } label: {
                    HStack(spacing: 3) {
                        Text(VelaL10n.r("Started", locale: locale))
                            .font(.caption2.weight(.semibold))
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 9, weight: .bold))
                    }
                    .foregroundStyle(colors.live)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(colors.liveSoft, in: Capsule())
                }
                .buttonStyle(.plain)
            } else {
                Text(VelaL10n.r("Started", locale: locale))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(colors.live)
            }

        case .dismissed:
            Text(VelaL10n.r("Dismissed", locale: locale))
                .font(.caption2.weight(.medium))
                .foregroundStyle(colors.inkTertiary)

        case .failed:
            Text(VelaL10n.r("Failed", locale: locale))
                .font(.caption2.weight(.semibold))
                .foregroundStyle(colors.blocked)
        }
    }

    private func statusPill(_ text: String, tone: Color, fill: Color) -> some View {
        Text(verbatim: text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(tone)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(fill, in: Capsule())
    }

    private static func mapWireProposalStatus(_ status: ProjectThreadProposalStatus) -> String {
        switch status {
        case .pending: "pending"
        case .resolved: "started"
        case .dismissed: "dismissed"
        }
    }

    private static func mapCanonicalStatus(_ status: CanonicalProjectProposalStatus) -> String {
        status.rawValue
    }

    private func localizedStatus(_ key: String) -> String {
        switch key {
        case "started": VelaL10n.tr("Started", locale: locale)
        case "dismissed": VelaL10n.tr("Dismissed", locale: locale)
        case "partial": VelaL10n.tr("Partial", locale: locale)
        default: VelaL10n.tr("Pending", locale: locale)
        }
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
                            .background(colors.surfaceSubtle, in: Capsule())
                            .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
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
                            .background(colors.blockedSoft, in: Capsule())
                            .overlay(Capsule().stroke(colors.blockedRing, lineWidth: 0.75))
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy)
                    .accessibilityIdentifier("p2pDeny_\(requestId)")
                }
            }
        }
        .padding(13)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(isPending ? colors.blockedRing : colors.hairline, lineWidth: isPending ? 1 : 0.75)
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
#endif
