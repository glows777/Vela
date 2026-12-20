#if os(iOS)
import SwiftTerm
import SwiftUI
import UIKit

/// Width protection mode preventing narrow iPhone screens from squishing Desktop `Herdr.app` terminals.
public enum TerminalWidthMode: String, CaseIterable, Sendable, Equatable, Identifiable {
    case fixed80 = "80c"
    case fit = "Fit"

    public var id: String { rawValue }
    public var label: String { rawValue }
}

/// Imperative `@MainActor` bridge feeding high-frequency binary PTY chunks directly into `SwiftTerm.TerminalView`
/// without triggering SwiftUI view invalidation on every frame.
@MainActor
public final class SwiftTermController {
    fileprivate weak var hostView: VelaSwiftTermContainerView?
    private var pendingChunks: [Data] = []
    private static let maxPendingBytes = 512 * 1024
    private var pendingByteCount = 0

    public init() {}

    public func feed(_ data: Data) {
        guard !data.isEmpty else { return }
        if let terminalView = hostView?.terminalView {
            let bytes = [UInt8](data)
            terminalView.feed(byteArray: bytes[...])
            return
        }
        // Buffer initial PTY output arriving just before `makeUIView` attaches.
        if pendingByteCount + data.count > Self.maxPendingBytes {
            pendingChunks.removeAll()
            pendingByteCount = 0
        }
        pendingChunks.append(data)
        pendingByteCount += data.count
    }

    public func reset() {
        pendingChunks.removeAll()
        pendingByteCount = 0
        if let terminal = hostView?.terminalView.getTerminal() {
            terminal.resetToInitialState()
            terminal.setCursorStyle(.steadyBlock)
        }
    }

    public func focus() {
        _ = hostView?.terminalView.becomeFirstResponder()
    }

    public func resignFocus() {
        hostView?.terminalView.resignFirstResponder()
    }

    public func setControlModifier(_ enabled: Bool) {
        hostView?.terminalView.controlModifier = enabled
    }

    public func applyRemoteSize(cols: Int, rows: Int) {
        hostView?.applyRemoteSize(cols: cols, rows: rows)
    }

    public func currentGridSize() -> (cols: Int, rows: Int) {
        guard let terminal = hostView?.terminalView.getTerminal() else {
            return (80, 24)
        }
        return (max(1, terminal.cols), max(1, terminal.rows))
    }

    fileprivate func attach(_ container: VelaSwiftTermContainerView) {
        self.hostView = container
        guard !pendingChunks.isEmpty else { return }
        let chunks = pendingChunks
        pendingChunks.removeAll()
        pendingByteCount = 0
        for chunk in chunks {
            let bytes = [UInt8](chunk)
            container.terminalView.feed(byteArray: bytes[...])
        }
    }
}

/// Native iOS 26 `UIViewRepresentable` wrapping `SwiftTerm.TerminalView` with `[Fit | 80c]` width protection,
/// Mono Light/OLED Dark palette synchronization, 4-tier `ChatTextSize` scaling, and safe Metal teardown.
public struct SwiftTermTerminalView: UIViewRepresentable {
    public let controller: SwiftTermController
    public let widthMode: TerminalWidthMode
    public let textSize: ChatTextSize
    public let colorScheme: ColorScheme
    public let onInput: @MainActor (Data) -> Void
    public let onGridSizeChanged: @MainActor (Int, Int) -> Void
    public let onFocusChanged: @MainActor (Bool) -> Void
    public let onControlReset: @MainActor () -> Void

    public init(
        controller: SwiftTermController,
        widthMode: TerminalWidthMode,
        textSize: ChatTextSize,
        colorScheme: ColorScheme,
        onInput: @escaping @MainActor (Data) -> Void,
        onGridSizeChanged: @escaping @MainActor (Int, Int) -> Void,
        onFocusChanged: @escaping @MainActor (Bool) -> Void,
        onControlReset: @escaping @MainActor () -> Void
    ) {
        self.controller = controller
        self.widthMode = widthMode
        self.textSize = textSize
        self.colorScheme = colorScheme
        self.onInput = onInput
        self.onGridSizeChanged = onGridSizeChanged
        self.onFocusChanged = onFocusChanged
        self.onControlReset = onControlReset
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(
            onInput: onInput,
            onGridSizeChanged: onGridSizeChanged,
            onFocusChanged: onFocusChanged,
            onControlReset: onControlReset
        )
    }

