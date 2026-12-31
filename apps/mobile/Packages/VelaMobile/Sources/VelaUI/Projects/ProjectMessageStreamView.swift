#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Native iOS 26 Pure `Channel / Thread Message Log` view (Projects v3 `1A`).
/// Shared by `ProjectMainView` (`target = "channel"`) and `ProjectThreadDetailView` (`target = threadId`).
/// Renders ONLY canonical `ProjectMessage[]`, verbatim Quoted Root Message banner, Active PR/URL
/// Subscription badges, `attachedOutputs` cards, and a clean composer wired to `sendMessage`.
public struct ProjectMessageStreamView<BottomOverlay: View>: View {
    @Bindable private var session: BridgeSessionModel
    private let projectSlug: String
    private let target: String
    private let hasLegacySession: Bool
    private let terminalAddress: String?
    private let workspaceRoot: String?
    private let projectInlineHandlers: ProjectInlineActionHandlers?
    private let onSendToAgent: ((String) -> Void)?
    private let onOpenThread: (String) -> Void
    private let onSwitchToSession: () -> Void
    private let onOpenLibraryNode: (ProjectLibraryNode) -> Void
    private let onDraftNonEmptyChanged: ((Bool) -> Void)?
    @ViewBuilder private let bottomOverlay: () -> BottomOverlay

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    @State private var lastReportedDraftNonEmpty = false
    @State private var isPinnedToBottom = true
    @State private var composerError: String?
    @State private var showModelSheet = false
    @State private var modelState: HerdrModelState?
    @State private var isLoadingModel = false
    @State private var isApplyingModel = false
    @State private var modelError: String?

    public init(
        session: BridgeSessionModel,
        projectSlug: String,
        target: String = ProjectsMessagesHelpers.channelTarget,
        hasLegacySession: Bool = false,
        terminalAddress: String? = nil,
        workspaceRoot: String? = nil,
        projectInlineHandlers: ProjectInlineActionHandlers? = nil,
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
        self.hasLegacySession = hasLegacySession
        self.terminalAddress = terminalAddress
        self.workspaceRoot = workspaceRoot
        self.projectInlineHandlers = projectInlineHandlers
        self.onSendToAgent = onSendToAgent
        self.onOpenThread = onOpenThread
        self.onSwitchToSession = onSwitchToSession
        self.onOpenLibraryNode = onOpenLibraryNode
        self.onDraftNonEmptyChanged = onDraftNonEmptyChanged
        self.bottomOverlay = bottomOverlay
    }

    private var projectsModel: ProjectsSessionModel {
        session.projects
    }

    private var draft: String {
        projectsModel.messageDraft(for: projectSlug, target: target)
    }

    private var draftBinding: Binding<String> {
        Binding(
            get: { projectsModel.messageDraft(for: projectSlug, target: target) },
            set: { projectsModel.setMessageDraft($0, slug: projectSlug, target: target) }
        )
    }

