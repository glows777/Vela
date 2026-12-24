#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

// MARK: - Block Controller & Style A Frameless SwiftUI Surface (`UI | Code` + Fluid Reveal)

@MainActor
@Observable
final class IntelligentUIBlockController {
    private(set) var status: VelaUiRenderStatus = .pending
    private(set) var tree: VelaUiTree?
    private(set) var stale = false
    private(set) var error: VelaUiError?

    private let blockId: String
    private var sandbox: IntelligentUISandbox?
    private var lastSyncedKey: String?
    private var renderGeneration: UInt64 = 0
    private var stateEpoch: UInt64 = 0

    init(blockId: String) {
        self.blockId = blockId
    }

    func sync(
        source: String,
        isClosed: Bool,
        mode: VelaUiCompileMode = .fenced,
        ptySoftWrap: Bool = false,
        session: BridgeSessionModel
    ) async {
        let syncKey = "\(mode.rawValue)::\(ptySoftWrap ? 1 : 0)::\(isClosed ? 1 : 0)::\(source)"
        if syncKey == lastSyncedKey, (status == .ready && sandbox != nil) || status == .error {
            return
        }
        renderGeneration &+= 1
        let generation = renderGeneration

        // Coalesce rapid live tokens gently once an initial frame is mounted without delaying final settle.
        if !isClosed, tree != nil {
            do {
                try await Task.sleep(for: .milliseconds(45))
            } catch {
                return
            }
            guard generation == renderGeneration else { return }
        }

        guard session.connectionStatus.isConnected else {
            if tree == nil, isClosed {
                status = .error
                error = VelaUiError(
                    code: .runtimeError,
                    message: VelaL10n.tr("Connect to your Host Bridge to render interactive views.")
                )
            }
            return
        }

        let compiled: VelaUiCompileResult
        do {
            compiled = try await session.compileIntelligentUi(
                source: source,
                streaming: !isClosed,
                mode: mode,
                ptySoftWrap: ptySoftWrap
            )
        } catch is CancellationError {
            return
        } catch {
            guard generation == renderGeneration else { return }
            if !isClosed, tree != nil {
                stale = true
                return
            }
            status = .error
            self.error = VelaUiError(code: .runtimeError, message: error.localizedDescription)
            return
        }

        guard generation == renderGeneration else { return }

        switch compiled.status {
        case .pending:
            if tree != nil {
                stale = true
            } else {
                status = .pending
                error = nil
            }
            lastSyncedKey = syncKey
            return

        case .error:
            let compileErr = compiled.error ?? VelaUiError(
                code: .compileError,
                message: VelaL10n.tr("Unable to compile interactive view.")
            )
            if !isClosed, compileErr.code != .securityError {
                if tree != nil {
                    stale = true
                } else {
                    status = .pending
                }
                return
            }
            status = .error
            tree = nil
            stale = false
            error = compileErr
            lastSyncedKey = syncKey
            return

        case .ok:
            guard let code = compiled.code else {
                status = .error
                error = VelaUiError(code: .compileError, message: VelaL10n.tr("Compiler returned empty output."))
                return
            }
            let runtimeSource = compiled.runtimeSource ?? session.cachedIntelligentUiRuntime
            let activeSandbox = ensureSandbox(runtimeSource: runtimeSource)
            stateEpoch &+= 1
            let expectedEpoch = stateEpoch
            let result = await activeSandbox.render(
                compiledCode: code,
                runtimeSource: runtimeSource,
                streaming: !isClosed
            )
            guard generation == renderGeneration else { return }
            if expectedEpoch == stateEpoch {
                applyRenderResult(result)
            }
            lastSyncedKey = syncKey
        }
    }

    func dispatch(
        handlerId: String,
        args: [VelaUiPropValue],
        onSendToAgent: ((String) -> Void)?
    ) {
        guard let sandbox else { return }
        stateEpoch &+= 1
        let expectedEpoch = stateEpoch
        Task { @MainActor [weak self] in
            let result = await sandbox.dispatch(handlerId: handlerId, args: args)
            guard let self else { return }
            if expectedEpoch == self.stateEpoch {
                self.applyRenderResult(result)
            }
            if let actions = result.actions {
                for action in actions {
                    switch action.actionType {
                    case .sendToAgent:
                        onSendToAgent?(action.text)
                    case .copyText:
                        UIPasteboard.general.string = action.text
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    case nil:
                        break
                    }
                }
            }
        }
    }