    public func makeUIView(context: Context) -> VelaSwiftTermContainerView {
        let container = VelaSwiftTermContainerView()
        container.terminalView.terminalDelegate = context.coordinator
        container.onFocusChanged = { [weak coordinator = context.coordinator] focused in
            coordinator?.onFocusChanged(focused)
        }
        container.applyAppearance(colorScheme: colorScheme, textSize: textSize)
        container.setWidthMode(widthMode)
        context.coordinator.observeControlReset(for: container.terminalView)
        controller.attach(container)
        return container
    }

    public func updateUIView(_ uiView: VelaSwiftTermContainerView, context: Context) {
        context.coordinator.onInput = onInput
        context.coordinator.onGridSizeChanged = onGridSizeChanged
        context.coordinator.onFocusChanged = onFocusChanged
        context.coordinator.onControlReset = onControlReset
        uiView.applyAppearance(colorScheme: colorScheme, textSize: textSize)
        uiView.setWidthMode(widthMode)
        controller.attach(uiView)
    }

    public static func dismantleUIView(_ uiView: VelaSwiftTermContainerView, coordinator: Coordinator) {
        coordinator.stopObserving()
        uiView.terminalView.terminalDelegate = nil
        uiView.terminalView.updateUiClosed()
    }

    @MainActor
    public final class Coordinator: NSObject, TerminalViewDelegate {
        var onInput: @MainActor (Data) -> Void
        var onGridSizeChanged: @MainActor (Int, Int) -> Void
        var onFocusChanged: @MainActor (Bool) -> Void
        var onControlReset: @MainActor () -> Void
        private var controlObserver: NSObjectProtocol?

        init(
            onInput: @escaping @MainActor (Data) -> Void,
            onGridSizeChanged: @escaping @MainActor (Int, Int) -> Void,
            onFocusChanged: @escaping @MainActor (Bool) -> Void,
            onControlReset: @escaping @MainActor () -> Void
        ) {
            self.onInput = onInput
            self.onGridSizeChanged = onGridSizeChanged
            self.onFocusChanged = onFocusChanged
            self.onControlReset = onControlReset
        }

        func observeControlReset(for view: TerminalView) {
            stopObserving()
            controlObserver = NotificationCenter.default.addObserver(
                forName: .terminalViewControlModifierReset,
                object: view,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor in
                    self?.onControlReset()
                }
            }
        }

        func stopObserving() {
            if let controlObserver {
                NotificationCenter.default.removeObserver(controlObserver)
                self.controlObserver = nil
            }
        }

        // MARK: - TerminalViewDelegate

        nonisolated private func onMain(_ body: @escaping @MainActor (Coordinator) -> Void) {
            if Thread.isMainThread {
                MainActor.assumeIsolated { body(self) }
            } else {
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    body(self)
                }
            }
        }

        nonisolated public func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
            guard newCols > 0, newRows > 0 else { return }
            onMain { $0.onGridSizeChanged(newCols, newRows) }
        }

        nonisolated public func setTerminalTitle(source: TerminalView, title: String) {}
        nonisolated public func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}

        nonisolated public func send(source: TerminalView, data: ArraySlice<UInt8>) {
            guard !data.isEmpty else { return }
            let payload = Data(data)
            onMain { $0.onInput(payload) }
        }

        nonisolated public func scrolled(source: TerminalView, position: Double) {}

        nonisolated public func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {
            onMain { _ in
                if let url = URL(string: link),
                    let scheme = url.scheme?.lowercased(),
                    scheme == "https" || scheme == "http"
                {
                    UIApplication.shared.open(url)
                }
            }
        }

        nonisolated public func bell(source: TerminalView) {
            onMain { _ in
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
            }
        }

        nonisolated public func clipboardCopy(source: TerminalView, content: Data) {
            onMain { _ in
                if let text = String(data: content, encoding: .utf8) {
                    UIPasteboard.general.string = text
                }
            }
        }

        nonisolated public func clipboardRead(source: TerminalView) -> Data? {
            guard Thread.isMainThread else { return nil }
            return MainActor.assumeIsolated {
                UIPasteboard.general.string?.data(using: .utf8)
            }
        }

        nonisolated public func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}
        nonisolated public func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
    }
}

