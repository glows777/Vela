#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Collapsible macOS shortcut row rendered in Vela iOS 26 dark Liquid Glass.
/// Provides `Esc`, `Tab`, sticky modifiers (`⌘`/`⌥`/`⌃`/`⇧`), `⌘C`/`⌘V`/`⌘Tab`,
/// arrow keys, phone-clipboard paste, and a native IME-safe software keyboard bridge.
struct ScreenQuickRow: View {
    @Bindable var model: ScreenLiveModel
    @Binding var isKeyboardVisible: Bool
    let onCollapse: () -> Void

    @Environment(\.locale) private var locale
    @State private var composingText = ""

    private struct ShortcutChip: Identifiable {
        let id: String
        let title: String
        let key: String
        let modifiers: [ScreenKeyModifier]
    }

    private static let macCombos: [ShortcutChip] = [
        ShortcutChip(id: "cmdC", title: "⌘C", key: "c", modifiers: [.cmd]),
        ShortcutChip(id: "cmdV", title: "⌘V", key: "v", modifiers: [.cmd]),
        ShortcutChip(id: "cmdTab", title: "⌘Tab", key: "Tab", modifiers: [.cmd]),
    ]

    private static let arrows: [(id: String, symbol: String, key: String)] = [
        ("left", "arrow.left", "ArrowLeft"),
        ("up", "arrow.up", "ArrowUp"),
        ("down", "arrow.down", "ArrowDown"),
        ("right", "arrow.right", "ArrowRight"),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if isKeyboardVisible && !composingText.isEmpty {
                Text(verbatim: composingText)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(ScreenGlassTokens.colors.ink)
                    .lineLimit(1)
                    .truncationMode(.head)
                    .padding(.horizontal, 12)
                    .frame(height: 30)
                    .screenGlassCapsule()
                    .accessibilityIdentifier("remoteScreenComposingPreview")
            }

            HStack(spacing: 6) {
                ScreenQuickKeyButton(
                    accessibilityLabel: VelaL10n.r("Escape", locale: locale),
                    accessibilityId: "screenQuickKey_Escape",
                    minWidth: 40
                ) {
                    model.sendKey("Escape")
                } label: {
                    Text(verbatim: "esc")
                }
                .screenGlassCapsule()

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        HStack(spacing: 0) {
                            ScreenQuickKeyButton(
                                accessibilityLabel: VelaL10n.r("Tab", locale: locale),
                                accessibilityId: "screenQuickKey_Tab"
                            ) {
                                model.sendKey("Tab")
                            } label: {
                                Image(systemName: "arrow.right.to.line")
                            }

                            ForEach(ScreenModifierBarKey.allCases) { mod in
                                let hold = model.stickyModifiers.hold(for: mod)
                                ScreenQuickKeyButton(
                                    accessibilityLabel: modifierLabel(mod),
                                    accessibilityId: "screenModifier_\(mod.rawValue)",
                                    isHighlighted: hold == .once,
                                    isLocked: hold == .locked
                                ) {
                                    model.stickyModifiers.tap(mod)
                                } label: {
                                    Text(verbatim: mod.glyph)
                                        .font(.subheadline.weight(.semibold))
                                }
                            }
                        }
                        .screenGlassCapsule()

                        HStack(spacing: 0) {
                            ForEach(Self.macCombos) { combo in
                                ScreenQuickKeyButton(
                                    accessibilityLabel: VelaL10n.r("Shortcut \(combo.title)", locale: locale),
                                    accessibilityId: "screenCombo_\(combo.id)",
                                    minWidth: 44
                                ) {
                                    model.sendKey(combo.key, extraModifiers: combo.modifiers)
                                } label: {
                                    Text(verbatim: combo.title)
                                        .font(.caption.weight(.semibold))
                                }
                            }
                        }
                        .screenGlassCapsule()

                        HStack(spacing: 0) {
                            ForEach(Self.arrows, id: \.id) { arrow in
                                ScreenQuickKeyButton(
                                    accessibilityLabel: arrowLabel(arrow.id),
                                    accessibilityId: "screenArrow_\(arrow.id)"
                                ) {
                                    model.sendKey(arrow.key)
                                } label: {
                                    Image(systemName: arrow.symbol)
                                }
                            }
                        }
                        .screenGlassCapsule()

                        ScreenQuickKeyButton(
                            accessibilityLabel: VelaL10n.r("Paste phone clipboard", locale: locale),
                            accessibilityId: "screenPasteClipboardButton"
                        ) {
                            model.pastePhoneClipboardToHost()
                        } label: {
                            Image(systemName: "doc.on.clipboard")
                        }
                        .screenGlassCapsule()
                    }
                    .padding(.horizontal, 4)
                }
                .scrollBounceBehavior(.basedOnSize, axes: .vertical)
                .mask {
                    LinearGradient(
                        stops: [
                            .init(color: .clear, location: 0),
                            .init(color: .black, location: 0.03),
                            .init(color: .black, location: 0.94),
                            .init(color: .clear, location: 1),
                        ],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                }

                HStack(spacing: 0) {
                    ScreenQuickKeyButton(
                        accessibilityLabel: isKeyboardVisible
                            ? VelaL10n.r("Hide Keyboard", locale: locale)
                            : VelaL10n.r("Show Keyboard", locale: locale),
                        accessibilityId: "screenKeyboardToggleButton",
                        isHighlighted: isKeyboardVisible
                    ) {
                        isKeyboardVisible.toggle()
                    } label: {
                        Image(systemName: isKeyboardVisible ? "keyboard.chevron.compact.down" : "keyboard")
                    }
                    .background {
                        ScreenIMETypingBridge(
                            isFocused: $isKeyboardVisible,
                            onCommitText: { model.sendText($0) },
                            onSpecialKey: { model.sendKey($0) },
                            onComposingChange: { composingText = $0 }
                        )
                        .frame(width: 1, height: 1)
                        .opacity(0.01)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                    }

                    ScreenQuickKeyButton(
                        accessibilityLabel: VelaL10n.r("Hide shortcut bar", locale: locale),
                        accessibilityId: "screenQuickRowCollapseButton"
                    ) {
                        isKeyboardVisible = false
                        onCollapse()
                    } label: {
                        Image(systemName: "chevron.down")
                    }
                }
                .screenGlassCapsule()
            }
            .frame(height: ScreenGlassTokens.barHeight)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("remoteScreenQuickRow")
    }

    private func modifierLabel(_ mod: ScreenModifierBarKey) -> LocalizedStringResource {
        switch mod {
        case .cmd: VelaL10n.r("Command modifier", locale: locale)
        case .alt: VelaL10n.r("Option modifier", locale: locale)
        case .ctrl: VelaL10n.r("Control modifier", locale: locale)
        case .shift: VelaL10n.r("Shift modifier", locale: locale)
        }
    }

    private func arrowLabel(_ id: String) -> LocalizedStringResource {
        switch id {
        case "left": VelaL10n.r("Arrow Left", locale: locale)
        case "up": VelaL10n.r("Arrow Up", locale: locale)
        case "down": VelaL10n.r("Arrow Down", locale: locale)
        default: VelaL10n.r("Arrow Right", locale: locale)
        }
    }
}

