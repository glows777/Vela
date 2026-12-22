#if os(iOS)
import SwiftUI
import VelaProtocol

/// Canonical engine visual identity matching `apps/desktop/src/renderer/components/agent-icon.tsx`.
public enum EngineIconKind: String, CaseIterable, Sendable, Identifiable {
    case claude
    case codex
    case pi
    case agy
    case vela
    case shell

    public var id: String { rawValue }

    public static let agentEngines: [EngineIconKind] = [.claude, .codex, .pi, .agy, .vela]

    public var displayName: String {
        switch self {
        case .claude: "Claude Code"
        case .codex: "Codex"
        case .pi: "pi"
        case .agy: "Antigravity"
        case .vela: "Vela"
        case .shell: VelaL10n.tr("Terminal")
        }
    }

    public static func resolve(_ raw: String?) -> EngineIconKind {
        guard let normalized = HerdrEngine.normalize(raw) else { return .shell }
        switch normalized {
        case "claude": return .claude
        case "codex": return .codex
        case "pi": return .pi
        case "agy": return .agy
        case "vela": return .vela
        default: return .shell
        }
    }
}

/// Brand vector marks converted verbatim from `apps/desktop/src/assets/agents/{claude,codex,pi,antigravity}.svg`
/// plus Vela's geometric sail emblem, falling back to SF Symbol `terminal` for shells.
///
/// Third-party brand vector attributions (matching Desktop `agent-icon.tsx`):
/// - Claude, Codex, Antigravity paths: `lobehub/lobe-icons` (MIT)
/// - pi paths: `pi.dev/logo.svg` / `mariozechner/pi-mono` (MIT)
public struct EngineIcon: View {
    public let kind: EngineIconKind
    public var size: CGFloat
    public var monochrome: Bool

    public init(engine: String?, size: CGFloat = 18, monochrome: Bool = false) {
        self.kind = EngineIconKind.resolve(engine)
        self.size = size
        self.monochrome = monochrome
    }

    public init(kind: EngineIconKind, size: CGFloat = 18, monochrome: Bool = false) {
        self.kind = kind
        self.size = size
        self.monochrome = monochrome
    }

    public var body: some View {
        Group {
            switch kind {
            case .claude:
                claudeIcon
            case .codex:
                codexIcon
            case .pi:
                piIcon
            case .agy:
                antigravityIcon
            case .vela:
                velaIcon
            case .shell:
                Image(systemName: "terminal")
                    .font(.system(size: size * 0.78, weight: .semibold))
                    .foregroundStyle(monochrome ? AnyShapeStyle(.primary) : AnyShapeStyle(.secondary))
            }
        }
        .frame(width: size, height: size)
        .accessibilityLabel(kind.displayName)
    }

    @ViewBuilder
    private var claudeIcon: some View {
        let shape = SVGPathShape(pathData: EngineVectorPaths.claude, viewBox: CGRect(x: 0, y: 0, width: 24, height: 24))
        if monochrome {
            shape.fill(.primary)
        } else {
            shape.fill(Color(red: 0.851, green: 0.467, blue: 0.341)) // #D97757
        }
    }

    @ViewBuilder
    private var codexIcon: some View {
        let shape = SVGPathShape(
            pathData: EngineVectorPaths.codex,
            viewBox: CGRect(x: 2.5, y: 2.5, width: 19, height: 19)
        )
        let style = FillStyle(eoFill: true)
        if monochrome {
            shape.fill(.primary, style: style)
        } else {
            shape.fill(
                LinearGradient(
                    stops: [
                        .init(color: Color(red: 0.604, green: 0.549, blue: 1.0), location: 0.0),   // #9A8CFF
                        .init(color: Color(red: 0.420, green: 0.549, blue: 1.0), location: 0.5),   // #6B8CFF
                        .init(color: Color(red: 0.224, green: 0.255, blue: 1.0), location: 1.0),   // #3941FF
                    ],
                    startPoint: .top,
                    endPoint: .bottom
                ),
                style: style
            )
        }
    }

    @ViewBuilder
    private var piIcon: some View {
        let box = CGRect(x: 110, y: 110, width: 580, height: 580)
        ZStack {
            SVGPathShape(pathData: EngineVectorPaths.piTop, viewBox: box)
                .fill(monochrome ? AnyShapeStyle(.primary) : AnyShapeStyle(Color(red: 0.941, green: 0.565, blue: 0.510))) // #F09082
            SVGPathShape(pathData: EngineVectorPaths.piLeft, viewBox: box)
                .fill(monochrome ? AnyShapeStyle(.primary.opacity(0.75)) : AnyShapeStyle(Color(red: 0.302, green: 0.604, blue: 0.749))) // #4D9ABF
            SVGPathShape(pathData: EngineVectorPaths.piRight, viewBox: box)
                .fill(monochrome ? AnyShapeStyle(.primary.opacity(0.55)) : AnyShapeStyle(Color(red: 0.945, green: 0.745, blue: 0.345))) // #F1BE58
        }
    }

