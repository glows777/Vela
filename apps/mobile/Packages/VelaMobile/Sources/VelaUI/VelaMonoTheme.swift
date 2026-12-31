#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

public enum MonoAppearance: String, CaseIterable, Codable, Sendable, Identifiable {
    case system
    case light
    case dark

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .system: VelaL10n.tr("System")
        case .light: VelaL10n.tr("Light")
        case .dark: VelaL10n.tr("OLED Dark")
        }
    }

    public var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }
}

public enum ChatTextSize: String, CaseIterable, Codable, Sendable, Identifiable {
    case small
    case `default`
    case large
    case xl

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .small: VelaL10n.tr("Small")
        case .default: VelaL10n.tr("Default")
        case .large: VelaL10n.tr("Large")
        case .xl: VelaL10n.tr("XL")
        }
    }

    public var pointSize: CGFloat {
        switch self {
        case .small: 12
        case .default: 14
        case .large: 16
        case .xl: 18
        }
    }

    public var badgeLabel: String {
        "\(Int(pointSize))pt"
    }
}

/// Mono Light / OLED Dark palette matching `ios-herdr-prototype.html` v2.
/// Semantic colors are intentionally restricted to Vela's live emerald and blocked/running vermilion.
public struct VelaMonoColors: Sendable {
    public let canvas: Color
    public let surface: Color
    public let surfaceSubtle: Color
    public let ink: Color
    public let inkSecondary: Color
    public let inkTertiary: Color
    public let hairline: Color
    public let hairlineStrong: Color
    public let live: Color
    public let liveSoft: Color
    public let blocked: Color
    public let blockedSoft: Color
    public let blockedRing: Color
    public let running: Color
    public let prominentFill: Color
    public let onProminent: Color

    /// Trait-collection-backed dynamic Mono ink so UIKit-hosted SwiftUI controls (such as `.menu`
    /// `Picker` buttons inside `List`) re-resolve tint automatically on Light <-> OLED Dark switches.
    public static let adaptiveInk = Color(
        uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0.961, green: 0.961, blue: 0.969, alpha: 1)
                : UIColor(red: 0.039, green: 0.039, blue: 0.047, alpha: 1)
        }
    )

    public static let adaptiveInkSecondary = Color(
        uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0.631, green: 0.631, blue: 0.667, alpha: 1)
                : UIColor(red: 0.322, green: 0.322, blue: 0.357, alpha: 1)
        }
    )

    public static func palette(for colorScheme: ColorScheme) -> VelaMonoColors {
        switch colorScheme {
        case .dark:
            return VelaMonoColors(
                canvas: Color(red: 0.0, green: 0.0, blue: 0.0),
                surface: Color(red: 0.110, green: 0.110, blue: 0.118),
                surfaceSubtle: Color(red: 0.078, green: 0.078, blue: 0.086),
                ink: Color(red: 0.961, green: 0.961, blue: 0.969),
                inkSecondary: Color(red: 0.631, green: 0.631, blue: 0.667),
                inkTertiary: Color(red: 0.443, green: 0.443, blue: 0.478),
                hairline: Color.white.opacity(0.085),
                hairlineStrong: Color.white.opacity(0.16),
                live: Color(red: 0.204, green: 0.827, blue: 0.600),
                liveSoft: Color(red: 0.204, green: 0.827, blue: 0.600).opacity(0.16),
                blocked: Color(red: 1.000, green: 0.420, blue: 0.290),
                blockedSoft: Color(red: 1.000, green: 0.420, blue: 0.290).opacity(0.15),
                blockedRing: Color(red: 1.000, green: 0.420, blue: 0.290).opacity(0.36),
                running: Color(red: 1.000, green: 0.541, blue: 0.408),
                prominentFill: Color(red: 0.961, green: 0.961, blue: 0.969),
                onProminent: Color(red: 0.039, green: 0.039, blue: 0.047)
            )
        default:
            return VelaMonoColors(
                canvas: Color(red: 0.949, green: 0.949, blue: 0.969),
                surface: Color.white,
                surfaceSubtle: Color(red: 0.961, green: 0.961, blue: 0.969),
                ink: Color(red: 0.039, green: 0.039, blue: 0.047),
                inkSecondary: Color(red: 0.322, green: 0.322, blue: 0.357),
                inkTertiary: Color(red: 0.557, green: 0.557, blue: 0.576),
                hairline: Color(red: 0.039, green: 0.039, blue: 0.047).opacity(0.075),
                hairlineStrong: Color(red: 0.039, green: 0.039, blue: 0.047).opacity(0.14),
                live: Color(red: 0.122, green: 0.478, blue: 0.325),
                liveSoft: Color(red: 0.122, green: 0.478, blue: 0.325).opacity(0.13),
                blocked: Color(red: 0.878, green: 0.353, blue: 0.243),
                blockedSoft: Color(red: 0.878, green: 0.353, blue: 0.243).opacity(0.10),
                blockedRing: Color(red: 0.878, green: 0.353, blue: 0.243).opacity(0.28),
                running: Color(red: 0.910, green: 0.424, blue: 0.302),
                prominentFill: Color(red: 0.067, green: 0.067, blue: 0.075),
                onProminent: Color.white
            )
        }
    }
}

