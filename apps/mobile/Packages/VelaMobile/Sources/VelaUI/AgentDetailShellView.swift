#if os(iOS)
import SwiftUI
import VelaProtocol

/// Unique navigation route so re-targeting an address after internal `<hc>` or pane switches
/// always pushes a fresh `AgentDetailShellView` destination instead of comparing equal strings.
public struct TerminalNavRoute: Hashable, Sendable {
    public let id: UUID
    public let address: String
    public let initialSearchQuery: String?

    public init(address: String, initialSearchQuery: String? = nil, id: UUID = UUID()) {
        self.id = id
        self.address = address
        self.initialSearchQuery = initialSearchQuery
    }
}

public enum AgentStageMode: String, CaseIterable, Sendable, Identifiable {
    case chat
    case terminal

    public var id: String { rawValue }
}

/// Pushed detail shell for any live or finished Herdr agent, process, or shell.
/// Hosts the `[Chat | >_]` segmented header, multi-pane `[1 | 2]` switcher, overflow
/// actions, `setActiveTerminal` / `markSeen` lifecycle, and native `SwiftTerm` stage.
public struct AgentDetailShellView: View {
    @Bindable private var session: BridgeSessionModel
    private let initialAddress: String
    private let initialSearchQuery: String?
    private let onNewAgentHere: (NewAgentSpacePrefill) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase

    @State private var activeAddress: String
    @State private var stageMode: AgentStageMode = .chat
    @State private var hasInitializedMode: Bool = false
    @State private var showFindBar: Bool = false
    @State private var showBindSheet: Bool = false
    @State private var showRewindSheet: Bool = false
    @State private var showScheduleSheet: Bool = false
    @State private var showOngoingSheet: Bool = false
    @State private var showWorkspaceInspector: Bool = false
    @State private var workspaceDirtyCount: Int = 0
    @State private var pendingDraftInsertion: String? = nil
    @State private var actions = TerminalActionState()

    public init(
        session: BridgeSessionModel,
        address: String,
        initialSearchQuery: String? = nil,
        onNewAgentHere: @escaping (NewAgentSpacePrefill) -> Void
    ) {
        self.session = session
        self.initialAddress = address
        self.initialSearchQuery = initialSearchQuery
        self.onNewAgentHere = onNewAgentHere
        _activeAddress = State(initialValue: address)
    }

    private var terminal: HerdrTerminal? {
        session.terminal(for: activeAddress)
    }

    private var kind: HerdrSidebarTerminalKind {
        terminal.map { HerdrSidebarQueries.kind(for: $0, in: session.snapshot) } ?? .agent
    }

    private var isTerminalOnly: Bool {
        guard let terminal else { return false }
        return terminal.isLive && kind != .agent
    }

    private var effectiveMode: AgentStageMode {
        guard let terminal else { return .chat }
        if !terminal.isLive { return .chat }
        if isTerminalOnly { return .terminal }
        return stageMode
    }