/// Subclass suppressing SwiftTerm's legacy UIKit `inputAccessoryView` so our native iOS 26
/// Liquid Glass accessory key bar owns the keyboard strip cleanly, and reporting focus changes.
final class VelaSwiftTermView: TerminalView {
    var onFocusChange: ((Bool) -> Void)?

    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok { onFocusChange?(true) }
        return ok
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        if ok { onFocusChange?(false) }
        return ok
    }
}

/// Hosts `VelaSwiftTermView` inside a 2D `UIScrollView` so protected `80c` mode preserves the exact
/// remote `(cols, rows)` grid independently of phone viewport / keyboard height changes (panning
/// smoothly without corrupting cursor-addressed TUIs), while `Fit` mode tracks the visible viewport.
public final class VelaSwiftTermContainerView: UIView {
    let viewportScrollView = UIScrollView()
    let terminalView = VelaSwiftTermView(frame: .zero)

    var onFocusChanged: ((Bool) -> Void)? {
        didSet { terminalView.onFocusChange = onFocusChanged }
    }

    var currentGridSize: (cols: Int, rows: Int) {
        let terminal = terminalView.getTerminal()
        return (max(1, terminal.cols), max(1, terminal.rows))
    }

    private var widthMode: TerminalWidthMode = .fixed80
    private var currentFontSize: CGFloat = 12.5
    private var lastColorScheme: ColorScheme?
    private var remoteCols: Int = 80
    private var remoteRows: Int = 24
    private var lastAppliedTerminalSize: CGSize = .zero

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = UIColor(red: 0.055, green: 0.055, blue: 0.063, alpha: 1)

        viewportScrollView.showsVerticalScrollIndicator = true
        viewportScrollView.showsHorizontalScrollIndicator = true
        viewportScrollView.alwaysBounceVertical = false
        viewportScrollView.alwaysBounceHorizontal = false
        viewportScrollView.bounces = true
        viewportScrollView.contentInsetAdjustmentBehavior = .never
        addSubview(viewportScrollView)

        terminalView.inputAccessoryView = nil
        terminalView.optionAsMetaKey = true
        terminalView.allowMouseReporting = true
        terminalView.keyboardAppearance = .dark
        terminalView.getTerminal().setCursorStyle(.steadyBlock)
        viewportScrollView.addSubview(terminalView)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    func applyAppearance(colorScheme: ColorScheme, textSize: ChatTextSize) {
        if lastColorScheme != colorScheme {
            lastColorScheme = colorScheme
            let bg = colorScheme == .dark
                ? UIColor(red: 0.031, green: 0.031, blue: 0.039, alpha: 1)   // #08080A OLED Dark
                : UIColor(red: 0.055, green: 0.055, blue: 0.063, alpha: 1)   // #0E0E10 Mono ink surface
            let fg = UIColor(red: 0.957, green: 0.957, blue: 0.961, alpha: 1) // #F4F4F5
            let cursor = colorScheme == .dark
                ? UIColor(red: 0.204, green: 0.827, blue: 0.600, alpha: 1)   // #34D399 Vela emerald
                : UIColor(red: 0.263, green: 0.788, blue: 0.569, alpha: 1)

            backgroundColor = bg
            viewportScrollView.backgroundColor = bg
            terminalView.layer.backgroundColor = bg.cgColor
            terminalView.nativeBackgroundColor = bg
            terminalView.backgroundColor = bg
            terminalView.nativeForegroundColor = fg
            terminalView.caretColor = cursor
            terminalView.selectedTextBackgroundColor = UIColor.white.withAlphaComponent(0.22)
            terminalView.keyboardAppearance = .dark
        }

        let resolvedSize = terminalPointSize(for: textSize)
        if abs(resolvedSize - currentFontSize) > 0.1 {
            currentFontSize = resolvedSize
            terminalView.font = UIFont.monospacedSystemFont(ofSize: resolvedSize, weight: .regular)
            lastAppliedTerminalSize = .zero
            setNeedsLayout()
        } else if terminalView.font.pointSize != resolvedSize {
            terminalView.font = UIFont.monospacedSystemFont(ofSize: resolvedSize, weight: .regular)
        }
    }

