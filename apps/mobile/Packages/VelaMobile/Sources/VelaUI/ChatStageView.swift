#if os(iOS)
import SwiftUI
import VelaProtocol

/// Full structured Chat stage for any live or finished Herdr agent (`claude`, `codex`, `pi`, `agy`, `vela`).
public struct ChatStageView: View {
    @Bindable private var session: BridgeSessionModel
    private let terminal: HerdrTerminal
    @Binding private var showFindBar: Bool
    @Binding private var showBindSheet: Bool
    @Binding private var showRewindSheet: Bool
    @Binding private var showScheduleSheet: Bool
    @Binding private var pendingDraftInsertion: String?
    private let initialSearchQuery: String?
    private let onSwitchToTerminal: () -> Void
    private let onJumpToTerminal: (String) -> Void
    private let onNewAgentHere: (NewAgentSpacePrefill) -> Void
    private let onRemovedFinished: () -> Void
    private let onOpenWorkspaceInspector: (() -> Void)?
    private let projectInlineHandlers: ProjectInlineActionHandlers?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase

    @State private var controller = ChatStageController()
    @State private var sheetCoordinator = ChatStageSheetCoordinator()
    @State private var findQuery = ""
    @State private var activeMatchIndex = 0
    @State private var didApplyInitialSearch = false
    @State private var isPinnedToBottom = true
    @State private var hasUserScrolled = false

    public init(
        session: BridgeSessionModel,
        terminal: HerdrTerminal,
        showFindBar: Binding<Bool>,
        showBindSheet: Binding<Bool>,
        showRewindSheet: Binding<Bool> = .constant(false),
        showScheduleSheet: Binding<Bool> = .constant(false),
        pendingDraftInsertion: Binding<String?> = .constant(nil),
        initialSearchQuery: String? = nil,
        onSwitchToTerminal: @escaping () -> Void,
        onJumpToTerminal: @escaping (String) -> Void,
        onNewAgentHere: @escaping (NewAgentSpacePrefill) -> Void,
        onRemovedFinished: @escaping () -> Void,
        onOpenWorkspaceInspector: (() -> Void)? = nil,
        projectInlineHandlers: ProjectInlineActionHandlers? = nil
    ) {
        self.session = session
        self.terminal = terminal
        _showFindBar = showFindBar
        _showBindSheet = showBindSheet
        _showRewindSheet = showRewindSheet
        _showScheduleSheet = showScheduleSheet
        _pendingDraftInsertion = pendingDraftInsertion
        self.initialSearchQuery = initialSearchQuery
        self.onSwitchToTerminal = onSwitchToTerminal
        self.onJumpToTerminal = onJumpToTerminal
        self.onNewAgentHere = onNewAgentHere
        self.onRemovedFinished = onRemovedFinished
        self.onOpenWorkspaceInspector = onOpenWorkspaceInspector
        self.projectInlineHandlers = projectInlineHandlers
    }

    private var isTranscriptForCurrentTerminal: Bool {
        controller.transcriptState?.terminal == terminal.address
    }

    private var currentTurns: [CanonicalTurn] {
        if isTranscriptForCurrentTerminal {
            return controller.mergedTurns
        }
        return controller.optimisticMessages
            .filter { $0.sessionId == terminal.address }
            .map { HerdrChatHelpers.canonicalTurn(for: $0) }
    }

    private var activeLivePreview: HerdrLivePreview? {
        controller.activeLivePreview(for: terminal.address)
    }

    private var inlineProjectCardIds: ProjectInlineCardIds {
        guard projectInlineHandlers?.onInlineCardIdsChange != nil else { return ProjectInlineCardIds() }
        return ProjectsHelpers.collectInlineCardIds(turns: currentTurns, livePreview: activeLivePreview)
    }

    private var matchingTurnIDs: [String] {
        guard showFindBar else { return [] }
        return HerdrChatSearchMatcher.matchingTurnIDs(in: currentTurns, query: findQuery)
    }