// MARK: - Native IME Bridge (CJK Pinyin / English / Backspace / Return)

/// Invisible `UITextField` holding a zero-width sentinel so iOS software keyboards stay lowercase,
/// allow Backspace at any time, and commit completed Chinese/Japanese IME text cleanly via `.text`.
private struct ScreenIMETypingBridge: UIViewRepresentable {
    @Binding var isFocused: Bool
    let onCommitText: @MainActor (String) -> Void
    let onSpecialKey: @MainActor (String) -> Void
    let onComposingChange: @MainActor (String) -> Void

    static let sentinel = "\u{200B}"

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> SentinelTextField {
        let field = SentinelTextField()
        field.text = Self.sentinel
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.spellCheckingType = .no
        field.smartQuotesType = .no
        field.smartDashesType = .no
        field.smartInsertDeleteType = .no
        field.returnKeyType = .default
        field.delegate = context.coordinator
        field.addTarget(context.coordinator, action: #selector(Coordinator.textDidChange(_:)), for: .editingChanged)
        return field
    }

    func updateUIView(_ field: SentinelTextField, context: Context) {
        context.coordinator.parent = self
        field.onEmptyBackspace = { [weak coordinator = context.coordinator] in
            coordinator?.parent.onSpecialKey("Backspace")
        }
        if isFocused && !field.isFirstResponder {
            DispatchQueue.main.async { field.becomeFirstResponder() }
        } else if !isFocused && field.isFirstResponder {
            DispatchQueue.main.async { field.resignFirstResponder() }
        }
    }

    final class SentinelTextField: UITextField {
        var onEmptyBackspace: (() -> Void)?

        override func deleteBackward() {
            let stripped = (text ?? "").replacingOccurrences(of: ScreenIMETypingBridge.sentinel, with: "")
            if markedTextRange == nil && stripped.isEmpty {
                onEmptyBackspace?()
                resetSentinel()
            } else {
                super.deleteBackward()
            }
        }

        func resetSentinel() {
            if text != ScreenIMETypingBridge.sentinel {
                text = ScreenIMETypingBridge.sentinel
            }
            let end = endOfDocument
            if let range = textRange(from: end, to: end), selectedTextRange != range {
                selectedTextRange = range
            }
        }

        override func becomeFirstResponder() -> Bool {
            resetSentinel()
            return super.becomeFirstResponder()
        }
    }

    @MainActor
    final class Coordinator: NSObject, UITextFieldDelegate {
        var parent: ScreenIMETypingBridge

        init(parent: ScreenIMETypingBridge) {
            self.parent = parent
        }

        @objc func textDidChange(_ field: SentinelTextField) {
            if let marked = field.markedTextRange {
                let composing = field.text(in: marked) ?? ""
                parent.onComposingChange(composing)
                return
            }
            parent.onComposingChange("")
            let raw = (field.text ?? "").replacingOccurrences(of: ScreenIMETypingBridge.sentinel, with: "")
            if !raw.isEmpty {
                parent.onCommitText(raw)
            }
            field.resetSentinel()
        }

        func textFieldShouldReturn(_ textField: UITextField) -> Bool {
            if textField.markedTextRange != nil { return true }
            parent.onSpecialKey("Enter")
            return false
        }

        func textFieldDidEndEditing(_ textField: UITextField) {
            parent.onComposingChange("")
            if parent.isFocused {
                parent.isFocused = false
            }
        }
    }
}
#endif
