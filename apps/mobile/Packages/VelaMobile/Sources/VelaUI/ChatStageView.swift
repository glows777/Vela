#if os(iOS)
import SwiftUI
import VelaProtocol

/// Full structured Chat stage for any live or finished Herdr agent (`claude`, `codex`, `pi`, `agy`, `vela`).
/// Hosts full-bleed `Textual` Markdown, flat collapsible `Thought + Commands` blocks, live streaming
/// preview, upward-scroll `loadEarlierTranscript`, `<hc>` sub-agent jumps, in-chat Find, manual
/// `Bind transcript`, truth-driven `blocked` Approval Card, `/btw` side-chat stack,
/// Model/Effort/Mode concentric sheet, and floating Liquid Glass composer.
public struct ChatStageView: View {
    @Bindable private var session: BridgeSessionModel
    private let terminal: HerdrTerminal
    @Binding private var showFindBar: Bool
    @Binding private var showBindSheet: Bool
    @Binding private var pendingDraftInsertion: String?
    private let onSwitchToTerminal: () -> Void
    private let onJumpToTerminal: (String) -> Void
    private let onNewAgentHere: (NewAgentSpacePrefill) -> Void
    private let onRemovedFinished: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase

    @State private var controller = ChatStageController()
    @State private var showModelSheet = false
    @State private var findQuery = ""
    @State private var activeMatchIndex = 0
    @State private var scrollPhase: ScrollPhase = .idle
    @State private var isPinnedToBottom = true
    @State private var hasUserScrolled = false
    @State private var lastDistanceFromBottom: CGFloat = 0
    @State private var bottomPinTask: Task<Void, Never>?

    private struct ScrollViewportMetrics: Equatable {
        let distanceFromBottom: CGFloat
        let containerHeight: CGFloat
        let contentHeight: CGFloat
    }

    public init(
        session: BridgeSessionModel,
        terminal: HerdrTerminal,
        showFindBar: Binding<Bool>,
        showBindSheet: Binding<Bool>,
        pendingDraftInsertion: Binding<String?> = .constant(nil),
        onSwitchToTerminal: @escaping () -> Void,
        onJumpToTerminal: @escaping (String) -> Void,
        onNewAgentHere: @escaping (NewAgentSpacePrefill) -> Void,
        onRemovedFinished: @escaping () -> Void
    ) {
        self.session = session
        self.terminal = terminal
        _showFindBar = showFindBar
        _showBindSheet = showBindSheet
        _pendingDraftInsertion = pendingDraftInsertion
        self.onSwitchToTerminal = onSwitchToTerminal
        self.onJumpToTerminal = onJumpToTerminal
        self.onNewAgentHere = onNewAgentHere
        self.onRemovedFinished = onRemovedFinished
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
        guard let preview = controller.livePreview,
            preview.terminal == terminal.address,
            preview.text?.isEmpty == false || preview.thinking?.isEmpty == false
        else { return nil }
        return preview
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
        terminal.isLive && terminal.status?.state == "working"
    }

    private var sendIntelligentUiHandler: (String) -> Void {
        { text in
            Task {
                await controller.sendIntelligentUiMessage(
                    text,
                    terminal: terminal,
                    session: session,
                    onSwitchToTerminal: onSwitchToTerminal
                )
            }
        }
    }

