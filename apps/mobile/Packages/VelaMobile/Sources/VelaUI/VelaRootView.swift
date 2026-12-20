#if os(iOS)
import SwiftUI
import VelaProtocol

/// Native iOS 26 Mono + Liquid Glass root shell displayed once paired with a Host Bridge.
public struct VelaRootView: View {
    @Bindable private var session: BridgeSessionModel
    private let onReplayPaperPress: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var selectedTab: RootTab = .inbox
    @State private var searchText: String = ""
    @State private var showingPairingSheet = false
    @State private var unpairError: String?
    @State private var inboxRevealed: Bool

    public enum RootTab: Hashable, Sendable {
        case inbox
        case agents
        case settings
        case search
    }

    public init(
        session: BridgeSessionModel,
        onReplayPaperPress: @escaping () -> Void
    ) {
        self.session = session
        self.onReplayPaperPress = onReplayPaperPress
        if case .pairingConfirmed = session.rootStage {
            _inboxRevealed = State(initialValue: false)
        } else {
            _inboxRevealed = State(initialValue: true)
        }
    }

    private var attentionTerminals: [HerdrTerminal] {
        (session.snapshot?.terminals ?? []).filter(\.needsAttention)
    }

    private var liveTerminals: [HerdrTerminal] {
        (session.snapshot?.terminals ?? []).filter(\.isLive)
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        TabView(selection: $selectedTab) {
            Tab("Inbox", systemImage: "tray", value: RootTab.inbox) {
                inboxStack(colors: colors)
            }
            .badge(attentionTerminals.count)

            Tab("Agents", systemImage: "cpu", value: RootTab.agents) {
                agentsStack(colors: colors)
            }

            Tab("Settings", systemImage: "gearshape", value: RootTab.settings) {
                settingsStack(colors: colors)
            }

            Tab(value: RootTab.search, role: .search) {
                searchStack(colors: colors)
            }
        }
        .tabBarMinimizeBehavior(.onScrollDown)
        .tint(colors.ink)
        .sheet(
            isPresented: $showingPairingSheet,
            onDismiss: {
                session.pendingPairingPayload = nil
            }
        ) {
            NavigationStack {
                PairingView(session: session, mode: .sheet)
                    .navigationTitle("Re-pair Host Bridge")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Close") { showingPairingSheet = false }
                        }
                    }
            }
            .presentationCornerRadius(36)
        }
        .alert(
            "Deep Link Error",
            isPresented: Binding(
                get: { session.deepLinkError != nil },
                set: { if !$0 { session.deepLinkError = nil } }
            )
        ) {
            Button("OK") { session.deepLinkError = nil }
        } message: {
            Text(session.deepLinkError ?? "")
        }
        .alert(
            "Keychain Error",
            isPresented: Binding(
                get: { session.credentialStoreError != nil },
                set: { if !$0 { session.clearCredentialStoreError() } }
            )
        ) {
            Button("OK") { session.clearCredentialStoreError() }
        } message: {
            Text(session.credentialStoreError ?? "")
        }
        .alert(
            "Unpair Error",
            isPresented: Binding(
                get: { unpairError != nil },
                set: { if !$0 { unpairError = nil } }
            )
        ) {
            Button("OK") { unpairError = nil }
        } message: {
            Text(unpairError ?? "")
        }
        .onChange(of: session.pendingPairingPayload) { _, payload in
            if payload != nil {
                showingPairingSheet = true
            }
        }
        .onChange(of: session.rootStage, initial: true) { _, stage in
            switch stage {
            case .pairingConfirmed:
                inboxRevealed = reduced
            case .portalReveal, .main, .replayingIntro, .welcome:
                inboxRevealed = true
            }
        }
    }

    // MARK: - Inbox Tab

    private func inboxStack(colors: VelaMonoColors) -> some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if let expiry = session.signingExpiry, expiry.isExpiringSoon() {
                        signingBanner(expiry: expiry, colors: colors)
                    }

                    if let target = session.pendingTerminalAddress {
                        deepLinkBanner(address: target, colors: colors)
                    }

                    bridgeSummaryCard(colors: colors)
                        .inboxSectionEntrance(revealed: inboxRevealed, index: 0, reduced: reduced)

                    if !attentionTerminals.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            sectionHeader(
                                "Needs You",
                                trailing: "\(attentionTerminals.count) urgent",
                                trailingColor: colors.blocked,
                                colors: colors
                            )
                            VStack(spacing: 10) {
                                ForEach(attentionTerminals) { terminal in
                                    urgentTerminalCard(terminal, colors: colors)
                                }
                            }
                        }
                        .inboxSectionEntrance(revealed: inboxRevealed, index: 1, reduced: reduced)
                    }

                    VStack(alignment: .leading, spacing: 12) {
                        sectionHeader(
                            "Active & Recent",
                            trailing: "\(liveTerminals.count) live",
                            trailingColor: colors.inkSecondary,
                            colors: colors
                        )

                        if liveTerminals.isEmpty {
                            emptyInboxCard(colors: colors)
                        } else {
                            VStack(spacing: 0) {
                                ForEach(Array(liveTerminals.enumerated()), id: \.element.id) { index, terminal in
                                    terminalRow(terminal, colors: colors)
                                    if index < liveTerminals.count - 1 {
                                        Divider().padding(.leading, 46)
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
                        index: attentionTerminals.isEmpty ? 1 : 2,
                        reduced: reduced
                    )

                    supportedEnginesStrip(colors: colors)
                        .inboxSectionEntrance(
                            revealed: inboxRevealed,
                            index: attentionTerminals.isEmpty ? 2 : 3,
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
                    VelaMonoWordmark(size: 18)
                        .foregroundStyle(colors.inkSecondary)
                }
            }
        }
    }

    // MARK: - Agents Tab

    private func agentsStack(colors: VelaMonoColors) -> some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    let machines = session.snapshot?.machines ?? []
                    sectionHeader(
                        "Connected Machines",
                        trailing: "\(machines.count) remote",
                        trailingColor: colors.inkSecondary,
                        colors: colors
                    )

                    if machines.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 10) {
                                VelaStatusDot(state: signalState(for: session.connectionStatus))
                                Text(session.credentials?.name ?? "Host Bridge")
                                    .font(.headline)
                                Spacer()
                                Text(connectionBadgeLabel)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(colors.inkSecondary)
                            }
                            Text("Remote SSH and --via machines from `herdr-core` appear here as soon as the Host Bridge pushes a snapshot.")
                                .font(.footnote)
                                .foregroundStyle(colors.inkSecondary)
                        }
                        .padding(16)
                        .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 22, style: .continuous)
                                .stroke(colors.hairline, lineWidth: 0.75)
                        )
                    } else {
                        VStack(spacing: 0) {
                            ForEach(Array(machines.enumerated()), id: \.element.id) { index, machine in
                                HStack(spacing: 12) {
                                    VelaStatusDot(state: machine.isOnline ? .live : .idle)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(machine.name)
                                            .font(.body.weight(.semibold))
                                        Text("\(machine.host) · \(machine.version)")
                                            .font(.caption.monospaced())
                                            .foregroundStyle(colors.inkSecondary)
                                    }
                                    Spacer()
                                    Text(machine.state)
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(machine.isOnline ? colors.live : colors.inkTertiary)
                                }
                                .padding(.horizontal, 15)
                                .padding(.vertical, 12)
                                if index < machines.count - 1 {
                                    Divider().padding(.leading, 38)
                                }
                            }
                        }
                        .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 22, style: .continuous)
                                .stroke(colors.hairline, lineWidth: 0.75)
                        )
                    }

                    supportedEnginesStrip(colors: colors)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .background(colors.canvas.ignoresSafeArea())
            .scrollEdgeEffectStyle(.soft, for: .all)
            .navigationTitle("Agents")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        session.reconnect()
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .accessibilityLabel("Reconnect bridge")
                }
            }
        }
    }

    // MARK: - Settings Tab

    private func settingsStack(colors: VelaMonoColors) -> some View {
        NavigationStack {
            List {
                Section("Host Bridge (Tailscale)") {
                    if let creds = session.credentials {
                        HStack(spacing: 12) {
                            VelaStatusDot(state: signalState(for: session.connectionStatus))
                            VStack(alignment: .leading, spacing: 3) {
                                Text(creds.name)
                                    .font(.body.weight(.semibold))
                                Text(normalizedSocketDisplay(for: creds))
                                    .font(.caption.monospaced())
                                    .foregroundStyle(colors.inkSecondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                            Text(connectionBadgeLabel)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(session.connectionStatus.isConnected ? colors.live : colors.inkSecondary)
                        }
                    }

                    Button {
                        session.reconnect()
                    } label: {
                        Label("Reconnect Bridge", systemImage: "arrow.triangle.2.circlepath")
                    }

                    Button {
                        showingPairingSheet = true
                    } label: {
                        Label("Re-pair Host Bridge", systemImage: "qrcode.viewfinder")
                    }
                    .accessibilityIdentifier("repairBridge")

                    Button(role: .destructive) {
                        do {
                            try session.unpair()
                        } catch {
                            unpairError = error.localizedDescription
                        }
                    } label: {
                        Label("Disconnect & Clear Keychain", systemImage: "trash")
                    }
                    .accessibilityIdentifier("unpairBridge")
                }

                Section("Appearance (Mono)") {
                    Picker("Color Scheme", selection: $session.appearance) {
                        ForEach(MonoAppearance.allCases) { option in
                            Text(option.title).tag(option)
                        }
                    }

                    Picker("Chat Text Size", selection: $session.chatTextSize) {
                        ForEach(ChatTextSize.allCases) { size in
                            Text("\(size.title) (\(size.badgeLabel))").tag(size)
                        }
                    }

                    Button {
                        onReplayPaperPress()
                    } label: {
                        Label("Replay Paper Press intro", systemImage: "arrow.counterclockwise")
                    }
                    .accessibilityIdentifier("replayIntroSetting")
                }

                Section("Personal Signing") {
                    if let expiry = session.signingExpiry {
                        HStack {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(expiry.profileName ?? "Free Personal Profile")
                                    .font(.body.weight(.medium))
                                Text("Expires \(expiry.expirationDate.formatted(date: .abbreviated, time: .shortened))")
                                    .font(.caption)
                                    .foregroundStyle(colors.inkSecondary)
                            }
                            Spacer()
                            Text(expiry.formattedCountdown())
                                .font(.caption.monospaced().weight(.bold))
                                .foregroundStyle(expiry.isExpiringSoon() ? colors.blocked : colors.live)
                        }
                    } else if let err = session.signingExpiryError {
                        Text(err)
                            .font(.footnote)
                            .foregroundStyle(colors.blocked)
                    } else {
                        HStack {
                            VStack(alignment: .leading, spacing: 3) {
                                Text("Simulator Build")
                                    .font(.body.weight(.medium))
                                Text("No embedded.mobileprovision present")
                                    .font(.caption)
                                    .foregroundStyle(colors.inkSecondary)
                            }
                            Spacer()
                            Text("Unsigned")
                                .font(.caption.monospaced())
                                .foregroundStyle(colors.inkTertiary)
                        }
                    }
                }

                Section("5-Engine Brand Marks") {
                    HStack(spacing: 14) {
                        ForEach(EngineIconKind.agentEngines) { engine in
                            VStack(spacing: 5) {
                                EngineIcon(kind: engine, size: 22)
                                Text(engine.rawValue)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(colors.inkSecondary)
                            }
                            .frame(maxWidth: .infinity)
                        }
                    }
                    .padding(.vertical, 4)
                }
            }
            .scrollEdgeEffectStyle(.soft, for: .all)
            .navigationTitle("Settings")
        }
    }

    // MARK: - Search Tab (iOS 26 Detached Liquid Glass Orb · Slice 4 Quick Switcher Ready)

    private func searchStack(colors: VelaMonoColors) -> some View {
        NavigationStack {
            let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let all = session.snapshot?.terminals ?? []
            let matches = query.isEmpty ? all : all.filter { terminal in
                terminal.title.lowercased().contains(query)
                    || terminal.address.lowercased().contains(query)
                    || (terminal.normalizedEngine?.contains(query) ?? false)
                    || (terminal.machine?.lowercased().contains(query) ?? false)
            }

            List {
                if matches.isEmpty {
                    ContentUnavailableView(
                        query.isEmpty ? "Quick Switcher Ready" : "No Matching Agents",
                        systemImage: "magnifyingglass",
                        description: Text(
                            query.isEmpty
                                ? "Connected local and remote Herdr agents will be searchable here."
                                : "No agents matched \"\(searchText)\"."
                        )
                    )
                } else {
                    ForEach(matches) { terminal in
                        terminalRow(terminal, colors: colors)
                            .listRowInsets(EdgeInsets(top: 4, leading: 12, bottom: 4, trailing: 12))
                    }
                }
            }
            .searchable(text: $searchText, prompt: "Search live & finished agents")
            .navigationTitle("Quick Switcher")
        }
    }

    // MARK: - Reusable Subviews

    private func connectionStatusPill(colors: VelaMonoColors) -> some View {
        Button {
            showingPairingSheet = true
        } label: {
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

    private func bridgeSummaryCard(colors: VelaMonoColors) -> some View {
        HStack(spacing: 12) {
            VelaStatusDot(state: signalState(for: session.connectionStatus), size: 9)
            VStack(alignment: .leading, spacing: 2) {
                Text(session.credentials?.name ?? "Host Bridge")
                    .font(.subheadline.weight(.semibold))
                Text(bridgeDetailSubtitle)
                    .font(.caption.monospaced())
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(1)
            }
            Spacer()
            Button("Re-pair") {
                showingPairingSheet = true
            }
            .font(.caption.weight(.semibold))
            .buttonStyle(.glass)
        }
        .padding(14)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
    }

    private func urgentTerminalCard(_ terminal: HerdrTerminal, colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                VelaStatusDot(state: .blocked)
                EngineIcon(engine: terminal.normalizedEngine, size: 16)
                Text(terminal.title.isEmpty ? terminal.address : terminal.title)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
                Spacer()
                Text(terminal.status?.kind?.capitalized ?? terminal.status?.state.capitalized ?? "Attention")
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
            }
        }
        .padding(14)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(colors.blockedRing, lineWidth: 1)
        )
    }

    private func terminalRow(_ terminal: HerdrTerminal, colors: VelaMonoColors) -> some View {
        HStack(spacing: 11) {
            VelaStatusDot(state: terminal.needsAttention ? .blocked : (terminal.isLive ? .live : .idle))
            EngineIcon(engine: terminal.normalizedEngine, size: 18)
            VStack(alignment: .leading, spacing: 2) {
                Text(terminal.title.isEmpty ? terminal.address : terminal.title)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
                Text([terminal.machine ?? "local", terminal.cwd].filter { !$0.isEmpty }.joined(separator: " · "))
                    .font(.caption)
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(1)
            }
            Spacer()
            Text(EngineIconKind.resolve(terminal.normalizedEngine).rawValue)
                .font(.caption2.monospaced().weight(.semibold))
                .foregroundStyle(colors.inkSecondary)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(colors.surfaceSubtle, in: Capsule())
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }

    private func emptyInboxCard(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(session.connectionStatus.isConnected ? "No Active Agents Yet" : "Waiting for Host Bridge")
                .font(.headline)
            Text(
                session.connectionStatus.isConnected
                    ? "Your Host Bridge is connected over Tailscale. Active Herdr agents across your machines will stream here automatically."
                    : "Start the bridge on your host (`bun run --cwd apps/desktop bridge`) and make sure Tailscale is active on both devices."
            )
            .font(.subheadline)
            .foregroundStyle(colors.inkSecondary)
            if !session.connectionStatus.isConnected {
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

    private func supportedEnginesStrip(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            sectionHeader("Engines Ready", trailing: "5-engine parity", trailingColor: colors.inkTertiary, colors: colors)
            HStack(spacing: 8) {
                ForEach(EngineIconKind.agentEngines) { engine in
                    VStack(spacing: 6) {
                        EngineIcon(kind: engine, size: 22)
                        Text(engine.displayName)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(colors.inkSecondary)
                            .lineLimit(1)
                            .minimumScaleFactor(0.7)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.horizontal, 4)
                    .padding(.vertical, 10)
                    .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .stroke(colors.hairline, lineWidth: 0.75)
                    )
                }
            }
        }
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

    private func deepLinkBanner(address: String, colors: VelaMonoColors) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "arrow.up.right.square")
                .foregroundStyle(colors.live)
            VStack(alignment: .leading, spacing: 2) {
                Text("Deep Link Target")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(colors.inkTertiary)
                Text(address)
                    .font(.caption.monospaced().weight(.semibold))
            }
            Spacer()
            Button("Clear") {
                session.pendingTerminalAddress = nil
            }
            .font(.caption.weight(.semibold))
        }
        .padding(12)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(colors.hairlineStrong, lineWidth: 0.75)
        )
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

    private var connectionBadgeLabel: String {
        switch session.connectionStatus {
        case .connected: "Live"
        case .connecting: "Connecting"
        case .reconnecting(let attempt, _, _): "Retry #\(attempt)"
        case .failed: "Error"
        case .disconnected: "Offline"
        }
    }

    private var toolbarStatusLabel: String {
        let onlineHosts = (session.snapshot?.machines.filter(\.isOnline).count ?? 0) + 1
        if session.connectionStatus.isConnected {
            let hostLabel = onlineHosts == 1 ? "1 host" : "\(onlineHosts) hosts"
            return "\(hostLabel) · \(liveTerminals.count) live"
        }
        return connectionBadgeLabel
    }

    private var bridgeDetailSubtitle: String {
        if let coreVersion = session.snapshot?.version ?? session.lastHealth?.coreVersion {
            let coreName = session.snapshot?.coreName ?? session.lastHealth?.coreName ?? "herdr-core"
            return "\(coreName) \(coreVersion)"
        }
        if case .reconnecting(_, let delay, _) = session.connectionStatus {
            return "Reconnecting in \(Int(delay))s…"
        }
        if case .failed(let message) = session.connectionStatus {
            return message
        }
        return session.credentials.map(normalizedSocketDisplay(for:)) ?? "Not connected"
    }

    private func normalizedSocketDisplay(for credentials: BridgeCredentials) -> String {
        (try? credentials.normalizedEndpoint().webSocketURL.absoluteString)
            ?? credentials.baseURL.absoluteString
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