    @ViewBuilder
    private var antigravityIcon: some View {
        let silhouette = SVGPathShape(
            pathData: EngineVectorPaths.antigravity,
            viewBox: CGRect(x: 0, y: 0, width: 24, height: 24)
        )
        if monochrome {
            silhouette.fill(.primary)
        } else {
            ZStack {
                LinearGradient(
                    colors: [
                        Color(red: 1.000, green: 0.894, blue: 0.196), // #FFE432
                        Color(red: 0.000, green: 0.725, blue: 0.361), // #00B95C
                        Color(red: 0.192, green: 0.525, blue: 1.000), // #3186FF
                    ],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                )
                RadialGradient(
                    colors: [
                        Color(red: 0.988, green: 0.255, blue: 0.239), // #FC413D
                        Color(red: 0.988, green: 0.255, blue: 0.239).opacity(0),
                    ],
                    center: UnitPoint(x: 0.86, y: 0.22),
                    startRadius: 0,
                    endRadius: size * 0.72
                )
            }
            .mask(silhouette)
        }
    }

    @ViewBuilder
    private var velaIcon: some View {
        let primarySail = VelaPrimarySailShape()
        let secondarySail = VelaSecondarySailShape()
        ZStack {
            if monochrome {
                primarySail.fill(.primary)
                secondarySail.fill(.primary.opacity(0.55))
            } else {
                primarySail.fill(
                    LinearGradient(
                        colors: [
                            Color(red: 0.094, green: 0.435, blue: 0.341), // Luminous Vela pine-emerald
                            Color(red: 0.204, green: 0.827, blue: 0.600), // Vela live emerald #34D399
                        ],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                )
                secondarySail.fill(Color(red: 0.910, green: 0.388, blue: 0.255)) // Vela paper-press signal vermilion
            }
        }
    }
}

/// Primary billowing sail forming the left/main silhouette of the Vela emblem.
public struct VelaPrimarySailShape: Shape, Sendable {
    public init() {}

    public func path(in rect: CGRect) -> Path {
        let w = rect.width
        let h = rect.height
        var path = Path()
        path.move(to: CGPoint(x: rect.minX + w * 0.50, y: rect.minY + h * 0.08))
        path.addCurve(
            to: CGPoint(x: rect.minX + w * 0.14, y: rect.minY + h * 0.82),
            control1: CGPoint(x: rect.minX + w * 0.26, y: rect.minY + h * 0.30),
            control2: CGPoint(x: rect.minX + w * 0.14, y: rect.minY + h * 0.56)
        )
        path.addLine(to: CGPoint(x: rect.minX + w * 0.50, y: rect.minY + h * 0.74))
        path.closeSubpath()
        return path
    }
}

/// Secondary crisp jib sail and horizon keel completing the Vela emblem.
public struct VelaSecondarySailShape: Shape, Sendable {
    public init() {}

    public func path(in rect: CGRect) -> Path {
        let w = rect.width
        let h = rect.height
        var path = Path()
        path.move(to: CGPoint(x: rect.minX + w * 0.57, y: rect.minY + h * 0.24))
        path.addCurve(
            to: CGPoint(x: rect.minX + w * 0.88, y: rect.minY + h * 0.78),
            control1: CGPoint(x: rect.minX + w * 0.76, y: rect.minY + h * 0.40),
            control2: CGPoint(x: rect.minX + w * 0.86, y: rect.minY + h * 0.59)
        )
        path.addLine(to: CGPoint(x: rect.minX + w * 0.57, y: rect.minY + h * 0.74))
        path.closeSubpath()

        // Horizon hull line
        path.move(to: CGPoint(x: rect.minX + w * 0.16, y: rect.minY + h * 0.87))
        path.addLine(to: CGPoint(x: rect.minX + w * 0.84, y: rect.minY + h * 0.87))
        path.addLine(to: CGPoint(x: rect.minX + w * 0.76, y: rect.minY + h * 0.94))
        path.addLine(to: CGPoint(x: rect.minX + w * 0.24, y: rect.minY + h * 0.94))
        path.closeSubpath()
        return path
    }
}

/// Verbatim SVG vector paths extracted from `apps/desktop/src/assets/agents/`.
public enum EngineVectorPaths {
    public static let claude =
        "M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"

    public static let codex =
        "M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388zm3.482 10.565a.637.637 0 000 1.272h3.636a.637.637 0 100-1.272h-3.636zM8.462 9.23a.637.637 0 00-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 101.095.649l1.454-2.455a.636.636 0 00.005-.64L8.462 9.23z"

    public static let piTop = "M165.29 165.29H517.36V400H400V282.65H165.29Z"
    public static let piLeft = "M165.29 282.65H282.65V400H400V517.36H282.65V634.72H165.29Z"
    public static let piRight = "M517.36 400H634.72V634.72H517.36Z"

    public static let antigravity =
        "M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z"
}
#endif