    private var attachments: [PendingChatAttachment] {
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

    private var messages: [ProjectMessage] {
        projectsModel.messages(for: projectSlug, target: target)
    }

    private var turnStatus: ProjectTurnStatus? {
        projectsModel.turnStatus(for: projectSlug, target: target)
    }

    private var resolvedTerminalAddress: String? {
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

    private var isLiveTerminal: Bool {
        targetTerminal?.isLive == true
    }

    private var isTurnWorking: Bool {
        if let phase = turnStatus?.phase, phase == .waking || phase == .working || phase == .nudging {
            return true
        }
        return targetTerminal?.isLive == true && targetTerminal?.status?.state == "working"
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

    private var isSending: Bool {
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

        VStack(spacing: 0) {
            if let errorText {
                errorBanner(errorText, colors: colors)
            }

            messagesScrollView(colors: colors)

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

            composerDock(colors: colors)
        }
        .background(colors.canvas)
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
                        loadEarlierButton(colors: colors)
                    }

                    if messages.isEmpty {
                        emptyOrLoadingView(colors: colors)
                    } else {
                        let headerQuotedId = quotedRoot?.id
                        let consecutiveIds = consecutiveAgentMessageIds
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
                                suppressQuotedMessageId: headerQuotedId,
                                isConsecutiveAgent: consecutiveIds.contains(message.id),
                                projectInlineHandlers: projectInlineHandlers,
                                onSendToAgent: effectiveSendToAgent,
                                onOpenThread: onOpenThread,
                                onOpenLibraryNode: onOpenLibraryNode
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
                isPinnedToBottom: $isPinnedToBottom
            )
            .refreshable {
                await projectsModel.loadMessages(slug: projectSlug, target: target)
                if !isChannel {
                    await projectsModel.loadSubscriptions(slug: projectSlug, threadId: target)
                }
            }
            .onChange(of: messageStreamFollowKey) { _, _ in
                guard isPinnedToBottom, !isLoadingEarlier else { return }
                withAnimation(.easeOut(duration: 0.16)) {
                    proxy.scrollTo("pmsg-bottom", anchor: .bottom)
                }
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

    // MARK: - Load Earlier, Empty / Legacy Hint & Error Banner

    private func loadEarlierButton(colors: VelaMonoColors) -> some View {
        HStack {
            Spacer()
            Button {
                Task {
                    await projectsModel.loadMessages(slug: projectSlug, target: target, loadEarlier: true)
                }
            } label: {
                HStack(spacing: 6) {
                    if isLoadingEarlier {
                        ProgressView().controlSize(.mini)
                    }
                    Text(VelaL10n.r("Load earlier messages", locale: locale))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.inkSecondary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(colors.surface, in: Capsule())
                .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .disabled(isLoadingEarlier)
            .accessibilityIdentifier("projectLoadEarlierMessagesButton")
            Spacer()
        }
    }

    @ViewBuilder
    private func emptyOrLoadingView(colors: VelaMonoColors) -> some View {
        if isLoading {
            HStack(spacing: 10) {
                ProgressView()
                Text(VelaL10n.r("Loading messages…", locale: locale))
                    .font(.subheadline)
                    .foregroundStyle(colors.inkSecondary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 40)
        } else if hasLegacySession {
            VStack(alignment: .leading, spacing: 10) {
                Text(
                    isChannel
                        ? VelaL10n.r("No channel messages yet.", locale: locale)
                        : VelaL10n.r("No thread messages yet. Send a message below to guide this thread.", locale: locale)
                )
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(colors.ink)
                Text(
                    VelaL10n.r(
                        "Pre-v3 session history is available in Session view. New messages appear here.",
                        locale: locale
                    )
                )
                .font(.footnote)
                .foregroundStyle(colors.inkSecondary)
                Button {
                    onSwitchToSession()
                } label: {
                    Text(VelaL10n.r("Open Session", locale: locale))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(colors.surfaceSubtle, in: Capsule())
                        .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("projectLegacyOpenSessionButton")
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .stroke(colors.hairline, lineWidth: 0.75)
            )
        } else if isChannel {
            VStack(alignment: .leading, spacing: 10) {
                Text(verbatim: project?.name ?? projectSlug)
                    .font(.title3.weight(.bold))
                    .foregroundStyle(colors.ink)
                if let goal = project?.goal, !goal.isEmpty {
                    Text(verbatim: goal)
                        .font(.subheadline)
                        .foregroundStyle(colors.inkSecondary)
                }
                if let repos = project?.repos, !repos.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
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
                            .padding(.vertical, 8)
                            .background(colors.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .stroke(colors.hairline, lineWidth: 0.75)
                            )
                        }
                    }
                    .padding(.top, 4)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 8)
        } else {
            Text(
                VelaL10n.r(
                    "No thread messages yet. Send a message below to guide this thread.",
                    locale: locale
                )
            )
            .font(.subheadline)
            .foregroundStyle(colors.inkSecondary)
            .padding(.vertical, 24)
        }
    }

    private func errorBanner(_ message: String, colors: VelaMonoColors) -> some View {
        HStack(spacing: 8) {
            VelaStatusDot(state: .blocked, size: 7)
            Text(verbatim: message)
                .font(.caption.weight(.medium))
                .foregroundStyle(colors.blocked)
                .lineLimit(2)
            Spacer(minLength: 4)
            Button(VelaL10n.r("Retry", locale: locale)) {
                Task { await projectsModel.loadMessages(slug: projectSlug, target: target) }
            }
            .font(.caption2.weight(.bold))
            .foregroundStyle(colors.ink)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(colors.blockedSoft)
    }

    // MARK: - Composer Dock (Unified `ChatComposerView`)

    private func composerDock(colors: VelaMonoColors) -> some View {
        let placeholder = isChannel
            ? VelaL10n.r("Message Coordinator…", locale: locale)
            : VelaL10n.r("Message thread…", locale: locale)
        let supportsModel = isLiveTerminal && targetTerminal.map { HerdrChatHelpers.detectModelVia($0) != nil } == true

        return ChatComposerView(
            draft: draftBinding,
            attachments: attachmentsBinding,
            slashItems: [],
            supportsSideChat: false,
            supportsModelControl: supportsModel,
            isWorking: isTurnWorking && isLiveTerminal,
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
            onSend: { Task { await submitMessage() } },
            onInterrupt: { Task { await interruptCurrentTerminal() } },
            onOpenModelSheet: {
                guard supportsModel else { return }
                showModelSheet = true
                Task { await loadModelControl(refresh: false) }
            },
            onSelectSlashItem: { _ in },
            onTapBtw: {},
            onAttachmentError: { composerError = $0 }
        )
        .padding(.horizontal, 12)
        .padding(.top, 6)
        .padding(.bottom, 10)
        .background(colors.canvas)
    }

    private func submitMessage() async {
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (!trimmed.isEmpty || !attachments.isEmpty), !isSending else { return }
        let previousText = draft
        let previousAttachments = attachments
        let queueAttachments: [HerdrQueueAttachmentInput]? = previousAttachments.isEmpty
            ? nil
            : previousAttachments.map { item in
                let ext = (item.name as NSString).pathExtension.lowercased()
                let isImg = ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif"].contains(ext)
                return HerdrQueueAttachmentInput(
                    name: item.name,
                    mimeType: isImg ? "image/\(ext == "jpg" ? "jpeg" : ext)" : nil,
                    isImage: isImg,
                    size: item.data.count,
                    dataBase64: item.data.base64EncodedString()
                )
            }
        projectsModel.setMessageDraft("", slug: projectSlug, target: target)
        projectsModel.setMessageDraftAttachments([], slug: projectSlug, target: target)
        composerError = nil
        isPinnedToBottom = true
        do {
            _ = try await projectsModel.sendMessage(
                slug: projectSlug,
                target: target,
                content: trimmed,
                attachments: queueAttachments
            )
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            projectsModel.setMessageDraft(previousText, slug: projectSlug, target: target)
            projectsModel.setMessageDraftAttachments(previousAttachments, slug: projectSlug, target: target)
            composerError = error.localizedDescription
            UINotificationFeedbackGenerator().notificationOccurred(.error)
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

    private func interruptCurrentTerminal() async {
        guard let addr = targetTerminal?.address, isLiveTerminal else { return }
        do {
            _ = try await session.interruptTerminal(addr)
        } catch {
            composerError = error.localizedDescription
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
