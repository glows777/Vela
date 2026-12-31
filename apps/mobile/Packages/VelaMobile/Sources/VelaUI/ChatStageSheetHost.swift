#if os(iOS)
import SwiftUI
import VelaProtocol

/// Observable presentation coordinator for `ChatStageView`'s modal sheets so opening or
/// closing any sheet only re-evaluates `ChatStageSheetHost` instead of redrawing the
/// entire chat transcript.
@MainActor
@Observable
final class ChatStageSheetCoordinator {
    var showModelSheet = false
    var showSubagentSheet = false
    var rewindTargetMessageId: String?
}

/// Zero-layout overlay host isolating all 5 `.sheet(...)` modifiers from `ChatStageView.body`.
struct ChatStageSheetHost: View {
    @Bindable var coordinator: ChatStageSheetCoordinator
    @Bindable var session: BridgeSessionModel
    let controller: ChatStageController
    let terminal: HerdrTerminal
    @Binding var showBindSheet: Bool
    @Binding var showRewindSheet: Bool
    @Binding var showScheduleSheet: Bool
    let activeSubagents: () -> [HerdrSubagentItem]
    let onSwitchToTerminal: () -> Void
    let onJumpToTerminal: (String) -> Void

    var body: some View {
        Color.clear
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .sheet(isPresented: $coordinator.showModelSheet) {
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
            .sheet(
                isPresented: $showRewindSheet,
                onDismiss: { coordinator.rewindTargetMessageId = nil }
            ) {
                ChatRewindSheetView(
                    session: session,
                    terminalAddress: terminal.address,
                    initialMessageId: coordinator.rewindTargetMessageId,
                    onRewound: { nextTerminal, _, restoredDraft in
                        if nextTerminal.address != terminal.address {
                            if let restoredDraft, !restoredDraft.isEmpty {
                                controller.stageDraftForTerminalSwitch(
                                    restoredDraft,
                                    targetAddress: nextTerminal.address
                                )
                            }
                            onJumpToTerminal(nextTerminal.address)
                        } else {
                            if let restoredDraft, !restoredDraft.isEmpty {
                                controller.draft = restoredDraft
                            }
                            Task { await controller.loadTranscriptSnapshot(terminal: terminal, session: session) }
                        }
                    },
                    onBranched: { branched in
                        onJumpToTerminal(branched.address)
                    }
                )
            }
            .sheet(isPresented: $showScheduleSheet) {
                ChatScheduledSendSheetView(
                    session: session,
                    terminalAddress: terminal.address,
                    existing: controller.activeScheduledSend(for: terminal.address, session: session),
                    initialDraft: controller.draft,
                    onSaved: { _, consumedDraft in
                        if consumedDraft {
                            controller.draft = ""
                        }
                    }
                )
            }
            .sheet(isPresented: $coordinator.showSubagentSheet) {
                ChatSubagentSheetView(
                    subagents: activeSubagents(),
                    terminalAddress: terminal.address,
                    session: session,
                    onRefreshTranscript: {
                        Task { await controller.loadTranscriptSnapshot(terminal: terminal, session: session) }
                    },
                    onOpenTerminal: onJumpToTerminal
                )
            }
    }
}

/// Shared scroll-geometry bottom-anchor retention modifier used by both `ChatStageView`
/// and `ProjectMessageStreamView` so late-arriving content or keyboard resizing keeps
/// bottom-pinned users anchored without hijacking manual scrollback.
struct PreserveBottomAnchorModifier: ViewModifier {
    let anchorId: String
    let proxy: ScrollViewProxy
    let resetKey: String
    let isLoadingEarlier: Bool
    let suppressAutoPin: Bool
    @Binding var isPinnedToBottom: Bool
    var onUserScroll: (() -> Void)? = nil

    @State private var scrollPhase: ScrollPhase = .idle
    @State private var lastDistanceFromBottom: Double = 0
    @State private var bottomPinTask: Task<Void, Never>?

    func body(content: Content) -> some View {
        content
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .scrollDismissesKeyboard(.interactively)
            .scrollEdgeEffectStyle(.soft, for: .all)
            .onScrollPhaseChange { oldPhase, newPhase in
                scrollPhase = newPhase
                if newPhase == .tracking || newPhase == .interacting {
                    onUserScroll?()
                    bottomPinTask?.cancel()
                }
                if newPhase == .idle && oldPhase != .idle && !isLoadingEarlier {
                    isPinnedToBottom = lastDistanceFromBottom <= ScrollBottomAnchorPolicy.bottomPinTolerance
                }
            }
            .onScrollGeometryChange(for: ScrollViewportMetrics.self) { geo in
                let maxY = geo.contentSize.height + geo.contentInsets.bottom
                return ScrollViewportMetrics(
                    distanceFromBottom: Double(max(0, maxY - geo.visibleRect.maxY)),
                    containerHeight: Double(geo.containerSize.height),
                    contentHeight: Double(geo.contentSize.height)
                )
            } action: { oldValue, newValue in
                lastDistanceFromBottom = newValue.distanceFromBottom
                let isUserScrollPhase =
                    scrollPhase == .tracking || scrollPhase == .interacting || scrollPhase == .decelerating
                if isUserScrollPhase {
                    isPinnedToBottom = newValue.distanceFromBottom <= ScrollBottomAnchorPolicy.bottomPinTolerance
                    return
                }
                if ScrollBottomAnchorPolicy.shouldReanchorToBottom(
                    previous: oldValue,
                    current: newValue,
                    isIdlePhase: scrollPhase == .idle,
                    isPinnedToBottom: isPinnedToBottom,
                    isLoadingEarlier: isLoadingEarlier,
                    suppressAutoPin: suppressAutoPin
                ) {
                    bottomPinTask?.cancel()
                    bottomPinTask = Task { @MainActor in
                        await Task.yield()
                        guard !Task.isCancelled,
                            !suppressAutoPin,
                            scrollPhase == .idle,
                            isPinnedToBottom,
                            !isLoadingEarlier
                        else { return }
                        proxy.scrollTo(anchorId, anchor: .bottom)
                    }
                }
            }
            .onChange(of: resetKey) { _, _ in
                bottomPinTask?.cancel()
                scrollPhase = .idle
                lastDistanceFromBottom = 0
            }
            .onDisappear {
                bottomPinTask?.cancel()
            }
    }
}

extension View {
    func preserveBottomAnchor(
        anchorId: String,
        proxy: ScrollViewProxy,
        resetKey: String,
        isLoadingEarlier: Bool,
        suppressAutoPin: Bool = false,
        isPinnedToBottom: Binding<Bool>,
        onUserScroll: (() -> Void)? = nil
    ) -> some View {
        modifier(
            PreserveBottomAnchorModifier(
                anchorId: anchorId,
                proxy: proxy,
                resetKey: resetKey,
                isLoadingEarlier: isLoadingEarlier,
                suppressAutoPin: suppressAutoPin,
                isPinnedToBottom: isPinnedToBottom,
                onUserScroll: onUserScroll
            )
        )
    }
}
#endif
