#if os(iOS)
import SwiftUI
import VelaProtocol

public enum AgentStageMode: String, CaseIterable, Sendable, Identifiable {
    case chat
    case terminal

    public var id: String { rawValue }
}

/// Pushed detail shell for any live or finished Herdr agent, process, or shell.
/// Hosts the `[Chat | >_]` segmented header, multi-pane `[1 | 2]` switcher, overflow
/// actions, `setActiveTerminal` / `markSeen` lifecycle, and native `SwiftTerm` stage.
public struct AgentDetailShellView: View {
    @Bindable private var session: BridgeSessionModel
    private let initialAddress: String
    private let onNewAgentHere: (NewAgentSpacePrefill) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase

    @State private var activeAddress: String
    @State private var stageMode: AgentStageMode = .chat
    @State private var hasInitializedMode: Bool = false
    @State private var actions = TerminalActionState()

    public init(
        session: BridgeSessionModel,
        address: String,
        onNewAgentHere: @escaping (NewAgentSpacePrefill) -> Void
    ) {
        self.session = session
        self.initialAddress = address
        self.onNewAgentHere = onNewAgentHere
        _activeAddress = State(initialValue: address)
    }

    private var terminal: HerdrTerminal? {
        session.terminal(for: activeAddress)
    }

    private var kind: HerdrTerminalKind {
        terminal.map(HerdrTerminalClassifier.classify) ?? .agent
    }

    private var isTerminalOnly: Bool {
        guard let terminal else { return false }
        return terminal.isLive && kind != .agent
    }

    private var effectiveMode: AgentStageMode {
        guard let terminal else { return .chat }
        if !terminal.isLive { return .chat }
        if isTerminalOnly { return .terminal }
        return stageMode
    }

