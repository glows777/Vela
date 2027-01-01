#if os(iOS)
import SwiftUI
import VelaProtocol

/// Detached iOS 26 Liquid Glass Search tab (`Tab(role: .search)`) acting as the
/// Quick Switcher across live and finished agents, supporting read-only replay,
/// `New agent here`, and `Remove` for finished sessions.
public struct QuickSwitcherView: View {
    @Bindable private var session: BridgeSessionModel
    @Binding private var path: NavigationPath
    private let onTapNewAgent: (NewAgentSpacePrefill?) -> Void
    private let onOpenProject: ((String) -> Void)?
    private let onOpenRemoteScreen: (() -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @State private var searchText: String = ""
    @State private var transcriptSearch = CrossMachineSearchController()
    @State private var actions = TerminalActionState()

    public init(
        session: BridgeSessionModel,
        path: Binding<NavigationPath>,
        onTapNewAgent: @escaping (NewAgentSpacePrefill?) -> Void,
        onOpenProject: ((String) -> Void)? = nil,
        onOpenRemoteScreen: (() -> Void)? = nil
    ) {
        self.session = session
        _path = path
        self.onTapNewAgent = onTapNewAgent
        self.onOpenProject = onOpenProject
        self.onOpenRemoteScreen = onOpenRemoteScreen
    }

    private var showsRemoteScreenRow: Bool {
        guard let creds = session.credentials, onOpenRemoteScreen != nil else { return false }
        guard !normalizedQuery.isEmpty else { return true }
        let q = normalizedQuery
        return "remote screen".contains(q)
            || "screen".contains(q)
            || "desktop".contains(q)
            || "远程控屏".contains(q)
            || "屏幕".contains(q)
            || creds.name.lowercased().contains(q)
    }

    private var normalizedQuery: String {
        searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private var matchingProjects: [ProjectRecord] {
        let active = session.projects.activeProjects
        guard !normalizedQuery.isEmpty else { return active }
        let q = normalizedQuery
        return active.filter {
            $0.name.lowercased().contains(q)
                || $0.slug.lowercased().contains(q)
                || $0.goal.lowercased().contains(q)
        }
    }

    private var matchingLive: [HerdrTerminal] {
        let allLive = (session.snapshot?.terminals ?? []).filter { $0.isLive && !$0.isProjectTerminal }
        return filterTerminals(allLive)
    }

    private var matchingFinished: [HerdrTerminal] {
        guard let snapshot = session.snapshot else { return [] }
        return filterTerminals(
            HerdrSidebarQueries.finishedTerminals(from: snapshot).filter { !$0.isProjectTerminal }
        )
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        let hasTranscriptSearch = HerdrTranscriptSearchHelpers.shouldSearch(searchText)

        NavigationStack(path: $path) {
            List {
                if !showsRemoteScreenRow && matchingProjects.isEmpty && matchingLive.isEmpty && matchingFinished.isEmpty && transcriptSearch.hits.isEmpty && !transcriptSearch.isSearching {
                    ContentUnavailableView(
                        normalizedQuery.isEmpty ? VelaL10n.r("Quick Switcher Ready") : VelaL10n.r("No Matching Sessions"),
                        systemImage: "magnifyingglass",
                        description: Text(
                            normalizedQuery.isEmpty
                                ? VelaL10n.r("Search live and finished local or remote Herdr sessions.")
                                : VelaL10n.r("No sessions matched \"\(searchText)\".")
                        )
                    )
                } else {
                    if showsRemoteScreenRow, let creds = session.credentials, let onOpenRemoteScreen {
                        Section(VelaL10n.r("Remote Screen", locale: locale)) {
                            Button(action: onOpenRemoteScreen) {
                                HStack(spacing: 11) {
                                    Image(systemName: "display")
                                        .font(.body.weight(.semibold))
                                        .foregroundStyle(colors.ink)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(verbatim: creds.name)
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(colors.ink)
                                        Text(VelaL10n.r("Control Mac screen natively", locale: locale))
                                            .font(.caption)
                                            .foregroundStyle(colors.inkSecondary)
                                    }
                                    Spacer()
                                    VelaStatusDot(state: session.connectionStatus.signalState, size: 7)
                                }
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("quickSwitcherRemoteScreenRow")
                        }
                    }

                    if hasTranscriptSearch && (transcriptSearch.isSearching || !transcriptSearch.hits.isEmpty) {
                        Section(
                            transcriptSearch.isSearching && transcriptSearch.hits.isEmpty
                                ? VelaL10n.r("In Agent Chats")
                                : VelaL10n.r("In Agent Chats (\(transcriptSearch.hits.count))")
                        ) {
                            if transcriptSearch.isSearching && transcriptSearch.hits.isEmpty {
                                HStack(spacing: 8) {
                                    ProgressView().controlSize(.mini)
                                    Text(VelaL10n.r("Searching transcripts across hosts…"))
                                        .font(.caption)
                                        .foregroundStyle(colors.inkSecondary)
                                }
                            } else {
                                ForEach(transcriptSearch.hits) { hit in
                                    Button {
                                        let trimmed = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
                                        path.append(TerminalNavRoute(address: hit.terminal, initialSearchQuery: trimmed))
                                    } label: {
                                        TranscriptSearchHitRow(hit: hit, query: searchText)
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }

                    if !matchingProjects.isEmpty, let onOpenProject {
                        Section(VelaL10n.r("Projects (\(matchingProjects.count))", locale: locale)) {
                            ForEach(matchingProjects) { project in
                                Button {
                                    onOpenProject(project.slug)
                                } label: {
                                    ProjectListRow(
                                        project: project,
                                        indicator: session.projects.indicator(for: project.slug)
                                    )
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }

                    if !matchingLive.isEmpty {
                        Section(VelaL10n.r("Live (\(matchingLive.count))")) {
                            ForEach(matchingLive) { terminal in
                                Button {
                                    path.append(TerminalNavRoute(address: terminal.address))
                                } label: {
                                    quickRow(terminal, isFinished: false, colors: colors)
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
                    }

                    if !matchingFinished.isEmpty {
                        Section(VelaL10n.r("Finished (\(matchingFinished.count))")) {
                            ForEach(matchingFinished) { terminal in
                                Button {
                                    path.append(TerminalNavRoute(address: terminal.address))
                                } label: {
                                    quickRow(terminal, isFinished: true, colors: colors)
                                }
                                .buttonStyle(.plain)
                                .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                                    Button(role: .destructive) {
                                        removeFinished(terminal.address)
                                    } label: {
                                        Label(VelaL10n.r("Remove"), systemImage: "trash")
                                    }
                                }
                                .swipeActions(edge: .leading, allowsFullSwipe: false) {
                                    Button {
                                        spawnHere(terminal)
                                    } label: {
                                        Label(VelaL10n.r("New Agent"), systemImage: "plus")
                                    }
                                    .tint(colors.live)
                                }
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
                    }
                }
            }
            .searchable(text: $searchText, prompt: VelaL10n.r("Search live & finished agents"))
            .scrollEdgeEffectStyle(.soft, for: .all)
            .navigationTitle(VelaL10n.r("Quick Switcher"))
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        onTapNewAgent(nil)
                    } label: {
                        Image(systemName: "plus")
                            .fontWeight(.semibold)
                    }
                    .accessibilityLabel(VelaL10n.r("New agent"))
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
            .onChange(of: searchText) { _, next in
                transcriptSearch.updateQuery(next, session: session, includeFinished: true)
            }
            .onDisappear {
                transcriptSearch.cancel()
            }
        }
        .terminalActionDialogs(state: actions, session: session)
    }

    private func quickRow(
        _ terminal: HerdrTerminal,
        isFinished: Bool,
        colors: VelaMonoColors
    ) -> some View {
        let title = HerdrSidebarQueries.displayTitle(for: terminal, in: session.snapshot)
        let engine = HerdrSidebarQueries.engineTag(for: terminal, in: session.snapshot)
        let mark = isFinished ? nil : HerdrSidebarQueries.statusMark(for: terminal, in: session.snapshot)
        let ts = isFinished
            ? (terminal.finishedMs ?? terminal.statusMs ?? terminal.createdMs)
            : (terminal.statusMs ?? terminal.createdMs)
        let rel = VelaL10n.formatRelativeTime(timestampMs: ts)

        return HStack(spacing: 11) {
            EngineIcon(engine: engine, size: 19, monochrome: isFinished)
                .opacity(isFinished ? 0.65 : 1)

            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(isFinished ? colors.inkSecondary : colors.ink)
                    .lineLimit(1)
                Text(
                    [
                        terminal.machine ?? VelaL10n.tr("This computer"),
                        HerdrPathHelpers.shortenedCwd(terminal.foreground?.cwd ?? terminal.cwd),
                    ]
                    .filter { !$0.isEmpty }
                    .joined(separator: " · ")
                )
                .font(.caption)
                .foregroundStyle(colors.inkTertiary)
                .lineLimit(1)
            }

            Spacer(minLength: 6)

            if !isFinished && session.isTerminalSleeping(terminal.address) {
                Image(systemName: "moon.zzz")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(colors.inkTertiary)
                    .accessibilityLabel(VelaL10n.r("Sleeping"))
            }

            if let mark {
                VelaStatusMark(state: mark.statusMarkState, size: 13)
            } else if isFinished {
                Text(VelaL10n.r("Finished"))
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(colors.inkTertiary)
            }

            Text(rel)
                .font(.caption2.monospaced())
                .foregroundStyle(colors.inkTertiary)
        }
        .padding(.vertical, 2)
    }

    private func filterTerminals(_ list: [HerdrTerminal]) -> [HerdrTerminal] {
        guard !normalizedQuery.isEmpty else { return list }
        let q = normalizedQuery
        return list.filter { terminal in
            let title = HerdrSidebarQueries.displayTitle(for: terminal, in: session.snapshot).lowercased()
            return title.contains(q)
                || terminal.address.lowercased().contains(q)
                || HerdrSidebarQueries.engineTag(for: terminal, in: session.snapshot).lowercased().contains(q)
                || (terminal.machine?.lowercased().contains(q) ?? false)
                || terminal.cwd.lowercased().contains(q)
        }
    }

    private func spawnHere(_ terminal: HerdrTerminal) {
        let ctx = HerdrSidebarQueries.resolveSpaceContext(for: terminal, in: session.snapshot)
        onTapNewAgent(NewAgentSpacePrefill(machine: ctx.machine, cwd: ctx.cwd, spaceId: ctx.realSpaceId))
    }

    private func removeFinished(_ address: String) {
        Task {
            do {
                try await session.removeTerminal(address)
            } catch {
                actions.actionError = error.localizedDescription
            }
        }
    }
}
#endif