    private var tabPanes: [HerdrSidebarTabPane] {
        guard let terminal else { return [] }
        return HerdrSidebarQueries.tabPanes(for: terminal, in: session.snapshot)
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        Group {
            if let terminal {
                VStack(spacing: 0) {
                    if tabPanes.count > 1 {
                        multiPaneStrip(panes: tabPanes, colors: colors)
                    }
                    if let ongoing = session.ongoingState(for: terminal.address),
                        ongoing.goal != nil || ongoing.loop != nil
                    {
                        OngoingHeaderPill(ongoing: ongoing) {
                            showOngoingSheet = true
                        }
                    }

                    if effectiveMode == .terminal {
                        if let disconnected = session.disconnectedInfo(for: terminal.address) {
                            ChatDisconnectedBanner(
                                terminal: terminal,
                                disconnected: disconnected,
                                session: session,
                                compact: true,
                                onOpenTerminal: nil,
                                onReconnected: { resumed in
                                    if resumed.address != terminal.address {
                                        activeAddress = resumed.address
                                    }
                                }
                            )
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                        }
                        TerminalStageView(
                            session: session,
                            terminal: terminal,
                            showSpaceStrip: kind == .agent
                        )
                    } else {
                        ChatStageView(
                            session: session,
                            terminal: terminal,
                            showFindBar: $showFindBar,
                            showBindSheet: $showBindSheet,
                            showRewindSheet: $showRewindSheet,
                            showScheduleSheet: $showScheduleSheet,
                            pendingDraftInsertion: $pendingDraftInsertion,
                            initialSearchQuery: initialSearchQuery,
                            onSwitchToTerminal: {
                                stageMode = .terminal
                            },
                            onJumpToTerminal: { target in
                                activeAddress = target
                            },
                            onNewAgentHere: onNewAgentHere,
                            onRemovedFinished: {
                                dismiss()
                            },
                            onOpenWorkspaceInspector: {
                                showWorkspaceInspector = true
                            }
                        )
                    }
                }
            } else if session.snapshot == nil && (session.connectionStatus == .connecting || session.connectionStatus.isConnected) {
                VStack(spacing: 12) {
                    ProgressView()
                    Text(VelaL10n.r("Connecting to Host Bridge…"))
                        .font(.subheadline)
                        .foregroundStyle(colors.inkSecondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ContentUnavailableView(
                    VelaL10n.r("Session Unavailable"),
                    systemImage: "terminal",
                    description: Text(VelaL10n.r("Terminal \"\(activeAddress)\" is no longer present in the Host Bridge snapshot."))
                )
            }
        }
        .background(colors.canvas.ignoresSafeArea())
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .principal) {
                headerTitle(colors: colors)
            }
            ToolbarItemGroup(placement: .topBarTrailing) {
                if let terminal {
                    Button {
                        showWorkspaceInspector = true
                    } label: {
                        HStack(spacing: 3) {
                            if workspaceDirtyCount > 0 {
                                Text(verbatim: "±\(workspaceDirtyCount)")
                                    .font(.caption.monospaced().weight(.bold))
                                    .foregroundStyle(colors.ink)
                            } else {
                                Image(systemName: "folder")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(colors.inkSecondary)
                            }
                        }
                        .padding(.horizontal, 6)
                        .padding(.vertical, 4)
                    }
                    .accessibilityLabel(
                        workspaceDirtyCount > 0
                            ? VelaL10n.r("Workspace Inspector, \(workspaceDirtyCount) changed files")
                            : VelaL10n.r("Workspace Inspector")
                    )
                    .accessibilityIdentifier("workspaceInspectorButton")
                }
                if let terminal, terminal.isLive, !isTerminalOnly {
                    modeToggle(colors: colors)
                }
                if let terminal {
                    Menu {
                        Button {
                            showWorkspaceInspector = true
                        } label: {
                            Label(VelaL10n.r("Workspace Inspector…"), systemImage: "folder.badge.gearshape")
                        }
                        if effectiveMode == .chat {
                            Button {
                                showFindBar.toggle()
                            } label: {
                                Label(
                                    showFindBar ? VelaL10n.r("Hide Find") : VelaL10n.r("Find in Chat"),
                                    systemImage: "magnifyingglass"
                                )
                            }
                            if terminal.isLive {
                                let engine = HerdrSidebarQueries.engineTag(for: terminal, in: session.snapshot)
                                if HerdrRewindGating.canOpenRewindSheet(
                                    engine: engine,
                                    isLocal: terminal.machine == nil,
                                    isLive: terminal.isLive
                                ) {
                                    Button {
                                        showRewindSheet = true
                                    } label: {
                                        Label(
                                            HerdrRewindGating.isBranchableEngine(engine)
                                                ? VelaL10n.r("Rewind & Branch…")
                                                : VelaL10n.r("Rewind…"),
                                            systemImage: "arrow.counterclockwise"
                                        )
                                    }
                                }
                                Button {
                                    showScheduleSheet = true
                                } label: {
                                    Label(VelaL10n.r("Schedule Send…"), systemImage: "clock")
                                }
                                Button {
                                    showBindSheet = true
                                } label: {
                                    Label(VelaL10n.r("Bind Transcript…"), systemImage: "link")
                                }
                            }
                        }
                        Divider()
                        TerminalContextMenuItems(
                            terminal: terminal,
                            session: session,
                            actions: actions,
                            onNewAgentHere: onNewAgentHere,
                            onRestarted: { restarted in
                                if restarted.address != activeAddress {
                                    activeAddress = restarted.address
                                }
                            }
                        )
                    } label: {
                        Image(systemName: "ellipsis")
                            .fontWeight(.semibold)
                    }
                    .accessibilityLabel(VelaL10n.r("Session actions"))
                    .accessibilityIdentifier("agentActionsMenu")
                }
            }
        }
        .onAppear {
            if !hasInitializedMode {
                hasInitializedMode = true
                stageMode = isTerminalOnly ? .terminal : .chat
            }
        }
        .task(id: "\(activeAddress)::\(scenePhase == .active ? 1 : 0)::\(session.connectionStatus.isConnected ? 1 : 0)") {
            guard scenePhase == .active else {
                await session.setActiveTerminal(nil)
                return
            }
            guard session.connectionStatus.isConnected else { return }
            if session.isTerminalSleeping(activeAddress) {
                let targetAddress = activeAddress
                do {
                    let wokenAddress = try await session.wakeTerminalIfNeeded(targetAddress)
                    guard !Task.isCancelled, activeAddress == targetAddress else { return }
                    if wokenAddress != targetAddress {
                        activeAddress = wokenAddress
                        return
                    }
                } catch is CancellationError {
                    return
                } catch {
                    guard !Task.isCancelled, activeAddress == targetAddress else { return }
                    actions.actionError = error.localizedDescription
                }
            }
            await session.setActiveTerminal(activeAddress)
            if let terminal,
                terminal.isLive,
                HerdrSidebarQueries.tone(for: terminal, in: session.snapshot) == .unread
            {
                try? await session.markSeen(activeAddress)
            }
        }
        .task(id: "\(activeAddress)::\(terminal?.turn ?? 0)::\(terminal?.status?.state ?? "")::\(session.connectionStatus.isConnected ? 1 : 0)") {
            guard session.connectionStatus.isConnected, terminal != nil else { return }
            let address = activeAddress
            if let status = try? await session.workspaceGitStatus(target: .herdr(address: address)) {
                guard activeAddress == address else { return }
                workspaceDirtyCount = WorkspaceInspectorHelpers.dirtyFileCount(in: status)
            }
        }
        .onChange(of: activeAddress) { _, _ in
            workspaceDirtyCount = 0
        }
        .onDisappear {
            Task { await session.setActiveTerminal(nil) }
        }
        .sheet(isPresented: $showOngoingSheet) {
            if let terminal, let ongoing = session.ongoingState(for: terminal.address) {
                OngoingDetailSheet(ongoing: ongoing)
            }
        }
        .sheet(isPresented: $showWorkspaceInspector) {
            if let terminal {
                let canMentionInChat = terminal.isLive && !isTerminalOnly
                WorkspaceInspectorSheetView(
                    session: session,
                    terminal: terminal,
                    onDirtyCountChanged: { count in
                        workspaceDirtyCount = count
                    },
                    onMentionFile: canMentionInChat ? { relPath in
                        stageMode = .chat
                        pendingDraftInsertion = WorkspaceInspectorHelpers.formatFileMention(relPath)
                    } : nil
                )
            }
        }
        .terminalActionDialogs(
            state: actions,
            session: session,
            onKilled: { killedAddress in
                if killedAddress == activeAddress {
                    dismiss()
                }
            }
        )
    }