    private var currentHighlightedTurnID: String? {
        guard !matchingTurnIDs.isEmpty else { return nil }
        let idx = max(0, min(activeMatchIndex, matchingTurnIDs.count - 1))
        return matchingTurnIDs[idx]
    }

    private var isWorking: Bool {
        controller.isEffectivelyWorking(terminal: terminal)
    }

    private var activeSubagentKeepAlive: HerdrActiveSubagentsState? {
        session.activeSubagentKeepAlive(for: terminal)
    }

    private var activeSubagents: [HerdrSubagentItem] {
        HerdrSubagentProjection.resolveLiveSubagents(
            transcriptSubagents: controller.transcriptState?.subagents ?? [],
            isWorking: isWorking,
            snapshot: session.snapshot,
            parentAddress: terminal.address,
            activeSubagents: activeSubagentKeepAlive
        )
    }

    private var hasActiveFindQuery: Bool {
        showFindBar && !findQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var sendIntelligentUiHandler: (String) -> Void {
        { text in
            Task {
                await controller.sendIntelligentUiMessage(
                    text,
                    terminal: terminal,
                    session: session,
                    onSwitchToTerminal: onSwitchToTerminal,
                    onTerminalRelaunched: onJumpToTerminal
                )
            }
        }
    }

    private var streamFollowKey: String {
        let lastTurn = currentTurns.last
        let lastId = lastTurn?.id ?? ""
        let lastTextLen = lastTurn?.message.text.count ?? 0
        let lastSegCount = lastTurn?.displaySegments?.count ?? 0
        let lastBlockCount = lastTurn?.message.blocks?.count ?? 0
        let lastToolCount = lastTurn?.message.tools?.count ?? 0
        let previewTextLen = activeLivePreview?.text?.count ?? 0
        let previewSegCount = activeLivePreview?.displaySegments?.count ?? 0
        let previewThinkLen = activeLivePreview?.thinking?.count ?? 0
        let skillSig = session.visibleSkillSuggestions(for: terminal.address)
            .map { "\($0.id):\($0.status.rawValue)" }
            .joined(separator: ",")
        return "\(lastId)::\(lastTextLen)::\(lastSegCount)::\(lastBlockCount)::\(lastToolCount)::\(previewTextLen)::\(previewSegCount)::\(previewThinkLen)::\(skillSig)"
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let turns = currentTurns
        let preview = activeLivePreview
        let engine = controller.resolvedEngine(for: terminal)
        let hasEarlier = isTranscriptForCurrentTerminal && controller.transcriptState?.hasEarlier == true
        let hasMessages = !turns.isEmpty || preview != nil
        let scrollIdentity = "chat-scroll-\(terminal.address)-\(isTranscriptForCurrentTerminal ? 1 : 0)"
        let isSleeping = session.isTerminalSleeping(terminal.address)

        ScrollViewReader { proxy in
            ConversationChromeShell(
                topBar: {
                    if showFindBar {
                        ChatStageFindBar(
                            findQuery: $findQuery,
                            activeMatchIndex: $activeMatchIndex,
                            showFindBar: $showFindBar,
                            matchCount: matchingTurnIDs.count
                        )
                    }
                },
                stream: {
                    if hasMessages {
                        transcriptScrollView(
                            turns: turns,
                            preview: preview,
                            engine: engine,
                            hasEarlier: hasEarlier,
                            isSleeping: isSleeping,
                            scrollIdentity: scrollIdentity,
                            colors: colors,
                            proxy: proxy
                        )
                    } else {
                        emptyTranscriptScrollView(
                            engine: engine,
                            hasEarlier: hasEarlier,
                            isSleeping: isSleeping,
                            colors: colors,
                            proxy: proxy
                        )
                    }
                },
                bottomDock: {
                    if terminal.isLive {
                        bottomDockedStack(colors: colors)
                    }
                }
            )
        }
        .background(colors.canvas.ignoresSafeArea())
        .onAppear {
            if !didApplyInitialSearch, let query = initialSearchQuery, !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                didApplyInitialSearch = true
                findQuery = query
                activeMatchIndex = 0
                isPinnedToBottom = false
                showFindBar = true
            }
        }
        .task(id: "\(terminal.address)::\(scenePhase == .active ? 1 : 0)::\(session.connectionStatus.isConnected ? 1 : 0)") {
            guard scenePhase == .active else {
                await session.unwatchInteraction(terminal: terminal.address)
                await session.unwatchTranscript(terminal: terminal.address)
                return
            }
            guard session.connectionStatus.isConnected else { return }
            await controller.watchTranscriptLifecycle(terminal: terminal, session: session)
        }
        .task(id: ChatStageController.approvalTaskKey(terminal: terminal, isConnected: session.connectionStatus.isConnected)) {
            guard terminal.isLive else {
                controller.clearApproval()
                return
            }
            // Modern Hosts push HerdrInteractionState over WS; only older Hosts fall back to one-shot getApproval.
            guard session.connectionStatus.isConnected, controller.usesLegacyApprovalFallback else { return }
            if terminal.isBlocked {
                await controller.refreshApproval(terminal: terminal, session: session)
            } else {
                controller.clearApproval()
            }
        }
        .task(id: ChatStageController.modelControlTaskKey(terminal: terminal, transcript: controller.transcriptState, isConnected: session.connectionStatus.isConnected)) {
            guard session.connectionStatus.isConnected, terminal.isLive else { return }
            await controller.loadModelControl(terminal: terminal, refresh: false, session: session)
        }
        .task(id: "\(terminal.address)::\(terminal.cwd)::\(session.connectionStatus.isConnected ? 1 : 0)") {
            guard session.connectionStatus.isConnected, terminal.isLive else { return }
            await controller.loadSlashCommands(terminal: terminal, session: session)
        }
        .task(id: ChatStageController.replySuggestionsTaskKey(terminal: terminal, isConnected: session.connectionStatus.isConnected, isWorking: isWorking, isBlocked: controller.isEffectivelyBlocked(terminal: terminal), turns: currentTurns)) {
            guard session.connectionStatus.isConnected, terminal.isLive else {
                controller.clearReplySuggestions()
                return
            }
            await controller.loadReplySuggestions(terminal: terminal, session: session)
        }
        .task(id: "\(terminal.address)::\(scenePhase == .active ? 1 : 0)::\(session.connectionStatus.isConnected ? 1 : 0)") {
            guard scenePhase == .active, session.connectionStatus.isConnected else { return }
            await session.loadSkillSuggestions(for: terminal.address)
        }
        .onChange(of: terminal.address) { oldAddress, newAddress in
            isPinnedToBottom = true
            hasUserScrolled = false
            session.invalidateSkillSuggestionLoad(for: oldAddress)
            controller.syncActiveTerminal(to: newAddress, session: session)
        }
        .onChange(of: inlineProjectCardIds, initial: true) { _, ids in
            projectInlineHandlers?.onInlineCardIdsChange?(ids)
        }
        .onChange(of: pendingDraftInsertion, initial: true) { _, insertion in
            guard let insertion, !insertion.isEmpty else { return }
            controller.draft = WorkspaceInspectorHelpers.insertingMention(insertion, into: controller.draft)
            pendingDraftInsertion = nil
        }
        .onDisappear {
            controller.teardown(address: terminal.address, session: session)
        }
        .background {
            ChatStageSheetHost(
                coordinator: sheetCoordinator,
                session: session,
                controller: controller,
                terminal: terminal,
                showBindSheet: $showBindSheet,
                showRewindSheet: $showRewindSheet,
                showScheduleSheet: $showScheduleSheet,
                activeSubagents: { activeSubagents },
                onSwitchToTerminal: onSwitchToTerminal,
                onJumpToTerminal: onJumpToTerminal
            )
        }
    }

