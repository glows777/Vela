#if os(iOS)
import SwiftUI
import VelaProtocol

/// Shared action state and modifier for Rename, Interrupt, Pin/Unpin, Mark unread/read,
/// Kill (with dependent-child confirmation), and Remove across Inbox, Agents, Search, and Detail.
@MainActor
@Observable
public final class TerminalActionState {
    public var renamingTerminal: HerdrTerminal?
    public var renameDraft: String = ""
    public var confirmingKill: HerdrTerminal?
    public var actionError: String?

    public init() {}

    public func beginRename(_ terminal: HerdrTerminal, snapshot: HerdrSnapshot?) {
        renameDraft = HerdrSidebarQueries.displayTitle(for: terminal, in: snapshot)
        renamingTerminal = terminal
    }

    public func requestKill(_ terminal: HerdrTerminal) {
        confirmingKill = terminal
    }
}

public extension View {
    /// Attaches shared Rename alert, destructive Kill confirmation (showing dependent child count),
    /// and actionable error alert for Herdr terminal operations.
    func terminalActionDialogs(
        state: TerminalActionState,
        session: BridgeSessionModel,
        onKilled: ((String) -> Void)? = nil
    ) -> some View {
        self
            .alert(
                "Rename Session",
                isPresented: Binding(
                    get: { state.renamingTerminal != nil },
                    set: { if !$0 { state.renamingTerminal = nil } }
                )
            ) {
                TextField("Session title", text: Binding(
                    get: { state.renameDraft },
                    set: { state.renameDraft = $0 }
                ))
                Button("Cancel", role: .cancel) { state.renamingTerminal = nil }
                Button("Save") {
                    guard let target = state.renamingTerminal else { return }
                    let nextTitle = state.renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                    state.renamingTerminal = nil
                    guard !nextTitle.isEmpty else { return }
                    Task {
                        do {
                            _ = try await session.renameTerminal(target.address, title: nextTitle)
                        } catch {
                            state.actionError = error.localizedDescription
                        }
                    }
                }
            } message: {
                if let target = state.renamingTerminal {
                    Text("Set a custom display title for \(target.address).")
                }
            }
            .confirmationDialog(
                "Kill Terminal?",
                isPresented: Binding(
                    get: { state.confirmingKill != nil },
                    set: { if !$0 { state.confirmingKill = nil } }
                ),
                titleVisibility: .visible
            ) {
                if let target = state.confirmingKill {
                    Button("Kill Terminal", role: .destructive) {
                        state.confirmingKill = nil
                        Task {
                            do {
                                _ = try await session.killTerminal(target.address)
                                onKilled?(target.address)
                            } catch {
                                state.actionError = error.localizedDescription
                            }
                        }
                    }
                }
                Button("Cancel", role: .cancel) { state.confirmingKill = nil }
            } message: {
                if let target = state.confirmingKill {
                    let title = HerdrSidebarQueries.displayTitle(for: target, in: session.snapshot)
                    let deps = session.snapshot.map {
                        HerdrSidebarQueries.dependentChildCount(in: $0, address: target.address)
                    } ?? 0
                    if deps > 0 {
                        Text("Terminate \"\(title)\" (\(target.address))? \(deps) dependent child \(deps == 1 ? "session" : "sessions") may also be affected.")
                    } else {
                        Text("Terminate \"\(title)\" (\(target.address))? Any running process inside it will stop.")
                    }
                }
            }
            .alert(
                "Action Failed",
                isPresented: Binding(
                    get: { state.actionError != nil },
                    set: { if !$0 { state.actionError = nil } }
                )
            ) {
                Button("OK") { state.actionError = nil }
            } message: {
                Text(state.actionError ?? "")
            }
    }
}

/// Reusable context menu items for any live or finished Herdr terminal row.
public struct TerminalContextMenuItems: View {
    let terminal: HerdrTerminal
    let session: BridgeSessionModel
    let actions: TerminalActionState
    let onNewAgentHere: ((NewAgentSpacePrefill) -> Void)?

    public init(
        terminal: HerdrTerminal,
        session: BridgeSessionModel,
        actions: TerminalActionState,
        onNewAgentHere: ((NewAgentSpacePrefill) -> Void)? = nil
    ) {
        self.terminal = terminal
        self.session = session
        self.actions = actions
        self.onNewAgentHere = onNewAgentHere
    }

    public var body: some View {
        if terminal.isLive {
            let pinned = HerdrSidebarQueries.isPinned(for: terminal, in: session.snapshot)
            let unread = HerdrSidebarQueries.tone(for: terminal, in: session.snapshot) == .unread

            Button {
                Task {
                    do {
                        _ = try await session.setPinned(terminal.address, pinned: !pinned)
                    } catch {
                        actions.actionError = error.localizedDescription
                    }
                }
            } label: {
                Label(pinned ? "Unpin" : "Pin", systemImage: pinned ? "pin.slash" : "pin")
            }

            Button {
                Task {
                    do {
                        if unread {
                            try await session.markSeen(terminal.address)
                        } else {
                            try await session.markUnread(terminal.address)
                        }
                    } catch {
                        actions.actionError = error.localizedDescription
                    }
                }
            } label: {
                Label(
                    unread ? "Mark Read" : "Mark Unread",
                    systemImage: unread ? "checkmark.circle" : "circle.badge"
                )
            }

            Button {
                actions.beginRename(terminal, snapshot: session.snapshot)
            } label: {
                Label("Rename…", systemImage: "pencil")
            }

            Button {
                Task {
                    do {
                        _ = try await session.interruptTerminal(terminal.address)
                    } catch {
                        actions.actionError = error.localizedDescription
                    }
                }
            } label: {
                Label("Interrupt (^C)", systemImage: "stop.circle")
            }

            if let onNewAgentHere {
                Button {
                    let ctx = HerdrSidebarQueries.resolveSpaceContext(for: terminal, in: session.snapshot)
                    onNewAgentHere(NewAgentSpacePrefill(machine: ctx.machine, cwd: ctx.cwd, spaceId: ctx.realSpaceId))
                } label: {
                    Label("New Agent Here", systemImage: "plus.circle")
                }
            }

            Divider()

            Button(role: .destructive) {
                actions.requestKill(terminal)
            } label: {
                Label("Kill Terminal", systemImage: "xmark.circle")
            }
        } else {
            if let onNewAgentHere {
                Button {
                    let ctx = HerdrSidebarQueries.resolveSpaceContext(for: terminal, in: session.snapshot)
                    onNewAgentHere(NewAgentSpacePrefill(machine: ctx.machine, cwd: ctx.cwd, spaceId: ctx.realSpaceId))
                } label: {
                    Label("New Agent Here", systemImage: "plus.circle")
                }
            }

            Button(role: .destructive) {
                Task {
                    do {
                        try await session.removeTerminal(terminal.address)
                    } catch {
                        actions.actionError = error.localizedDescription
                    }
                }
            } label: {
                Label("Remove", systemImage: "trash")
            }
        }
    }
}
#endif
