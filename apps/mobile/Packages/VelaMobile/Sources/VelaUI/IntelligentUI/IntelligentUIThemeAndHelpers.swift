#if os(iOS)
import SwiftUI
import VelaProtocol

// MARK: - Semantic Palette & Layout Helpers for Intelligent UI Native SwiftUI Primitives

struct VelaUiPalette: Sendable {
    let colors: VelaMonoColors
    let colorScheme: ColorScheme
    let warning: Color
    let warningSoft: Color
    let warningRing: Color
    let selectedFill: Color
    let chart1: Color
    let chart2: Color
    let chart3: Color
    let chart4: Color

    static func forScheme(_ scheme: ColorScheme) -> VelaUiPalette {
        let colors = VelaMonoColors.palette(for: scheme)
        if scheme == .dark {
            let warn = Color(red: 0.980, green: 0.800, blue: 0.082)
            return VelaUiPalette(
                colors: colors,
                colorScheme: scheme,
                warning: warn,
                warningSoft: warn.opacity(0.14),
                warningRing: warn.opacity(0.32),
                selectedFill: Color(red: 0.153, green: 0.153, blue: 0.169),
                chart1: colors.ink,
                chart2: colors.live,
                chart3: colors.blocked,
                chart4: colors.inkSecondary
            )
        } else {
            let warn = Color(red: 0.631, green: 0.384, blue: 0.027)
            return VelaUiPalette(
                colors: colors,
                colorScheme: scheme,
                warning: warn,
                warningSoft: warn.opacity(0.11),
                warningRing: warn.opacity(0.28),
                selectedFill: Color(red: 0.906, green: 0.906, blue: 0.925),
                chart1: colors.ink,
                chart2: colors.live,
                chart3: colors.blocked,
                chart4: colors.inkSecondary
            )
        }
    }

    func foreground(for tone: VelaUiTone?) -> Color {
        switch tone ?? .neutral {
        case .neutral: colors.ink
        case .muted: colors.inkSecondary
        case .accent, .danger: colors.blocked
        case .positive: colors.live
        case .warning: warning
        }
    }

    func softBackground(for tone: VelaUiTone?) -> Color {
        switch tone ?? .neutral {
        case .neutral: colors.surface
        case .muted: colors.surfaceSubtle
        case .accent, .danger: colors.blockedSoft
        case .positive: colors.liveSoft
        case .warning: warningSoft
        }
    }

    func borderColor(for tone: VelaUiTone?) -> Color {
        switch tone ?? .neutral {
        case .neutral, .muted: colors.hairlineStrong
        case .accent, .danger: colors.blockedRing
        case .positive: colors.live.opacity(0.30)
        case .warning: warningRing
        }
    }

    /// Resolves ONLY allowlisted semantic SVG colors; rejects arbitrary hex/rgb/url strings.
    func svgColor(_ raw: String?) -> Color? {
        guard let raw, let token = VelaUiSvgColor(rawValue: raw) else { return nil }
        switch token {
        case .none: return Color.clear
        case .ink: return colors.ink
        case .muted: return colors.inkSecondary
        case .subtle: return colors.inkTertiary
        case .surface: return colors.surfaceSubtle
        case .paper: return colors.surface
        case .hairline: return colors.hairlineStrong
        case .accent, .danger: return colors.blocked
        case .done, .positive: return colors.live
        case .warning: return warning
        case .chart1: return chart1
        case .chart2: return chart2
        case .chart3: return chart3
        case .chart4: return chart4
        }
    }

    func chartColor(index: Int, tone: VelaUiTone?, svgToken: String?) -> Color {
        if let resolved = svgColor(svgToken), svgToken != "none" {
            return resolved
        }
        if let tone {
            return foreground(for: tone)
        }
        let seriesColors = [chart1, chart2, chart3, chart4]
        return seriesColors[index % seriesColors.count]
    }
}

func velaUiSpacing(for gap: String?, default defaultGap: VelaUiGap = .md) -> CGFloat {
    switch VelaUiGap(rawValue: gap ?? "") ?? defaultGap {
    case .sm: 8
    case .md: 12
    case .lg: 16
    }
}

func velaUiTone(_ raw: String?) -> VelaUiTone? {
    guard let raw else { return nil }
    return VelaUiTone(rawValue: raw)
}

typealias VelaUiDispatch = (String, [VelaUiPropValue]) -> Void

// MARK: - Streaming Reveal Motion (Strictly 0ms on History & Reduce Motion)

private struct VelaUiStreamingRevealKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var velaUiStreamingReveal: Bool {
        get { self[VelaUiStreamingRevealKey.self] }
        set { self[VelaUiStreamingRevealKey.self] = newValue }
    }
}

enum VelaUiMotion {
    static func revealAnimation(enabled: Bool) -> Animation? {
        enabled ? .snappy(duration: 0.22, extraBounce: 0) : nil
    }

    static func revealTransition(enabled: Bool) -> AnyTransition {
        enabled
            ? .asymmetric(
                insertion: .opacity.combined(with: .offset(y: 4)),
                removal: .identity
            )
            : .identity
    }
}

// MARK: - Wrapping Horizontal Flow Layout for `<Row wrap>`

struct VelaUiFlowLayout: Layout {
    var spacing: CGFloat = 8
    var lineSpacing: CGFloat = 8

    func sizeThatFits(
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var currentX: CGFloat = 0
        var currentY: CGFloat = 0
        var lineHeight: CGFloat = 0
        var maxUsedWidth: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if currentX > 0 && currentX + spacing + size.width > maxWidth {
                currentY += lineHeight + lineSpacing
                currentX = 0
                lineHeight = 0
            }
            if currentX > 0 { currentX += spacing }
            currentX += size.width
            lineHeight = max(lineHeight, size.height)
            maxUsedWidth = max(maxUsedWidth, currentX)
        }

        return CGSize(
            width: maxWidth.isFinite ? min(maxWidth, maxUsedWidth) : maxUsedWidth,
            height: currentY + lineHeight
        )
    }

    func placeSubviews(
        in bounds: CGRect,
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) {
        var currentX = bounds.minX
        var currentY = bounds.minY
        var lineHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if currentX > bounds.minX && currentX + spacing + size.width > bounds.maxX {
                currentY += lineHeight + lineSpacing
                currentX = bounds.minX
                lineHeight = 0
            }
            if currentX > bounds.minX { currentX += spacing }
            subview.place(
                at: CGPoint(x: currentX, y: currentY),
                anchor: .topLeading,
                proposal: ProposedViewSize(size)
            )
            currentX += size.width
            lineHeight = max(lineHeight, size.height)
        }
    }
}
#endif