    // MARK: - Subviews

    @ViewBuilder
    private func transcriptScrollView(
        turns: [CanonicalTurn],
        preview: HerdrLivePreview?,
        engine: String?,
        hasEarlier: Bool,
        isSleeping: Bool,
        scrollIdentity: String,
        colors: VelaMonoColors,
        proxy: ScrollViewProxy
    ) -> some View {
        let lastAssistantTurnId = turns.last(where: { $0.message.role == .assistant })?.id
        let lastTurnId = turns.last?.id
        let foldFirstTurn = !hasEarlier && ProjectForwardedParser.isProjectThreadTerminal(terminal)
        let workspaceRoot = (terminal.foreground?.cwd).flatMap { $0.isEmpty ? nil : $0 }
            ?? (terminal.cwd.isEmpty ? nil : terminal.cwd)

        ScrollView {
            LazyVStack(alignment: .leading, spacing: 18) {
                stageStatusHeader(isSleeping: isSleeping, hasEarlier: hasEarlier, colors: colors, proxy: proxy)

                ForEach(Array(turns.enumerated()), id: \.element.id) { index, turn in
                    turnRow(
                        turn: turn,
                        engine: engine,
                        workspaceRoot: workspaceRoot,
                        isMatch: turn.id == currentHighlightedTurnID,
                        isLiveTurn: isWorking && turn.id == lastTurnId,
                        isLatestAssistantTurn: turn.id == lastAssistantTurnId,
                        isLeadingThreadPrompt: foldFirstTurn && index == 0
                            && !controller.optimisticMessages.contains(where: { $0.id == turn.id })
                    )
                    .id(turn.id)
                }

                if let preview {
                    ChatLivePreviewView(
                        preview: preview,
                        engine: engine,
                        textSize: session.chatTextSize,
                        session: session,
                        onSendToAgent: terminal.isLive ? sendIntelligentUiHandler : nil,
                        projectInlineHandlers: projectInlineHandlers
                    )
                    .id("chat-live-preview")
                }

                ChatSkillSuggestionsSection(
                    session: session,
                    terminalAddress: terminal.address
                )

                Color.clear
                    .frame(height: 1)
                    .id("chat-bottom-anchor")
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 16)
        }
        .id(scrollIdentity)
        .preserveBottomAnchor(
            anchorId: "chat-bottom-anchor",
            proxy: proxy,
            resetKey: "\(terminal.address)::\(scrollIdentity)",
            isLoadingEarlier: controller.isLoadingEarlier,
            suppressAutoPin: showFindBar,
            isPinnedToBottom: $isPinnedToBottom,
            onUserScroll: { hasUserScrolled = true }
        )
        .refreshable {
            await controller.loadTranscriptSnapshot(terminal: terminal, session: session)
            await session.loadSkillSuggestions(for: terminal.address)
        }
        .onChange(of: scrollIdentity) { _, _ in
            isPinnedToBottom = !hasActiveFindQuery && currentHighlightedTurnID == nil
            hasUserScrolled = false
        }
        .task(id: "\(scrollIdentity)::\(currentHighlightedTurnID ?? "")") {
            guard let matchId = currentHighlightedTurnID else { return }
            isPinnedToBottom = false
            await Task.yield()
            guard !Task.isCancelled, currentHighlightedTurnID == matchId else { return }
            withAnimation(.easeInOut(duration: 0.2)) {
                proxy.scrollTo(matchId, anchor: .center)
            }
        }
        .onChange(of: streamFollowKey) { _, _ in
            guard !showFindBar, isPinnedToBottom else { return }
            withAnimation(.easeOut(duration: 0.16)) {
                proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
            }
        }
    }