public enum VelaSignalState: Sendable, Equatable {
    case live
    case running
    case blocked
    case unread
    case idle
}

public struct VelaStatusDot: View {
    public let state: VelaSignalState
    public var size: CGFloat

    @Environment(\.colorScheme) private var colorScheme

    public init(state: VelaSignalState, size: CGFloat = 8) {
        self.state = state
        self.size = size
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        Circle()
            .fill(dotColor(using: colors))
            .frame(width: size, height: size)
            .overlay {
                if state == .unread {
                    Circle()
                        .stroke(colors.hairlineStrong, lineWidth: 2.5)
                        .frame(width: size + 4, height: size + 4)
                }
            }
            .accessibilityHidden(true)
    }

    private func dotColor(using colors: VelaMonoColors) -> Color {
        switch state {
        case .live: colors.live
        case .running: colors.running
        case .blocked: colors.blocked
        case .unread: colors.ink
        case .idle: colors.inkTertiary.opacity(0.55)
        }
    }
}

// MARK: - Native iOS 26 Liquid Glass & Shared Mono Chrome Primitives

public extension BridgeConnectionStatus {
    var signalState: VelaSignalState {
        switch self {
        case .connected: .live
        case .connecting, .reconnecting: .running
        case .failed: .blocked
        case .disconnected: .idle
        }
    }

    var shortBadgeLabel: String {
        switch self {
        case .connected: VelaL10n.tr("Live")
        case .connecting: VelaL10n.tr("Connecting")
        case .reconnecting(let attempt, _, _): VelaL10n.tr("Retry #\(attempt)")
        case .failed: VelaL10n.tr("Error")
        case .disconnected: VelaL10n.tr("Offline")
        }
    }
}

public extension UIApplication {
    static func dismissKeyboard() {
        shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}

public extension View {
    func velaGlassCapsule(interactive: Bool = true) -> some View {
        self.glassEffect(interactive ? .regular.interactive() : .regular, in: .capsule)
    }

    /// Standard Vela Mono rounded card surface with hairline border.
    func velaMonoCard(
        colors: VelaMonoColors,
        cornerRadius: CGFloat = 16,
        fill: Color? = nil,
        border: Color? = nil,
        lineWidth: CGFloat = 0.75,
        clipped: Bool = false
    ) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        return self
            .background(fill ?? colors.surface, in: shape)
            .overlay(shape.stroke(border ?? colors.hairline, lineWidth: lineWidth))
            .modifier(OptionalRoundedClipModifier(cornerRadius: cornerRadius, enabled: clipped))
    }

    /// Standard Vela Mono bordered capsule pill.
    func velaCapsulePill(
        fill: Color,
        border: Color,
        lineWidth: CGFloat = 0.75
    ) -> some View {
        self
            .background(fill, in: Capsule())
            .overlay(Capsule().stroke(border, lineWidth: lineWidth))
    }

    @ViewBuilder
    func optionalAccessibilityIdentifier(_ identifier: String?) -> some View {
        if let identifier, !identifier.isEmpty {
            self.accessibilityIdentifier(identifier)
        } else {
            self
        }
    }
}