    func dispose() {
        renderGeneration &+= 1
        stateEpoch &+= 1
        lastSyncedKey = nil
        sandbox?.disposeInBackground()
        sandbox = nil
    }

    private func ensureSandbox(runtimeSource: String?) -> IntelligentUISandbox {
        if let sandbox {
            return sandbox
        }
        let created = IntelligentUISandbox(
            instanceId: blockId,
            runtimeSource: runtimeSource,
            onTimerUpdate: { [weak self] result in
                Task { @MainActor [weak self] in
                    self?.applyRenderResult(result)
                }
            }
        )
        self.sandbox = created
        return created
    }

    private func applyRenderResult(_ result: VelaUiRenderResult) {
        status = result.status
        stale = result.stale ?? false
        if result.status == .ready, let renderedTree = result.tree {
            tree = renderedTree
            error = nil
        } else if result.status == .error {
            tree = nil
            error = result.error
            if let code = result.error?.code,
                code == .timeout || code == .memoryLimit || code == .instanceNotFound
            {
                sandbox?.disposeInBackground()
                sandbox = nil
                lastSyncedKey = nil
            }
        }
    }
}

/// Inline native iOS 26 Intelligent UI block (Style A Frameless default, `UI | Code` toggle,
/// fluid `.snappy(duration: 0.22, extraBounce: 0)` reveal strictly gated to live streaming
/// and disabled to `0ms` on history / Reduce Motion, zero internal jargon).
struct IntelligentUIBlockView: View {
    private enum ViewMode: String {
        case ui
        case code
    }

    let blockId: String
    let source: String
    let isClosed: Bool
    let isLiveStreaming: Bool
    let mode: VelaUiCompileMode
    let ptySoftWrap: Bool
    let session: BridgeSessionModel
    let textSize: ChatTextSize
    let onSendToAgent: ((String) -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var controller: IntelligentUIBlockController
    @State private var viewMode: ViewMode = .ui
    @State private var copiedCode = false

    init(
        blockId: String,
        source: String,
        isClosed: Bool,
        isLiveStreaming: Bool,
        mode: VelaUiCompileMode = .fenced,
        ptySoftWrap: Bool = false,
        session: BridgeSessionModel,
        textSize: ChatTextSize,
        onSendToAgent: ((String) -> Void)?
    ) {
        self.blockId = blockId
        self.source = source
        self.isClosed = isClosed
        self.isLiveStreaming = isLiveStreaming
        self.mode = mode
        self.ptySoftWrap = ptySoftWrap
        self.session = session
        self.textSize = textSize
        self.onSendToAgent = onSendToAgent
        _controller = State(initialValue: IntelligentUIBlockController(blockId: blockId))
    }

    private var shouldAnimateReveal: Bool {
        isLiveStreaming && !reduceMotion
    }

    private var syncTaskId: String {
        "\(blockId)::\(mode.rawValue)::\(ptySoftWrap ? 1 : 0)::\(isClosed ? 1 : 0)::\(session.connectionStatus.isConnected ? 1 : 0)::\(source)"
    }

    var body: some View {
        let palette = VelaUiPalette.forScheme(colorScheme)
        let revealAnimation = VelaUiMotion.revealAnimation(enabled: shouldAnimateReveal)

        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Spacer()
                modeSwitchPill(palette: palette)
            }

            Group {
                if viewMode == .code {
                    codeView(palette: palette)
                } else if controller.status == .ready, let root = controller.tree?.root {
                    VelaUiNodeView(
                        node: root,
                        palette: palette,
                        textSize: textSize,
                        onDispatch: { handlerId, args in
                            controller.dispatch(
                                handlerId: handlerId,
                                args: args,
                                onSendToAgent: onSendToAgent
                            )
                        }
                    )
                    .transition(VelaUiMotion.revealTransition(enabled: shouldAnimateReveal))
                } else if controller.status == .error, let err = controller.error {
                    errorFallbackCard(err, palette: palette)
                } else {
                    preparingRow(palette: palette)
                }
            }
            .environment(\.velaUiStreamingReveal, shouldAnimateReveal)
            .animation(revealAnimation, value: "\(viewMode.rawValue)::\(controller.status.rawValue)::\(controller.tree?.root?.key ?? "")")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task(id: syncTaskId) {
            await controller.sync(
                source: source,
                isClosed: isClosed,
                mode: mode,
                ptySoftWrap: ptySoftWrap,
                session: session
            )
        }
        .onDisappear {
            controller.dispose()
        }
        .accessibilityIdentifier("intelligentUiBlock_\(blockId)")
    }

