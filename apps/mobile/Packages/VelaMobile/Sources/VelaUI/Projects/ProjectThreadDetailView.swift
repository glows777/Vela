#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Pushed pure-conversation Thread Detail view for a Project Thread.
/// Anti-regression redlines:
/// - Clean nav bar ONLY: Thread title, `Resolve`, and top-right toggle to expand Diff/Files/Terminal
///   inspector (`WorkspaceInspectorSheetView` / `TerminalStageView` — NO bloated engine/branch/
///   `[Chat | Diff | Terminal]` sub-bar stacked in pure conversation mode!)
/// - Unified `Ask` approval card handling `409` optimistic-lock conflict refresh
/// - Clean `Steer this thread…` composer with wake-if-sleeping support
public struct ProjectThreadDetailView: View {
    @Bindable private var session: BridgeSessionModel
    private let projectSlug: String
    private let threadId: String
    private let onOpenThread: ((String) -> Void)?
    private let onNewAgentHere: (NewAgentSpacePrefill) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.scenePhase) private var scenePhase

    @State private var conversationMode: ProjectConversationMode = .messages
    @State private var chatController = ChatStageController()
    @State private var fallbackMessages: [ChatMessage] = []
    @State private var fallbackMessagesThreadId: String?
    @State private var loadedThread: ProjectThreadRef?
    @State private var readGeneration: UInt64 = 0
    @State private var activeThreadKey: String = ""
    @State private var approval: ProjectThreadApproval?
    @State private var isResolvingApproval = false
    @State private var approvalError: String?
    @State private var conflictNotice: String?
    @State private var steerDraft = ""
    @State private var isSteering = false
    @State private var steerError: String?
    @State private var isResolvingThread = false
    @State private var showInspectorSheet = false
    @State private var inspectorInitialTab: ProjectThreadInspectorTab = .workspace
    @State private var showTasksSheet = false
    @State private var threadVisitToken: UInt64?
    @State private var previewLibraryNode: ProjectLibraryNode?
    @State private var scrollPhase: ScrollPhase = .idle
    @State private var hasUserScrolled = false
    @State private var isPinnedToBottom = true
    @State private var lastDistanceFromBottom: CGFloat = 0

    public init(
        session: BridgeSessionModel,
        projectSlug: String,
        threadId: String,
        onOpenThread: ((String) -> Void)? = nil,
        onNewAgentHere: @escaping (NewAgentSpacePrefill) -> Void
    ) {
        self.session = session
        self.projectSlug = projectSlug
        self.threadId = threadId
        self.onOpenThread = onOpenThread
        self.onNewAgentHere = onNewAgentHere
    }

    private var projectsModel: ProjectsSessionModel {
        session.projects
    }

    private var thread: ProjectThreadRef? {
        if let live = projectsModel.threads(for: projectSlug).first(where: { $0.id == threadId }) {
            return live
        }
        return loadedThread?.id == threadId ? loadedThread : nil
    }

    private var terminal: HerdrTerminal? {
        guard let addr = thread?.terminalAddress else { return nil }
        return session.terminal(for: addr)
    }

    private var threadWorkspaceRoot: String? {
        ProjectsMessagesHelpers.resolveWorkspaceRoot(
            thread: thread,
            terminal: terminal,
            project: projectsModel.project(for: projectSlug)
        )
    }

    private var canSendToActiveThread: Bool {
        ProjectsMessagesHelpers.canSendToThread(
            thread,
            isConnected: session.connectionStatus.isConnected
        )
    }

    private var effectiveStatus: ProjectThreadStatus {
        guard let thread else { return .working }
        return ProjectsHelpers.effectiveThreadStatus(for: thread, snapshot: session.snapshot)
    }

    private var todoSummary: ProjectThreadTodoSummary? {
        projectsModel.todoSummary(for: threadId)
    }

    private var currentThreadKey: String {
        ProjectThreadRefreshScoping.threadKey(projectSlug: projectSlug, threadId: threadId)
    }

    private var renderedTurns: [CanonicalTurn] {
        if let terminal, chatController.transcriptState?.terminal == terminal.address {
            return chatController.mergedTurns
        }
        return ProjectThreadRefreshScoping.scopedFallbackMessages(
            fallbackMessages,
            messagesThreadId: fallbackMessagesThreadId,
            activeThreadId: threadId
        ).map { HerdrChatHelpers.canonicalTurn(for: $0) }
    }

    private var activeLivePreview: HerdrLivePreview? {
        guard let terminal,
            let preview = chatController.livePreview,
            preview.terminal == terminal.address,
            preview.displaySegments?.isEmpty == false
                || preview.text?.isEmpty == false
                || preview.thinking?.isEmpty == false
        else { return nil }
        return preview
    }

    private var isWorking: Bool {
        terminal?.isLive == true && terminal?.status?.state == "working"
    }

    private var hasEarlier: Bool {
        guard let terminal, chatController.transcriptState?.terminal == terminal.address else {
            return false
        }
        return chatController.transcriptState?.hasEarlier == true
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let turns = renderedTurns
        let engine = thread?.engine.rawValue ?? terminal?.normalizedEngine

        VStack(spacing: 0) {
            if let steerError {
                threadActionErrorBar(steerError, colors: colors)
            }

            VStack(spacing: 0) {
                Picker(VelaL10n.r("Conversation view", locale: locale), selection: $conversationMode) {
                    Text(VelaL10n.r("Messages", locale: locale)).tag(ProjectConversationMode.messages)
                    Text(VelaL10n.r("Session", locale: locale)).tag(ProjectConversationMode.session)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.vertical, 7)
                .accessibilityIdentifier("projectThreadModePicker")
                Divider()
            }
            .background(colors.canvas)

            if conversationMode == .messages {
                ProjectMessageStreamView(
                    session: session,
                    projectSlug: projectSlug,
                    target: threadId,
                    hasLegacySession: terminal != nil,
                    terminalAddress: thread?.terminalAddress,
                    workspaceRoot: threadWorkspaceRoot,
                    onSendToAgent: canSendToActiveThread
                        ? { text in Task { await sendThreadMessageFromIntelligentUi(text) } }
                        : nil,
                    onOpenThread: { targetThreadId in
                        if targetThreadId != threadId {
                            onOpenThread?(targetThreadId)
                        }
                    },
                    onSwitchToSession: { conversationMode = .session },
                    onOpenLibraryNode: { node in previewLibraryNode = node },
                    bottomOverlay: {
                        approvalOverlaySection(colors: colors)
                    }
                )
            } else {
                sessionTranscriptBody(colors: colors, turns: turns, engine: engine)
            }
        }
        .background(colors.canvas.ignoresSafeArea())
        .navigationTitle(thread?.title ?? threadId)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if effectiveStatus != .done {
                    Button {
                        Task { await resolveThread() }
                    } label: {
                        if isResolvingThread {
                            ProgressView().controlSize(.mini)
                        } else {
                            Text(VelaL10n.r("Resolve", locale: locale))
                                .font(.caption.weight(.semibold))
                        }
                    }
                    .disabled(isResolvingThread || !session.connectionStatus.isConnected)
                    .accessibilityIdentifier("threadResolveButton")
                }

                Button {
                    inspectorInitialTab = .workspace
                    showInspectorSheet = true
                } label: {
                    Image(systemName: "sidebar.right")
                        .font(.subheadline.weight(.semibold))
                }
                .disabled(terminal == nil)
                .accessibilityLabel(VelaL10n.r("Expand Diff, Files & Terminal Inspector", locale: locale))
                .accessibilityIdentifier("threadInspectorToggle")
            }
        }
        .onChange(of: currentThreadKey, initial: true) { oldKey, nextKey in
            activeThreadKey = nextKey
            readGeneration &+= 1
            guard !oldKey.isEmpty, oldKey != nextKey else { return }
            fallbackMessages = []
            fallbackMessagesThreadId = nil
            loadedThread = nil
            steerError = nil
            approval = nil
            approvalError = nil
            conflictNotice = nil
        }
        .task(id: "\(projectSlug)::\(threadId)::\(session.connectionStatus.isConnected ? 1 : 0)") {
            guard session.connectionStatus.isConnected else { return }
            async let msgTask: Void = projectsModel.loadMessages(slug: projectSlug, target: threadId)
            async let subTask: Void = projectsModel.loadSubscriptions(slug: projectSlug, threadId: threadId)
            async let readTask: Void = refreshThreadState()
            _ = await (msgTask, subTask, readTask)
        }
        .task(id: "\(projectSlug)::\(threadId)::\(scenePhase == .active ? 1 : 0)::\(session.connectionStatus.isConnected ? 1 : 0)") {
            guard session.connectionStatus.isConnected else { return }
            let isActive = scenePhase == .active
            if threadVisitToken == nil {
                threadVisitToken = projectsModel.enterProjectThread(
                    slug: projectSlug,
                    threadId: threadId,
                    isForeground: isActive
                )
            } else {
                projectsModel.updatePresenceForeground(isActive, slug: projectSlug)
            }
        }
        .task(id: "\(terminal?.address ?? "")::\(conversationMode.rawValue)::\(scenePhase == .active ? 1 : 0)::\(session.connectionStatus.isConnected ? 1 : 0)") {
            guard conversationMode == .session,
                let terminal,
                scenePhase == .active,
                session.connectionStatus.isConnected
            else { return }
            await chatController.watchTranscriptLifecycle(terminal: terminal, session: session)
        }
        .task(id: approvalWatchKey) {
            guard session.connectionStatus.isConnected else { return }
            if effectiveStatus == .waitingHuman || terminal?.isBlocked == true {
                await refreshApproval(preserveConflictNotice: false)
            } else {
                approval = nil
                approvalError = nil
            }
        }
        .onDisappear {
            if let token = threadVisitToken {
                threadVisitToken = nil
                projectsModel.leaveProjectThread(slug: projectSlug, token: token)
            }
            if let addr = terminal?.address {
                chatController.teardown(address: addr, session: session)
            }
        }
        .sheet(isPresented: $showInspectorSheet) {
            if let terminal {
                ProjectThreadInspectorSheet(
                    session: session,
                    terminal: terminal,
                    initialTab: inspectorInitialTab
                )
            }
        }
        .sheet(isPresented: $showTasksSheet) {
            if let todo = todoSummary {
                ProjectThreadTasksSheet(threadTitle: thread?.title ?? threadId, todo: todo)
            }
        }
        .sheet(item: $previewLibraryNode) { node in
            ProjectLibraryPreviewSheet(
                session: session,
                projectSlug: projectSlug,
                node: node,
                onOpenSourceThread: { sourceThreadId in
                    previewLibraryNode = nil
                    if sourceThreadId != threadId {
                        onOpenThread?(sourceThreadId)
                    }
                }
            )
        }
        .accessibilityIdentifier("projectThreadDetail_\(threadId)")
    }

    // MARK: - Session Mode Transcript Body & Approval Overlay

    private func sessionTranscriptBody(
        colors: VelaMonoColors,
        turns: [CanonicalTurn],
        engine: String?
    ) -> some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 16) {
                        if let terminal, hasEarlier {
                            ChatLoadEarlierHeader(
                                isLoadingEarlier: chatController.isLoadingEarlier,
                                hasUserScrolled: hasUserScrolled,
                                isPinnedToBottom: isPinnedToBottom,
                                onManualLoad: { triggerLoadEarlier(terminal: terminal, proxy: proxy, manual: true) },
                                onAutoLoad: { triggerLoadEarlier(terminal: terminal, proxy: proxy, manual: false) }
                            )
                        }

                        if let transcriptError = chatController.transcriptError, let terminal {
                            ChatInlineErrorBanner(message: transcriptError) {
                                Task {
                                    await chatController.loadTranscriptSnapshot(terminal: terminal, session: session)
                                }
                            }
                        }

                        if let todo = todoSummary, let pillText = ProjectsHelpers.todoPillLabel(for: todo) {
                            HStack {
                                Button {
                                    showTasksSheet = true
                                } label: {
                                    HStack(spacing: 5) {
                                        Image(systemName: "circle")
                                            .font(.system(size: 8, weight: .bold))
                                        Text(VelaL10n.r("Tasks \(pillText)", locale: locale))
                                            .font(.caption.monospaced().weight(.semibold))
                                            .monospacedDigit()
                                    }
                                    .foregroundStyle(colors.inkSecondary)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(colors.surface, in: Capsule())
                                    .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("threadDetailTodoPill")
                                Spacer()
                            }
                        }

                        if turns.isEmpty && activeLivePreview == nil {
                            if chatController.isLoadingTranscript {
                                HStack(spacing: 10) {
                                    ProgressView()
                                    Text(VelaL10n.r("Loading thread…", locale: locale))
                                        .font(.subheadline)
                                        .foregroundStyle(colors.inkSecondary)
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 40)
                            } else {
                                Text(VelaL10n.r("No messages yet. Steer this thread below to send guidance.", locale: locale))
                                    .font(.subheadline)
                                    .foregroundStyle(colors.inkSecondary)
                                    .padding(.vertical, 24)
                            }
                        } else {
                            let lastTurnId = turns.last?.id
                            let lastAssistantId = turns.last(where: { $0.message.role == .assistant })?.id
                            let sessionSendToAgent: ((String) -> Void)? = canSendToActiveThread
                                ? { text in Task { await sendSteerText(text, clearDraft: false) } }
                                : nil
                            let selectOtherThread: ((String) -> Void)? = onOpenThread.map { open in
                                { targetId in
                                    if targetId != threadId { open(targetId) }
                                }
                            }
                            ForEach(Array(turns.enumerated()), id: \.element.id) { index, turn in
                                if turn.message.role == .user {
                                    ChatUserTurnView(
                                        display: turn,
                                        textSize: session.chatTextSize,
                                        highlighted: false,
                                        isLeadingThreadPrompt: !hasEarlier && index == 0,
                                        onJumpToSubagent: { _ in }
                                    )
                                    .id(turn.id)
                                } else {
                                    ChatAssistantTurnView(
                                        display: turn,
                                        terminalAddress: thread?.terminalAddress ?? "",
                                        workspaceRoot: threadWorkspaceRoot,
                                        engine: engine,
                                        textSize: session.chatTextSize,
                                        highlighted: false,
                                        isLiveTurn: isWorking && turn.id == lastTurnId,
                                        isLatestAssistantTurn: turn.id == lastAssistantId,
                                        mcpAppsByToolId: chatController.transcriptState?.mcpAppsByToolId ?? [:],
                                        session: session,
                                        onSendToAgent: sessionSendToAgent,
                                        onOpenWorkspaceInspector: {
                                            inspectorInitialTab = .workspace
                                            showInspectorSheet = true
                                        },
                                        onSelectProjectThread: selectOtherThread
                                    )
                                    .id(turn.id)
                                }
                            }

                            if let preview = activeLivePreview {
                                ChatLivePreviewView(
                                    preview: preview,
                                    engine: engine,
                                    textSize: session.chatTextSize,
                                    session: session,
                                    onSendToAgent: sessionSendToAgent,
                                    onSelectProjectThread: selectOtherThread
                                )
                                .id("thread-live-preview")
                            }
                        }

                        Color.clear.frame(height: 1).id("thread-bottom")
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                }
                .defaultScrollAnchor(.bottom, for: .initialOffset)
                .scrollDismissesKeyboard(.interactively)
                .scrollEdgeEffectStyle(.soft, for: .all)
                .onScrollPhaseChange { oldPhase, newPhase in
                    scrollPhase = newPhase
                    if newPhase == .tracking || newPhase == .interacting {
                        hasUserScrolled = true
                    }
                    if newPhase == .idle && oldPhase != .idle && !chatController.isLoadingEarlier {
                        isPinnedToBottom = lastDistanceFromBottom <= 64
                    }
                }
                .onScrollGeometryChange(for: CGFloat.self) { geo in
                    max(0, (geo.contentSize.height + geo.contentInsets.bottom) - geo.visibleRect.maxY)
                } action: { _, distance in
                    lastDistanceFromBottom = distance
                    if scrollPhase == .tracking || scrollPhase == .interacting || scrollPhase == .decelerating {
                        isPinnedToBottom = distance <= 64
                    }
                }
                .refreshable {
                    await refreshThreadState()
                }
                .onChange(of: turns.last?.id) { _, _ in
                    guard isPinnedToBottom, !chatController.isLoadingEarlier else { return }
                    withAnimation(.easeOut(duration: 0.16)) {
                        proxy.scrollTo("thread-bottom", anchor: .bottom)
                    }
                }
            }

            bottomDock(colors: colors)
        }
    }

    @ViewBuilder
    private func approvalOverlaySection(colors: VelaMonoColors) -> some View {
        if conflictNotice != nil || approval != nil {
            VStack(spacing: 8) {
                approvalBannerAndCard(colors: colors)
            }
            .padding(.horizontal, 12)
            .padding(.top, 6)
            .background(colors.canvas)
        }
    }

    @ViewBuilder
    private func approvalBannerAndCard(colors: VelaMonoColors) -> some View {
        ProjectThreadApprovalBannerView(
            conflictNotice: conflictNotice,
            approval: approval,
            isResolvingApproval: isResolvingApproval,
            approvalError: approvalError,
            onDismissConflict: { conflictNotice = nil },
            onAction: { action in Task { await resolveApproval(action) } },
            onOpenTerminal: {
                inspectorInitialTab = .terminal
                showInspectorSheet = true
            },
            onRefresh: { Task { await refreshApproval(preserveConflictNotice: false) } }
        )
    }

    // MARK: - Bottom Dock (Unified `Ask` Approval Card + `Steer this thread…` Composer)

    private func threadActionErrorBar(_ message: String, colors: VelaMonoColors) -> some View {
        HStack(spacing: 8) {
            VelaStatusDot(state: .blocked, size: 7)
            Text(verbatim: message)
                .font(.caption.weight(.medium))
                .foregroundStyle(colors.blocked)
                .lineLimit(2)
            Spacer(minLength: 4)
            Button(VelaL10n.r("Dismiss", locale: locale)) {
                steerError = nil
            }
            .font(.caption2.weight(.bold))
            .foregroundStyle(colors.ink)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(colors.blockedSoft)
        .accessibilityIdentifier("threadActionErrorBanner")
    }

    private func bottomDock(colors: VelaMonoColors) -> some View {
        VStack(spacing: 8) {
            approvalBannerAndCard(colors: colors)

            HStack(alignment: .bottom, spacing: 8) {
                TextField(
                    VelaL10n.r("Steer this thread…", locale: locale),
                    text: $steerDraft,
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
                .accessibilityIdentifier("threadSteerInput")

                Button {
                    Task { await sendSteer() }
                } label: {
                    Group {
                        if isSteering {
                            ProgressView().controlSize(.mini).tint(colors.onProminent)
                        } else {
                            Image(systemName: "arrow.up")
                                .font(.footnote.weight(.bold))
                                .foregroundStyle(colors.onProminent)
                        }
                    }
                    .frame(width: 36, height: 36)
                    .background(
                        steerDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            ? colors.inkTertiary
                            : colors.prominentFill,
                        in: Circle()
                    )
                }
                .buttonStyle(.plain)
                .disabled(
                    isSteering
                        || !session.connectionStatus.isConnected
                        || steerDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                )
                .accessibilityLabel(VelaL10n.r("Send guidance", locale: locale))
                .accessibilityIdentifier("threadSteerSendButton")
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 6)
        .padding(.bottom, 10)
        .background(colors.canvas)
    }

    // MARK: - Actions & 409 Optimistic-Lock Conflict Handling

    private var approvalWatchKey: String {
        let state = terminal?.status?.state ?? ""
        let msg = terminal?.status?.msg ?? ""
        let turn = terminal?.turn ?? 0
        let rev = projectsModel.approvalRevisionByThreadId[threadId] ?? 0
        return "\(projectSlug)::\(threadId)::\(effectiveStatus.rawValue)::\(state)::\(msg)::\(turn)::\(rev)"
    }

    private func refreshThreadState() async {
        let expectedKey = currentThreadKey
        let expectedThreadId = threadId
        activeThreadKey = expectedKey
        readGeneration &+= 1
        let generation = readGeneration
        do {
            let res = try await projectsModel.readThread(slug: projectSlug, threadId: expectedThreadId)
            guard ProjectThreadRefreshScoping.shouldApplyReadResult(
                isCancelled: Task.isCancelled,
                requestGeneration: generation,
                currentGeneration: readGeneration,
                expectedKey: expectedKey,
                activeKey: activeThreadKey
            ) else { return }
            loadedThread = res.thread
            fallbackMessages = res.messages
            fallbackMessagesThreadId = expectedThreadId
            steerError = nil
        } catch is CancellationError {
            return
        } catch {
            guard ProjectThreadRefreshScoping.shouldApplyReadResult(
                isCancelled: Task.isCancelled,
                requestGeneration: generation,
                currentGeneration: readGeneration,
                expectedKey: expectedKey,
                activeKey: activeThreadKey
            ) else { return }
            steerError = error.localizedDescription
        }
    }

    private func triggerLoadEarlier(
        terminal: HerdrTerminal,
        proxy: ScrollViewProxy,
        manual: Bool
    ) {
        isPinnedToBottom = false
        Task {
            if let anchorId = await chatController.loadEarlier(
                terminal: terminal,
                session: session,
                manual: manual
            ) {
                proxy.scrollTo(anchorId, anchor: .top)
            }
        }
    }

    public func refreshApproval(preserveConflictNotice: Bool) async {
        do {
            let latest = try await session.getProjectThreadApproval(slug: projectSlug, threadId: threadId)
            approval = latest
            approvalError = nil
            if !preserveConflictNotice {
                conflictNotice = nil
            }
        } catch is CancellationError {
            return
        } catch {
            approvalError = error.localizedDescription
        }
    }

    public func resolveApproval(_ action: HerdrApprovalAction) async {
        guard let current = approval, !isResolvingApproval else { return }
        isResolvingApproval = true
        approvalError = nil
        conflictNotice = nil
        defer { isResolvingApproval = false }

        do {
            _ = try await session.resolveProjectThreadApproval(
                slug: projectSlug,
                threadId: threadId,
                action: action,
                expectedVersion: current.version,
                promptFingerprint: current.promptFingerprint,
                expectedForegroundPid: current.snapshot.foregroundPid,
                expectedTurn: current.snapshot.turn,
                expectedPromptKey: current.snapshot.promptKey,
                allowUnreported: current.snapshot.unreported == true ? true : nil
            )
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            await refreshApproval(preserveConflictNotice: false)
        } catch let error as BridgeClientError where error.isApprovalConflict {
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
            conflictNotice = VelaL10n.tr(
                "Approval prompt changed (409 conflict) — refreshed latest prompt.",
                locale: locale
            )
            await refreshApproval(preserveConflictNotice: true)
        } catch is CancellationError {
            return
        } catch {
            approvalError = error.localizedDescription
        }
    }

    private func sendSteer() async {
        await sendSteerText(steerDraft, clearDraft: true)
    }

    private func sendSteerText(_ rawText: String, clearDraft: Bool) async {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
            clearDraft || trimmed.utf8.count <= VelaUiLimits.maxActionTextBytes,
            !isSteering,
            (clearDraft ? session.connectionStatus.isConnected : canSendToActiveThread)
        else { return }
        let expectedKey = currentThreadKey
        let slug = projectSlug
        let targetThreadId = threadId
        activeThreadKey = expectedKey
        isSteering = true
        steerError = nil
        let submitted = clearDraft ? steerDraft : nil
        if clearDraft { steerDraft = "" }
        defer { isSteering = false }

        do {
            let result = try await session.steerProjectThread(
                slug: slug,
                threadId: targetThreadId,
                text: trimmed,
                wakeIfSleeping: true
            )
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            if result.wokeThread {
                await projectsModel.refreshProjectInfo(slug: slug)
            }
            guard ProjectThreadRefreshScoping.shouldApplyThreadMutation(
                expectedKey: expectedKey,
                activeKey: activeThreadKey
            ) else { return }
            isPinnedToBottom = true
            await refreshThreadState()
            if let terminal {
                await chatController.loadTranscriptSnapshot(terminal: terminal, session: session)
            }
        } catch {
            guard ProjectThreadRefreshScoping.shouldApplyThreadMutation(
                expectedKey: expectedKey,
                activeKey: activeThreadKey
            ) else { return }
            if let submitted { steerDraft = submitted }
            steerError = error.localizedDescription
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }

    private func sendThreadMessageFromIntelligentUi(_ text: String) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
            trimmed.utf8.count <= VelaUiLimits.maxActionTextBytes,
            canSendToActiveThread,
            !projectsModel.isSendingMessage(for: projectSlug, target: threadId)
        else { return }
        let expectedKey = currentThreadKey
        let slug = projectSlug
        let targetThreadId = threadId
        activeThreadKey = expectedKey
        steerError = nil
        do {
            _ = try await projectsModel.sendMessage(
                slug: slug,
                target: targetThreadId,
                content: trimmed
            )
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            guard ProjectThreadRefreshScoping.shouldApplyThreadMutation(
                expectedKey: expectedKey,
                activeKey: activeThreadKey
            ) else { return }
            steerError = error.localizedDescription
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }

    private func resolveThread() async {
        guard !isResolvingThread else { return }
        isResolvingThread = true
        steerError = nil
        defer { isResolvingThread = false }
        do {
            _ = try await projectsModel.resolveThread(slug: projectSlug, threadId: threadId)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            steerError = error.localizedDescription
        }
    }
}
#endif
