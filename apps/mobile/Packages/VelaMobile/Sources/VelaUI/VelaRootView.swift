#if os(iOS)
import SwiftUI
import VelaProtocol

/// Native iOS 26 Mono + Liquid Glass root shell assembling `InboxTabView`, `AgentsTabView`,
/// `SettingsTabView`, detached `Tab(role: .search)` `QuickSwitcherView`, and shared modals.
public struct VelaRootView: View {
    @Bindable private var session: BridgeSessionModel
    private let onReplayPaperPress: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var selectedTab: RootTab = .inbox
    @State private var inboxPath = NavigationPath()
    @State private var projectsPath = NavigationPath()
    @State private var agentsPath = NavigationPath()
    @State private var searchPath = NavigationPath()
    @State private var showingPairingSheet = false
    @State private var newAgentPrefill: NewAgentSheetRequest?
    @State private var unpairError: String?
    @State private var inboxRevealed: Bool

    public enum RootTab: Hashable, Sendable {
        case inbox
        case projects
        case agents
        case settings
        case search
    }

    private struct NewAgentSheetRequest: Identifiable {
        let id = UUID()
        let prefill: NewAgentSpacePrefill?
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

    private var needsYouCount: Int {
        let standalone = session.snapshot.map {
            HerdrSidebarQueries.needsYou(from: $0, excludingProjectTerminals: true).count
        } ?? 0
        let activeSlugs = Set(session.projects.activeProjects.map(\.slug))
        let uncountedP2P = session.projects.allPendingP2PApprovals.filter {
            !activeSlugs.contains($0.fromProjectSlug)
        }.count
        return standalone
            + session.projects.totalWaitingOnYouCount
            + uncountedP2P
    }

    private var projectsBadgeCount: Int {
        session.projects.totalWaitingOnYouCount
    }

