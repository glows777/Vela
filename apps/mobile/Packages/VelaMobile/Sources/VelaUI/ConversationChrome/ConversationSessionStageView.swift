#if os(iOS)
import SwiftUI
import VelaProtocol

/// Shared transient sheet & find-bar state for `ConversationSessionStageView` hosts
/// (`AgentDetailShellView` and `ProjectMainView`).
struct ConversationStageSheetState: Equatable {
    var showFindBar: Bool = false
    var showBindSheet: Bool = false
    var showRewindSheet: Bool = false
    var showScheduleSheet: Bool = false
    var pendingDraftInsertion: String? = nil
}

/// Shared `[ ChatStageView | TerminalStageView ]` host consumed by both `AgentDetailShellView`
/// and `ProjectMainView` (`Session` mode), eliminating duplicated Chat/Terminal stage wiring.
struct ConversationSessionStageView: View {
    @Bindable var session: BridgeSessionModel
    let terminal: HerdrTerminal
    let isTerminalStage: Bool
    var showTerminalSpaceStrip: Bool = false
    var showDisconnectedBannerInTerminal: Bool = false
    @Binding var sheets: ConversationStageSheetState
    var initialSearchQuery: String? = nil
    let onSwitchToTerminal: () -> Void
    let onJumpToTerminal: (String) -> Void
    let onNewAgentHere: (NewAgentSpacePrefill) -> Void
    let onRemovedFinished: () -> Void
    var onOpenWorkspaceInspector: (() -> Void)? = nil
    var projectInlineHandlers: ProjectInlineActionHandlers? = nil

    var body: some View {
        if isTerminalStage && terminal.isLive {
            if showDisconnectedBannerInTerminal,
               let disconnected = session.disconnectedInfo(for: terminal.address)
            {
                ChatDisconnectedBanner(
                    terminal: terminal,
                    disconnected: disconnected,
                    session: session,
                    compact: true,
                    onOpenTerminal: nil,
                    onReconnected: { resumed in
                        if resumed.address != terminal.address {
                            onJumpToTerminal(resumed.address)
                        }
                    }
                )
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
            }
            TerminalStageView(
                session: session,
                terminal: terminal,
                showSpaceStrip: showTerminalSpaceStrip
            )
        } else {
            ChatStageView(
                session: session,
                terminal: terminal,
                showFindBar: $sheets.showFindBar,
                showBindSheet: $sheets.showBindSheet,
                showRewindSheet: $sheets.showRewindSheet,
                showScheduleSheet: $sheets.showScheduleSheet,
                pendingDraftInsertion: $sheets.pendingDraftInsertion,
                initialSearchQuery: initialSearchQuery,
                onSwitchToTerminal: onSwitchToTerminal,
                onJumpToTerminal: onJumpToTerminal,
                onNewAgentHere: onNewAgentHere,
                onRemovedFinished: onRemovedFinished,
                onOpenWorkspaceInspector: onOpenWorkspaceInspector,
                projectInlineHandlers: projectInlineHandlers
            )
        }
    }
}
#endif
