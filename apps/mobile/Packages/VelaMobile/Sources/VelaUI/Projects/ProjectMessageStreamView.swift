#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Sequenced navigation request instructing `ProjectMessageStreamView` to load earlier
/// pages if needed and scroll directly to a specific message ID.
public struct ProjectJumpMessageRequest: Equatable, Sendable {
    public let seq: Int
    public let messageId: String

    public init(seq: Int, messageId: String) {
        self.seq = seq
        self.messageId = messageId
    }
}

/// Native iOS 26 Pure `Channel / Thread Message Log` view (Projects v3 `1A`).
/// Shared by `ProjectMainView` (`target = "channel"`) and `ProjectThreadDetailView` (`target = threadId`).
/// Renders ONLY canonical `ProjectMessage[]`, verbatim Quoted Root Message banner, Active PR/URL
/// Subscription badges, `attachedOutputs` cards, and a clean composer wired to `sendMessage`.
public struct ProjectMessageStreamView<BottomOverlay: View>: View {
    @Bindable var session: BridgeSessionModel
    let projectSlug: String
    let target: String
    private let terminalAddress: String?
    private let workspaceRoot: String?
    private let projectInlineHandlers: ProjectInlineActionHandlers?
    private let jumpMessageRequest: ProjectJumpMessageRequest?
    private let onSendToAgent: ((String) -> Void)?
    private let onOpenThread: (String) -> Void
    private let onSwitchToSession: () -> Void
    private let onOpenLibraryNode: (ProjectLibraryNode) -> Void
    private let onDraftNonEmptyChanged: ((Bool) -> Void)?
    @ViewBuilder private let bottomOverlay: () -> BottomOverlay

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var lastReportedDraftNonEmpty = false
    @State var isPinnedToBottom = true
    @State var composerError: String?
    @State private var showModelSheet = false
    @State private var modelState: HerdrModelState?
    @State private var isLoadingModel = false
    @State private var isApplyingModel = false
    @State private var modelError: String?
    @State var isQueueBusy = false
    @State var rewindInfo: ProjectRewindInfo?
    @State var rewindRefreshSeq = 0
    @State var rewindSheetTarget: ProjectRewindSheetTarget?
    @State var editingMessageId: String?
    @State var savedDraftBeforeEdit = ""
    @State private var appliedJumpMessageSeq = 0

    public init(
        session: BridgeSessionModel,
        projectSlug: String,
        target: String = ProjectsMessagesHelpers.channelTarget,
        terminalAddress: String? = nil,
        workspaceRoot: String? = nil,
        projectInlineHandlers: ProjectInlineActionHandlers? = nil,
        jumpMessageRequest: ProjectJumpMessageRequest? = nil,
        onSendToAgent: ((String) -> Void)? = nil,
        onOpenThread: @escaping (String) -> Void,
        onSwitchToSession: @escaping () -> Void,
        onOpenLibraryNode: @escaping (ProjectLibraryNode) -> Void,
        onDraftNonEmptyChanged: ((Bool) -> Void)? = nil,
        @ViewBuilder bottomOverlay: @escaping () -> BottomOverlay = { EmptyView() }
    ) {
        self.session = session
        self.projectSlug = projectSlug
        self.target = target
        self.terminalAddress = terminalAddress
        self.workspaceRoot = workspaceRoot
        self.projectInlineHandlers = projectInlineHandlers
        self.jumpMessageRequest = jumpMessageRequest
        self.onSendToAgent = onSendToAgent
        self.onOpenThread = onOpenThread
        self.onSwitchToSession = onSwitchToSession
        self.onOpenLibraryNode = onOpenLibraryNode
        self.onDraftNonEmptyChanged = onDraftNonEmptyChanged
        self.bottomOverlay = bottomOverlay
    }

    var projectsModel: ProjectsSessionModel {
        session.projects
    }

    var draft: String {
        projectsModel.messageDraft(for: projectSlug, target: target)
    }

    private var draftBinding: Binding<String> {
        Binding(
            get: { projectsModel.messageDraft(for: projectSlug, target: target) },
            set: { projectsModel.setMessageDraft($0, slug: projectSlug, target: target) }
        )
    }

