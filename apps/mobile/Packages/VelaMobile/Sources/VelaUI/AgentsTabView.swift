#if os(iOS)
import SwiftUI
import VelaProtocol

/// Full Desktop `Machine -> Space / Project` parity tree with sort modes
/// (`By space` / `By recent` / `By status` / `By name`), multi-pane L-nesting,
/// collapsible `>_ N` workspace terminals, and full long-press context menu actions.
public struct AgentsTabView: View {
    @Bindable private var session: BridgeSessionModel
    @Binding private var path: NavigationPath
    private let onTapNewAgent: (NewAgentSpacePrefill?) -> Void
    private let onOpenProject: ((String, String?) -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @State private var expandedSpaceTerminals: Set<String> = []
    @State private var collapsedSpaces: Set<String> = []
    @State private var showTranscriptSearch = false
    @State private var showArchivedSheet = false
    @State private var selectedArchivedChat: HerdrArchivedChat?
    @State private var actions = TerminalActionState()

    public init(
        session: BridgeSessionModel,
        path: Binding<NavigationPath>,
        onTapNewAgent: @escaping (NewAgentSpacePrefill?) -> Void,
        onOpenProject: ((String, String?) -> Void)? = nil
    ) {
        self.session = session
        _path = path
        self.onTapNewAgent = onTapNewAgent
        self.onOpenProject = onOpenProject
    }

    private var baseTree: HerdrSidebarTree {
        guard let snapshot = session.snapshot else {
            return HerdrSidebarTree(
                machines: [],
                other: [],
                totalLive: 0,
                attentionAddresses: [],
                tabPanesByAddress: [:]
            )
        }
        return HerdrSidebarQueries.standaloneTree(from: snapshot)
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let model = HerdrSidebarSorter.sortTree(baseTree, mode: session.sidebarSortMode)

        NavigationStack(path: $path) {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if model.totalLive == 0 {
                        emptyAgentsCard(colors: colors)
                    } else {
                        switch session.sidebarSortMode {
                        case .space, .name:
                            machineSpaceTree(model: model, colors: colors)
                        case .time:
                            timeSortedSections(
                                view: HerdrSidebarSorter.buildTimeView(baseTree),
                                colors: colors
                            )
                        case .status:
                            statusSortedSections(
                                view: HerdrSidebarSorter.buildStatusView(baseTree),
                                colors: colors
                            )
                        }
                    }

                    if !session.snoozedEntries.isEmpty {
                        SnoozedShelfCard(
                            entries: session.snoozedEntries,
                            session: session,
                            onSelect: { addr in
                                path.append(TerminalNavRoute(address: addr))
                            },
                            onResumeNow: { entry in
                                Task {
                                    do {
                                        _ = try await session.resumeSnoozedNow(terminal: entry.terminal)
                                    } catch {
                                        actions.actionError = error.localizedDescription
                                    }
                                }
                            },
                            onCancel: { entry in
                                Task {
                                    do {
                                        _ = try await session.cancelSnooze(terminal: entry.terminal)
                                    } catch {
                                        actions.actionError = error.localizedDescription
                                    }
                                }
                            }
                        )
                    }

                    if !session.archivedChats.isEmpty {
                        ArchivedChatsShelfCard(
                            archivedChats: session.archivedChats,
                            onPreview: { chat in
                                selectedArchivedChat = chat
                                showArchivedSheet = true
                            },
                            onReopen: { chat in
                                Task {
                                    do {
                                        let result = try await session.reopenArchivedChat(archiveId: chat.id)
                                        switch result {
                                        case .true(let terminal, _):
                                            path.append(TerminalNavRoute(address: terminal.address))
                                        case .false(let reason):
                                            actions.actionError = reason
                                        }
                                    } catch {
                                        actions.actionError = error.localizedDescription
                                    }
                                }
                            },
                            onForget: { chat in
                                Task {
                                    do {
                                        _ = try await session.forgetArchivedChat(archiveId: chat.id)
                                    } catch {
                                        actions.actionError = error.localizedDescription
                                    }
                                }
                            }
                        )
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .background(colors.canvas.ignoresSafeArea())
            .scrollEdgeEffectStyle(.soft, for: .all)
            .navigationTitle(VelaL10n.r("Agents"))
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Menu {
                        ForEach(HerdrSidebarSortMode.allCases) { mode in
                            Button {
                                session.sidebarSortMode = mode
                            } label: {
                                if session.sidebarSortMode == mode {
                                    Label(VelaL10n.sortModeLabel(mode), systemImage: "checkmark")
                                } else {
                                    Text(VelaL10n.sortModeLabel(mode))
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "arrow.up.arrow.down")
                                .font(.caption.weight(.semibold))
                            Text(VelaL10n.sortModeLabel(session.sidebarSortMode))
                                .font(.caption.weight(.semibold))
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        .foregroundStyle(colors.ink)
                        .padding(.horizontal, 4)
                    }
                    .accessibilityIdentifier("agentsSortMenu")
                }

                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        showTranscriptSearch = true
                    } label: {
                        Image(systemName: "magnifyingglass")
                            .fontWeight(.semibold)
                    }
                    .accessibilityLabel(VelaL10n.r("Search transcripts"))
                    .accessibilityIdentifier("agentsSearchTranscripts")

                    Button {
                        selectedArchivedChat = nil
                        showArchivedSheet = true
                    } label: {
                        Image(systemName: "archivebox")
                            .fontWeight(.semibold)
                    }
                    .accessibilityLabel(VelaL10n.r("Archived chats"))
                    .accessibilityIdentifier("agentsArchivedChats")

                    Button {
                        onTapNewAgent(nil)
                    } label: {
                        Image(systemName: "plus")
                            .fontWeight(.semibold)
                    }
                    .accessibilityLabel(VelaL10n.r("New agent"))
                    .accessibilityIdentifier("agentsNewAgent")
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
        }
        .sheet(isPresented: $showTranscriptSearch) {
            CrossMachineSearchSheetView(session: session) { terminalAddress, query in
                path.append(TerminalNavRoute(address: terminalAddress, initialSearchQuery: query))
            }
        }
        .sheet(isPresented: $showArchivedSheet, onDismiss: { selectedArchivedChat = nil }) {
            ArchivedChatsSheetView(
                session: session,
                initialChat: selectedArchivedChat,
                onReopened: { terminal in
                    path.append(TerminalNavRoute(address: terminal.address))
                }
            )
        }
        .terminalActionDialogs(
            state: actions,
            session: session,
            onAdoptedToProject: { adopted in
                onOpenProject?(adopted.project.slug, adopted.thread.id)
            }
        )
    }

    // MARK: - Machine -> Space Tree

    @ViewBuilder
    private func machineSpaceTree(model: HerdrSidebarTree, colors: VelaMonoColors) -> some View {
        ForEach(model.machines) { machineGroup in
            let machineName = machineGroup.machine ?? VelaL10n.tr("This computer")
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    VelaStatusDot(state: machineGroup.state == "connected" ? .live : .idle, size: 7)
                    Text(machineName.uppercased())
                        .font(.caption.weight(.bold))
                        .tracking(0.7)
                        .foregroundStyle(colors.inkTertiary)
                    if let host = machineGroup.host, !host.isEmpty {
                        Text(host)
                            .font(.caption2.monospaced())
                            .foregroundStyle(colors.inkTertiary)
                            .lineLimit(1)
                    }
                    Spacer()
                }
                .padding(.horizontal, 6)

                ForEach(machineGroup.spaces) { space in
                    spaceCard(space, colors: colors)
                }
            }
        }

        if !model.other.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                Text(VelaL10n.tr("Other").uppercased())
                    .font(.caption.weight(.bold))
                    .tracking(0.7)
                    .foregroundStyle(colors.inkTertiary)
                    .padding(.horizontal, 6)
                VStack(spacing: 0) {
                    ForEach(Array(model.other.enumerated()), id: \.element.id) { index, item in
                        sidebarItemButton(item, spaceSubtitle: nil, colors: colors)
                        if index < model.other.count - 1 {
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
    }

    private func spaceCard(_ space: HerdrSidebarTreeSpace, colors: VelaMonoColors) -> some View {
        let isCollapsed = collapsedSpaces.contains(space.key)
        let terminalsExpanded = expandedSpaceTerminals.contains(space.key)

        return VStack(spacing: 0) {
            HStack(spacing: 8) {
                Button {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        if isCollapsed {
                            collapsedSpaces.remove(space.key)
                        } else {
                            collapsedSpaces.insert(space.key)
                        }
                    }
                } label: {
                    HStack(spacing: 7) {
                        Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(colors.inkTertiary)
                            .frame(width: 12)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(space.name)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(colors.ink)
                                .lineLimit(1)
                            if let folder = space.folder, !folder.isEmpty {
                                Text(HerdrPathHelpers.shortenedCwd(folder))
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(colors.inkTertiary)
                                    .lineLimit(1)
                            }
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                Spacer(minLength: 6)

                if !space.terminals.isEmpty {
                    Button {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            if terminalsExpanded {
                                expandedSpaceTerminals.remove(space.key)
                            } else {
                                expandedSpaceTerminals.insert(space.key)
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "terminal")
                                .font(.system(size: 10, weight: .semibold))
                            Text(verbatim: "\(space.terminals.count)")
                                .font(.caption2.monospaced().weight(.bold))
                        }
                        .foregroundStyle(terminalsExpanded ? colors.onProminent : colors.inkSecondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(
                            terminalsExpanded ? colors.prominentFill : colors.surfaceSubtle,
                            in: Capsule()
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(VelaL10n.r("\(space.terminals.count) workspace terminals in \(space.name)"))
                    .accessibilityIdentifier("spaceTerminalsChip_\(space.spaceId)")
                }

                Button {
                    onTapNewAgent(
                        NewAgentSpacePrefill(
                            machine: space.machine,
                            cwd: space.folder,
                            spaceId: space.realSpaceId
                        )
                    )
                } label: {
                    Image(systemName: "plus")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(colors.inkSecondary)
                        .frame(width: 28, height: 28)
                        .background(colors.surfaceSubtle, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(VelaL10n.r("New agent in \(space.name)"))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)

            if !isCollapsed {
                if !space.items.isEmpty {
                    Divider()
                    ForEach(Array(space.items.enumerated()), id: \.element.id) { index, item in
                        sidebarItemButton(item, spaceSubtitle: nil, colors: colors)
                        if index < space.items.count - 1 {
                            Divider().padding(.leading, item.depth > 0 ? 64 : 48)
                        }
                    }
                }

                if terminalsExpanded && !space.terminals.isEmpty {
                    Divider()
                    VStack(spacing: 0) {
                        ForEach(Array(space.terminals.enumerated()), id: \.element.id) { index, term in
                            sidebarTerminalButton(term, colors: colors)
                            if index < space.terminals.count - 1 {
                                Divider().padding(.leading, 48)
                            }
                        }
                    }
                    .background(colors.surfaceSubtle.opacity(0.6))
                }
            }
        }
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
        .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
    }

    // MARK: - Time & Status Flat Sections

    @ViewBuilder
    private func timeSortedSections(view: HerdrTimeSidebarView, colors: VelaMonoColors) -> some View {
        ForEach(view.sections) { section in
            groupedSectionCard(title: VelaL10n.timeBucketLabel(section.bucket), entries: section.items, colors: colors)
        }
        if !view.terminals.isEmpty {
            groupedSectionCard(title: VelaL10n.tr("Terminals"), entries: view.terminals, colors: colors)
        }
    }

    @ViewBuilder
    private func statusSortedSections(view: HerdrStatusSidebarView, colors: VelaMonoColors) -> some View {
        ForEach(view.sections) { section in
            groupedSectionCard(title: VelaL10n.statusToneLabel(section.tone), entries: section.items, colors: colors)
        }
        if !view.terminals.isEmpty {
            groupedSectionCard(title: VelaL10n.tr("Terminals"), entries: view.terminals, colors: colors)
        }
    }

    private func groupedSectionCard(
        title: String,
        entries: [HerdrGroupedSidebarItem],
        colors: VelaMonoColors
    ) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(title.uppercased())
                    .font(.caption.weight(.bold))
                    .tracking(0.7)
                    .foregroundStyle(colors.inkTertiary)
                Spacer()
                Text(verbatim: "\(entries.count)")
                    .font(.caption.monospaced().weight(.semibold))
                    .foregroundStyle(colors.inkTertiary)
            }
            .padding(.horizontal, 6)

            VStack(spacing: 0) {
                ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                    let spaceDisplay = entry.spaceKey == "__other__" ? VelaL10n.tr("Other") : entry.spaceName
                    let sub = [entry.machine ?? VelaL10n.tr("This computer"), spaceDisplay].joined(separator: " · ")
                    sidebarItemButton(entry.item, spaceSubtitle: sub, colors: colors)
                    if index < entries.count - 1 {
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

    // MARK: - Row Subviews

    private func sidebarItemButton(
        _ item: HerdrSidebarTreeItem,
        spaceSubtitle: String?,
        colors: VelaMonoColors
    ) -> some View {
        let relTime = VelaL10n.formatRelativeTime(
            timestampMs: item.activityMs
        )
        let panes = HerdrSidebarQueries.tabPanes(for: item.terminal, in: session.snapshot)
        let paneIndex = panes.first(where: { $0.address == item.terminal.address })?.index
        let disconnected = session.disconnectedInfo(for: item.terminal.address)

        return Button {
            path.append(TerminalNavRoute(address: item.terminal.address))
        } label: {
            HStack(spacing: 11) {
                if item.depth > 0 {
                    // L-shaped nesting guide for same-tab sibling panes (`paneDepth == 1`) or parented subagents.
                    LNestGuide(color: colors.hairlineStrong)
                        .frame(width: 14, height: 22)
                }

                EngineIcon(engine: item.engineTag, size: 19)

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
                    if let spaceSubtitle {
                        Text(spaceSubtitle)
                            .font(.caption)
                            .foregroundStyle(colors.inkSecondary)
                            .lineLimit(1)
                    } else if let disconnected {
                        Text(verbatim: disconnected.reason)
                            .font(.caption)
                            .foregroundStyle(colors.blocked)
                            .lineLimit(1)
                    } else if let msg = item.terminal.status?.msg, !msg.isEmpty {
                        Text(msg)
                            .font(.caption)
                            .foregroundStyle(item.tone == .waiting ? colors.blocked : colors.inkSecondary)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 6)

                HStack(spacing: 7) {
                    if let ongoing = session.ongoingState(for: item.terminal.address), ongoing.blocksAutoSleep {
                        VelaOngoingRowBadge(ongoing: ongoing)
                    }
                    if session.isTerminalSleeping(item.terminal.address)
                        && session.snoozeState(for: item.terminal.address) == nil {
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
                    if let paneIndex, panes.count > 1 {
                        Text(verbatim: "P\(paneIndex)")
                            .font(.caption2.monospaced().weight(.bold))
                            .foregroundStyle(colors.inkSecondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(colors.surfaceSubtle, in: Capsule())
                    }
                    if session.snoozeState(for: item.terminal.address) != nil {
                        Image(systemName: "moon")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(colors.inkTertiary)
                            .accessibilityLabel(VelaL10n.r("Snoozed"))
                    } else if disconnected != nil {
                        Image(systemName: "bolt.slash")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(colors.blocked)
                            .accessibilityLabel(VelaL10n.r("Exited to shell"))
                    } else if let mark = item.statusMark {
                        VelaStatusMark(state: mark.statusMarkState, size: 14)
                    }
                    Text(relTime)
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .contentShape(Rectangle())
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

    private func sidebarTerminalButton(_ item: HerdrSidebarTreeItem, colors: VelaMonoColors) -> some View {
        Button {
            path.append(TerminalNavRoute(address: item.terminal.address))
        } label: {
            HStack(spacing: 11) {
                Image(systemName: item.kind == .process ? "gearshape.2" : "terminal")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(item.kind == .process ? colors.live : colors.inkSecondary)
                    .frame(width: 20)

                VStack(alignment: .leading, spacing: 1) {
                    Text(item.title)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    Text(
                        verbatim: item.kind == .process
                            ? (item.terminal.foreground?.name.isEmpty == false ? item.terminal.foreground!.name : item.engineTag)
                            : "shell"
                    )
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                }
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(colors.inkTertiary)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .contentShape(Rectangle())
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

    private func emptyAgentsCard(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(session.connectionStatus.isConnected ? VelaL10n.r("No Live Agents") : VelaL10n.r("Host Bridge Offline"))
                .font(.headline)
            Text(
                session.connectionStatus.isConnected
                    ? VelaL10n.r("Local and remote Herdr spaces appear automatically once an agent or shell starts.")
                    : VelaL10n.r("Reconnect to your Host Bridge over Tailscale to browse machines and spaces.")
            )
            .font(.subheadline)
            .foregroundStyle(colors.inkSecondary)
            Button {
                if session.connectionStatus.isConnected {
                    onTapNewAgent(nil)
                } else {
                    session.reconnect()
                }
            } label: {
                Text(session.connectionStatus.isConnected ? VelaL10n.r("Launch Agent") : VelaL10n.r("Reconnect"))
                    .foregroundStyle(colors.onProminent)
            }
            .buttonStyle(.glassProminent)
            .tint(colors.prominentFill)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
    }
}

/// Crisp L-shaped nesting indicator for multi-pane tabs and child subagents.
private struct LNestGuide: View {
    let color: Color

    var body: some View {
        GeometryReader { geo in
            Path { path in
                let x = geo.size.width * 0.35
                let midY = geo.size.height * 0.52
                path.move(to: CGPoint(x: x, y: 0))
                path.addLine(to: CGPoint(x: x, y: midY))
                path.addLine(to: CGPoint(x: geo.size.width, y: midY))
            }
            .stroke(color, style: StrokeStyle(lineWidth: 1.25, lineCap: .round, lineJoin: .round))
        }
        .accessibilityHidden(true)
    }
}
#endif