    /// Changes whenever a new turn arrives, the active turn streams additional text/blocks/tools,
    /// or `livePreview` grows, without firing when earlier pages are prepended at the top.
    private var streamFollowKey: String {
        let lastTurn = currentTurns.last
        let lastId = lastTurn?.id ?? ""
        let lastTextLen = lastTurn?.message.text.count ?? 0
        let lastBlockCount = lastTurn?.message.blocks?.count ?? 0
        let lastToolCount = lastTurn?.message.tools?.count ?? 0
        let previewTextLen = activeLivePreview?.text?.count ?? 0
        let previewThinkLen = activeLivePreview?.thinking?.count ?? 0
        return "\(lastId)::\(lastTextLen)::\(lastBlockCount)::\(lastToolCount)::\(previewTextLen)::\(previewThinkLen)"
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let turns = currentTurns
        let preview = activeLivePreview
        let engine = controller.resolvedEngine(for: terminal)
        let hasEarlier = isTranscriptForCurrentTerminal && controller.transcriptState?.hasEarlier == true
        let hasMessages = !turns.isEmpty || preview != nil
        let scrollIdentity = "chat-scroll-\(terminal.address)-\(isTranscriptForCurrentTerminal ? 1 : 0)"

        ScrollViewReader { proxy in
            VStack(spacing: 0) {
                if showFindBar {
                    findBar(colors: colors)
                }

                if hasMessages {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 18) {
                            if !terminal.isLive {
                                finishedSessionBanner(colors: colors)
                            }

                            if hasEarlier {
                                loadEarlierHeader(colors: colors, proxy: proxy)
                            }

                            if let transcriptError = controller.transcriptError {
                                inlineErrorBanner(transcriptError, colors: colors) {
                                    Task { await controller.loadTranscriptSnapshot(terminal: terminal, session: session) }
                                }
                            }

                            let lastAssistantTurnId = turns.last(where: { $0.message.role == .assistant })?.id
                            ForEach(turns) { turn in
                                let isMatch = turn.id == currentHighlightedTurnID
                                Group {
                                    if turn.message.role == .user {
                                        ChatUserTurnView(
                                            display: turn,
                                            textSize: session.chatTextSize,
                                            highlighted: isMatch,
                                            onJumpToSubagent: onJumpToTerminal
                                        )
                                    } else {
                                        let isLiveTurn = isWorking && turn.id == turns.last?.id
                                        let workspaceRoot: String? = {
                                            if let fgCwd = terminal.foreground?.cwd, !fgCwd.isEmpty {
                                                return fgCwd
                                            }
                                            return terminal.cwd.isEmpty ? nil : terminal.cwd
                                        }()
                                        ChatAssistantTurnView(
                                            display: turn,
                                            terminalAddress: terminal.address,
                                            workspaceRoot: workspaceRoot,
                                            engine: engine,
                                            textSize: session.chatTextSize,
                                            highlighted: isMatch,
                                            isLiveTurn: isLiveTurn,
                                            isLatestAssistantTurn: turn.id == lastAssistantTurnId,
                                            mcpAppsByToolId: controller.transcriptState?.mcpAppsByToolId ?? [:],
                                            session: session,
                                            onSendToAgent: terminal.isLive ? sendIntelligentUiHandler : nil
                                        )
                                    }
                                }
                                .id(turn.id)
                            }

                            if let preview {
                                ChatLivePreviewView(
                                    preview: preview,
                                    engine: engine,
                                    textSize: session.chatTextSize,
                                    session: session,
                                    onSendToAgent: terminal.isLive ? sendIntelligentUiHandler : nil
                                )
                                .id("chat-live-preview")
                            }

                            Color.clear
                                .frame(height: 1)
                                .id("chat-bottom-anchor")
                        }
                        .padding(.horizontal, 16)
                        .padding(.top, 12)
                        .padding(.bottom, 16)
                    }
                    .id(scrollIdentity)
                    .defaultScrollAnchor(.bottom, for: .initialOffset)
                    .scrollDismissesKeyboard(.interactively)
                    .scrollEdgeEffectStyle(.soft, for: .all)
                    .onScrollPhaseChange { oldPhase, newPhase in
                        scrollPhase = newPhase
                        if newPhase == .tracking || newPhase == .interacting {
                            hasUserScrolled = true
                            bottomPinTask?.cancel()
                        }
                        if newPhase == .idle && oldPhase != .idle && !controller.isLoadingEarlier {
                            isPinnedToBottom = lastDistanceFromBottom <= 64
                        }
                    }
                    .onScrollGeometryChange(for: ScrollViewportMetrics.self) { geo in
                        let maxY = geo.contentSize.height + geo.contentInsets.bottom
                        return ScrollViewportMetrics(
                            distanceFromBottom: max(0, maxY - geo.visibleRect.maxY),
                            containerHeight: geo.containerSize.height,
                            contentHeight: geo.contentSize.height
                        )
                    } action: { oldValue, newValue in
                        lastDistanceFromBottom = newValue.distanceFromBottom
                        let isUserScrollPhase =
                            scrollPhase == .tracking || scrollPhase == .interacting || scrollPhase == .decelerating
                        if isUserScrollPhase {
                            isPinnedToBottom = newValue.distanceFromBottom <= 64
                            return
                        }
                        let viewportShrank = newValue.containerHeight < oldValue.containerHeight - 1
                        let contentGrew = newValue.contentHeight > oldValue.contentHeight + 1
                        if !showFindBar,
                            scrollPhase == .idle,
                            isPinnedToBottom,
                            !controller.isLoadingEarlier,
                            newValue.distanceFromBottom > 8,
                            (viewportShrank || contentGrew)
                        {
                            // Yield out of the scroll geometry commit before scrolling so SwiftUI
                            // never re-enters `onScrollGeometryChange` multiple times in one frame.
                            bottomPinTask?.cancel()
                            bottomPinTask = Task { @MainActor in
                                await Task.yield()
                                guard !Task.isCancelled,
                                    !showFindBar,
                                    scrollPhase == .idle,
                                    isPinnedToBottom,
                                    !controller.isLoadingEarlier
                                else { return }
                                proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                            }
                        }
                    }
                    .refreshable {
                        await controller.loadTranscriptSnapshot(terminal: terminal, session: session)
                    }
                    .onChange(of: scrollIdentity) { _, _ in
                        bottomPinTask?.cancel()
                        scrollPhase = .idle
                        isPinnedToBottom = true
                        hasUserScrolled = false
                        lastDistanceFromBottom = 0
                    }
                    .onChange(of: streamFollowKey) { _, _ in
                        guard !showFindBar, isPinnedToBottom else { return }
                        withAnimation(.easeOut(duration: 0.16)) {
                            proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                        }
                    }
                } else {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 18) {
                            if !terminal.isLive {
                                finishedSessionBanner(colors: colors)
                            }

                            if hasEarlier {
                                loadEarlierHeader(colors: colors, proxy: proxy)
                            }

                            if let transcriptError = controller.transcriptError {
                                inlineErrorBanner(transcriptError, colors: colors) {
                                    Task { await controller.loadTranscriptSnapshot(terminal: terminal, session: session) }
                                }
                            }

                            if controller.isLoadingTranscript {
                                HStack(spacing: 10) {
                                    ProgressView()
                                    Text(VelaL10n.r("Loading transcript…"))
                                        .font(.subheadline)
                                        .foregroundStyle(colors.inkSecondary)
                                }
                                .frame(maxWidth: .infinity, alignment: .center)
                                .padding(.vertical, 40)
                            } else {
                                emptyOrUnboundCard(engine: engine, colors: colors)
                            }
                        }
                        .padding(.horizontal, 16)
                        .padding(.top, 12)
                        .padding(.bottom, 16)
                    }
                    .scrollDismissesKeyboard(.interactively)
                    .scrollEdgeEffectStyle(.soft, for: .all)
                    .refreshable {
                        await controller.loadTranscriptSnapshot(terminal: terminal, session: session)
                    }
                }

                if terminal.isLive {
                    bottomDockedStack(colors: colors)
                }
            }
            .onChange(of: currentHighlightedTurnID) { _, matchId in
                guard let matchId else { return }
                isPinnedToBottom = false
                withAnimation(.easeInOut(duration: 0.2)) {
                    proxy.scrollTo(matchId, anchor: .center)
                }
            }
        }
        .background(colors.canvas.ignoresSafeArea())
        .task(id: "\(terminal.address)::\(scenePhase == .active ? 1 : 0)::\(session.connectionStatus.isConnected ? 1 : 0)") {
            guard scenePhase == .active else {
                await session.unwatchTranscript(terminal: terminal.address)
                return
            }
            guard session.connectionStatus.isConnected else { return }
            await controller.watchTranscriptLifecycle(terminal: terminal, session: session)
        }
        .task(id: approvalTaskKey) {
            guard session.connectionStatus.isConnected, terminal.isLive else { return }
            if terminal.isBlocked {
                await controller.refreshApproval(terminal: terminal, session: session)
            } else {
                controller.clearApproval()
            }
        }
        .task(id: modelControlTaskKey) {
            guard session.connectionStatus.isConnected, terminal.isLive else { return }
            await controller.loadModelControl(terminal: terminal, refresh: false, session: session)
        }
        .task(id: "\(terminal.address)::\(terminal.cwd)::\(session.connectionStatus.isConnected ? 1 : 0)") {
            guard session.connectionStatus.isConnected, terminal.isLive else { return }
            await controller.loadSlashCommands(terminal: terminal, session: session)
        }
        .onChange(of: terminal.address) { _, newAddress in
            bottomPinTask?.cancel()
            scrollPhase = .idle
            isPinnedToBottom = true
            hasUserScrolled = false
            lastDistanceFromBottom = 0
            controller.syncActiveTerminal(to: newAddress, session: session)
        }
        .onChange(of: pendingDraftInsertion, initial: true) { _, insertion in
            guard let insertion, !insertion.isEmpty else { return }
            controller.draft = WorkspaceInspectorHelpers.insertingMention(insertion, into: controller.draft)
            pendingDraftInsertion = nil
        }
        .onDisappear {
            bottomPinTask?.cancel()
            controller.teardown(address: terminal.address, session: session)
        }
        .sheet(isPresented: $showModelSheet) {
            ChatModelSheetView(
                modelState: controller.modelState,
                currentModel: controller.modelState?.current.model ?? controller.transcriptState?.model,
                currentEffort: controller.resolvedEffortLabel,
                currentMode: controller.modelState?.current.mode ?? controller.transcriptState?.permissionMode,
                isLoading: controller.isLoadingModel,
                isApplying: controller.isApplyingModel,
                errorMessage: controller.modelError,
                onApply: { change in
                    Task { await controller.applyModelChange(change, terminal: terminal, session: session) }
                },
                onRefresh: {
                    Task { await controller.loadModelControl(terminal: terminal, refresh: true, session: session) }
                },
                onSwitchInTerminal: onSwitchToTerminal
            )
        }
        .sheet(isPresented: $showBindSheet) {
            BindTranscriptSheetView(
                candidates: controller.candidates,
                isLoading: controller.isLoadingCandidates,
                errorMessage: controller.candidatesError,
                onBind: { candidate in
                    Task { await controller.bindTranscriptCandidate(candidate, terminal: terminal, session: session) }
                },
                onRefresh: {
                    Task { await controller.loadCandidates(terminal: terminal, session: session) }
                },
                onOpenTerminal: onSwitchToTerminal
            )
            .task {
                await controller.loadCandidates(terminal: terminal, session: session)
            }
        }
    }

    // MARK: - Subviews

    private func bottomDockedStack(colors: VelaMonoColors) -> some View {
        VStack(spacing: 8) {
            if let approvalSnapshot = controller.approvalSnapshot {
                ChatApprovalCardView(
                    snapshot: approvalSnapshot,
                    isResolving: controller.isResolvingApproval,
                    errorMessage: controller.approvalError,
                    onSelectKeys: { keys in
                        Task { await controller.resolveApproval(action: .keys(keys), terminal: terminal, session: session) }
                    },
                    onSubmitText: { text in
                        Task { await controller.resolveApproval(action: .text(text), terminal: terminal, session: session) }
                    },
                    onOpenTerminal: onSwitchToTerminal,
                    onRefresh: {
                        Task { await controller.refreshApproval(terminal: terminal, session: session) }
                    }
                )
            }

            ChatSideCardStackView(
                cards: controller.sideCards,
                textSize: session.chatTextSize,
                onFollowUp: { cardId, question in
                    controller.askSideFollowUp(cardId: cardId, question: question, terminal: terminal, session: session)
                },
                onCancel: { cardId in
                    controller.cancelSideCard(cardId: cardId, session: session)
                },
                onToggleFold: { cardId in
                    controller.toggleFoldSideCard(cardId: cardId)
                },
                onClose: { cardId in
                    controller.closeSideCard(cardId: cardId, session: session)
                },
                onAddToInput: { quoted in
                    let existing = controller.draft.trimmingCharacters(in: .whitespacesAndNewlines)
                    controller.draft = existing.isEmpty ? "\(quoted)\n\n" : "\(existing)\n\n\(quoted)\n\n"
                }
            )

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
                onSend: {
                    Task {
                        await controller.submitComposer(
                            terminal: terminal,
                            session: session,
                            onSwitchToTerminal: onSwitchToTerminal
                        )
                    }
                },
                onInterrupt: {
                    Task { await controller.interruptAgent(terminal: terminal, session: session) }
                },
                onOpenModelSheet: {
                    showModelSheet = true
                    Task { await controller.loadModelControl(terminal: terminal, refresh: false, session: session) }
                },
                onSelectSlashItem: { item in
                    controller.handleSlashSelection(
                        item,
                        terminal: terminal,
                        session: session,
                        onSwitchToTerminal: onSwitchToTerminal
                    )
                },
                onTapBtw: {
                    let trimmed = controller.draft.trimmingCharacters(in: .whitespacesAndNewlines)
                    if trimmed.isEmpty {
                        controller.draft = "/btw "
                    } else if HerdrSlashCommandHelper.parseBtwQuestion(trimmed) == nil {
                        controller.draft = "/btw \(trimmed)"
                    }
                },
                onAttachmentError: { err in
                    controller.composerError = err
                }
            )
        }
        .padding(.horizontal, 12)
        .padding(.top, 6)
        .padding(.bottom, 10)
        .background(colors.canvas)
    }

    private func findBar(colors: VelaMonoColors) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.caption)
                .foregroundStyle(colors.inkTertiary)
            TextField(VelaL10n.r("Find in conversation…"), text: $findQuery)
                .font(.callout)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .accessibilityIdentifier("chatFindInput")
                .onChange(of: findQuery) { _, _ in
                    activeMatchIndex = 0
                }

            if !findQuery.isEmpty {
                Text(verbatim: matchingTurnIDs.isEmpty ? "0/0" : "\(activeMatchIndex + 1)/\(matchingTurnIDs.count)")
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)

                Button {
                    guard !matchingTurnIDs.isEmpty else { return }
                    activeMatchIndex = (activeMatchIndex - 1 + matchingTurnIDs.count) % matchingTurnIDs.count
                } label: {
                    Image(systemName: "chevron.up").font(.caption.weight(.bold))
                }
                .buttonStyle(.plain)

                Button {
                    guard !matchingTurnIDs.isEmpty else { return }
                    activeMatchIndex = (activeMatchIndex + 1) % matchingTurnIDs.count
                } label: {
                    Image(systemName: "chevron.down").font(.caption.weight(.bold))
                }
                .buttonStyle(.plain)
            }

            Button(VelaL10n.r("Done")) {
                findQuery = ""
                showFindBar = false
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(colors.ink)
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(colors.surface)
        .overlay(alignment: .bottom) {
            Rectangle().fill(colors.hairline).frame(height: 0.5)
        }
        .accessibilityIdentifier("chatFindBar")
    }

    private var approvalTaskKey: String {
        let state = terminal.status?.state ?? ""
        let msg = terminal.status?.msg ?? ""
        let statusMs = terminal.statusMs ?? 0
        let fgPid = terminal.foreground?.pid ?? 0
        let conn = session.connectionStatus.isConnected ? 1 : 0
        return "\(terminal.address)::\(state)::\(msg)::\(statusMs)::\(terminal.turn)::\(fgPid)::\(conn)"
    }

    private var modelControlTaskKey: String {
        let state = terminal.status?.state ?? ""
        let model = controller.transcriptState?.model ?? ""
        let effort = controller.transcriptState?.effort ?? ""
        let mode = controller.transcriptState?.permissionMode ?? ""
        let conn = session.connectionStatus.isConnected ? 1 : 0
        return "\(terminal.address)::\(state)::\(terminal.turn)::\(model)::\(effort)::\(mode)::\(conn)"
    }

    private func triggerLoadEarlier(proxy: ScrollViewProxy, manual: Bool) {
        isPinnedToBottom = false
        Task {
            if let anchorId = await controller.loadEarlier(terminal: terminal, session: session, manual: manual) {
                proxy.scrollTo(anchorId, anchor: .top)
            }
        }
    }

    private func loadEarlierHeader(colors: VelaMonoColors, proxy: ScrollViewProxy) -> some View {
        HStack {
            Spacer()
            Button {
                triggerLoadEarlier(proxy: proxy, manual: true)
            } label: {
                HStack(spacing: 6) {
                    if controller.isLoadingEarlier {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "arrow.up.circle")
                            .font(.caption.weight(.semibold))
                    }
                    Text(controller.isLoadingEarlier ? VelaL10n.r("Loading earlier…") : VelaL10n.r("Load earlier messages"))
                        .font(.caption.weight(.semibold))
                }
                .foregroundStyle(colors.inkSecondary)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(colors.surface, in: Capsule())
                .overlay(Capsule().stroke(colors.hairline, lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .disabled(controller.isLoadingEarlier)
            .accessibilityIdentifier("loadEarlierButton")
            .onAppear {
                guard hasUserScrolled, !isPinnedToBottom, !controller.isLoadingEarlier else { return }
                triggerLoadEarlier(proxy: proxy, manual: false)
            }
            Spacer()
        }
    }

    private func finishedSessionBanner(colors: VelaMonoColors) -> some View {
        let ctx = HerdrSidebarQueries.resolveSpaceContext(for: terminal, in: session.snapshot)
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "clock.arrow.circlepath")
                    .foregroundStyle(colors.inkSecondary)
                Text(VelaL10n.r("Finished Session (Read-Only)"))
                    .font(.subheadline.weight(.semibold))
                Spacer()
            }
            HStack(spacing: 10) {
                Button {
                    onNewAgentHere(
                        NewAgentSpacePrefill(machine: ctx.machine, cwd: ctx.cwd, spaceId: ctx.realSpaceId)
                    )
                } label: {
                    Label(VelaL10n.r("New Agent Here"), systemImage: "plus")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(colors.onProminent)
                }
                .buttonStyle(.glassProminent)
                .tint(colors.prominentFill)

                Button(role: .destructive) {
                    Task {
                        do {
                            try await session.removeTerminal(terminal.address)
                            onRemovedFinished()
                        } catch {
                            controller.transcriptError = error.localizedDescription
                        }
                    }
                } label: {
                    Label(VelaL10n.r("Remove"), systemImage: "trash")
                        .font(.footnote.weight(.semibold))
                }
                .buttonStyle(.glass)
            }
        }
        .padding(14)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
    }

    private func emptyOrUnboundCard(engine: String?, colors: VelaMonoColors) -> some View {
        let isUnbound: Bool = {
            if case .unbound = controller.transcriptState?.binding { return true }
            return false
        }()
        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                EngineIcon(engine: engine, size: 22)
                VStack(alignment: .leading, spacing: 2) {
                    Text(isUnbound ? VelaL10n.r("Transcript Not Bound Yet") : VelaL10n.r("Ready for Your First Message"))
                        .font(.headline)
                    Text(
                        isUnbound
                            ? VelaL10n.r("Open the interactive terminal first, or bind an existing session transcript manually.")
                            : VelaL10n.r("Send a prompt below or open the interactive terminal for direct TUI control.")
                    )
                    .font(.footnote)
                    .foregroundStyle(colors.inkSecondary)
                }
            }
            if terminal.isLive {
                HStack(spacing: 10) {
                    Button(action: onSwitchToTerminal) {
                        Label(VelaL10n.r("Terminal (>_)"), systemImage: "terminal")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(colors.onProminent)
                    }
                    .buttonStyle(.glassProminent)
                    .tint(colors.prominentFill)
                    .accessibilityIdentifier("openLiveTerminalCTA")

                    Button {
                        showBindSheet = true
                    } label: {
                        Label(VelaL10n.r("Bind Transcript"), systemImage: "link")
                            .font(.footnote.weight(.semibold))
                    }
                    .buttonStyle(.glass)
                    .accessibilityIdentifier("bindTranscriptCTA")
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
    }

    private func inlineErrorBanner(_ message: String, colors: VelaMonoColors, retry: @escaping () -> Void) -> some View {
        HStack(spacing: 8) {
            Text(message)
                .font(.caption.weight(.medium))
                .foregroundStyle(colors.blocked)
            Spacer()
            Button(VelaL10n.r("Retry"), action: retry)
                .font(.caption.weight(.bold))
                .foregroundStyle(colors.ink)
        }
        .padding(10)
        .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}
#endif
