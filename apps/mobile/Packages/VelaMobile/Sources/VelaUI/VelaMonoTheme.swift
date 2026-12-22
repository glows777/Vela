#if os(iOS)
import SwiftUI
import UIKit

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

public struct VelaMonoWordmark: View {
    public var size: CGFloat

    public init(size: CGFloat = 20) {
        self.size = size
    }

    public var body: some View {
        Text(verbatim: "VELA")
            .font(.custom("BarlowCondensed-ExtraBold", fixedSize: size))
            .tracking(0.6)
            .accessibilityLabel(Text(verbatim: "Vela"))
    }
}

// MARK: - Native iOS 26 Liquid Glass Modifiers

public extension View {
    func velaGlassCapsule(interactive: Bool = true) -> some View {
        self.glassEffect(interactive ? .regular.interactive() : .regular, in: .capsule)
    }

    func velaGlassCard(cornerRadius: CGFloat = 22, interactive: Bool = false) -> some View {
        self.glassEffect(
            interactive ? .regular.interactive() : .regular,
            in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        )
    }

    func velaConcentricGlass(interactive: Bool = false) -> some View {
        self.glassEffect(
            interactive ? .regular.interactive() : .regular,
            in: ConcentricRectangle()
        )
    }
}
#endif