    private func headerTitle(colors: VelaMonoColors) -> some View {
        let title = terminal.map { HerdrSidebarQueries.displayTitle(for: $0, in: session.snapshot) } ?? activeAddress
        let engine = terminal.map { HerdrSidebarQueries.engineTag(for: $0, in: session.snapshot) }
        let cwd = terminal.map { HerdrPathHelpers.shortenedCwd($0.foreground?.cwd ?? $0.cwd) } ?? ""

        return HStack(spacing: 7) {
            EngineIcon(engine: engine, size: 16)
            VStack(alignment: .leading, spacing: 0) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                if !cwd.isEmpty {
                    Text(cwd)
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkSecondary)
                        .lineLimit(1)
                }
            }
        }
    }

    private func modeToggle(colors: VelaMonoColors) -> some View {
        HStack(spacing: 2) {
            Button {
                stageMode = .chat
            } label: {
                Text(VelaL10n.r("Chat"))
                    .font(.caption.weight(.semibold))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 5)
                    .foregroundStyle(effectiveMode == .chat ? colors.onProminent : colors.inkSecondary)
                    .background(
                        effectiveMode == .chat ? colors.prominentFill : Color.clear,
                        in: Capsule()
                    )
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("stageModeChat")

            Button {
                stageMode = .terminal
            } label: {
                Image(systemName: "terminal")
                    .font(.caption.weight(.bold))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 5)
                    .foregroundStyle(effectiveMode == .terminal ? colors.onProminent : colors.inkSecondary)
                    .background(
                        effectiveMode == .terminal ? colors.prominentFill : Color.clear,
                        in: Capsule()
                    )
            }
            .buttonStyle(.plain)
            .accessibilityLabel(VelaL10n.r("Terminal"))
            .accessibilityIdentifier("stageModeTerminal")
        }
        .padding(2)
        .fixedSize(horizontal: true, vertical: false)
    }

    private func multiPaneStrip(panes: [HerdrSidebarTabPane], colors: VelaMonoColors) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Text(VelaL10n.r("PANES"))
                    .font(.caption2.weight(.bold))
                    .tracking(0.6)
                    .foregroundStyle(colors.inkTertiary)
                ForEach(panes) { pane in
                    let isSelected = pane.address == activeAddress
                    Button {
                        activeAddress = pane.address
                        if let next = session.terminal(for: pane.address),
                            next.isLive,
                            HerdrSidebarQueries.kind(for: next, in: session.snapshot) != .agent
                        {
                            stageMode = .terminal
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Text(verbatim: "\(pane.index)")
                                .font(.caption2.monospaced().weight(.bold))
                            Text(pane.title)
                                .font(.caption.weight(.medium))
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .foregroundStyle(isSelected ? colors.onProminent : colors.ink)
                        .background(
                            isSelected ? colors.prominentFill : colors.surfaceSubtle,
                            in: Capsule()
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("paneSwitch_\(pane.index)")
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
        }
        .background(colors.canvas)
        .overlay(alignment: .bottom) {
            Rectangle().fill(colors.hairline).frame(height: 0.5)
        }
    }
}
#endif