private struct OptionalRoundedClipModifier: ViewModifier {
    let cornerRadius: CGFloat
    let enabled: Bool
    func body(content: Content) -> some View {
        if enabled { content.clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)) } else { content }
    }
}

/// Shared uppercase Mono section caption with optional trailing count/status label.
struct VelaSectionHeader: View {
    let title: String
    var trailing: String? = nil
    var trailingColor: Color? = nil
    var trailingMonospaced: Bool = false
    var tracking: CGFloat = 0.7
    var horizontalPadding: CGFloat = 6

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        HStack {
            Text(title.uppercased()).font(.caption.weight(.bold)).tracking(tracking).foregroundStyle(colors.inkTertiary)
            if let trailing {
                Spacer()
                Text(verbatim: trailing)
                    .font(trailingMonospaced ? .caption.monospaced().weight(.semibold) : .caption.weight(.semibold))
                    .monospacedDigit()
                    .foregroundStyle(trailingColor ?? colors.inkTertiary)
            }
        }
        .padding(.horizontal, horizontalPadding)
    }
}

/// Reusable copy-to-pasteboard button with light haptic and timed `copied` checkmark reset.
struct VelaCopyFeedbackButton<Label: View>: View {
    let copyText: () -> String?
    var onCopyOverride: (() -> Void)? = nil
    var resetDelayMs: Int = 1_400
    @ViewBuilder let label: (_ copied: Bool) -> Label

    @State private var copied = false

    init(text: String, resetDelayMs: Int = 1_400, @ViewBuilder label: @escaping (_ copied: Bool) -> Label) {
        self.copyText = { text }
        self.resetDelayMs = resetDelayMs
        self.label = label
    }

    init(copyText: @escaping () -> String?, resetDelayMs: Int = 1_400, @ViewBuilder label: @escaping (_ copied: Bool) -> Label) {
        self.copyText = copyText
        self.resetDelayMs = resetDelayMs
        self.label = label
    }

    init(onCopy: @escaping () -> Void, resetDelayMs: Int = 1_400, @ViewBuilder label: @escaping (_ copied: Bool) -> Label) {
        self.copyText = { nil }
        self.onCopyOverride = onCopy
        self.resetDelayMs = resetDelayMs
        self.label = label
    }

    var body: some View {
        Button {
            if let onCopyOverride {
                onCopyOverride()
            } else if let value = copyText(), !value.isEmpty {
                UIPasteboard.general.string = value
            } else {
                return
            }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            copied = true
            Task {
                try? await Task.sleep(for: .milliseconds(resetDelayMs))
                await MainActor.run { copied = false }
            }
        } label: {
            label(copied)
        }
    }
}

/// Compact 24×24 circular Mono icon action button (`ChatQueueBarView`, `ChatScheduledSendView`, etc.).
struct VelaCircleIconButton: View {
    let systemImage: String
    var fontWeight: Font.Weight = .bold
    var size: CGFloat = 24
    var fill: Color? = nil
    var disabled: Bool = false
    var dimmedOpacity: Double = 1
    let action: () -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        Button {
            guard !disabled else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            action()
        } label: {
            Image(systemName: systemImage)
                .font(.caption2.weight(fontWeight))
                .foregroundStyle(colors.inkSecondary)
                .frame(width: size, height: size)
                .background(fill ?? colors.surfaceSubtle, in: Circle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? dimmedOpacity : 1)
    }
}

/// Compact capsule "Send now" pill with inline busy spinner (`ChatQueueBarView`, `ChatScheduledSendView`).
struct VelaSendNowPillButton: View {
    let isBusy: Bool
    var disabled: Bool = false
    var prominent: Bool = false
    var verticalPadding: CGFloat = 4
    let action: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let isDisabled = isBusy || disabled
        Button {
            guard !isDisabled else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            action()
        } label: {
            HStack(spacing: 4) {
                if isBusy { ProgressView().controlSize(.mini) }
                Text(VelaL10n.r("Send now", locale: locale)).font(.caption2.weight(.semibold))
            }
            .foregroundStyle(prominent ? colors.onProminent : colors.ink)
            .padding(.horizontal, 9)
            .padding(.vertical, verticalPadding)
            .background(prominent ? colors.prominentFill : colors.surfaceSubtle, in: Capsule())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .opacity(prominent && isDisabled ? 0.45 : 1)
    }
}