    var attachments: [PendingChatAttachment] {
        projectsModel.messageDraftAttachments(for: projectSlug, target: target)
    }

    private var attachmentsBinding: Binding<[PendingChatAttachment]> {
        Binding(
            get: { projectsModel.messageDraftAttachments(for: projectSlug, target: target) },
            set: { projectsModel.setMessageDraftAttachments($0, slug: projectSlug, target: target) }
        )
    }

    private var isChannel: Bool {
        target == ProjectsMessagesHelpers.channelTarget
    }

    private var project: ProjectRecord? {
        projectsModel.project(for: projectSlug)
    }

    private var threads: [ProjectThreadRef] {
        projectsModel.threads(for: projectSlug)
    }

    private var currentThread: ProjectThreadRef? {
        guard !isChannel else { return nil }
        return threads.first(where: { $0.id == target })
    }

    var messages: [ProjectMessage] {
        projectsModel.messages(for: projectSlug, target: target)
    }

    private var turnStatus: ProjectTurnStatus? {
        projectsModel.turnStatus(for: projectSlug, target: target)
    }

    var resolvedTerminalAddress: String? {
        if let explicit = terminalAddress?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
            return explicit
        }
        let fallback = isChannel ? project?.mainTerminalAddress : currentThread?.terminalAddress
        guard let trimmed = fallback?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private var targetTerminal: HerdrTerminal? {
        guard let addr = resolvedTerminalAddress else { return nil }
        return session.snapshot?.terminals.first(where: { $0.address == addr })
    }

    private var resolvedWorkspaceRoot: String? {
        ProjectsMessagesHelpers.resolveWorkspaceRoot(
            explicit: workspaceRoot,
            thread: currentThread,
            terminal: targetTerminal,
            project: project
        )
    }

    private var effectiveSendToAgent: ((String) -> Void)? {
        guard let onSendToAgent else { return nil }
        return { text in
            isPinnedToBottom = true
            onSendToAgent(text)
        }
    }

    var isLiveTerminal: Bool {
        targetTerminal?.isLive == true
    }

    var isTurnWorking: Bool {
        ProjectsMessagesHelpers.isTurnActive(turnStatus: turnStatus, terminal: targetTerminal)
    }

    private var hasMainSession: Bool {
        guard isChannel else { return false }
        if targetTerminal != nil { return true }
        if let addr = project?.mainTerminalAddress?.trimmingCharacters(in: .whitespacesAndNewlines),
            !addr.isEmpty
        {
            return true
        }
        return !(project?.previousMainSessions?.isEmpty ?? true)
    }

    private var emptyPresentation: ProjectMessageStreamEmptyPresentation {
        ProjectsMessagesHelpers.emptyStreamPresentation(
            isLoading: isLoading,
            isChannel: isChannel,
            hasMainSession: hasMainSession,
            turnStatus: turnStatus,
            terminal: targetTerminal,
            thread: currentThread
        )
    }

    private var retryableHumanPromptText: String? {
        guard turnStatus?.phase == .error,
              turnStatus?.reason == nil || turnStatus?.reason == "user_message" else {
            return nil
        }
        for msg in messages.reversed() {
            if ProjectsMessagesHelpers.isInterAgentMessage(target: target, author: msg.author) {
                continue
            }
            guard case .human = msg.author else { return nil }
            let trimmed = msg.content.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : msg.content
        }
        return nil
    }

    private var lastMessageIsAgent: Bool {
        guard let last = messages.last else { return false }
        if isChannel {
            if case .coordinator = last.author { return true }
            return false
        }
        if case .thread = last.author { return true }
        return false
    }

    private var fallbackModelLabel: String? {
        if let active = modelState?.current.model, !active.isEmpty { return active }
        if isChannel {
            if let configured = project?.engineDefaults.coordinator.model, !configured.isEmpty {
                return configured
            }
            return project?.engineDefaults.coordinator.engine.rawValue
        }
        return currentThread?.engine.rawValue
    }