    private func modeSwitchPill(palette: VelaUiPalette) -> some View {
        HStack(spacing: 2) {
            modeButton(title: VelaL10n.r("UI"), mode: .ui, palette: palette)
            modeButton(title: VelaL10n.r("Code"), mode: .code, palette: palette)
        }
        .padding(2.5)
        .velaGlassCapsule(interactive: true)
    }

    private func modeButton(title: LocalizedStringResource, mode: ViewMode, palette: VelaUiPalette) -> some View {
        let selected = viewMode == mode
        return Button {
            viewMode = mode
        } label: {
            Text(title)
                .font(.system(size: 11, weight: selected ? .semibold : .medium))
                .foregroundStyle(selected ? palette.colors.ink : palette.colors.inkSecondary)
                .padding(.horizontal, 9)
                .padding(.vertical, 3.5)
                .background(
                    selected ? palette.colors.surface : Color.clear,
                    in: Capsule()
                )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("intelligentUiMode_\(mode.rawValue)")
    }

    private func preparingRow(palette: VelaUiPalette) -> some View {
        HStack(spacing: 8) {
            ProgressView()
                .controlSize(.mini)
            Text(VelaL10n.r("Composing interactive view…"))
                .font(.caption)
                .foregroundStyle(palette.colors.inkSecondary)
            Spacer()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(palette.colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(palette.colors.hairline, lineWidth: 0.75)
        )
    }

    private func errorFallbackCard(_ error: VelaUiError, palette: VelaUiPalette) -> some View {
        let summary = VelaUiErrorPresentation.describe(error)
        let isWarning = error.code == .disabled

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(summary.title)
                    .font(.system(size: max(12.5, textSize.pointSize - 1), weight: .semibold))
                    .foregroundStyle(palette.colors.ink)
                Spacer(minLength: 4)
                Text(summary.badge)
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(isWarning ? palette.warning : palette.colors.blocked)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 2.5)
                    .background(
                        isWarning ? palette.warningSoft : palette.colors.blockedSoft,
                        in: Capsule()
                    )
            }

            Text(summary.detail)
                .font(.system(size: max(11.5, textSize.pointSize - 2)))
                .foregroundStyle(palette.colors.inkSecondary)
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 8) {
                Button {
                    viewMode = .code
                } label: {
                    Text(VelaL10n.r("View code"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.colors.ink)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .background(palette.colors.surface, in: Capsule())
                        .overlay(Capsule().stroke(palette.colors.hairlineStrong, lineWidth: 0.75))
                }
                .buttonStyle(.plain)

                if let onSendToAgent {
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onSendToAgent(VelaL10n.tr("Please fix the interactive view error: \(summary.detail)"))
                    } label: {
                        Text(VelaL10n.r("Fix in chat"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(palette.colors.onProminent)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(palette.colors.prominentFill, in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(13)
        .background(
            isWarning ? palette.warningSoft : palette.colors.blockedSoft,
            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(isWarning ? palette.warningRing : palette.colors.blockedRing, lineWidth: 0.75)
        )
    }

    private func codeView(palette: VelaUiPalette) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(verbatim: mode == .mdx ? "vela-mdx" : "vela-ui")
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(palette.colors.inkSecondary)
                Spacer()
                Button {
                    UIPasteboard.general.string = source
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    copiedCode = true
                    Task {
                        try? await Task.sleep(for: .milliseconds(1400))
                        await MainActor.run { copiedCode = false }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: copiedCode ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 10, weight: .semibold))
                        Text(copiedCode ? VelaL10n.r("Copied") : VelaL10n.r("Copy"))
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(copiedCode ? palette.colors.live : palette.colors.inkSecondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(palette.colors.surface, in: Capsule())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(palette.colors.surfaceSubtle)

            Rectangle().fill(palette.colors.hairline).frame(height: 0.5)

            ScrollView(.horizontal, showsIndicators: false) {
                Text(source)
                    .font(.system(size: max(11, textSize.pointSize - 2), design: .monospaced))
                    .foregroundStyle(palette.colors.ink)
                    .textSelection(.enabled)
                    .padding(12)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(palette.colors.surface)
        }
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(palette.colors.hairline, lineWidth: 0.75)
        )
    }
}
#endif