    private var tabPanes: [HerdrTabPaneInfo] {
        guard let terminal else { return [] }
        return HerdrSidebarBuilder.tabPanes(for: terminal, in: session.snapshot)
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        Group {
            if let terminal {
                VStack(spacing: 0) {
                    if tabPanes.count > 1 {
                        multiPaneStrip(panes: tabPanes, colors: colors)
                    }

                    if effectiveMode == .terminal {
                        TerminalStageView(
                            session: session,
                            terminal: terminal,
                            showSpaceStrip: kind == .agent
                        )
                    } else {
                        chatPlaceholderStage(terminal: terminal, colors: colors)
                    }
                }
            } else {
                ContentUnavailableView(
                    "Session Unavailable",
                    systemImage: "terminal",
                    description: Text("Terminal \"\(activeAddress)\" is no longer present in the Host Bridge snapshot.")
                )
            }
        }
        .background(colors.canvas.ignoresSafeArea())
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .principal) {
                headerTitle(colors: colors)
            }
            ToolbarItemGroup(placement: .topBarTrailing) {
                if let terminal, terminal.isLive, !isTerminalOnly {
                    modeToggle(colors: colors)
                }
                if let terminal {
                    Menu {
                        TerminalContextMenuItems(
                            terminal: terminal,
                            session: session,
                            actions: actions,
                            onNewAgentHere: onNewAgentHere
                        )
                    } label: {
                        Image(systemName: "ellipsis")
                            .fontWeight(.semibold)
                    }
                    .accessibilityLabel("Session actions")
                    .accessibilityIdentifier("agentActionsMenu")
                }
            }
        }
        .onAppear {
            if !hasInitializedMode {
                hasInitializedMode = true
                stageMode = isTerminalOnly ? .terminal : .chat
            }
        }
        .task(id: "\(activeAddress)::\(scenePhase == .active ? 1 : 0)::\(session.connectionStatus.isConnected ? 1 : 0)") {
            guard scenePhase == .active else {
                await session.setActiveTerminal(nil)
                return
            }
            guard session.connectionStatus.isConnected else { return }
            await session.setActiveTerminal(activeAddress)
            if let terminal,
                terminal.isLive,
                HerdrTerminalClassifier.terminalTone(terminal) == .unread
            {
                try? await session.markSeen(activeAddress)
            }
        }
        .onDisappear {
            Task { await session.setActiveTerminal(nil) }
        }
        .terminalActionDialogs(
            state: actions,
            session: session,
            onKilled: { killedAddress in
                if killedAddress == activeAddress {
                    dismiss()
                }
            }
        )
    }

    private func headerTitle(colors: VelaMonoColors) -> some View {
        let title = terminal.map { HerdrTerminalClassifier.displayTitle($0, snapshot: session.snapshot) } ?? activeAddress
        let engine = terminal.map(HerdrTerminalClassifier.engineTag)
        let cwd = terminal.map { HerdrPathHelpers.shortenedCwd($0.foreground?.cwd ?? $0.cwd) } ?? ""

        return HStack(spacing: 7) {
            EngineIcon(engine: engine, size: 16)
            VStack(alignment: .leading, spacing: 0) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                if !cwd.isEmpty {
                    Text(cwd)
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkSecondary)
                        .lineLimit(1)
                }
            }
        }
    }

    private func modeToggle(colors: VelaMonoColors) -> some View {
        HStack(spacing: 2) {
            Button {
                stageMode = .chat
            } label: {
                Text("Chat")
                    .font(.caption.weight(.semibold))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .foregroundStyle(effectiveMode == .chat ? colors.onProminent : colors.inkSecondary)
                    .background(
                        effectiveMode == .chat ? colors.prominentFill : Color.clear,
                        in: Capsule()
                    )
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("stageModeChat")

            Button {
                stageMode = .terminal
            } label: {
                Image(systemName: "terminal")
                    .font(.caption.weight(.bold))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .foregroundStyle(effectiveMode == .terminal ? colors.onProminent : colors.inkSecondary)
                    .background(
                        effectiveMode == .terminal ? colors.prominentFill : Color.clear,
                        in: Capsule()
                    )
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Terminal")
            .accessibilityIdentifier("stageModeTerminal")
        }
        .padding(2)
        .fixedSize(horizontal: true, vertical: false)
    }

    private func multiPaneStrip(panes: [HerdrTabPaneInfo], colors: VelaMonoColors) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Text("PANES")
                    .font(.caption2.weight(.bold))
                    .tracking(0.6)
                    .foregroundStyle(colors.inkTertiary)
                ForEach(panes) { pane in
                    let isSelected = pane.address == activeAddress
                    Button {
                        activeAddress = pane.address
                        if let next = session.terminal(for: pane.address),
                            next.isLive,
                            HerdrTerminalClassifier.classify(next) != .agent
                        {
                            stageMode = .terminal
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Text("\(pane.index)")
                                .font(.caption2.monospaced().weight(.bold))
                            Text(pane.title)
                                .font(.caption.weight(.medium))
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .foregroundStyle(isSelected ? colors.onProminent : colors.ink)
                        .background(
                            isSelected ? colors.prominentFill : colors.surfaceSubtle,
                            in: Capsule()
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("paneSwitch_\(pane.index)")
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
        }
        .background(colors.canvas)
        .overlay(alignment: .bottom) {
            Rectangle().fill(colors.hairline).frame(height: 0.5)
        }
    }

    private func chatPlaceholderStage(terminal: HerdrTerminal, colors: VelaMonoColors) -> some View {
        let engine = HerdrTerminalClassifier.engineTag(terminal)
        let mark = terminal.isLive ? HerdrTerminalClassifier.sidebarStatusMark(terminal) : nil
        let ctx = HerdrSidebarBuilder.resolveSpaceContext(for: terminal, in: session.snapshot)

        return ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if !terminal.isLive {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 8) {
                            Image(systemName: "clock.arrow.circlepath")
                                .foregroundStyle(colors.inkSecondary)
                            Text("Finished Session (Read-Only)")
                                .font(.subheadline.weight(.semibold))
                        }
                        Text("Structured transcript replay arrives in Slice 5. You can launch a new agent in this workspace or remove this finished entry.")
                            .font(.footnote)
                            .foregroundStyle(colors.inkSecondary)
                        HStack(spacing: 10) {
                            Button {
                                onNewAgentHere(
                                    NewAgentSpacePrefill(machine: ctx.machine, cwd: ctx.cwd, spaceId: ctx.realSpaceId)
                                )
                            } label: {
                                Label("New Agent Here", systemImage: "plus")
                                    .font(.footnote.weight(.semibold))
                                    .foregroundStyle(colors.onProminent)
                            }
                            .buttonStyle(.glassProminent)
                            .tint(colors.prominentFill)

                            Button(role: .destructive) {
                                Task {
                                    do {
                                        try await session.removeTerminal(terminal.address)
                                        dismiss()
                                    } catch {
                                        actions.actionError = error.localizedDescription
                                    }
                                }
                            } label: {
                                Label("Remove", systemImage: "trash")
                                    .font(.footnote.weight(.semibold))
                            }
                            .buttonStyle(.glass)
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

                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 10) {
                        EngineIcon(engine: engine, size: 22)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(EngineIconKind.resolve(engine).displayName)
                                .font(.headline)
                            Text("\(terminal.machine ?? "This computer") · \(ctx.spaceName)")
                                .font(.caption)
                                .foregroundStyle(colors.inkSecondary)
                        }
                        Spacer()
                        if let mark {
                            VelaStatusMark(state: mark, size: 16)
                        }
                    }

                    if let msg = terminal.status?.msg, !msg.isEmpty {
                        Text(msg)
                            .font(.subheadline)
                            .foregroundStyle(terminal.needsAttention ? colors.blocked : colors.ink)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                terminal.needsAttention ? colors.blockedSoft : colors.surfaceSubtle,
                                in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                            )
                    }

                    if terminal.isLive {
                        Button {
                            stageMode = .terminal
                        } label: {
                            Label("Open Live Terminal (>_)", systemImage: "terminal")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(colors.onProminent)
                                .frame(maxWidth: .infinity, minHeight: 42)
                        }
                        .buttonStyle(.glassProminent)
                        .tint(colors.prominentFill)
                        .accessibilityIdentifier("openLiveTerminalCTA")
                    }
                }
                .padding(16)
                .background(colors.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 22, style: .continuous)
                        .stroke(colors.hairline, lineWidth: 0.75)
                )
            }
            .padding(16)
        }
        .scrollEdgeEffectStyle(.soft, for: .all)
    }
}
#endif
