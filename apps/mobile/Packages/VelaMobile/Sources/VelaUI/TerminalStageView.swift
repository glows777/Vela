#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Full interactive native `SwiftTerm` stage with Space Terminals top chip strip,
/// binary PTY streaming + CREDIT `ack`, `[Fit | 80c]` Desktop width protection,
/// Liquid Glass mobile accessory key bar, and immediate `detach` on leave or background.
public struct TerminalStageView: View {
    @Bindable private var session: BridgeSessionModel
    private let rootTerminal: HerdrTerminal
    private let showSpaceStrip: Bool

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase

    @State private var selectedAddress: String
    @State private var widthMode: TerminalWidthMode = .fixed80
    @State private var controlLatched: Bool = false
    @State private var isFocused: Bool = false
    @State private var attachState: AttachState = .connecting
    @State private var activeStreamId: String?
    @State private var remoteCols: Int = 80
    @State private var remoteRows: Int = 24
    @State private var lastSentCols: Int?
    @State private var lastSentRows: Int?
    @State private var attachGeneration: Int = 0
    @State private var pendingSpawn: (address: String, title: String)?
    @State private var isSpawningShell: Bool = false
    @State private var shellError: String?
    @State private var confirmKillShell: (address: String, title: String)?
    @State private var controller = SwiftTermController()

    private enum AttachState: Equatable {
        case connecting
        case attached
        case closed(String)
        case error(String)
    }

    public init(
        session: BridgeSessionModel,
        terminal: HerdrTerminal,
        showSpaceStrip: Bool = true
    ) {
        self.session = session
        self.rootTerminal = terminal
        self.showSpaceStrip = showSpaceStrip
        _selectedAddress = State(initialValue: terminal.address)
    }

    private var spaceContext: HerdrSpaceContext {
        HerdrSidebarQueries.resolveSpaceContext(for: rootTerminal, in: session.snapshot)
    }

