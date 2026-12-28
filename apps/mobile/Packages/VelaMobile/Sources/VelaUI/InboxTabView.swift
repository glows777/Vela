#if os(iOS)
import SwiftUI
import VelaProtocol

/// Native iOS 26 Mono + Liquid Glass unified Inbox (`Needs You` + `Active & Recent`).
/// Follows `ios-herdr-prototype.html` v2: real 5-engine brand icons on the left without
/// redundant trailing engine badges, <= 2 vermilion alerts on screen, and tap-to-push detail.
public struct InboxTabView: View {
    @Bindable private var session: BridgeSessionModel
    @Binding private var path: NavigationPath
    private let inboxRevealed: Bool
    private let onTapConnectionPill: () -> Void
    private let onTapNewAgent: (NewAgentSpacePrefill?) -> Void
    private let onOpenProject: ((String, String?) -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var showAllUrgent = false
    @State private var actions = TerminalActionState()

    public init(
        session: BridgeSessionModel,
        path: Binding<NavigationPath>,
        inboxRevealed: Bool,
        onTapConnectionPill: @escaping () -> Void,
        onTapNewAgent: @escaping (NewAgentSpacePrefill?) -> Void,
        onOpenProject: ((String, String?) -> Void)? = nil
    ) {
        self.session = session
        _path = path
        self.inboxRevealed = inboxRevealed
        self.onTapConnectionPill = onTapConnectionPill
        self.onTapNewAgent = onTapNewAgent
        self.onOpenProject = onOpenProject
    }

    private var needsYou: [HerdrSidebarTreeItem] {
        guard let snapshot = session.snapshot else { return [] }
        return HerdrSidebarQueries.needsYou(from: snapshot, excludingProjectTerminals: true)
    }

    private var activeAgents: [HerdrSidebarTreeItem] {
        guard let snapshot = session.snapshot else { return [] }
        return HerdrSidebarQueries.activeAgents(from: snapshot, excludingProjectTerminals: true)
    }

    private var pendingP2PApprovals: [ProjectP2PApprovalRequest] {
        session.projects.allPendingP2PApprovals
    }

    private var waitingProjects: [ProjectRecord] {
        session.projects.activeProjects.filter { session.projects.waitingCount(for: $0.slug) > 0 }
    }

    private var visibleUrgent: [HerdrSidebarTreeItem] {
        showAllUrgent ? needsYou : Array(needsYou.prefix(2))
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack(path: $path) {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if let expiry = session.signingExpiry, expiry.isExpiringSoon() {
                        signingBanner(expiry: expiry, colors: colors)
                    }

                    if let projectSummaryError = session.projects.projectsError ?? session.projects.summaryRefreshError {
                        HStack(alignment: .top, spacing: 8) {
                            VelaStatusDot(state: .blocked, size: 7)
                                .padding(.top, 5)
                            Text(verbatim: projectSummaryError)
                                .font(.footnote.weight(.medium))
                                .foregroundStyle(colors.blocked)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 6)
                            Button(VelaL10n.r("Retry", locale: locale)) {
                                Task {
                                    if session.projects.projectsError != nil {
                                        await session.projects.refreshProjects()
                                    } else {
                                        await session.projects.refreshProjectSummaries()
                                    }
                                }
                            }
                            .font(.caption.weight(.bold))
                            .foregroundStyle(colors.ink)
                        }
                        .padding(12)
                        .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .stroke(colors.blockedRing, lineWidth: 0.75)
                        )
                        .accessibilityIdentifier("inboxProjectsErrorBanner")
                    }

                    if !pendingP2PApprovals.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            sectionHeader(
                                VelaL10n.tr("Cross-Project Approvals", locale: locale),
                                trailing: VelaL10n.tr("\(pendingP2PApprovals.count) pending", locale: locale),
                                trailingColor: colors.blocked,
                                colors: colors
                            )
                            ForEach(pendingP2PApprovals) { req in
                                ProjectP2PApprovalCardView(
                                    request: req,
                                    isBusy: session.projects.busyP2PApprovalIds.contains(req.id),
                                    onResolve: { decision in
                                        Task {
                                            await session.projects.resolveP2PApproval(
                                                approvalId: req.id,
                                                decision: decision
                                            )
                                        }
                                    }
                                )
                            }
                        }
                    }

                    if !waitingProjects.isEmpty, let onOpenProject {
                        VStack(alignment: .leading, spacing: 10) {
                            sectionHeader(
                                VelaL10n.tr("Projects Waiting", locale: locale),
                                trailing: VelaL10n.tr("\(waitingProjects.count) projects", locale: locale),
                                trailingColor: colors.blocked,
                                colors: colors
                            )
                            VStack(spacing: 0) {
                                ForEach(Array(waitingProjects.enumerated()), id: \.element.id) { idx, project in
                                    Button {
                                        onOpenProject(project.slug, nil)
                                    } label: {
                                        ProjectListRow(
                                            project: project,
                                            indicator: session.projects.indicator(for: project.slug)
                                        )
                                    }
                                    .buttonStyle(.plain)
                                    if idx < waitingProjects.count - 1 {
                                        Divider().padding(.leading, 46)
                                    }
                                }
                            }
                            .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 22, style: .continuous)
                                    .stroke(colors.blockedRing, lineWidth: 0.75)
                            )
                        }
                    }

                    if !needsYou.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            sectionHeader(
                                VelaL10n.tr("Needs You"),
                                trailing: VelaL10n.tr("\(needsYou.count) urgent"),
                                trailingColor: colors.blocked,
                                colors: colors
                            )
                            VStack(spacing: 10) {
                                ForEach(visibleUrgent) { item in
                                    Button {
                                        path.append(TerminalNavRoute(address: item.terminal.address))
                                    } label: {
                                        urgentCard(item, colors: colors)
                                    }
                                    .buttonStyle(.plain)
                                    .contextMenu {
                                        TerminalContextMenuItems(
                                            terminal: item.terminal,
                                            session: session,
                                            actions: actions,
                                            onNewAgentHere: { onTapNewAgent($0) }
                                        )
                                    }
                                }
                            }
                            if needsYou.count > 2 {
                                Button {
                                    withAnimation(.easeInOut(duration: 0.2)) {
                                        showAllUrgent.toggle()
                                    }
                                } label: {
                                    Text(
                                        showAllUrgent
                                            ? VelaL10n.r("Show fewer")
                                            : VelaL10n.r("Show all \(needsYou.count) urgent")
                                    )
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(colors.inkSecondary)
                                        .padding(.horizontal, 6)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .inboxSectionEntrance(revealed: inboxRevealed, index: 0, reduced: reduced)
                    }

                    VStack(alignment: .leading, spacing: 12) {
                        sectionHeader(
                            VelaL10n.tr("Active & Recent"),
                            trailing: VelaL10n.tr("\(activeAgents.count) live"),
                            trailingColor: colors.inkSecondary,
                            colors: colors
                        )

                        if activeAgents.isEmpty && needsYou.isEmpty {
                            emptyInboxCard(colors: colors)
                        } else if activeAgents.isEmpty {
                            Text(VelaL10n.r("All active agents currently need your input above."))
                                .font(.footnote)
                                .foregroundStyle(colors.inkSecondary)
                                .padding(.horizontal, 6)
                        } else {
                            VStack(spacing: 0) {
                                ForEach(Array(activeAgents.enumerated()), id: \.element.id) { index, item in
                                    Button {
                                        path.append(TerminalNavRoute(address: item.terminal.address))
                                    } label: {
                                        agentRow(item, colors: colors)
                                    }
                                    .buttonStyle(.plain)
                                    .contextMenu {
                                        TerminalContextMenuItems(
                                            terminal: item.terminal,
                                            session: session,
                                            actions: actions,
                                            onNewAgentHere: { onTapNewAgent($0) }
                                        )
                                    }
                                    if index < activeAgents.count - 1 {
                                        Divider().padding(.leading, 48)
                                    }
                                }
                            }
                            .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 22, style: .continuous)
                                    .stroke(colors.hairline, lineWidth: 0.75)
                            )
                        }
                    }
                    .inboxSectionEntrance(
                        revealed: inboxRevealed,
                        index: needsYou.isEmpty ? 0 : 1,
                        reduced: reduced
                    )
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .background(colors.canvas.ignoresSafeArea())
            .scrollEdgeEffectStyle(.soft, for: .all)
            .navigationTitle(VelaL10n.r("Inbox"))
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    connectionStatusPill(colors: colors)
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        path.append(UsageNavRoute())
                    } label: {
                        Image(systemName: "chart.bar.xaxis")
                            .fontWeight(.semibold)
                    }
                    .accessibilityLabel(VelaL10n.r("Usage", locale: locale))
                    .accessibilityIdentifier("inboxUsageButton")

                    Button {
                        onTapNewAgent(nil)
                    } label: {
                        Image(systemName: "plus")
                            .fontWeight(.semibold)
                    }
                    .accessibilityLabel(VelaL10n.r("New agent"))
                    .accessibilityIdentifier("inboxNewAgent")
                }
            }
            .navigationDestination(for: TerminalNavRoute.self) { route in
                AgentDetailShellView(
                    session: session,
                    address: route.address,
                    initialSearchQuery: route.initialSearchQuery,
                    onNewAgentHere: { onTapNewAgent($0) }
                )
            }
            .navigationDestination(for: UsageNavRoute.self) { _ in
                UsageView(session: session)
            }
        }
        .terminalActionDialogs(
            state: actions,
            session: session,
            onAdoptedToProject: { adopted in
                onOpenProject?(adopted.project.slug, adopted.thread.id)
            }
        )
    }

    private func connectionStatusPill(colors: VelaMonoColors) -> some View {
        Button(action: onTapConnectionPill) {
            HStack(spacing: 6) {
                VelaStatusDot(state: signalState(for: session.connectionStatus), size: 7)
                Text(toolbarStatusLabel)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
            .padding(.horizontal, 4)
        }
        .accessibilityIdentifier("connectionPill")
    }

    private func urgentCard(_ item: HerdrSidebarTreeItem, colors: VelaMonoColors) -> some View {
        let terminal = item.terminal
        let ctx = HerdrSidebarQueries.resolveSpaceContext(for: terminal, in: session.snapshot)
        let disconnected = session.disconnectedInfo(for: terminal.address)
        let badge = disconnected != nil
            ? VelaL10n.tr("Exited to shell", locale: locale)
            : VelaL10n.statusBadgeLabel(kind: terminal.status?.kind, state: terminal.status?.state)

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                if disconnected != nil {
                    Image(systemName: "bolt.slash")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.blocked)
                } else {
                    VelaStatusMark(state: .blocked, size: 14)
                }
                EngineIcon(engine: item.engineTag, size: 17)
                Text(item.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                Spacer(minLength: 6)
                Text(badge)
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(colors.blocked)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(colors.blockedSoft, in: Capsule())
            }
            if let message = disconnected?.reason ?? terminal.status?.msg, !message.isEmpty {
                Text(message)
                    .font(.caption)
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            Text([terminal.machine ?? VelaL10n.tr("This computer"), ctx.spaceName].joined(separator: " · "))
                .font(.caption2)
                .foregroundStyle(colors.inkTertiary)
                .lineLimit(1)
        }
        .padding(14)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(colors.blockedRing, lineWidth: 1)
        )
    }

    private func agentRow(_ item: HerdrSidebarTreeItem, colors: VelaMonoColors) -> some View {
        let terminal = item.terminal
        let ctx = HerdrSidebarQueries.resolveSpaceContext(for: terminal, in: session.snapshot)
        let relTime = VelaL10n.formatRelativeTime(timestampMs: item.activityMs)

        return HStack(spacing: 12) {
            EngineIcon(engine: item.engineTag, size: 20)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    if item.pinned {
                        Image(systemName: "pin.fill")
                            .font(.system(size: 9))
                            .foregroundStyle(colors.inkTertiary)
                    }
                    Text(item.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                }
                Text([terminal.machine ?? VelaL10n.tr("This computer"), ctx.spaceName].joined(separator: " · "))
                    .font(.caption)
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            HStack(spacing: 8) {
                if session.isTerminalSleeping(item.terminal.address) {
                    Image(systemName: "moon.zzz")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(colors.inkTertiary)
                        .accessibilityLabel(VelaL10n.r("Sleeping"))
                }
                if session.scheduledSend(for: item.terminal.address) != nil {
                    Image(systemName: "clock")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(colors.live)
                        .accessibilityLabel(VelaL10n.r("Scheduled send"))
                }
                if let statusMark = item.statusMark {
                    VelaStatusMark(state: statusMark.statusMarkState, size: 14)
                }
                Text(relTime)
                    .font(.caption2.monospaced())
                    .foregroundStyle(colors.inkTertiary)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .contentShape(Rectangle())
    }

    private func emptyInboxCard(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(
                session.connectionStatus.isConnected
                    ? VelaL10n.r("No Active Agents Yet")
                    : VelaL10n.r("Waiting for Host Bridge")
            )
                .font(.headline)
            Text(
                session.connectionStatus.isConnected
                    ? VelaL10n.r("Your Host Bridge is connected over Tailscale. Tap + to launch a local or remote agent.")
                    : VelaL10n.r("Start the bridge on your host (`bun run --cwd apps/desktop bridge`) and confirm Tailscale is connected.")
            )
            .font(.subheadline)
            .foregroundStyle(colors.inkSecondary)
            if session.connectionStatus.isConnected {
                Button {
                    onTapNewAgent(nil)
                } label: {
                    Label(VelaL10n.r("New Agent"), systemImage: "plus")
                        .foregroundStyle(colors.onProminent)
                }
                .buttonStyle(.glassProminent)
                .tint(colors.prominentFill)
            } else {
                Button {
                    session.reconnect()
                } label: {
                    Text(VelaL10n.r("Reconnect Now"))
                        .foregroundStyle(colors.onProminent)
                }
                .buttonStyle(.glassProminent)
                .tint(colors.prominentFill)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
    }

    private func signingBanner(expiry: ProvisioningExpiryInfo, colors: VelaMonoColors) -> some View {
        let countdown = VelaL10n.formatExpiryCountdown(expiry)
        return HStack(spacing: 10) {
            VelaStatusDot(state: .blocked)
            Text(VelaL10n.r("Personal signing profile: \(countdown). Re-run `install-device.sh` soon."))
                .font(.caption.weight(.semibold))
                .foregroundStyle(colors.blocked)
            Spacer()
        }
        .padding(12)
        .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    private func sectionHeader(
        _ title: String,
        trailing: String,
        trailingColor: Color,
        colors: VelaMonoColors
    ) -> some View {
        HStack {
            Text(title.uppercased())
                .font(.caption.weight(.bold))
                .tracking(0.7)
                .foregroundStyle(colors.inkTertiary)
            Spacer()
            Text(trailing)
                .font(.caption.weight(.semibold))
                .foregroundStyle(trailingColor)
        }
        .padding(.horizontal, 6)
    }

    private func signalState(for status: BridgeConnectionStatus) -> VelaSignalState {
        switch status {
        case .connected: .live
        case .connecting, .reconnecting: .running
        case .failed: .blocked
        case .disconnected: .idle
        }
    }

    private var toolbarStatusLabel: String {
        if let snapshot = session.snapshot, session.connectionStatus.isConnected {
            let summary = HerdrSidebarQueries.footerSummary(from: snapshot)
            return VelaL10n.formatHostSummary(hostCount: summary.hostCount, liveCount: summary.liveCount)
        }
        switch session.connectionStatus {
        case .connected: return VelaL10n.tr("Live")
        case .connecting: return VelaL10n.tr("Connecting")
        case .reconnecting(let attempt, _, _): return VelaL10n.tr("Retry #\(attempt)")
        case .failed: return VelaL10n.tr("Error")
        case .disconnected: return VelaL10n.tr("Offline")
        }
    }
}

private extension View {
    func inboxSectionEntrance(revealed: Bool, index: Int, reduced: Bool) -> some View {
        self
            .opacity(reduced || revealed ? 1 : 0)
            .offset(y: (reduced || revealed) ? 0 : 14)
            .animation(
                reduced
                    ? nil
                    : .spring(duration: 0.46, bounce: 0.08).delay(Double(index) * 0.035),
                value: revealed
            )
    }
}
#endif
