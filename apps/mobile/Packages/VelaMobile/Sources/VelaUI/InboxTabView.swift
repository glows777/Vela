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

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var showAllUrgent = false
    @State private var actions = TerminalActionState()

    public init(
        session: BridgeSessionModel,
        path: Binding<NavigationPath>,
        inboxRevealed: Bool,
        onTapConnectionPill: @escaping () -> Void,
        onTapNewAgent: @escaping (NewAgentSpacePrefill?) -> Void
    ) {
        self.session = session
        _path = path
        self.inboxRevealed = inboxRevealed
        self.onTapConnectionPill = onTapConnectionPill
        self.onTapNewAgent = onTapNewAgent
    }

    private var needsYou: [HerdrTerminal] {
        guard let snapshot = session.snapshot else { return [] }
        return HerdrSidebarBuilder.needsYou(from: snapshot)
    }

    private var activeAgents: [HerdrTerminal] {
        guard let snapshot = session.snapshot else { return [] }
        return HerdrSidebarBuilder.activeAgents(from: snapshot)
    }

    private var visibleUrgent: [HerdrTerminal] {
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

                    if !needsYou.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            sectionHeader(
                                "Needs You",
                                trailing: "\(needsYou.count) urgent",
                                trailingColor: colors.blocked,
                                colors: colors
                            )
                            VStack(spacing: 10) {
                                ForEach(visibleUrgent) { terminal in
                                    Button {
                                        path.append(TerminalNavRoute(address: terminal.address))
                                    } label: {
                                        urgentCard(terminal, colors: colors)
                                    }
                                    .buttonStyle(.plain)
                                    .contextMenu {
                                        TerminalContextMenuItems(
                                            terminal: terminal,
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
                                    Text(showAllUrgent ? "Show fewer" : "Show all \(needsYou.count) urgent")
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
                            "Active & Recent",
                            trailing: "\(activeAgents.count) live",
                            trailingColor: colors.inkSecondary,
                            colors: colors
                        )

                        if activeAgents.isEmpty && needsYou.isEmpty {
                            emptyInboxCard(colors: colors)
                        } else if activeAgents.isEmpty {
                            Text("All active agents currently need your input above.")
                                .font(.footnote)
                                .foregroundStyle(colors.inkSecondary)
                                .padding(.horizontal, 6)
                        } else {
                            VStack(spacing: 0) {
                                ForEach(Array(activeAgents.enumerated()), id: \.element.id) { index, terminal in
                                    Button {
                                        path.append(TerminalNavRoute(address: terminal.address))
                                    } label: {
                                        agentRow(terminal, colors: colors)
                                    }
                                    .buttonStyle(.plain)
                                    .contextMenu {
                                        TerminalContextMenuItems(
                                            terminal: terminal,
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
            .navigationTitle("Inbox")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    connectionStatusPill(colors: colors)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        onTapNewAgent(nil)
                    } label: {
                        Image(systemName: "plus")
                            .fontWeight(.semibold)
                    }
                    .accessibilityLabel("New agent")
                    .accessibilityIdentifier("inboxNewAgent")
                }
            }
            .navigationDestination(for: TerminalNavRoute.self) { route in
                AgentDetailShellView(
                    session: session,
                    address: route.address,
                    onNewAgentHere: { onTapNewAgent($0) }
                )
            }
        }
        .terminalActionDialogs(state: actions, session: session)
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

    private func urgentCard(_ terminal: HerdrTerminal, colors: VelaMonoColors) -> some View {
        let title = HerdrTerminalClassifier.displayTitle(terminal, snapshot: session.snapshot)
        let ctx = HerdrSidebarBuilder.resolveSpaceContext(for: terminal, in: session.snapshot)
        let badge = terminal.status?.kind?.capitalized ?? terminal.status?.state.capitalized ?? "Blocked"

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                VelaStatusMark(state: .blocked, size: 14)
                EngineIcon(engine: HerdrTerminalClassifier.engineTag(terminal), size: 17)
                Text(title)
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
            if let message = terminal.status?.msg, !message.isEmpty {
                Text(message)
                    .font(.caption)
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            Text([terminal.machine ?? "This computer", ctx.spaceName].joined(separator: " · "))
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

    private func agentRow(_ terminal: HerdrTerminal, colors: VelaMonoColors) -> some View {
        let title = HerdrTerminalClassifier.displayTitle(terminal, snapshot: session.snapshot)
        let statusMark = HerdrTerminalClassifier.sidebarStatusMark(terminal)
        let pinned = HerdrTerminalClassifier.isPinned(terminal)
        let ctx = HerdrSidebarBuilder.resolveSpaceContext(for: terminal, in: session.snapshot)
        let relTime = HerdrSidebarSorter.formatRelativeTime(timestampMs: terminal.statusMs ?? terminal.createdMs)

        return HStack(spacing: 12) {
            EngineIcon(engine: HerdrTerminalClassifier.engineTag(terminal), size: 20)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    if pinned {
                        Image(systemName: "pin.fill")
                            .font(.system(size: 9))
                            .foregroundStyle(colors.inkTertiary)
                    }
                    Text(title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                }
                Text([terminal.machine ?? "This computer", ctx.spaceName].joined(separator: " · "))
                    .font(.caption)
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            HStack(spacing: 8) {
                if let statusMark {
                    VelaStatusMark(state: statusMark, size: 14)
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
            Text(session.connectionStatus.isConnected ? "No Active Agents Yet" : "Waiting for Host Bridge")
                .font(.headline)
            Text(
                session.connectionStatus.isConnected
                    ? "Your Host Bridge is connected over Tailscale. Tap + to launch a local or remote agent."
                    : "Start the bridge on your host (`bun run --cwd apps/desktop bridge`) and confirm Tailscale is connected."
            )
            .font(.subheadline)
            .foregroundStyle(colors.inkSecondary)
            if session.connectionStatus.isConnected {
                Button {
                    onTapNewAgent(nil)
                } label: {
                    Label("New Agent", systemImage: "plus")
                        .foregroundStyle(colors.onProminent)
                }
                .buttonStyle(.glassProminent)
                .tint(colors.prominentFill)
            } else {
                Button {
                    session.reconnect()
                } label: {
                    Text("Reconnect Now")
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
        HStack(spacing: 10) {
            VelaStatusDot(state: .blocked)
            Text("Personal signing profile: \(expiry.formattedCountdown()). Re-run `install-device.sh` soon.")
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
            let summary = HerdrSidebarBuilder.footerSummary(from: snapshot)
            let hostLabel = summary.hostCount == 1 ? "1 host" : "\(summary.hostCount) hosts"
            return "\(hostLabel) · \(summary.liveCount) live"
        }
        switch session.connectionStatus {
        case .connected: return "Live"
        case .connecting: return "Connecting"
        case .reconnecting(let attempt, _, _): return "Retry #\(attempt)"
        case .failed: return "Error"
        case .disconnected: return "Offline"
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
