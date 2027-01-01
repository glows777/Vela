#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Shared dark-tinted Liquid Glass primitives for Remote Screen overlays so monochrome
/// controls stay crisp over both light and dark remote macOS desktops without code duplication.
enum ScreenGlassTokens {
    static let backdrop = Color(red: 0.08, green: 0.08, blue: 0.095)
    static let backdropOpacity: Double = 0.78
    static let highContrastBackdropOpacity: Double = 0.90
    static let hairlineOpacity: Double = 0.14
    static let orbHairlineOpacity: Double = 0.26
    static let orbIdleOpacity: Double = 0.72
    static let colors = VelaMonoColors.palette(for: .dark)
    static let barHeight: CGFloat = 40
    static let keyWidth: CGFloat = 34
}

extension View {
    /// Applies Vela's dark-backed iOS 26 Liquid Glass surface for floating remote-screen controls.
    func screenGlassSurface<S: InsettableShape>(
        _ shape: S,
        interactive: Bool = false,
        backdropOpacity: Double = ScreenGlassTokens.backdropOpacity,
        hairlineOpacity: Double = ScreenGlassTokens.hairlineOpacity
    ) -> some View {
        self
            .background(ScreenGlassTokens.backdrop.opacity(backdropOpacity), in: shape)
            .glassEffect(interactive ? .regular.interactive() : .regular, in: shape)
            .overlay(
                shape.strokeBorder(Color.white.opacity(hairlineOpacity), lineWidth: 0.75)
                    .allowsHitTesting(false)
            )
            .environment(\.colorScheme, .dark)
    }

    func screenGlassCapsule(interactive: Bool = false) -> some View {
        screenGlassSurface(Capsule(), interactive: interactive)
    }
}

/// Shared monochrome circular/compact icon button for top bar & quick-row controls.
struct ScreenGlassIconButton: View {
    let systemImage: String
    let accessibilityLabel: LocalizedStringResource
    var accessibilityId: String? = nil
    var tint: Color = ScreenGlassTokens.colors.ink
    var isActive: Bool = false
    var activeFill: Color = Color.white.opacity(0.22)
    var isDisabled: Bool = false
    var size: CGFloat = 34
    let action: () -> Void

    var body: some View {
        Button {
            guard !isDisabled else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            action()
        } label: {
            Image(systemName: systemImage)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(isDisabled ? ScreenGlassTokens.colors.inkTertiary : tint)
                .frame(width: size, height: size)
                .background(isActive ? activeFill : .clear, in: Circle())
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .accessibilityLabel(accessibilityLabel)
        .optionalAccessibilityIdentifier(accessibilityId)
    }
}

/// Compact pill key used in `ScreenQuickRow` for keys, arrows, and sticky modifiers.
struct ScreenQuickKeyButton<Label: View>: View {
    let accessibilityLabel: LocalizedStringResource
    var accessibilityId: String? = nil
    var minWidth: CGFloat = ScreenGlassTokens.keyWidth
    var isHighlighted: Bool = false
    var isLocked: Bool = false
    var isDisabled: Bool = false
    let action: () -> Void
    @ViewBuilder let label: () -> Label

    var body: some View {
        Button {
            guard !isDisabled else { return }
            UISelectionFeedbackGenerator().selectionChanged()
            action()
        } label: {
            label()
                .font(.footnote.weight(.semibold))
                .foregroundStyle(foregroundColor)
                .frame(minWidth: minWidth, minHeight: ScreenGlassTokens.barHeight, maxHeight: ScreenGlassTokens.barHeight)
                .padding(.horizontal, 4)
                .background {
                    if isLocked {
                        Capsule().fill(Color.white).padding(4)
                    } else if isHighlighted {
                        Capsule().fill(Color.white.opacity(0.24)).padding(4)
                    }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .accessibilityLabel(accessibilityLabel)
        .optionalAccessibilityIdentifier(accessibilityId)
    }

    private var foregroundColor: Color {
        if isDisabled { return ScreenGlassTokens.colors.inkTertiary }
        if isLocked { return Color.black }
        return ScreenGlassTokens.colors.ink
    }
}

/// Crisp monochrome macOS-proportion arrow cursor rendered over the stage in Trackpad mode.
struct ScreenMonoCursor: View {
    var height: CGFloat = 20

    var body: some View {
        let shape = ArrowShape()
        ZStack(alignment: .topLeading) {
            shape.stroke(Color.white, style: StrokeStyle(lineWidth: 2.2, lineJoin: .round))
            shape.fill(Color.black)
        }
        .frame(width: height * ArrowShape.aspect, height: height, alignment: .topLeading)
        .shadow(color: .black.opacity(0.45), radius: 1.8, x: 0, y: 1)
        .allowsHitTesting(false)
        .accessibilityElement(children: .ignore)
    }

    private struct ArrowShape: Shape {
        static let aspect: CGFloat = 10.8 / 17.3

        func path(in rect: CGRect) -> Path {
            let s = rect.height / 17.3
            let pts: [(CGFloat, CGFloat)] = [
                (0, 0), (0, 15.4), (3.7, 12.0), (6.0, 17.3), (8.3, 16.3), (6.0, 11.1), (10.8, 11.1),
            ]
            var path = Path()
            path.move(to: CGPoint(x: rect.minX, y: rect.minY))
            for (x, y) in pts.dropFirst() {
                path.addLine(to: CGPoint(x: rect.minX + x * s, y: rect.minY + y * s))
            }
            path.closeSubpath()
            return path
        }
    }
}

/// Shared quality-tier localization helper for menus and badges.
extension ScreenQualityTier {
    func localizedTitle(locale: Locale = .current) -> String {
        switch self {
        case .saver: VelaL10n.tr("Data Saver", locale: locale)
        case .balanced: VelaL10n.tr("Balanced", locale: locale)
        case .high: VelaL10n.tr("High", locale: locale)
        }
    }

    var specSummary: String {
        let mbps = kbps >= 1000
            ? (kbps % 1000 == 0 ? "\(kbps / 1000) Mbps" : String(format: "%.1f Mbps", Double(kbps) / 1000.0))
            : "\(kbps) kbps"
        return "\(maxShort)p · \(fps) fps · \(mbps)"
    }
}

extension ScreenTouchMode {
    func localizedTitle(locale: Locale = .current) -> String {
        switch self {
        case .trackpad: VelaL10n.tr("Trackpad", locale: locale)
        case .direct: VelaL10n.tr("Direct Touch", locale: locale)
        }
    }
}
#endif
