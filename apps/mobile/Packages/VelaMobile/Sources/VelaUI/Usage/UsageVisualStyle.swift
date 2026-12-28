#if os(iOS)
import SwiftUI
import VelaProtocol

/// Editorial Mono chart colors, quota warning tone, and canonical bounce-free
/// motion parity for iOS 26 `UsageView`.
enum UsageVisualStyle {
    /// Matches Desktop `velaMotion` critically damped spring (`220ms`, `bounce: 0`).
    static func snappyAnimation(reduced: Bool) -> Animation? {
        reduced ? nil : .snappy(duration: 0.22, extraBounce: 0)
    }

    /// Calm editorial engine palette aligned 1:1 with Desktop Mono Light / OLED Dark.
    static func engineColor(_ engine: UsageEngine, colorScheme: ColorScheme) -> Color {
        switch (engine, colorScheme) {
        case (.claude, .dark): Color(red: 0.875, green: 0.518, blue: 0.392)
        case (.claude, _): Color(red: 0.784, green: 0.392, blue: 0.275)
        case (.codex, .dark): Color(red: 0.863, green: 0.863, blue: 0.886)
        case (.codex, _): Color(red: 0.125, green: 0.125, blue: 0.141)
        case (.agy, .dark): Color(red: 0.439, green: 0.655, blue: 0.800)
        case (.agy, _): Color(red: 0.235, green: 0.431, blue: 0.561)
        case (.vela, .dark): Color(red: 0.408, green: 0.749, blue: 0.620)
        case (.vela, _): Color(red: 0.165, green: 0.451, blue: 0.361)
        case (.pi, .dark): Color(red: 0.769, green: 0.663, blue: 0.490)
        case (.pi, _): Color(red: 0.608, green: 0.510, blue: 0.365)
        case (.aux, .dark): Color(red: 0.557, green: 0.557, blue: 0.588)
        case (.aux, _): Color(red: 0.494, green: 0.494, blue: 0.525)
        }
    }

    /// WCAG AA amber warning tone (`#9A580B` = 5.56:1 on white; `#E8B566` on dark surface).
    static func warningColor(colorScheme: ColorScheme) -> Color {
        colorScheme == .dark
            ? Color(red: 0.910, green: 0.710, blue: 0.400)
            : Color(red: 0.604, green: 0.345, blue: 0.043)
    }

    static func quotaColor(
        remainingPercent: Int,
        colors: VelaMonoColors,
        colorScheme: ColorScheme
    ) -> Color {
        switch UsageFormatters.quotaHealth(remainingPercent: remainingPercent) {
        case .critical: colors.blocked
        case .warning: warningColor(colorScheme: colorScheme)
        case .healthy: colors.live
        }
    }

    static func cacheColor(
        rate: Double,
        totalTokens: Int,
        colors: VelaMonoColors
    ) -> Color {
        switch UsageFormatters.cacheHealth(rate: rate, totalTokens: totalTokens) {
        case .healthy: colors.live
        case .low: colors.blocked
        case .mid, .empty: colors.ink
        }
    }
}

struct UsageEngineIconView: View {
    let engine: UsageEngine
    var size: CGFloat = 16

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        if engine == .aux {
            Image(systemName: "sparkles")
                .font(.system(size: size * 0.78, weight: .semibold))
                .foregroundStyle(VelaMonoColors.palette(for: colorScheme).inkSecondary)
                .frame(width: size, height: size)
        } else {
            EngineIcon(engine: engine.rawValue, size: size)
        }
    }
}

extension View {
    func usageMonoCard(colors: VelaMonoColors, padding: CGFloat = 14) -> some View {
        self
            .padding(padding)
            .background(colors.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .stroke(colors.hairline, lineWidth: 0.75)
            )
    }
}
#endif