    private var spaceTerminalTabs: [(address: String, title: String)] {
        let folderBase = HerdrPathHelpers.pathBasename(spaceContext.cwd ?? "")
        var tabs: [(address: String, title: String)] = spaceContext.spaceTerminals.map { item in
            let bareFolderFallback =
                item.kind == .shell
                && item.terminal.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                && (item.terminal.name?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
                && !folderBase.isEmpty
                && item.title == folderBase
            return (
                address: item.terminal.address,
                title: bareFolderFallback ? (item.engineTag.isEmpty ? "shell" : item.engineTag) : item.title
            )
        }
        if let pendingSpawn,
            pendingSpawn.address != rootTerminal.address,
            !tabs.contains(where: { $0.address == pendingSpawn.address })
        {
            tabs.append(pendingSpawn)
        }
        return tabs
    }

    private var effectiveAddress: String {
        if selectedAddress == rootTerminal.address {
            return rootTerminal.address
        }
        if let pendingSpawn, selectedAddress == pendingSpawn.address {
            return selectedAddress
        }
        if spaceTerminalTabs.contains(where: { $0.address == selectedAddress }) {
            return selectedAddress
        }
        return rootTerminal.address
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        VStack(spacing: 0) {
            if showSpaceStrip {
                spaceTerminalsStrip(colors: colors)
            }

            if let shellError {
                HStack(spacing: 8) {
                    Text(shellError)
                        .font(.caption)
                        .foregroundStyle(colors.blocked)
                        .lineLimit(2)
                    Spacer()
                    Button(VelaL10n.r("Dismiss")) { self.shellError = nil }
                        .font(.caption.weight(.semibold))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(colors.blockedSoft)
            }

            ZStack(alignment: .top) {
                SwiftTermTerminalView(
                    controller: controller,
                    widthMode: widthMode,
                    textSize: session.chatTextSize,
                    colorScheme: colorScheme,
                    onInput: { data in
                        handleTerminalInput(data)
                    },
                    onGridSizeChanged: { cols, rows in
                        handleGridSizeChanged(cols: cols, rows: rows)
                    },
                    onFocusChanged: { focused in
                        handleFocusChanged(focused)
                    },
                    onControlReset: {
                        controlLatched = false
                    }
                )
                .accessibilityIdentifier("swiftTermSurface")

                if case .attached = attachState {
                    EmptyView()
                } else {
                    attachStatusBanner(colors: colors)
                        .padding(.top, 10)
                        .padding(.horizontal, 12)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            mobileAccessoryBar(colors: colors)
        }
        .background(colorScheme == .dark ? Color(red: 0.031, green: 0.031, blue: 0.039) : Color(red: 0.055, green: 0.055, blue: 0.063))
        .task(id: "\(effectiveAddress)::\(attachGeneration)::\(scenePhase == .active ? 1 : 0)::\(session.connectionStatus.isConnected ? 1 : 0)") {
            guard scenePhase == .active else {
                await detachCurrentStream()
                return
            }
            guard session.connectionStatus.isConnected else {
                await detachCurrentStream()
                attachState = .connecting
                return
            }
            await runAttachSession(for: effectiveAddress)
        }
        .onChange(of: rootTerminal.address) { _, next in
            selectedAddress = next
            pendingSpawn = nil
            shellError = nil
        }
        .onChange(of: widthMode) { _, newMode in
            if newMode == .fit, isFocused {
                let grid = controller.currentGridSize()
                sendResizeIfPermitted(cols: grid.cols, rows: grid.rows)
            } else if newMode == .fixed80 {
                controller.applyRemoteSize(cols: remoteCols, rows: remoteRows)
            }
        }
        .onDisappear {
            controller.resignFocus()
            let streamToClose = activeStreamId
            activeStreamId = nil
            if let streamToClose {
                Task { await session.detachTerminal(streamId: streamToClose) }
            }
        }
        .confirmationDialog(
            VelaL10n.r("Close workspace terminal?"),
            isPresented: Binding(
                get: { confirmKillShell != nil },
                set: { if !$0 { confirmKillShell = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let target = confirmKillShell {
                Button(VelaL10n.r("Close \(target.title)"), role: .destructive) {
                    confirmKillShell = nil
                    Task { await killWorkspaceShell(address: target.address) }
                }
            }
            Button(VelaL10n.r("Cancel"), role: .cancel) { confirmKillShell = nil }
        } message: {
            if let target = confirmKillShell {
                Text(VelaL10n.r("Any running process inside \"\(target.title)\" (\(target.address)) will stop."))
            }
        }
    }

    // MARK: - Space Terminals Top Chip Strip

    private func spaceTerminalsStrip(colors: VelaMonoColors) -> some View {
        let active = effectiveAddress
        let agentEngine = HerdrSidebarQueries.engineTag(for: rootTerminal, in: session.snapshot)
        let agentLabel = EngineIconKind.resolve(agentEngine).displayName

        return HStack(spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    Button {
                        selectedAddress = rootTerminal.address
                    } label: {
                        HStack(spacing: 5) {
                            EngineIcon(engine: agentEngine, size: 13)
                            Text(verbatim: "\(agentLabel) PTY")
                                .font(.caption.weight(.semibold))
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .foregroundStyle(active == rootTerminal.address ? colors.onProminent : colors.ink)
                        .background(
                            active == rootTerminal.address ? colors.prominentFill : colors.surfaceSubtle,
                            in: Capsule()
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("terminalTabAgent")

                    ForEach(spaceTerminalTabs, id: \.address) { tab in
                        let isSelected = active == tab.address
                        HStack(spacing: 2) {
                            Button {
                                selectedAddress = tab.address
                            } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: "terminal")
                                        .font(.caption2.weight(.semibold))
                                    Text(tab.title)
                                        .font(.caption.weight(.semibold))
                                        .lineLimit(1)
                                }
                                .padding(.leading, 10)
                                .padding(.trailing, 4)
                                .padding(.vertical, 6)
                            }
                            .buttonStyle(.plain)

                            Button {
                                confirmKillShell = tab
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 9, weight: .bold))
                                    .frame(width: 20, height: 20)
                                    .contentShape(Circle())
                            }
                            .buttonStyle(.plain)
                            .padding(.trailing, 4)
                            .accessibilityLabel(VelaL10n.r("Close \(tab.title)"))
                        }
                        .foregroundStyle(isSelected ? colors.onProminent : colors.ink)
                        .background(
                            isSelected ? colors.prominentFill : colors.surfaceSubtle,
                            in: Capsule()
                        )
                    }
                }
                .padding(.vertical, 6)
            }

            Button {
                Task { await spawnWorkspaceShell() }
            } label: {
                Group {
                    if isSpawningShell {
                        ProgressView()
                            .controlSize(.mini)
                    } else {
                        Image(systemName: "plus")
                            .font(.caption.weight(.bold))
                    }
                }
                .frame(width: 28, height: 28)
            }
            .buttonStyle(.glass)
            .disabled(isSpawningShell || spaceContext.connection != .connected)
            .accessibilityLabel(VelaL10n.r("New terminal in \(spaceContext.spaceName)"))
            .accessibilityIdentifier("spawnSpaceShell")
        }
        .padding(.horizontal, 12)
        .background(colors.canvas)
        .overlay(alignment: .bottom) {
            Rectangle().fill(colors.hairline).frame(height: 0.5)
        }
    }

    // MARK: - Liquid Glass Mobile Accessory Key Bar

    private func mobileAccessoryBar(colors: VelaMonoColors) -> some View {
        GlassEffectContainer(spacing: 4) {
            HStack(spacing: 5) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 4) {
                        accessoryKey("Esc") { sendRawBytes([0x1B]) }
                        accessoryKey("Tab") { sendRawBytes([0x09]) }
                        Button {
                            controlLatched.toggle()
                            controller.setControlModifier(controlLatched)
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        } label: {
                            Text(verbatim: "Ctrl")
                                .font(.caption2.monospaced().weight(.semibold))
                                .padding(.horizontal, 7)
                                .frame(height: 30)
                                .foregroundStyle(controlLatched ? colors.onProminent : Color.white)
                                .background(
                                    controlLatched ? colors.live : Color.white.opacity(0.14),
                                    in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                                )
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("termKeyCtrl")

                        accessoryKey("↑") { sendRawBytes([0x1B, 0x5B, 0x41]) }
                        accessoryKey("↓") { sendRawBytes([0x1B, 0x5B, 0x42]) }
                        accessoryKey("←") { sendRawBytes([0x1B, 0x5B, 0x44]) }
                        accessoryKey("→") { sendRawBytes([0x1B, 0x5B, 0x43]) }
                        accessoryKey("^C", tint: colors.blocked) { sendRawBytes([0x03]) }
                        accessoryKey("↵") { sendRawBytes([0x0D]) }
                    }
                }

                // [ Fit | 80c ] Desktop width protection toggle
                HStack(spacing: 2) {
                    ForEach(TerminalWidthMode.allCases) { mode in
                        Button {
                            widthMode = mode
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        } label: {
                            Text(verbatim: mode.label)
                                .font(.caption2.monospaced().weight(.bold))
                                .padding(.horizontal, 7)
                                .frame(height: 26)
                                .foregroundStyle(widthMode == mode ? Color.black : Color.white.opacity(0.75))
                                .background(
                                    widthMode == mode ? Color.white : Color.clear,
                                    in: Capsule()
                                )
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("termWidth_\(mode.rawValue)")
                    }
                }
                .padding(2)
                .background(Color.white.opacity(0.12), in: Capsule())
                .fixedSize(horizontal: true, vertical: false)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 7)
            .background(Color.black.opacity(0.72))
            .overlay(alignment: .top) {
                Rectangle().fill(Color.white.opacity(0.12)).frame(height: 0.5)
            }
        }
    }

    private func accessoryKey(_ label: String, tint: Color? = nil, action: @escaping () -> Void) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            action()
        } label: {
            Text(verbatim: label)
                .font(.caption2.monospaced().weight(.semibold))
                .padding(.horizontal, 6.5)
                .frame(minWidth: 26, minHeight: 30)
                .foregroundStyle(tint ?? Color.white)
                .background(Color.white.opacity(0.14), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    private func attachStatusBanner(colors: VelaMonoColors) -> some View {
        HStack(spacing: 8) {
            switch attachState {
            case .connecting:
                ProgressView().controlSize(.mini).tint(.white)
                Text(VelaL10n.r("Attaching PTY…"))
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.white)
            case .closed(let reason):
                Text(reason)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.white)
                    .lineLimit(2)
                Button(VelaL10n.r("Reconnect")) { attachGeneration += 1 }
                    .font(.caption.weight(.bold))
                    .foregroundStyle(colors.live)
            case .error(let detail):
                Text(detail)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(colors.blocked)
                    .lineLimit(2)
                Button(VelaL10n.r("Retry")) { attachGeneration += 1 }
                    .font(.caption.weight(.bold))
                    .foregroundStyle(.white)
                    .accessibilityIdentifier("terminalRetryButton")
            case .attached:
                EmptyView()
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color.black.opacity(0.78), in: Capsule())
        .overlay(Capsule().stroke(Color.white.opacity(0.16), lineWidth: 0.75))
        .accessibilityIdentifier("terminalAttachBanner")
    }

    // MARK: - Framed `herdr.attach` + Binary PTY + CREDIT `ack`

    private func runAttachSession(for address: String) async {
        await detachCurrentStream()
        guard !Task.isCancelled else { return }

        // Reset focus, sticky Ctrl, and prior remote geometry so switching Space Terminals
        // always starts cleanly unfocused with a fresh 80x24 baseline.
        isFocused = false
        controlLatched = false
        controller.setControlModifier(false)
        controller.resignFocus()
        remoteCols = 80
        remoteRows = 24
        attachState = .connecting
        lastSentCols = nil
        lastSentRows = nil
        controller.reset()

        let streamId = UUID().uuidString.lowercased()
        activeStreamId = streamId

        let grid = controller.currentGridSize()
        let initialCols = widthMode == .fixed80 ? max(80, remoteCols) : max(20, grid.cols)
        let initialRows = max(8, grid.rows)

        let eventStream = await session.eventsStream()
        let listenerTask = Task { @MainActor in
            for await event in eventStream {
                guard !Task.isCancelled, activeStreamId == streamId else { return }
                switch event {
                case .ptyFrame(let frame) where frame.streamId == streamId && frame.kind == .ptyOut:
                    controller.feed(frame.payload)
                    let ackBytes = frame.payload.count
                    if ackBytes > 0 {
                        Task {
                            try? await session.sendAttachControl(.ack(streamId: streamId, bytes: ackBytes))
                        }
                    }
                case .attachEvent(let evStreamId, let attachEvent) where evStreamId == streamId:
                    handleAttachEvent(attachEvent)
                    if case .closed = attachEvent {
                        return
                    }
                default:
                    break
                }
            }
        }

        defer {
            listenerTask.cancel()
        }

        do {
            // Attach unfocused with `resumed: true` so narrow phone viewports never crush Desktop `Herdr.app` width.
            let info = try await session.attachTerminal(
                streamId: streamId,
                options: HerdrAttachOptions(
                    terminal: address,
                    cols: initialCols,
                    rows: initialRows,
                    observe: false,
                    resizeNotifications: true,
                    resumed: true
                )
            )
            guard !Task.isCancelled, activeStreamId == streamId else {
                await session.detachTerminal(streamId: streamId)
                return
            }
            remoteCols = max(1, info.terminal.cols)
            remoteRows = max(1, info.terminal.rows)
            if widthMode == .fixed80 {
                controller.applyRemoteSize(cols: remoteCols, rows: remoteRows)
            }
            attachState = .attached

            // Propagate `.task(id:)` cancellation immediately to `listenerTask` so `BridgeClient.subscribers`
            // is released without waiting for another WS frame, then transmit `herdr.detach`.
            await withTaskCancellationHandler {
                await listenerTask.value
            } onCancel: {
                listenerTask.cancel()
            }

            if Task.isCancelled {
                await detachStreamIfActive(streamId)
            }
        } catch is CancellationError {
            await detachStreamIfActive(streamId)
        } catch {
            if activeStreamId == streamId {
                activeStreamId = nil
                attachState = .error(error.localizedDescription)
            }
        }
    }

    private func handleAttachEvent(_ event: HerdrAttachEvent) {
        switch event {
        case .resize(let cols, let rows):
            guard cols > 0, rows > 0 else { return }
            remoteCols = cols
            remoteRows = rows
            if widthMode == .fixed80 || !isFocused {
                controller.applyRemoteSize(cols: cols, rows: rows)
            }
        case .closed(let reason):
            activeStreamId = nil
            let detail = reason?["message"]?.stringValue ?? reason?["reason"]?.stringValue
            attachState = .closed(
                detail.map { VelaL10n.tr("Disconnected: \($0)") } ?? VelaL10n.tr("Terminal disconnected")
            )
        case .mode(_, let cols, let rows):
            if let cols, let rows, cols > 0, rows > 0 {
                remoteCols = cols
                remoteRows = rows
                if widthMode == .fixed80 || !isFocused {
                    controller.applyRemoteSize(cols: cols, rows: rows)
                }
            }
        }
    }

    private func handleTerminalInput(_ data: Data) {
        guard let streamId = activeStreamId else {
            attachState = .error(VelaL10n.tr("Terminal is not attached. Tap Retry to reconnect."))
            return
        }
        if !isFocused {
            isFocused = true
            Task { @MainActor in
                do {
                    try await session.sendAttachControl(.focus(streamId: streamId, focused: true))
                } catch {
                    handleStreamWriteFailure(error, streamId: streamId)
                }
            }
        }
        if controlLatched {
            controlLatched = false
            controller.setControlModifier(false)
        }
        transmitPTYInput(data, on: streamId)
    }

    private func sendRawBytes(_ bytes: [UInt8]) {
        guard let streamId = activeStreamId else {
            attachState = .error(VelaL10n.tr("Terminal is not attached. Tap Retry to reconnect."))
            return
        }
        transmitPTYInput(Data(bytes), on: streamId)
    }

    private func transmitPTYInput(_ data: Data, on streamId: String) {
        Task { @MainActor in
            do {
                try await session.sendPTYInput(streamId: streamId, data: data)
            } catch {
                handleStreamWriteFailure(error, streamId: streamId)
            }
        }
    }

    private func handleStreamWriteFailure(_ error: Error, streamId: String) {
        guard activeStreamId == streamId else { return }
        activeStreamId = nil
        let detail = error.localizedDescription
        attachState = .error(VelaL10n.tr("Input failed: \(detail)"))
        UINotificationFeedbackGenerator().notificationOccurred(.error)
        Task { await session.detachTerminal(streamId: streamId) }
    }

    private func handleFocusChanged(_ focused: Bool) {
        isFocused = focused
        guard let streamId = activeStreamId else { return }
        Task {
            try? await session.sendAttachControl(.focus(streamId: streamId, focused: focused))
        }
        if focused && widthMode == .fit {
            let grid = controller.currentGridSize()
            sendResizeIfPermitted(cols: grid.cols, rows: grid.rows)
        }
    }

    private func handleGridSizeChanged(cols: Int, rows: Int) {
        // Width protection: NEVER send RESIZE while unfocused or in `80c` safe-width mode.
        guard widthMode == .fit, isFocused else { return }
        sendResizeIfPermitted(cols: cols, rows: rows)
    }

    private func sendResizeIfPermitted(cols: Int, rows: Int) {
        guard widthMode == .fit, isFocused, let streamId = activeStreamId, cols > 0, rows > 0 else { return }
        guard lastSentCols != cols || lastSentRows != rows else { return }
        lastSentCols = cols
        lastSentRows = rows
        Task {
            try? await session.sendAttachControl(.resize(streamId: streamId, cols: cols, rows: rows))
        }
    }

    private func detachCurrentStream() async {
        guard let current = activeStreamId else { return }
        activeStreamId = nil
        await session.detachTerminal(streamId: current)
    }

    private func detachStreamIfActive(_ streamId: String) async {
        guard activeStreamId == streamId else { return }
        activeStreamId = nil
        await session.detachTerminal(streamId: streamId)
    }

    private func spawnWorkspaceShell() async {
        guard !isSpawningShell else { return }
        isSpawningShell = true
        shellError = nil
        defer { isSpawningShell = false }

        do {
            let intent = HerdrLaunchAgentIntent(
                agent: "zsh",
                machine: spaceContext.machine,
                folder: spaceContext.cwd,
                spaceId: spaceContext.realSpaceId
            )
            let created = try await session.launchAgent(intent)
            let title = created.name?.trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedTitle = (title?.isEmpty == false) ? title! : (created.title.isEmpty ? "zsh" : created.title)
            pendingSpawn = (address: created.address, title: resolvedTitle)
            selectedAddress = created.address
        } catch {
            shellError = error.localizedDescription
        }
    }

    private func killWorkspaceShell(address: String) async {
        shellError = nil
        do {
            _ = try await session.killTerminal(address)
            if pendingSpawn?.address == address {
                pendingSpawn = nil
            }
            if selectedAddress == address {
                selectedAddress = rootTerminal.address
            }
        } catch {
            shellError = error.localizedDescription
        }
    }
}
#endif
