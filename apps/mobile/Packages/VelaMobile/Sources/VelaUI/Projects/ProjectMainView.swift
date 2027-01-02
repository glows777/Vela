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
    @State private var stageSheets = ConversationStageSheetState()
    @State private var initialGoalDraft = ""
    @State private var isLaunchingMain = false
    @State private var launchError: String?
    @State private var showPendingDockExpanded = true
    @State private var sessionInlineCardIds = ProjectInlineCardIds()
    @State private var hasMainDraft = false
    @State private var channelVisitToken: UInt64?
    @State private var previewLibraryNode: ProjectLibraryNode?
    @State private var channelUiActions = ProjectIntelligentUiActionQueue()
    @State private var jumpMessageSeq = 0
    @State private var jumpMessageRequest: ProjectJumpMessageRequest?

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
            + projectsModel.pendingDecisions(for: projectSlug).decisionMessages.count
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
        .live(
            session: session,
            projectSlug: projectSlug,
            onSelectThread: onOpenThread,
            onInlineCardIdsChange: { sessionInlineCardIds = $0 }
        )
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        VStack(spacing: 0) {
            if let error = projectsModel.activeProjectError ?? projectsModel.lastActionError {
                VelaErrorBanner(
                    message: error,
                    layout: .bar,
                    lineLimit: 2,
                    onDismiss: {
                        projectsModel.activeProjectError = nil
                        projectsModel.lastActionError = nil
                    }
                )
            }

            if project != nil {
                VelaConversationModeBar(
                    selection: $conversationMode,
                    accessibilityId: "projectMainModePicker"
                )
            }

            if projectsModel.maintenanceState.lastFlushResultBySlug[projectSlug] != nil
                || projectsModel.maintenanceState.lastFlushErrorBySlug[projectSlug] != nil
            {
                ProjectFlushMemoryFeedbackBanner(session: session, projectSlug: projectSlug)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
            }

            if !dockPendingProposals.isEmpty || !dockPendingP2P.isEmpty {
                livePendingCardsDock(colors: colors)
            }

            if projectsModel.isLoadingActiveProject && project == nil {
                VelaLoadingStateRow(message: VelaL10n.r("Loading project…", locale: locale))
                    .frame(maxHeight: .infinity)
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
                    terminalAddress: project?.mainTerminalAddress,
                    workspaceRoot: mainWorkspaceRoot,
                    projectInlineHandlers: inlineHandlers,
                    jumpMessageRequest: jumpMessageRequest,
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
                ConversationSessionStageView(
                    session: session,
                    terminal: terminal,
                    isTerminalStage: stageMode == .terminal,
                    showTerminalSpaceStrip: false,
                    sheets: $stageSheets,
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
            } else {
                emptyMainStarterView(colors: colors)
            }
        }
        .velaConversationNavigationChrome(
            colors: colors,
            principal: { headerTitle(colors: colors) },
            trailing: {
                overviewToolbarButton(colors: colors)
                overflowMenu
            }
        )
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
            if !sending { drainChannelIntelligentUiSendsIfReady() }
        }
        .onChange(of: channelUiActions.isDraining) { _, draining in
            if !draining { drainChannelIntelligentUiSendsIfReady() }
        }
        .onChange(of: projectSlug, initial: true) { _, nextSlug in
            channelUiActions.syncScope(nextSlug)
        }
        .onChange(of: session.connectionStatus.isConnected) { _, connected in
            if !connected { channelUiActions.clear() }
        }
        .onDisappear {
            channelUiActions.clear()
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
                },
                onJumpToMessage: { messageId in
                    showOverviewSheet = false
                    conversationMode = .messages
                    jumpMessageSeq += 1
                    jumpMessageRequest = ProjectJumpMessageRequest(
                        seq: jumpMessageSeq,
                        messageId: messageId
                    )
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

            ProjectFlushMemoryMenuButton(
                session: session,
                projectSlug: projectSlug
            )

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
                    ProjectStarterHeaderView(
                        project: project,
                        fallbackSlug: projectSlug,
                        showReposSectionTitle: true,
                        rowVerticalPadding: 9
                    )

                    if let launchError {
                        VelaErrorBanner(message: launchError, layout: .compactCard, showDot: false)
                    }
                }
                .padding(16)
            }

            Divider()

            VelaInlinePromptComposer(
                draft: $initialGoalDraft,
                placeholder: VelaL10n.r("Describe what you want this project to accomplish…", locale: locale),
                isSubmitting: isLaunchingMain,
                isDisabled: !session.connectionStatus.isConnected,
                allowEmptySubmit: true,
                inputAccessibilityId: "projectStarterPromptInput",
                sendAccessibilityLabel: VelaL10n.r("Start Main Coordinator", locale: locale),
                sendAccessibilityId: "projectLaunchMainButton",
                onSend: { Task { await launchMainCoordinator() } }
            )
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(colors.canvas)
        }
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
        channelUiActions.enqueue(
            text,
            canSend: session.connectionStatus.isConnected,
            onOverflow: {
                projectsModel.lastActionError = VelaL10n.tr(
                    "Too many pending actions; wait for the current send to finish.",
                    locale: locale
                )
                UINotificationFeedbackGenerator().notificationOccurred(.warning)
            },
            onEnqueued: { drainChannelIntelligentUiSendsIfReady() }
        )
    }

    private func drainChannelIntelligentUiSendsIfReady() {
        let expectedSlug = projectSlug
        channelUiActions.drainIfReady(
            scopeKey: expectedSlug,
            canSend: { session.connectionStatus.isConnected },
            isBusy: { projectsModel.isSendingMessage(for: expectedSlug, target: ProjectsMessagesHelpers.channelTarget) },
            perform: { next in
                projectsModel.lastActionError = nil
                _ = try await projectsModel.sendMessage(
                    slug: expectedSlug,
                    target: ProjectsMessagesHelpers.channelTarget,
                    content: next
                )
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                return true
            },
            onError: { error in
                projectsModel.lastActionError = error.localizedDescription
                UINotificationFeedbackGenerator().notificationOccurred(.error)
            }
        )
    }
}
#endif