    private var hasMore: Bool {
        projectsModel.hasMoreMessages(for: projectSlug, target: target)
    }

    private var isLoading: Bool {
        projectsModel.isLoadingMessages(for: projectSlug, target: target)
    }

    private var isLoadingEarlier: Bool {
        projectsModel.isLoadingEarlierMessages(for: projectSlug, target: target)
    }

    var isSending: Bool {
        projectsModel.isSendingMessage(for: projectSlug, target: target)
    }

    private var errorText: String? {
        projectsModel.messagesError(for: projectSlug, target: target)
    }

    private var threadSubscriptions: [ProjectSubscriptionSummary] {
        guard !isChannel else { return [] }
        return projectsModel.subscriptions(for: projectSlug, threadId: target)
    }

    private var quotedRoot: ProjectQuotedMessageSnapshot? {
        guard !isChannel else { return nil }
        return ProjectsMessagesHelpers.quotedRootMessage(
            for: currentThread,
            threadMessages: messages,
            channelMessages: projectsModel.messages(for: projectSlug, target: ProjectsMessagesHelpers.channelTarget),
            hasMoreThreadMessages: hasMore
        )
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        ConversationChromeShell(
            topBar: {
                if let errorText {
                    VelaErrorBanner(
                        message: errorText,
                        layout: .bar,
                        lineLimit: 2,
                        actionTitle: VelaL10n.r("Retry", locale: locale),
                        onAction: { Task { await projectsModel.loadMessages(slug: projectSlug, target: target) } }
                    )
                }
            },
            stream: {
                messagesScrollView(colors: colors)
            },
            bottomDock: {
                ProjectTurnStatusBannerView(
                    target: target,
                    turnStatus: turnStatus,
                    terminal: targetTerminal,
                    isSnoozed: targetTerminal.map { session.snapshot?.snoozed?[$0.address] != nil } ?? false,
                    isDisconnected: targetTerminal.map { session.snapshot?.disconnected?[$0.address] != nil } ?? false,
                    lastMessageIsAgent: lastMessageIsAgent,
                    onRetry: retryableHumanPromptText.map { prompt in
                        { Task { await retryLastPrompt(prompt) } }
                    },
                    onOpenSession: onSwitchToSession
                )

                bottomOverlay()

                if let projectedQueue = herdrProjectedQueue {
                    ChatQueueBarView(
                        queue: projectedQueue,
                        isWorking: isTurnWorking,
                        isBlocked: targetTerminal?.isBlocked == true,
                        isBusy: isQueueBusy,
                        onSendNow: { id in Task { await promoteQueuedItem(id) } },
                        onEdit: { id in Task { await removeQueuedItem(id, restoreToDraft: true) } },
                        onRemove: { id in Task { await removeQueuedItem(id, restoreToDraft: false) } },
                        onClear: { Task { await removeQueuedItem(nil, restoreToDraft: false) } }
                    )
                    .padding(.horizontal, 12)
                    .padding(.top, 4)
                }

                composerDock()
            }
        )
        .sheet(item: $rewindSheetTarget) { sheetTarget in
            ProjectRewindSheetView(
                projectsModel: projectsModel,
                projectSlug: projectSlug,
                target: target,
                initialMessageId: sheetTarget.id,
                onRewound: { restoredDraft, _ in
                    editingMessageId = nil
                    savedDraftBeforeEdit = ""
                    rewindRefreshSeq += 1
                    if let restoredDraft, !restoredDraft.isEmpty {
                        projectsModel.setMessageDraft(restoredDraft, slug: projectSlug, target: target)
                    }
                }
            )
        }
        .task(id: rewindRefreshKey) {
            await refreshRewindInfo()
        }
        .sheet(isPresented: $showModelSheet) {
            ChatModelSheetView(
                modelState: modelState,
                currentModel: modelState?.current.model ?? fallbackModelLabel,
                currentEffort: modelState?.current.effort,
                currentMode: modelState?.current.mode,
                isLoading: isLoadingModel,
                isApplying: isApplyingModel,
                errorMessage: modelError,
                onApply: { change in Task { await applyModelChange(change) } },
                onRefresh: { Task { await loadModelControl(refresh: true) } },
                onSwitchInTerminal: {
                    showModelSheet = false
                    onSwitchToSession()
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .onAppear {
            syncDraftPresence()
        }
        .onChange(of: draft) { _, _ in
            syncDraftPresence()
        }
        .onChange(of: attachments) { _, _ in
            syncDraftPresence()
        }
        .onChange(of: targetTerminal?.address) { _, _ in
            modelState = nil
            modelError = nil
            isLoadingModel = false
            isApplyingModel = false
        }
        .onDisappear {
            if lastReportedDraftNonEmpty {
                lastReportedDraftNonEmpty = false
                onDraftNonEmptyChanged?(false)
            }
        }
        .accessibilityIdentifier("projectMessageStream_\(projectSlug)_\(target)")
    }

    private func syncDraftPresence() {
        let nonEmpty = !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty
        if nonEmpty != lastReportedDraftNonEmpty {
            lastReportedDraftNonEmpty = nonEmpty
            onDraftNonEmptyChanged?(nonEmpty)
        }
    }

    private var consecutiveAgentMessageIds: Set<String> {
        var ids: Set<String> = []
        var prevWasFullAgent = false
        for msg in messages {
            let isSimple: Bool = switch msg.author {
            case .human, .system: true
            case .coordinator, .thread: false
            }
            let isRelay = !isSimple && ProjectsMessagesHelpers.isInterAgentMessage(target: target, author: msg.author)
            let isFullAgent = !isSimple && !isRelay
            if isFullAgent && prevWasFullAgent {
                ids.insert(msg.id)
            }
            prevWasFullAgent = isFullAgent
        }
        return ids
    }

    private func messagesScrollView(colors: VelaMonoColors) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 22) {
                    if !isChannel {
                        ProjectThreadContextHeaderView(
                            quotedRoot: quotedRoot,
                            subscriptions: threadSubscriptions
                        )
                    }

                    if hasMore {
                        ConversationLoadEarlierPill(
                            isLoading: isLoadingEarlier,
                            showArrowIcon: false,
                            loadingLabel: VelaL10n.r("Load earlier messages", locale: locale),
                            useStrongBorder: true,
                            accessibilityId: "projectLoadEarlierMessagesButton",
                            onTap: {
                                Task {
                                    await projectsModel.loadMessages(slug: projectSlug, target: target, loadEarlier: true)
                                }
                            }
                        )
                    }

                    if messages.isEmpty {
                        emptyOrLoadingView(colors: colors)
                    } else {
                        let headerQuotedId = quotedRoot?.id
                        let consecutiveIds = consecutiveAgentMessageIds
                        let libraryTree = projectsModel.libraryTree(for: projectSlug)
                        let projectLinkedFolders = ProjectsMessagesHelpers.linkedFolders(from: libraryTree)
                        let projectLibraryRoot = libraryTree?.rootPath
                        ForEach(messages) { message in
                            ProjectMessageRowView(
                                message: message,
                                target: target,
                                threads: threads,
                                snapshot: session.snapshot,
                                textSize: session.chatTextSize,
                                session: session,
                                terminalAddress: resolvedTerminalAddress,
                                workspaceRoot: resolvedWorkspaceRoot,
                                linkedFolders: projectLinkedFolders,
                                libraryRootPath: projectLibraryRoot,
                                suppressQuotedMessageId: headerQuotedId,
                                isConsecutiveAgent: consecutiveIds.contains(message.id),
                                projectInlineHandlers: projectInlineHandlers,
                                onSendToAgent: effectiveSendToAgent,
                                onOpenThread: onOpenThread,
                                onOpenLibraryNode: onOpenLibraryNode,
                                canEditHumanMessage: canEditMessage(message),
                                canRewindHumanMessage: canRewindMessage(message),
                                onEditHumanMessage: { beginEditHumanMessage(message) },
                                onRewindHumanMessage: {
                                    rewindSheetTarget = ProjectRewindSheetTarget(id: message.id)
                                },
                                isDecisionSubmitting: projectsModel.isSubmittingDecision(
                                    slug: projectSlug,
                                    messageId: message.id
                                ),
                                decisionDisabled: !session.connectionStatus.isConnected,
                                onSubmitDecision: { messageId, selections in
                                    _ = try await projectsModel.submitDecision(
                                        slug: projectSlug,
                                        messageId: messageId,
                                        selections: selections
                                    )
                                }
                            )
                            .id(message.id)
                        }
                    }

                    Color.clear.frame(height: 1).id("pmsg-bottom")
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .preserveBottomAnchor(
                anchorId: "pmsg-bottom",
                proxy: proxy,
                resetKey: "\(projectSlug)::\(target)",
                isLoadingEarlier: isLoadingEarlier,
                suppressAutoPin: hasPendingJumpMessage,
                isPinnedToBottom: $isPinnedToBottom
            )
            .refreshable {
                await projectsModel.loadMessages(slug: projectSlug, target: target)
                if !isChannel {
                    await projectsModel.loadSubscriptions(slug: projectSlug, threadId: target)
                }
            }
            .onChange(of: messageStreamFollowKey) { _, _ in
                guard isPinnedToBottom, !isLoadingEarlier, !hasPendingJumpMessage else { return }
                withAnimation(.easeOut(duration: 0.16)) {
                    proxy.scrollTo("pmsg-bottom", anchor: .bottom)
                }
            }
            .task(id: jumpMessageRequest) {
                await scrollToRequestedMessageIfNeeded(proxy: proxy)
            }
        }
    }

    private var hasPendingJumpMessage: Bool {
        guard let req = jumpMessageRequest else { return false }
        return req.seq != appliedJumpMessageSeq
    }

    @MainActor
    private func scrollToRequestedMessageIfNeeded(proxy: ScrollViewProxy) async {
        guard let req = jumpMessageRequest, req.seq != appliedJumpMessageSeq else { return }
        isPinnedToBottom = false
        if !projectsModel.hasLoadedMessages(for: projectSlug, target: target),
           !messages.contains(where: { $0.id == req.messageId })
        {
            await projectsModel.loadMessages(slug: projectSlug, target: target)
        }
        var pagesLoaded = 0
        while !Task.isCancelled,
              !messages.contains(where: { $0.id == req.messageId }),
              hasMore,
              pagesLoaded < 20
        {
            let previousOldestId = messages.first?.id
            await projectsModel.loadMessages(slug: projectSlug, target: target, loadEarlier: true)
            pagesLoaded += 1
            if messages.first?.id == previousOldestId { break }
        }
        guard !Task.isCancelled else { return }
        appliedJumpMessageSeq = req.seq
        guard messages.contains(where: { $0.id == req.messageId }) else { return }
        try? await Task.sleep(for: .milliseconds(50))
        guard !Task.isCancelled else { return }
        if reduceMotion {
            proxy.scrollTo(req.messageId, anchor: .center)
        } else {
            withAnimation(.easeInOut(duration: 0.22)) {
                proxy.scrollTo(req.messageId, anchor: .center)
            }
        }
    }

    private var messageStreamFollowKey: String {
        let last = messages.last
        let id = last?.id ?? ""
        let len = last?.content.count ?? 0
        let segs = last?.displaySegments?.count ?? 0
        let outputs = last?.attachedOutputs?.count ?? 0
        return "\(messages.count)::\(id)::\(len)::\(segs)::\(outputs)"
    }

    // MARK: - Empty & Error Banner

    @ViewBuilder
    private func emptyOrLoadingView(colors: VelaMonoColors) -> some View {
        switch emptyPresentation {
        case .loading:
            VelaLoadingStateRow(
                message: VelaL10n.r("Loading messages…", locale: locale),
                verticalPadding: 40
            )
        case .workingBlank:
            EmptyView()
        case .freshChannelStarter:
            ProjectStarterHeaderView(project: project, fallbackSlug: projectSlug)
                .padding(.top, 8)
        case .quietEmptyChannel:
            Text(VelaL10n.r("No channel messages yet.", locale: locale))
                .font(.subheadline)
                .foregroundStyle(colors.inkSecondary)
                .padding(.vertical, 24)
                .accessibilityIdentifier("projectMessageEmptyLabel")
        case .quietEmptyThread:
            Text(
                VelaL10n.r(
                    "No thread messages yet. Send a message below to guide this thread.",
                    locale: locale
                )
            )
            .font(.subheadline)
            .foregroundStyle(colors.inkSecondary)
            .padding(.vertical, 24)
            .accessibilityIdentifier("projectMessageEmptyLabel")
        }
    }

    // MARK: - Composer Dock (Unified `ChatComposerView` inside `ConversationBottomDock`)

    private func composerDock() -> some View {
        let placeholder = isChannel
            ? VelaL10n.r("Message Coordinator…", locale: locale)
            : VelaL10n.r("Message thread…", locale: locale)
        let supportsModel = isLiveTerminal && targetTerminal.map { HerdrChatHelpers.detectModelVia($0) != nil } == true

        return ConversationBottomDock {
            ChatComposerView(
                draft: draftBinding,
                attachments: attachmentsBinding,
                slashItems: [],
                supportsSideChat: false,
                supportsModelControl: supportsModel,
                isWorking: isTurnWorking,
                isSending: isSending,
                isConnected: session.connectionStatus.isConnected,
                modelLabel: fallbackModelLabel,
                effortLabel: modelState?.current.effort,
                modeLabel: modelState?.current.mode,
                contextUsage: nil,
                composerError: composerError,
                placeholder: placeholder,
                inputIdentifier: isChannel ? "projectChannelMessageInput" : "projectThreadMessageInput",
                sendIdentifier: isChannel ? "projectChannelSendButton" : "projectThreadSendButton",
                editingBanner: editingMessageId != nil ? VelaL10n.r("Editing message — send to rewind & resend", locale: locale) : nil,
                onCancelEdit: editingMessageId != nil ? { cancelEditHumanMessage() } : nil,
                onSteer: isTurnWorking ? { Task { await submitMessageWithDelivery(.steer) } } : nil,
                onSend: { Task { await submitMessageWithDelivery(nil) } },
                onInterrupt: { Task { await stopCurrentTurn() } },
                onOpenModelSheet: {
                    guard supportsModel else { return }
                    showModelSheet = true
                    Task { await loadModelControl(refresh: false) }
                },
                onSelectSlashItem: { _ in },
                onTapBtw: {},
                onAttachmentError: { composerError = $0 }
            )
        }
    }

    private func retryLastPrompt(_ prompt: String) async {
        guard !isSending else { return }
        composerError = nil
        do {
            _ = try await projectsModel.sendMessage(slug: projectSlug, target: target, content: prompt)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            composerError = error.localizedDescription
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
    }

    private func loadModelControl(refresh: Bool) async {
        guard let addr = targetTerminal?.address, isLiveTerminal else { return }
        isLoadingModel = true
        modelError = nil
        defer {
            if targetTerminal?.address == addr {
                isLoadingModel = false
            }
        }
        do {
            let loaded = try await session.getModelControl(terminal: addr, refresh: refresh)
            guard targetTerminal?.address == addr else { return }
            modelState = loaded
        } catch {
            guard targetTerminal?.address == addr else { return }
            modelError = error.localizedDescription
        }
    }

    private func applyModelChange(_ change: HerdrModelChange) async {
        guard let addr = targetTerminal?.address, let binding = modelState?.binding else { return }
        isApplyingModel = true
        modelError = nil
        defer {
            if targetTerminal?.address == addr {
                isApplyingModel = false
            }
        }
        do {
            let res = try await session.applyModelChange(
                HerdrModelChangeInput(terminal: addr, binding: binding, change: change)
            )
            guard targetTerminal?.address == addr else { return }
            switch res {
            case .ok(_, let nextState):
                modelState = nextState
                showModelSheet = false
            case .error(_, let message, let nextState):
                if let nextState { modelState = nextState }
                modelError = message
            }
        } catch {
            guard targetTerminal?.address == addr else { return }
            modelError = error.localizedDescription
        }
    }
}
#endif