/// Shared single-row inline prompt input + circular send button (`ProjectMainView`, `ProjectThreadSteerComposerView`).
struct VelaInlinePromptComposer: View {
    @Binding var draft: String
    let placeholder: LocalizedStringResource
    let isSubmitting: Bool
    let isDisabled: Bool
    var allowEmptySubmit: Bool = false
    let inputAccessibilityId: String
    let sendAccessibilityLabel: LocalizedStringResource
    let sendAccessibilityId: String
    let onSend: () -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let isEmpty = draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let sendDisabled = isSubmitting || isDisabled || (!allowEmptySubmit && isEmpty)

        HStack(alignment: .bottom, spacing: 8) {
            TextField(placeholder, text: $draft, axis: .vertical)
                .font(.callout)
                .lineLimit(1...4)
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .velaMonoCard(colors: colors, cornerRadius: 18, border: colors.hairlineStrong)
                .accessibilityIdentifier(inputAccessibilityId)

            Button(action: onSend) {
                Group {
                    if isSubmitting {
                        ProgressView().controlSize(.mini).tint(colors.onProminent)
                    } else {
                        Image(systemName: "arrow.up")
                            .font(.footnote.weight(.bold))
                            .foregroundStyle(colors.onProminent)
                    }
                }
                .frame(width: 36, height: 36)
                .background((!allowEmptySubmit && isEmpty) ? colors.inkTertiary : colors.prominentFill, in: Circle())
            }
            .buttonStyle(.plain)
            .disabled(sendDisabled)
            .accessibilityLabel(sendAccessibilityLabel)
            .accessibilityIdentifier(sendAccessibilityId)
        }
    }
}

/// Shared 2D-scrolling line-numbered monospace source viewer (`ArtifactDetailSheetView`, `ProjectLibraryPreviewSheet`).
struct VelaLineNumberedSourceView<Footer: View>: View {
    let lines: [String]
    var gutterWidth: CGFloat = 40
    var horizontalPadding: CGFloat = 12
    @ViewBuilder var footer: () -> Footer

    @Environment(\.colorScheme) private var colorScheme

    init(lines: [String], gutterWidth: CGFloat = 40, horizontalPadding: CGFloat = 12, @ViewBuilder footer: @escaping () -> Footer = { EmptyView() }) {
        self.lines = lines
        self.gutterWidth = gutterWidth
        self.horizontalPadding = horizontalPadding
        self.footer = footer
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        ScrollView([.vertical, .horizontal]) {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(Array(lines.enumerated()), id: \.offset) { idx, line in
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Text(verbatim: "\(idx + 1)").font(.system(size: 11, design: .monospaced)).monospacedDigit()
                            .foregroundStyle(colors.inkTertiary).frame(width: gutterWidth, alignment: .trailing)
                        Text(verbatim: line.isEmpty ? " " : line).font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(colors.ink).fixedSize(horizontal: true, vertical: false)
                    }
                    .padding(.horizontal, horizontalPadding).padding(.vertical, 1.5)
                }
                footer()
            }
            .frame(maxWidth: .infinity, alignment: .topLeading).padding(.vertical, 10)
        }
        .defaultScrollAnchor(.topLeading).textSelection(.enabled).frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Shared `[Messages | Session]` segmented switcher bar for `ProjectMainView` & `ProjectThreadDetailView`.
struct VelaConversationModeBar: View {
    @Binding var selection: ProjectConversationMode
    let accessibilityId: String

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        VStack(spacing: 0) {
            Picker(VelaL10n.r("Conversation view", locale: locale), selection: $selection) {
                Text(VelaL10n.r("Messages", locale: locale)).tag(ProjectConversationMode.messages)
                Text(VelaL10n.r("Session", locale: locale)).tag(ProjectConversationMode.session)
            }
            .pickerStyle(.segmented).padding(.horizontal, 16).padding(.vertical, 7)
            .accessibilityIdentifier(accessibilityId)
            Divider()
        }
        .background(VelaMonoColors.palette(for: colorScheme).canvas)
    }
}
#endif