    func setWidthMode(_ mode: TerminalWidthMode) {
        guard widthMode != mode else { return }
        widthMode = mode
        if mode == .fit {
            viewportScrollView.setContentOffset(.zero, animated: false)
        }
        lastAppliedTerminalSize = .zero
        setNeedsLayout()
    }

    func applyRemoteSize(cols: Int, rows: Int) {
        guard cols > 0, rows > 0 else { return }
        remoteCols = cols
        remoteRows = rows
        if widthMode == .fixed80 {
            lastAppliedTerminalSize = .zero
            setNeedsLayout()
        }
    }

    public override func layoutSubviews() {
        super.layoutSubviews()
        let viewport = bounds.size
        guard viewport.width.isFinite, viewport.width > 16,
            viewport.height.isFinite, viewport.height > 16
        else { return }

        viewportScrollView.frame = bounds

        let targetSize: CGSize
        switch widthMode {
        case .fit:
            targetSize = viewport
            viewportScrollView.isScrollEnabled = false
            viewportScrollView.showsHorizontalScrollIndicator = false
            viewportScrollView.showsVerticalScrollIndicator = false
        case .fixed80:
            // Derive SwiftTerm's exact cell metrics so `Int(size / cell)` hits `(remoteCols, remoteRows)`
            // cleanly across every viewport/keyboard height change without resizing the remote PTY.
            let terminal = terminalView.getTerminal()
            let optimal = terminalView.getOptimalFrameSize()
            let fallbackWidth = ("M" as NSString).size(withAttributes: [.font: terminalView.font]).width
            let fallbackHeight = ceil(terminalView.font.lineHeight)
            let cellWidth = optimal.width > 0 ? optimal.width / CGFloat(max(1, terminal.cols)) : max(4, fallbackWidth)
            let cellHeight = optimal.height > 0 ? optimal.height / CGFloat(max(1, terminal.rows)) : max(8, fallbackHeight)

            let exactWidth = cellWidth * CGFloat(max(1, remoteCols)) + 0.5
            let exactHeight = cellHeight * CGFloat(max(1, remoteRows)) + 0.5
            targetSize = CGSize(width: exactWidth, height: exactHeight)

            let overflowsX = exactWidth > viewport.width + 2
            let overflowsY = exactHeight > viewport.height + 2
            viewportScrollView.isScrollEnabled = overflowsX || overflowsY
            viewportScrollView.showsHorizontalScrollIndicator = overflowsX
            viewportScrollView.showsVerticalScrollIndicator = overflowsY
        }

        terminalView.frame = CGRect(origin: .zero, size: targetSize)
        viewportScrollView.contentSize = targetSize

        if abs(targetSize.width - lastAppliedTerminalSize.width) > 0.5
            || abs(targetSize.height - lastAppliedTerminalSize.height) > 0.5
        {
            lastAppliedTerminalSize = targetSize
            terminalView.setNeedsLayout()
            terminalView.layoutIfNeeded()
        }
    }

    private func terminalPointSize(for textSize: ChatTextSize) -> CGFloat {
        switch textSize {
        case .small: 11.0
        case .default: 12.5
        case .large: 14.0
        case .xl: 16.0
        }
    }
}
#endif