    @ViewBuilder
    private func emptyTranscriptScrollView(
        engine: String?,
        hasEarlier: Bool,
        isSleeping: Bool,
        colors: VelaMonoColors,
        proxy: ScrollViewProxy
    ) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                stageStatusHeader(isSleeping: isSleeping, hasEarlier: hasEarlier, colors: colors, proxy: proxy)

                if controller.isLoadingTranscript {
                    VelaLoadingStateRow(
                        message: VelaL10n.r("Loading transcript…"),
                        verticalPadding: 40
                    )
                } else {
                    let isUnbound: Bool = {
                        if case .unbound = controller.transcriptState?.binding { return true }
                        return false
                    }()
                    ChatEmptyOrUnboundCard(
                        terminal: terminal,
                        engine: engine,
                        isUnbound: isUnbound,
                        onSwitchToTerminal: onSwitchToTerminal,
                        onOpenBindSheet: { showBindSheet = true }
                    )
                }

                ChatSkillSuggestionsSection(
                    session: session,
                    terminalAddress: terminal.address
                )
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 16)
        }
        .scrollDismissesKeyboard(.interactively)
        .scrollEdgeEffectStyle(.soft, for: .all)
        .refreshable {
            await controller.loadTranscriptSnapshot(terminal: terminal, session: session)
            await session.loadSkillSuggestions(for: terminal.address)
        }
    }

    @ViewBuilder
    private func stageStatusHeader(
        isSleeping: Bool,
        hasEarlier: Bool,
        colors: VelaMonoColors,
        proxy: ScrollViewProxy
    ) -> some View {
        if !terminal.isLive {
            ChatFinishedSessionBanner(
                terminal: terminal,
                session: session,
                onNewAgentHere: onNewAgentHere,
                onRemovedFinished: onRemovedFinished,
                onError: { controller.transcriptError = $0 }
            )
        } else if isSleeping || controller.isWakingTerminal {
            ChatSleepStatusBanner(
                isWaking: controller.isWakingTerminal,
                onWakeNow: { wakeTerminalManually() }
            )
        }

        if hasEarlier {
            ChatLoadEarlierHeader(
                isLoadingEarlier: controller.isLoadingEarlier,
                hasUserScrolled: hasUserScrolled,
                isPinnedToBottom: isPinnedToBottom,
                onManualLoad: { triggerLoadEarlier(proxy: proxy, manual: true) },
                onAutoLoad: { triggerLoadEarlier(proxy: proxy, manual: false) }
            )
        }

        if let transcriptError = controller.transcriptError {
            VelaErrorBanner(
                message: transcriptError,
                layout: .compactCard,
                showDot: false,
                actionTitle: VelaL10n.r("Retry"),
                onAction: { Task { await controller.loadTranscriptSnapshot(terminal: terminal, session: session) } }
            )
        }
    }

    @ViewBuilder
    private func turnRow(
        turn: CanonicalTurn,
        engine: String?,
        workspaceRoot: String?,
        isMatch: Bool,
        isLiveTurn: Bool,
        isLatestAssistantTurn: Bool,
        isLeadingThreadPrompt: Bool = false
    ) -> some View {
        if turn.message.role == .user {
            let isForwarded = isLeadingThreadPrompt || ProjectForwardedParser.parse(turn.resolvedDisplayText) != nil
            let isLocal = terminal.machine == nil
            let isBlocked = controller.isEffectivelyBlocked(terminal: terminal)
            let canRewind = !isForwarded && HerdrRewindGating.canRewind(engine: engine, isLocal: isLocal, isLive: terminal.isLive, isWorking: isWorking, isBlocked: isBlocked)
            let canBranch = !isForwarded && HerdrRewindGating.canBranch(engine: engine, isLocal: isLocal, isLive: terminal.isLive, isWorking: isWorking, isBlocked: isBlocked)
            ChatUserTurnView(
                display: turn,
                textSize: session.chatTextSize,
                highlighted: isMatch,
                isLeadingThreadPrompt: isLeadingThreadPrompt,
                onJumpToSubagent: onJumpToTerminal,
                onRewindHere: canRewind ? {
                    sheetCoordinator.rewindTargetMessageId = turn.id
                    showRewindSheet = true
                } : nil,
                onBranchHere: canBranch ? {
                    Task {
                        await controller.branchFromMessage(
                            messageId: turn.id,
                            terminal: terminal,
                            session: session,
                            onBranched: { onJumpToTerminal($0.address) }
                        )
                    }
                } : nil
            )
        } else if turn.message.role == .system {
            ChatSystemNoticeTurnView(
                turn: turn,
                textSize: session.chatTextSize,
                onSwitchToTerminal: terminal.isLive ? onSwitchToTerminal : nil
            )
        } else {
            ChatAssistantTurnView(
                display: turn,
                terminalAddress: terminal.address,
                workspaceRoot: workspaceRoot,
                engine: engine,
                textSize: session.chatTextSize,
                highlighted: isMatch,
                isLiveTurn: isLiveTurn,
                isLatestAssistantTurn: isLatestAssistantTurn,
                stepSummariesByKey: controller.stepSummariesByKey,
                session: session,
                onSendToAgent: terminal.isLive ? sendIntelligentUiHandler : nil,
                onOpenWorkspaceInspector: onOpenWorkspaceInspector,
                projectInlineHandlers: projectInlineHandlers
            )
        }
    }

    private func bottomDockedStack(colors: VelaMonoColors) -> some View {
        let scheduled = controller.activeScheduledSend(for: terminal.address, session: session)
        let queueState = controller.activeQueueState(for: terminal.address, session: session)
        let snooze = session.snoozeState(for: terminal.address)
        let disconnected = session.disconnectedInfo(for: terminal.address)

        return ConversationBottomDock {
            if let approvalSnapshot = HerdrApprovalHelpers.activeApprovalSnapshot(
                terminal: terminal,
                interaction: controller.interactionState,
                legacySnapshot: controller.approvalSnapshot
            ), !HerdrApprovalHelpers.isEmptyApproval(approvalSnapshot.parsed, errorMessage: controller.approvalError) {
                ConversationApprovalBannerSlot(
                    snapshot: approvalSnapshot,
                    isResolving: controller.isResolvingApproval,
                    errorMessage: controller.approvalError,
                    onAction: { action in
                        Task { await controller.resolveApproval(action: action, terminal: terminal, session: session) }
                    },
                    onOpenTerminal: onSwitchToTerminal,
                    onRefresh: {
                        Task { await controller.refreshApproval(terminal: terminal, session: session) }
                    }
                )
            }

            if !activeSubagents.isEmpty {
                ChatSubagentPillView(subagents: activeSubagents) { sheetCoordinator.showSubagentSheet = true }
            }

            if let snooze {
                ChatSnoozeStatusBanner(snooze: snooze, session: session) { controller.composerError = $0 }
            }
            if let scheduled {
                ChatScheduledSendBanner(
                    scheduled: scheduled,
                    isBusy: controller.isScheduledActionInFlight,
                    onEdit: { showScheduleSheet = true },
                    onSendNow: { Task { await controller.sendScheduledNow(terminal: terminal, session: session) } },
                    onCancel: { Task { await controller.cancelScheduledSend(terminal: terminal, session: session) } }
                )
            }

            ChatSideCardStackView(
                cards: controller.sideCards,
                textSize: session.chatTextSize,
                onFollowUp: { cardId, question in
                    controller.askSideFollowUp(cardId: cardId, question: question, terminal: terminal, session: session)
                },
                onCancel: { controller.cancelSideCard(cardId: $0, session: session) },
                onToggleFold: { controller.toggleFoldSideCard(cardId: $0) },
                onClose: { controller.closeSideCard(cardId: $0, session: session) },
                onAddToInput: { quoted in
                    let existing = controller.draft.trimmingCharacters(in: .whitespacesAndNewlines)
                    controller.draft = existing.isEmpty ? "\(quoted)\n\n" : "\(existing)\n\n\(quoted)\n\n"
                }
            )

            if let queueState {
                ChatQueueBarView(
                    queue: queueState,
                    isWorking: isWorking,
                    isBlocked: terminal.isBlocked,
                    isBusy: controller.isQueueActionInFlight,
                    onSendNow: { id in Task { await controller.sendQueuedMessageNow(id: id, terminal: terminal, session: session) } },
                    onEdit: { id in Task { await controller.editQueuedMessage(id: id, terminal: terminal, session: session) } },
                    onRemove: { id in Task { await controller.removeQueuedMessage(id: id, terminal: terminal, session: session) } },
                    onClear: { Task { await controller.clearQueue(terminal: terminal, session: session) } }
                )
            }

            if let disconnected {
                ChatDisconnectedBanner(
                    terminal: terminal,
                    disconnected: disconnected,
                    session: session,
                    onOpenTerminal: onSwitchToTerminal,
                    onReconnected: { if $0.address != terminal.address { onJumpToTerminal($0.address) } }
                )
            } else {
                ChatComposerView(
                    draft: $controller.draft,
                    attachments: $controller.attachments,
                    slashItems: controller.slashItems(for: terminal),
                    supportsSideChat: HerdrSlashCommandHelper.supportsSideChat(terminal),
                    supportsModelControl: HerdrChatHelpers.detectModelVia(terminal) != nil || controller.modelState != nil,
                    isWorking: isWorking,
                    isSending: controller.isSending,
                    isConnected: session.connectionStatus.isConnected,
                    modelLabel: controller.resolvedModelLabel,
                    effortLabel: controller.resolvedEffortLabel,
                    modeLabel: controller.resolvedModeLabel,
                    contextUsage: controller.transcriptState?.contextUsage,
                    composerError: controller.composerError,
                    hasScheduledSend: scheduled != nil,
                    replyChips: controller.visibleReplyChips(terminal: terminal, isWorking: isWorking, turns: currentTurns),
                    onSendReplyChip: { chip in
                        controller.dismissReplySuggestions(terminal: terminal, turns: currentTurns)
                        sendIntelligentUiHandler(chip)
                    },
                    onEditReplyChip: { controller.draft = $0 },
                    onSend: {
                        let canRewind = HerdrRewindGating.canOpenRewindSheet(engine: controller.resolvedEngine(for: terminal), isLocal: terminal.machine == nil, isLive: terminal.isLive)
                        Task {
                            await controller.submitComposer(
                                terminal: terminal,
                                session: session,
                                onSwitchToTerminal: onSwitchToTerminal,
                                onOpenRewind: canRewind ? { sheetCoordinator.rewindTargetMessageId = nil; showRewindSheet = true } : nil,
                                onTerminalRelaunched: onJumpToTerminal
                            )
                        }
                    },
                    onInterrupt: { Task { await controller.interruptAgent(terminal: terminal, session: session) } },
                    onOpenModelSheet: {
                        sheetCoordinator.showModelSheet = true
                        Task { await controller.loadModelControl(terminal: terminal, refresh: false, session: session) }
                    },
                    onOpenScheduleSheet: { showScheduleSheet = true },
                    onSelectSlashItem: { controller.handleSlashSelection($0, terminal: terminal, session: session, onSwitchToTerminal: onSwitchToTerminal) },
                    onTapBtw: {
                        let trimmed = controller.draft.trimmingCharacters(in: .whitespacesAndNewlines)
                        if trimmed.isEmpty { controller.draft = "/btw " }
                        else if HerdrSlashCommandHelper.parseBtwQuestion(trimmed) == nil { controller.draft = "/btw \(trimmed)" }
                    },
                    onAttachmentError: { controller.composerError = $0 }
                )
            }
        }
    }

    private func wakeTerminalManually() {
        Task { await controller.wakeTerminal(terminal: terminal, session: session, onTerminalRelaunched: onJumpToTerminal) }
    }

    private func triggerLoadEarlier(proxy: ScrollViewProxy, manual: Bool) {
        isPinnedToBottom = false
        Task {
            if let anchorId = await controller.loadEarlier(terminal: terminal, session: session, manual: manual) {
                proxy.scrollTo(anchorId, anchor: .top)
            }
        }
    }
}
#endif
