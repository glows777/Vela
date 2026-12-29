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
    public var movingToProjectTerminal: HerdrTerminal?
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
        onKilled: ((String) -> Void)? = nil,
        onAdoptedToProject: ((ProjectAdoptTerminalResult) -> Void)? = nil
    ) -> some View {
        self
            .alert(
                VelaL10n.r("Rename Session"),
                isPresented: Binding(
                    get: { state.renamingTerminal != nil },
                    set: { if !$0 { state.renamingTerminal = nil } }
                )
            ) {
                TextField(VelaL10n.r("Session title"), text: Binding(
                    get: { state.renameDraft },
                    set: { state.renameDraft = $0 }
                ))
                Button(VelaL10n.r("Cancel"), role: .cancel) { state.renamingTerminal = nil }
                Button(VelaL10n.r("Save")) {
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
                    Text(VelaL10n.r("Set a custom display title for \(target.address)."))
                }
            }
            .confirmationDialog(
                VelaL10n.r("Kill Terminal?"),
                isPresented: Binding(
                    get: { state.confirmingKill != nil },
                    set: { if !$0 { state.confirmingKill = nil } }
                ),
                titleVisibility: .visible
            ) {
                if let target = state.confirmingKill {
                    Button(VelaL10n.r("Kill Terminal"), role: .destructive) {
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
                Button(VelaL10n.r("Cancel"), role: .cancel) { state.confirmingKill = nil }
            } message: {
                if let target = state.confirmingKill {
                    let title = HerdrSidebarQueries.displayTitle(for: target, in: session.snapshot)
                    let deps = session.snapshot.map {
                        HerdrSidebarQueries.dependentChildCount(in: $0, address: target.address)
                    } ?? 0
                    if deps > 0 {
                        let depPhrase = VelaL10n.tr("\(deps) dependent child sessions")
                        Text(VelaL10n.r("Terminate \"\(title)\" (\(target.address))? \(depPhrase) may also be affected."))
                    } else {
                        Text(VelaL10n.r("Terminate \"\(title)\" (\(target.address))? Any running process inside it will stop."))
                    }
                }
            }
            .alert(
                VelaL10n.r("Action Failed"),
                isPresented: Binding(
                    get: { state.actionError != nil },
                    set: { if !$0 { state.actionError = nil } }
                )
            ) {
                Button(VelaL10n.r("OK")) { state.actionError = nil }
            } message: {
                Text(verbatim: state.actionError ?? "")
            }
            .sheet(
                item: Binding(
                    get: { state.movingToProjectTerminal },
                    set: { state.movingToProjectTerminal = $0 }
                )
            ) { target in
                MoveToProjectSheet(
                    session: session,
                    terminal: target,
                    onAdopted: onAdoptedToProject
                )
            }
    }
}

/// Reusable context menu items for any live or finished Herdr terminal row.
public struct TerminalContextMenuItems: View {
    let terminal: HerdrTerminal
    let session: BridgeSessionModel
    let actions: TerminalActionState
    let onNewAgentHere: ((NewAgentSpacePrefill) -> Void)?
    let onRestarted: ((HerdrTerminal) -> Void)?

    @Environment(\.locale) private var locale

    public init(
        terminal: HerdrTerminal,
        session: BridgeSessionModel,
        actions: TerminalActionState,
        onNewAgentHere: ((NewAgentSpacePrefill) -> Void)? = nil,
        onRestarted: ((HerdrTerminal) -> Void)? = nil
    ) {
        self.terminal = terminal
        self.session = session
        self.actions = actions
        self.onNewAgentHere = onNewAgentHere
        self.onRestarted = onRestarted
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
                Label(pinned ? VelaL10n.r("Unpin") : VelaL10n.r("Pin"), systemImage: pinned ? "pin.slash" : "pin")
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
                    unread ? VelaL10n.r("Mark Read") : VelaL10n.r("Mark Unread"),
                    systemImage: unread ? "checkmark.circle" : "circle.badge"
                )
            }

            Button {
                actions.beginRename(terminal, snapshot: session.snapshot)
            } label: {
                Label(VelaL10n.r("Rename…"), systemImage: "pencil")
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
                Label(VelaL10n.r("Interrupt (^C)"), systemImage: "stop.circle")
            }

            if HerdrSidebarQueries.kind(for: terminal, in: session.snapshot) == .agent {
                Button {
                    Task {
                        do {
                            let res = try await session.restartTerminal(terminal.address)
                            switch res {
                            case .true(let restarted, _):
                                onRestarted?(restarted)
                            case .false(_, let message):
                                actions.actionError = message
                            }
                        } catch {
                            actions.actionError = error.localizedDescription
                        }
                    }
                } label: {
                    Label(VelaL10n.r("Restart Agent", locale: locale), systemImage: "arrow.clockwise")
                }
                .accessibilityIdentifier("restartAgentMenuItem")
            }

            if !terminal.isProjectTerminal {
                Button {
                    actions.movingToProjectTerminal = terminal
                } label: {
                    Label(VelaL10n.r("Move to Project…", locale: locale), systemImage: "folder.badge.plus")
                }
            }

            if let onNewAgentHere {
                Button {
                    let ctx = HerdrSidebarQueries.resolveSpaceContext(for: terminal, in: session.snapshot)
                    onNewAgentHere(NewAgentSpacePrefill(machine: ctx.machine, cwd: ctx.cwd, spaceId: ctx.realSpaceId))
                } label: {
                    Label(VelaL10n.r("New Agent Here"), systemImage: "plus.circle")
                }
            }

            if session.isTerminalSleeping(terminal.address) {
                Button {
                    Task {
                        do {
                            _ = try await session.wakeTerminal(terminal.address)
                        } catch {
                            actions.actionError = error.localizedDescription
                        }
                    }
                } label: {
                    Label(VelaL10n.r("Wake Session"), systemImage: "sun.max")
                }
            } else {
                Button {
                    Task {
                        do {
                            let res = try await session.sleepTerminal(terminal.address)
                            if case .false(let reason) = res {
                                actions.actionError = reason
                            }
                        } catch {
                            actions.actionError = error.localizedDescription
                        }
                    }
                } label: {
                    Label(VelaL10n.r("Sleep Session"), systemImage: "moon.zzz")
                }
            }

            Button {
                Task {
                    do {
                        _ = try await session.archiveTerminal(terminal.address)
                    } catch {
                        actions.actionError = error.localizedDescription
                    }
                }
            } label: {
                Label(VelaL10n.r("Archive Chat"), systemImage: "archivebox")
            }

            Divider()

            Button(role: .destructive) {
                actions.requestKill(terminal)
            } label: {
                Label(VelaL10n.r("Kill Terminal"), systemImage: "xmark.circle")
            }
        } else {
            if !terminal.isProjectTerminal {
                Button {
                    actions.movingToProjectTerminal = terminal
                } label: {
                    Label(VelaL10n.r("Move to Project…", locale: locale), systemImage: "folder.badge.plus")
                }
            }

            if let onNewAgentHere {
                Button {
                    let ctx = HerdrSidebarQueries.resolveSpaceContext(for: terminal, in: session.snapshot)
                    onNewAgentHere(NewAgentSpacePrefill(machine: ctx.machine, cwd: ctx.cwd, spaceId: ctx.realSpaceId))
                } label: {
                    Label(VelaL10n.r("New Agent Here"), systemImage: "plus.circle")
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
                Label(VelaL10n.r("Remove"), systemImage: "trash")
            }
        }
    }
}
#endif
