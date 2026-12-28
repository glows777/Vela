#if os(iOS)
import SwiftUI
import VelaProtocol

/// Pack A (Print & Signal) 6-state semantic status mark matching
/// `apps/desktop/src/renderer/ui/status-mark.tsx`, adapted cleanly to Mono Light / OLED Dark
/// with `accessibilityReduceMotion` support.
public struct VelaStatusMark: View {
    public let state: HerdrStatusMarkState
    public var size: CGFloat

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduced

    public init(state: HerdrStatusMarkState, size: CGFloat = 14) {
        self.state = state
        self.size = size
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        Group {
            switch state {
            case .thinking:
                ThinkingMatrixMark(color: colors.live, size: size, reduced: reduced)
            case .working:
                WorkingArcMark(color: colors.live, size: size, reduced: reduced)
            case .blocked:
                BlockedRingMark(color: colors.blocked, size: size, reduced: reduced)
            case .thought:
                ThoughtSparkMark(color: colors.inkTertiary, size: size)
            case .done:
                DoneCheckMark(color: colors.live, size: size)
            case .loading:
                WorkingArcMark(color: colors.inkTertiary, size: size, reduced: reduced)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

private struct ThinkingMatrixMark: View {
    let color: Color
    let size: CGFloat
    let reduced: Bool

    var body: some View {
        if reduced {
            matrix(phase: 0)
        } else {
            TimelineView(.periodic(from: .now, by: 0.12)) { context in
                let step = Int(context.date.timeIntervalSinceReferenceDate / 0.12) % 8
                matrix(phase: step)
            }
        }
    }

    private func matrix(phase: Int) -> some View {
        let dot = max(1.8, size * 0.2)
        let spacing = max(1.0, (size - dot * 3) / 2.2)
        return VStack(spacing: spacing) {
            ForEach(0..<3, id: \.self) { row in
                HStack(spacing: spacing) {
                    ForEach(0..<3, id: \.self) { col in
                        let diag = row + col
                        let dist = abs(((phase % 5) - diag))
                        let opacity: Double = reduced ? 0.65 : (dist == 0 ? 1.0 : (dist == 1 ? 0.55 : 0.22))
                        Circle()
                            .fill(color.opacity(opacity))
                            .frame(width: dot, height: dot)
                    }
                }
            }
        }
    }
}

private struct WorkingArcMark: View {
    let color: Color
    let size: CGFloat
    let reduced: Bool

    var body: some View {
        if reduced {
            arcView(degrees: 0)
        } else {
            TimelineView(.periodic(from: .now, by: 1.0 / 30.0)) { context in
                let cycle = context.date.timeIntervalSinceReferenceDate
                    .truncatingRemainder(dividingBy: 0.9)
                let normalized = cycle >= 0 ? cycle : cycle + 0.9
                arcView(degrees: (normalized / 0.9) * 360.0)
            }
        }
    }

    private func arcView(degrees: Double) -> some View {
        let inner = max(4, size - 2)
        return ZStack {
            Circle()
                .stroke(color.opacity(0.22), lineWidth: 1.5)
                .frame(width: inner, height: inner)
            Circle()
                .trim(from: 0, to: 0.34)
                .stroke(color, style: StrokeStyle(lineWidth: 1.7, lineCap: .round))
                .frame(width: inner, height: inner)
                .rotationEffect(.degrees(degrees), anchor: .center)
        }
        .frame(width: size, height: size)
    }
}

private struct BlockedRingMark: View {
    let color: Color
    let size: CGFloat
    let reduced: Bool

    @State private var pulsing = false

    var body: some View {
        ZStack {
            Circle()
                .stroke(color.opacity(pulsing && !reduced ? 0.35 : 0.72), lineWidth: 1.35)
                .scaleEffect(pulsing && !reduced ? 1.12 : 0.96)
                .animation(
                    reduced ? nil : .easeInOut(duration: 1.15).repeatForever(autoreverses: true),
                    value: pulsing
                )
            Circle()
                .fill(color)
                .frame(width: size * 0.42, height: size * 0.42)
        }
        .padding(1)
        .onAppear {
            if !reduced { pulsing = true }
        }
        .onChange(of: reduced) { _, isReduced in
            pulsing = !isReduced
        }
    }
}

private struct ThoughtSparkMark: View {
    let color: Color
    let size: CGFloat

    var body: some View {
        SparkShape()
            .stroke(color, style: StrokeStyle(lineWidth: 1.25, lineJoin: .round))
            .padding(1)
    }

    private struct SparkShape: Shape {
        func path(in rect: CGRect) -> Path {
            let cx = rect.midX
            let cy = rect.midY
            let r = min(rect.width, rect.height) * 0.46
            var p = Path()
            p.move(to: CGPoint(x: cx, y: cy - r))
            p.addQuadCurve(to: CGPoint(x: cx + r, y: cy), control: CGPoint(x: cx + r * 0.12, y: cy - r * 0.12))
            p.addQuadCurve(to: CGPoint(x: cx, y: cy + r), control: CGPoint(x: cx + r * 0.12, y: cy + r * 0.12))
            p.addQuadCurve(to: CGPoint(x: cx - r, y: cy), control: CGPoint(x: cx - r * 0.12, y: cy + r * 0.12))
            p.addQuadCurve(to: CGPoint(x: cx, y: cy - r), control: CGPoint(x: cx - r * 0.12, y: cy - r * 0.12))
            p.closeSubpath()
            return p
        }
    }
}

private struct DoneCheckMark: View {
    let color: Color
    let size: CGFloat

    var body: some View {
        CheckShape()
            .stroke(color, style: StrokeStyle(lineWidth: 1.7, lineCap: .round, lineJoin: .round))
            .padding(1)
    }

    private struct CheckShape: Shape {
        func path(in rect: CGRect) -> Path {
            var p = Path()
            p.move(to: CGPoint(x: rect.minX + rect.width * 0.18, y: rect.minY + rect.height * 0.54))
            p.addLine(to: CGPoint(x: rect.minX + rect.width * 0.42, y: rect.minY + rect.height * 0.76))
            p.addLine(to: CGPoint(x: rect.minX + rect.width * 0.84, y: rect.minY + rect.height * 0.26))
            return p
        }
    }
}

/// Subtle muted row indicator for sessions with active `/goal` or `/loop` schedules
/// whose auto-sleep timer is paused.
public struct VelaOngoingRowBadge: View {
    public let ongoing: HerdrOngoingState

    @Environment(\.colorScheme) private var colorScheme

    public init(ongoing: HerdrOngoingState) {
        self.ongoing = ongoing
    }

    public var body: some View {
        if ongoing.blocksAutoSleep {
            let colors = VelaMonoColors.palette(for: colorScheme)
            let isGoal = ongoing.goal?.status == .active
            Image(systemName: isGoal ? "target" : "repeat")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(colors.inkTertiary)
                .accessibilityLabel(
                    isGoal
                        ? VelaL10n.r("Active /goal, auto-sleep paused")
                        : VelaL10n.r("Active /loop schedule, auto-sleep paused")
                )
        }
    }
}
#endif