    public var body: some View {
        let effectiveScheme = session.appearance.colorScheme ?? colorScheme

        TabView(selection: $selectedTab) {
            Tab(VelaL10n.r("Inbox", locale: locale), systemImage: "tray", value: RootTab.inbox) {
                InboxTabView(
                    session: session,
                    path: $inboxPath,
                    inboxRevealed: inboxRevealed,
                    onTapConnectionPill: { showingPairingSheet = true },
                    onTapNewAgent: { presentNewAgent(prefill: $0) },
                    onOpenProject: { slug, threadId in
                        openProject(slug: slug, threadId: threadId)
                    },
                    onOpenRemoteScreen: { session.openRemoteScreen() }
                )
            }
            .badge(needsYouCount)

            Tab(VelaL10n.r("Projects", locale: locale), systemImage: "folder", value: RootTab.projects) {
                ProjectsTabView(
                    session: session,
                    path: $projectsPath,
                    onTapNewAgent: { presentNewAgent(prefill: $0) }
                )
            }
            .badge(projectsBadgeCount)

            Tab(VelaL10n.r("Agents", locale: locale), systemImage: "cpu", value: RootTab.agents) {
                AgentsTabView(
                    session: session,
                    path: $agentsPath,
                    onTapNewAgent: { presentNewAgent(prefill: $0) },
                    onOpenProject: { slug, threadId in
                        openProject(slug: slug, threadId: threadId)
                    }
                )
            }

            Tab(VelaL10n.r("Settings", locale: locale), systemImage: "gearshape", value: RootTab.settings) {
                SettingsTabView(
                    session: session,
                    onRepairBridge: { showingPairingSheet = true },
                    onReplayPaperPress: onReplayPaperPress,
                    onUnpairError: { unpairError = $0 },
                    onOpenRemoteScreen: { session.openRemoteScreen() }
                )
            }

            Tab(value: RootTab.search, role: .search) {
                QuickSwitcherView(
                    session: session,
                    path: $searchPath,
                    onTapNewAgent: { presentNewAgent(prefill: $0) },
                    onOpenProject: { slug in
                        openProject(slug: slug, threadId: nil)
                    },
                    onOpenRemoteScreen: { session.openRemoteScreen() }
                )
            }
        }
        .tabBarMinimizeBehavior(.onScrollDown)
        .tint(VelaMonoColors.adaptiveInk)
        .environment(\.colorScheme, effectiveScheme)
        .overlay(alignment: .bottom) {
            if session.remoteScreen.isMinimized {
                ScreenFloatingPiPBar(model: session.remoteScreen)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 64)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(reduced ? nil : .spring(duration: 0.28, bounce: 0.08), value: session.remoteScreen.isMinimized)
        .fullScreenCover(
            isPresented: Binding(
                get: { session.remoteScreen.isFullScreenPresented },
                set: { session.remoteScreen.isFullScreenPresented = $0 }
            )
        ) {
            ScreenLiveView(model: session.remoteScreen)
        }
        .sheet(
            isPresented: $showingPairingSheet,
            onDismiss: {
                session.pendingPairingPayload = nil
            }
        ) {
            NavigationStack {
                PairingView(session: session, mode: .sheet)
                    .navigationTitle(VelaL10n.r("Re-pair Host Bridge"))
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button(VelaL10n.r("Close")) { showingPairingSheet = false }
                        }
                    }
            }
            .presentationCornerRadius(36)
        }
        .sheet(item: $newAgentPrefill) { request in
            NewAgentSheet(
                session: session,
                prefill: request.prefill,
                onCreated: { created in
                    openTerminal(created.address)
                }
            )
        }
        .alert(
            VelaL10n.r("Deep Link Error"),
            isPresented: Binding(
                get: { session.deepLinkError != nil },
                set: { if !$0 { session.deepLinkError = nil } }
            )
        ) {
            Button(VelaL10n.r("OK")) { session.deepLinkError = nil }
        } message: {
            Text(verbatim: session.deepLinkError ?? "")
        }
        .alert(
            VelaL10n.r("Keychain Error"),
            isPresented: Binding(
                get: { session.credentialStoreError != nil },
                set: { if !$0 { session.clearCredentialStoreError() } }
            )
        ) {
            Button(VelaL10n.r("OK")) { session.clearCredentialStoreError() }
        } message: {
            Text(verbatim: session.credentialStoreError ?? "")
        }
        .alert(
            VelaL10n.r("Unpair Error"),
            isPresented: Binding(
                get: { unpairError != nil },
                set: { if !$0 { unpairError = nil } }
            )
        ) {
            Button(VelaL10n.r("OK")) { unpairError = nil }
        } message: {
            Text(verbatim: unpairError ?? "")
        }
        .onChange(of: session.pendingPairingPayload, initial: true) { _, payload in
            if payload != nil {
                showingPairingSheet = true
            }
        }
        .onChange(of: session.pendingTerminalAddress, initial: true) { _, address in
            handlePendingTerminal(address)
        }
        .onChange(of: session.rootStage, initial: true) { _, stage in
            switch stage {
            case .pairingConfirmed:
                inboxRevealed = reduced
            case .portalReveal, .main, .replayingIntro, .welcome:
                inboxRevealed = true
            }
            if stage == .main {
                handlePendingTerminal(session.pendingTerminalAddress)
            }
        }
    }

    private func handlePendingTerminal(_ address: String?) {
        guard let address, !address.isEmpty else { return }
        if session.rootStage == .replayingIntro {
            session.finishIntroReplay()
        }
        guard session.rootStage == .main else { return }
        showingPairingSheet = false
        newAgentPrefill = nil
        session.pendingTerminalAddress = nil
        openTerminal(address, replacingStack: true)
    }

    private func presentNewAgent(prefill: NewAgentSpacePrefill?) {
        newAgentPrefill = NewAgentSheetRequest(prefill: prefill)
    }

    private func openProject(slug: String, threadId: String?) {
        selectedTab = .projects
        var routes: [ProjectNavRoute] = [.projectMain(slug: slug)]
        if let threadId {
            routes.append(.projectThread(projectSlug: slug, threadId: threadId))
        }
        projectsPath = NavigationPath(routes)
    }

    private func openTerminal(_ address: String, replacingStack: Bool = false) {
        let route = TerminalNavRoute(address: address)
        if replacingStack {
            switch selectedTab {
            case .inbox:
                inboxPath = NavigationPath([route])
            case .projects:
                projectsPath = NavigationPath([route])
            case .agents:
                agentsPath = NavigationPath([route])
            case .search, .settings:
                selectedTab = .inbox
                inboxPath = NavigationPath([route])
            }
            return
        }
        switch selectedTab {
        case .inbox:
            inboxPath.append(route)
        case .projects:
            projectsPath.append(route)
        case .agents:
            agentsPath.append(route)
        case .search:
            searchPath.append(route)
        case .settings:
            selectedTab = .inbox
            inboxPath.append(route)
        }
    }
}
#endif
