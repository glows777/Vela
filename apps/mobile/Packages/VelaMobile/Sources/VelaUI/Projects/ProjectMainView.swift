#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Native iOS 26 Main Coordinator view for a Vela Project.
/// Clean nav bar with Project name + `Overview` Liquid Glass sheet button (red accent dot/count
/// when `Waiting on you > 0`) + `⋯` menu (`Handoff Main`, `Project Settings`,
/// `Message another project…`), reusing real `ChatStageView` with interactive host-projected
/// `CanonicalDisplaySegment` `project_inline` tokens.
public struct ProjectMainView: View {
    @Bindable private var session: BridgeSessionModel
    private let projectSlug: String
    private let onOpenThread: (String) -> Void
    private let onOpenReadOnlySession: (String) -> Void
    private let onNewAgentHere: (NewAgentSpacePrefill) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.scenePhase) private var scenePhase

    @State private var conversationMode: ProjectConversationMode = .messages
    @State private var stageMode: AgentStageMode = .chat
    @State private var showOverviewSheet = false
    @State private var showSettingsSheet = false
    @State private var showHandoffSheet = false
    @State private var showP2PComposeSheet = false
    @State private var showFindBar = false
    @State private var showBindSheet = false
    @State private var showRewindSheet = false
    @State private var showScheduleSheet = false
    @State private var pendingDraftInsertion: String?
    @State private var initialGoalDraft = ""
    @State private var isLaunchingMain = false
    @State private var launchError: String?
    @State private var showPendingDockExpanded = true
    @State private var sessionInlineCardIds = ProjectInlineCardIds()
    @State private var hasMainDraft = false
    @State private var channelVisitToken: UInt64?
    @State private var previewLibraryNode: ProjectLibraryNode?
    @State private var activeProjectSlug = ""
    @State private var pendingChannelUiSends = ProjectIntelligentUiSendQueue()
    @State private var isDrainingChannelUiSends = false

    public init(
        session: BridgeSessionModel,
        projectSlug: String,
        onOpenThread: @escaping (String) -> Void,
        onOpenReadOnlySession: @escaping (String) -> Void,
        onNewAgentHere: @escaping (NewAgentSpacePrefill) -> Void
    ) {
        self.session = session
        self.projectSlug = projectSlug
        self.onOpenThread = onOpenThread
        self.onOpenReadOnlySession = onOpenReadOnlySession
        self.onNewAgentHere = onNewAgentHere
    }

    private var projectsModel: ProjectsSessionModel {
        session.projects
    }

    private var project: ProjectRecord? {
        projectsModel.project(for: projectSlug)
    }

    private var mainTerminal: HerdrTerminal? {
        guard let address = project?.mainTerminalAddress, !address.isEmpty else { return nil }
        return session.terminal(for: address)
    }

    private var mainWorkspaceRoot: String? {
        ProjectsMessagesHelpers.resolveWorkspaceRoot(terminal: mainTerminal, project: project)
    }

    private var isChannelSending: Bool {
        projectsModel.isSendingMessage(for: projectSlug, target: ProjectsMessagesHelpers.channelTarget)
    }

    private var waitingCount: Int {
        projectsModel.waitingThreadCount(for: projectSlug)
    }

    private var pendingProposals: [ProjectThreadProposal] {
        projectsModel.pendingProposals(for: projectSlug)
    }

    private var pendingP2P: [ProjectP2PApprovalRequest] {
        projectsModel.pendingP2PApprovals(for: projectSlug)
    }

    private var activeInlineCardIds: ProjectInlineCardIds {
        ProjectsMessagesHelpers.activeMainInlineCardIds(
            isMessagesMode: conversationMode == .messages,
            hasMainTerminal: mainTerminal != nil,
            isTerminalStage: stageMode == .terminal && mainTerminal?.isLive == true,
            channelMessages: projectsModel.messages(
                for: projectSlug,
                target: ProjectsMessagesHelpers.channelTarget
            ),
            sessionInlineCardIds: sessionInlineCardIds
        )
    }

    private var dockPendingProposals: [ProjectThreadProposal] {
        pendingProposals.filter { !activeInlineCardIds.proposalIds.contains($0.id) }
    }

    private var dockPendingP2P: [ProjectP2PApprovalRequest] {
        pendingP2P.filter { !activeInlineCardIds.p2pRequestIds.contains($0.id) }
    }

    private var inlineHandlers: ProjectInlineActionHandlers {
        ProjectInlineActionHandlers(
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
            liveProposal: { proposalId in
                projectsModel.liveProposal(for: proposalId)
            },
            liveP2PApproval: { requestId in
                projectsModel.liveP2PApproval(for: requestId)
            },
            isProposalBusy: { proposalId, itemId in
                projectsModel.isProposalBusy(proposalId: proposalId, itemId: itemId)
            },
            isP2PBusy: { requestId in
                projectsModel.busyP2PApprovalIds.contains(requestId)
            },
            onSelectThread: { threadId in
                onOpenThread(threadId)
            },
            onStartProposedItem: { proposalId, itemId in
                Task {
                    await projectsModel.startProposedItem(
                        slug: projectSlug,
                        proposalId: proposalId,
                        itemId: itemId
                    )
                }
            },
            onDismissProposedItem: { proposalId, itemId in
                Task {
                    await projectsModel.dismissProposedItem(slug: projectSlug, proposalId: proposalId, itemId: itemId)
                }
            },
            onStartAllProposed: { proposalId in
                Task {
                    await projectsModel.startAllProposed(
                        slug: projectSlug,
                        proposalId: proposalId
                    )
                }
            },
            onResolveP2P: { requestId, decision in
                Task {
                    await projectsModel.resolveP2PApproval(approvalId: requestId, decision: decision)
                }
            },
            onInlineCardIdsChange: { ids in
                sessionInlineCardIds = ids
            }
        )
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        VStack(spacing: 0) {
            if let error = projectsModel.activeProjectError ?? projectsModel.lastActionError {
                inlineErrorBar(error, colors: colors)
            }

            if project != nil {
                conversationModeBar(colors: colors)
            }

            if !dockPendingProposals.isEmpty || !dockPendingP2P.isEmpty {
                livePendingCardsDock(colors: colors)
            }

            if projectsModel.isLoadingActiveProject && project == nil {
                VStack(spacing: 10) {
                    ProgressView()
                    Text(VelaL10n.r("Loading project…", locale: locale))
                        .font(.subheadline)
                        .foregroundStyle(colors.inkSecondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if project == nil, let loadErr = projectsModel.activeProjectError {
                VStack(spacing: 12) {
                    Text(verbatim: loadErr)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(colors.blocked)
                        .multilineTextAlignment(.center)
                    Button(VelaL10n.r("Retry", locale: locale)) {
                        Task { await projectsModel.openProject(slug: projectSlug) }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(colors.prominentFill)
                    .foregroundStyle(colors.onProminent)
                }
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if conversationMode == .messages {
                ProjectMessageStreamView(
                    session: session,
                    projectSlug: projectSlug,
                    target: ProjectsMessagesHelpers.channelTarget,
                    hasLegacySession: mainTerminal != nil,
                    terminalAddress: project?.mainTerminalAddress,
                    workspaceRoot: mainWorkspaceRoot,
                    projectInlineHandlers: inlineHandlers,
                    onSendToAgent: session.connectionStatus.isConnected
                        ? { text in enqueueChannelIntelligentUiMessage(text) }
                        : nil,
                    onOpenThread: onOpenThread,
                    onSwitchToSession: { conversationMode = .session },
                    onOpenLibraryNode: { node in previewLibraryNode = node },
                    onDraftNonEmptyChanged: { nonEmpty in
                        hasMainDraft = nonEmpty
                        projectsModel.updateMainDraftPresence(nonEmpty, slug: projectSlug)
                    }
                )
            } else if let terminal = mainTerminal {
                if stageMode == .terminal && terminal.isLive {
                    TerminalStageView(session: session, terminal: terminal, showSpaceStrip: false)
                } else {
                    ChatStageView(
                        session: session,
                        terminal: terminal,
                        showFindBar: $showFindBar,
                        showBindSheet: $showBindSheet,
                        showRewindSheet: $showRewindSheet,
                        showScheduleSheet: $showScheduleSheet,
                        pendingDraftInsertion: $pendingDraftInsertion,
                        onSwitchToTerminal: { stageMode = .terminal },
                        onJumpToTerminal: { target in
                            if let thread = projectsModel.threads(for: projectSlug).first(where: { $0.terminalAddress == target }) {
                                onOpenThread(thread.id)
                            } else {
                                onOpenReadOnlySession(target)
                            }
                        },
                        onNewAgentHere: onNewAgentHere,
                        onRemovedFinished: {},
                        projectInlineHandlers: inlineHandlers
                    )
                }
            } else {
                emptyMainStarterView(colors: colors)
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
                overviewToolbarButton(colors: colors)
                overflowMenu
            }
        }
        .task(id: "\(projectSlug)::\(session.connectionStatus.isConnected ? 1 : 0)") {
            guard session.connectionStatus.isConnected else { return }
            await projectsModel.openProject(slug: projectSlug)
        }
        .task(id: "\(projectSlug)::\(scenePhase == .active ? 1 : 0)::\(session.connectionStatus.isConnected ? 1 : 0)") {
            guard session.connectionStatus.isConnected else { return }
            let isActive = scenePhase == .active
            if channelVisitToken == nil {
                channelVisitToken = projectsModel.enterProjectChannel(
                    slug: projectSlug,
                    isForeground: isActive
                )
            } else {
                projectsModel.updatePresenceForeground(isActive, slug: projectSlug)
            }
        }
        .task(id: "\(mainTerminal?.address ?? "")::\(conversationMode.rawValue)::\(scenePhase == .active ? 1 : 0)::\(session.connectionStatus.isConnected ? 1 : 0)") {
            guard let addr = mainTerminal?.address,
                conversationMode == .session,
                scenePhase == .active,
                session.connectionStatus.isConnected
            else { return }
            await session.setActiveTerminal(addr)
        }
        .onChange(of: conversationMode) { _, mode in
            if mode == .messages {
                sessionInlineCardIds = ProjectInlineCardIds()
                Task { await session.setActiveTerminal(nil) }
            } else if hasMainDraft {
                hasMainDraft = false
                projectsModel.updateMainDraftPresence(false, slug: projectSlug)
            }
        }
        .onChange(of: stageMode) { _, mode in
            if mode == .terminal {
                sessionInlineCardIds = ProjectInlineCardIds()
            }
        }
        .onChange(of: mainTerminal?.address) { _, _ in
            sessionInlineCardIds = ProjectInlineCardIds()
        }
        .onChange(of: isChannelSending) { _, sending in
            if !sending {
                drainChannelIntelligentUiSendsIfReady()
            }
        }
        .onChange(of: isDrainingChannelUiSends) { _, draining in
            if !draining {
                drainChannelIntelligentUiSendsIfReady()
            }
        }
        .onChange(of: projectSlug, initial: true) { oldSlug, nextSlug in
            activeProjectSlug = nextSlug
            if !oldSlug.isEmpty && oldSlug != nextSlug {
                pendingChannelUiSends.clear()
            }
        }
        .onChange(of: session.connectionStatus.isConnected) { _, connected in
            if !connected {
                pendingChannelUiSends.clear()
            }
        }
        .onDisappear {
            pendingChannelUiSends.clear()
            if let token = channelVisitToken {
                channelVisitToken = nil
                projectsModel.leaveProjectChannel(slug: projectSlug, token: token)
            }
            Task {
                await session.setActiveTerminal(nil)
            }
        }
        .sheet(isPresented: $showOverviewSheet) {
            ProjectOverviewSheet(
                session: session,
                projectSlug: projectSlug,
                onSelectThread: { threadId in
                    showOverviewSheet = false
                    onOpenThread(threadId)
                }
            )
        }
        .sheet(isPresented: $showSettingsSheet) {
            ProjectSettingsSheet(session: session, projectSlug: projectSlug)
        }
        .sheet(isPresented: $showHandoffSheet) {
            if let project {
                ProjectHandoffSheet(session: session, project: project)
            }
        }
        .sheet(isPresented: $showP2PComposeSheet) {
            ProjectP2PComposeSheet(session: session, fromProjectSlug: projectSlug)
        }
        .sheet(item: $previewLibraryNode) { node in
            ProjectLibraryPreviewSheet(
                session: session,
                projectSlug: projectSlug,
                node: node,
                onOpenSourceThread: { threadId in
                    previewLibraryNode = nil
                    onOpenThread(threadId)
                }
            )
        }
        .accessibilityIdentifier("projectMainView_\(projectSlug)")
    }

    private func conversationModeBar(colors: VelaMonoColors) -> some View {
        VStack(spacing: 0) {
            Picker(VelaL10n.r("Conversation view", locale: locale), selection: $conversationMode) {
                Text(VelaL10n.r("Messages", locale: locale)).tag(ProjectConversationMode.messages)
                Text(VelaL10n.r("Session", locale: locale)).tag(ProjectConversationMode.session)
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 16)
            .padding(.vertical, 7)
            .accessibilityIdentifier("projectMainModePicker")
            Divider()
        }
        .background(colors.canvas)
    }

    // MARK: - Nav Bar Components

    private func headerTitle(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: project?.name ?? projectSlug)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(colors.ink)
                .lineLimit(1)
            if let primaryRepo = project?.repos.first {
                Text(verbatim: ProjectsHelpers.formatRepoShortLabel(primaryRepo))
                    .font(.caption2.monospaced())
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(1)
            }
        }
    }

    private func overviewToolbarButton(colors: VelaMonoColors) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            showOverviewSheet = true
        } label: {
            HStack(spacing: 5) {
                Text(VelaL10n.r("Overview", locale: locale))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                if waitingCount > 0 {
                    HStack(spacing: 3) {
                        Circle()
                            .fill(colors.blocked)
                            .frame(width: 6, height: 6)
                        Text(verbatim: "\(waitingCount)")
                            .font(.caption2.monospaced().weight(.bold))
                            .monospacedDigit()
                            .foregroundStyle(colors.blocked)
                    }
                    .accessibilityIdentifier("projectOverviewWaitingCount")
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .velaGlassCapsule(interactive: true)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(
            waitingCount > 0
                ? VelaL10n.r("Overview, \(waitingCount) waiting on you", locale: locale)
                : VelaL10n.r("Overview", locale: locale)
        )
        .accessibilityIdentifier("projectOverviewButton")
    }

    private var overflowMenu: some View {
        Menu {
            if conversationMode == .session, let terminal = mainTerminal, terminal.isLive {
                Button {
                    stageMode = stageMode == .chat ? .terminal : .chat
                } label: {
                    Label(
                        stageMode == .chat
                            ? VelaL10n.r("Switch to Terminal", locale: locale)
                            : VelaL10n.r("Switch to Chat", locale: locale),
                        systemImage: stageMode == .chat ? "terminal" : "bubble.left"
                    )
                }
            }

            Button {
                showHandoffSheet = true
            } label: {
                Label(VelaL10n.r("Handoff Main", locale: locale), systemImage: "arrow.triangle.2.circlepath")
            }
            .disabled(project == nil)

            Button {
                showSettingsSheet = true
            } label: {
                Label(VelaL10n.r("Project Settings", locale: locale), systemImage: "gearshape")
            }

            Button {
                showP2PComposeSheet = true
            } label: {
                Label(VelaL10n.r("Message another project…", locale: locale), systemImage: "arrow.left.arrow.right")
            }

            if let previous = project?.previousMainSessions, !previous.isEmpty {
                Menu {
                    ForEach(previous) { prev in
                        Button {
                            onOpenReadOnlySession(prev.terminalAddress)
                        } label: {
                            Text(verbatim: "\(prev.engine.displayName) · \(VelaL10n.formatRelativeTime(timestampMs: prev.handedOffAt, locale: locale))")
                        }
                    }
                } label: {
                    Label(VelaL10n.r("Previous main sessions", locale: locale), systemImage: "clock.arrow.circlepath")
                }
            }

            Divider()

            Button {
                Task {
                    await projectsModel.openProject(slug: projectSlug)
                }
            } label: {
                Label(VelaL10n.r("Refresh", locale: locale), systemImage: "arrow.clockwise")
            }
        } label: {
            Image(systemName: "ellipsis")
                .fontWeight(.semibold)
        }
        .accessibilityLabel(VelaL10n.r("Project actions", locale: locale))
        .accessibilityIdentifier("projectMainMenu")
    }

    // MARK: - Live Pending Proposals & Cross-Project P2P Dock

    private func livePendingCardsDock(colors: VelaMonoColors) -> some View {
        let dockProposals = dockPendingProposals
        let dockP2P = dockPendingP2P
        let totalPending = dockProposals.count + dockP2P.count
        return VStack(spacing: 0) {
            Button {
                withAnimation(.easeInOut(duration: 0.18)) {
                    showPendingDockExpanded.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    VelaStatusDot(state: dockP2P.isEmpty ? .live : .blocked, size: 7)
                    Text(VelaL10n.r("Pending actions (\(totalPending))", locale: locale))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.ink)
                    Spacer()
                    Image(systemName: showPendingDockExpanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(colors.inkTertiary)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
            }
            .buttonStyle(.plain)

            if showPendingDockExpanded {
                ScrollView(.vertical, showsIndicators: false) {
                    VStack(spacing: 10) {
                        ForEach(dockP2P) { req in
                            ProjectP2PApprovalCardView(
                                request: req,
                                isBusy: projectsModel.busyP2PApprovalIds.contains(req.id),
                                onResolve: { decision in
                                    Task {
                                        await projectsModel.resolveP2PApproval(approvalId: req.id, decision: decision)
                                    }
                                }
                            )
                        }
                        ForEach(dockProposals) { proposal in
                            ProjectProposalCardView(
                                proposal: proposal,
                                handlers: inlineHandlers
                            )
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.bottom, 10)
                }
                .frame(maxHeight: 280)
            }

            Divider()
        }
        .background(colors.canvas)
    }

    // MARK: - Empty Starter State (No Main Coordinator Launched Yet)

    private func emptyMainStarterView(colors: VelaMonoColors) -> some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(verbatim: project?.name ?? projectSlug)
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
                            Text(VelaL10n.tr("Connected Repositories", locale: locale).uppercased())
                                .font(.caption2.weight(.bold))
                                .tracking(0.6)
                                .foregroundStyle(colors.inkTertiary)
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
                                .padding(.vertical, 9)
                                .background(colors.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .stroke(colors.hairline, lineWidth: 0.75)
                                )
                            }
                        }
                    }

                    if let launchError {
                        Text(verbatim: launchError)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(colors.blocked)
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                }
                .padding(16)
            }

            Divider()

            HStack(alignment: .bottom, spacing: 8) {
                TextField(
                    VelaL10n.r("Describe what you want this project to accomplish…", locale: locale),
                    text: $initialGoalDraft,
                    axis: .vertical
                )
                .font(.callout)
                .lineLimit(1...4)
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(colors.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .stroke(colors.hairlineStrong, lineWidth: 0.75)
                )
                .accessibilityIdentifier("projectStarterPromptInput")

                Button {
                    Task { await launchMainCoordinator() }
                } label: {
                    Group {
                        if isLaunchingMain {
                            ProgressView().controlSize(.mini).tint(colors.onProminent)
                        } else {
                            Image(systemName: "arrow.up")
                                .font(.footnote.weight(.bold))
                                .foregroundStyle(colors.onProminent)
                        }
                    }
                    .frame(width: 36, height: 36)
                    .background(colors.prominentFill, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(isLaunchingMain || !session.connectionStatus.isConnected)
                .accessibilityLabel(VelaL10n.r("Start Main Coordinator", locale: locale))
                .accessibilityIdentifier("projectLaunchMainButton")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(colors.canvas)
        }
    }

    private func inlineErrorBar(_ message: String, colors: VelaMonoColors) -> some View {
        HStack(spacing: 8) {
            VelaStatusDot(state: .blocked, size: 7)
            Text(verbatim: message)
                .font(.caption.weight(.medium))
                .foregroundStyle(colors.blocked)
                .lineLimit(2)
            Spacer(minLength: 4)
            Button(VelaL10n.r("Dismiss", locale: locale)) {
                projectsModel.activeProjectError = nil
                projectsModel.lastActionError = nil
            }
            .font(.caption2.weight(.bold))
            .foregroundStyle(colors.ink)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(colors.blockedSoft)
    }

    private func launchMainCoordinator() async {
        isLaunchingMain = true
        launchError = nil
        defer { isLaunchingMain = false }
        let trimmed = initialGoalDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            _ = try await projectsModel.launchMain(
                slug: projectSlug,
                initialPrompt: trimmed.isEmpty ? nil : trimmed
            )
            initialGoalDraft = ""
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            launchError = error.localizedDescription
        }
    }

    private func enqueueChannelIntelligentUiMessage(_ text: String) {
        guard session.connectionStatus.isConnected else { return }
        switch pendingChannelUiSends.enqueue(text, maxBytes: VelaUiLimits.maxActionTextBytes) {
        case .enqueued:
            drainChannelIntelligentUiSendsIfReady()
        case .droppedFull:
            projectsModel.lastActionError = VelaL10n.tr(
                "Too many pending actions; wait for the current send to finish.",
                locale: locale
            )
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
        case .ignoredEmpty, .rejectedTooLarge:
            break
        }
    }

    private func drainChannelIntelligentUiSendsIfReady() {
        guard !isDrainingChannelUiSends,
            !isChannelSending,
            session.connectionStatus.isConnected,
            !pendingChannelUiSends.isEmpty
        else { return }
        isDrainingChannelUiSends = true
        let expectedSlug = projectSlug
        activeProjectSlug = expectedSlug
        Task {
            defer { isDrainingChannelUiSends = false }
            while activeProjectSlug == expectedSlug,
                session.connectionStatus.isConnected,
                !projectsModel.isSendingMessage(for: expectedSlug, target: ProjectsMessagesHelpers.channelTarget),
                let next = pendingChannelUiSends.popNext()
            {
                projectsModel.lastActionError = nil
                do {
                    _ = try await projectsModel.sendMessage(
                        slug: expectedSlug,
                        target: ProjectsMessagesHelpers.channelTarget,
                        content: next
                    )
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                } catch {
                    if activeProjectSlug == expectedSlug {
                        pendingChannelUiSends.clear()
                        projectsModel.lastActionError = error.localizedDescription
                        UINotificationFeedbackGenerator().notificationOccurred(.error)
                    }
                    return
                }
            }
        }
    }
}
#endif
