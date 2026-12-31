#if os(iOS)
import SwiftUI
import VelaProtocol

/// Native iOS 26 quiet live turn status indicator, completion note, and zero-swallow
/// error banner for Projects v3 `Messages` mode (`ProjectMessageStreamView`).
struct ProjectTurnStatusBannerView: View {
    let target: String
    let turnStatus: ProjectTurnStatus?
    let terminal: HerdrTerminal?
    let isSnoozed: Bool
    let isDisconnected: Bool
    let lastMessageIsAgent: Bool
    let onRetry: (() -> Void)?
    let onOpenSession: (() -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @State private var dismissedErrorKey: String?

    private var isChannel: Bool {
        target == ProjectsMessagesHelpers.channelTarget
    }

    private var isTerminalWorking: Bool {
        ProjectsMessagesHelpers.isTerminalWorkingAfterTurnStatus(
            turnStatus: turnStatus,
            terminal: terminal
        )
    }

    private var isTurnStatusActive: Bool {
        if let phase = turnStatus?.phase {
            return phase == .waking || phase == .working || phase == .nudging
        }
        return false
    }

    private var activePhase: ProjectTurnPhase? {
        if isTurnStatusActive, let phase = turnStatus?.phase {
            return phase
        }
        return isTerminalWorking ? .working : nil
    }

    private var activeStartedAtMs: Int64? {
        if isTurnStatusActive {
            if let started = turnStatus?.startedAt {
                return Int64(started)
            }
            if isTerminalWorking, let ms = terminal?.statusMs {
                return ms
            }
            return nil
        }
        if isTerminalWorking, let ms = terminal?.statusMs {
            return ms
        }
        return nil
    }

    private var activeErrorKey: String? {
        if let turnStatus, turnStatus.phase == .error {
            return "turn:\(turnStatus.projectSlug):\(turnStatus.target):\(turnStatus.updatedAt)"
        }
        if !isSnoozed && !isDisconnected,
           terminal?.isLive == true,
           terminal?.status?.state == "error" {
            let msg = terminal?.status?.msg ?? terminal?.status?.title ?? ""
            return "term:\(terminal?.address ?? ""):\(terminal?.turn ?? 0):\(msg)"
        }
        return nil
    }

    private var activeErrorDetail: String? {
        if let turnStatus, turnStatus.phase == .error {
            let raw = turnStatus.error?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return raw.isEmpty ? VelaL10n.tr("Something went wrong while running this turn.", locale: locale) : raw
        }
        if !isSnoozed && !isDisconnected,
           terminal?.isLive == true,
           terminal?.status?.state == "error" {
            let parts = [terminal?.status?.msg, terminal?.status?.title]
                .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
            return parts.isEmpty
                ? VelaL10n.tr("Something went wrong while running this turn.", locale: locale)
                : parts.joined(separator: " — ")
        }
        return nil
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        VStack(alignment: .leading, spacing: 6) {
            if let phase = activePhase {
                activeStatusRow(phase: phase, colors: colors)
            } else if let errorKey = activeErrorKey, errorKey != dismissedErrorKey, let detail = activeErrorDetail {
                errorAlertCard(detail: detail, errorKey: errorKey, colors: colors)
            } else if let turnStatus {
                switch turnStatus.phase {
                case .holding:
                    holdingRow(colors: colors)
                case .silent:
                    silentRow(durationMs: turnStatus.durationMs, colors: colors)
                case .completed:
                    if lastMessageIsAgent, let dur = turnStatus.durationMs, dur >= 1_000 {
                        completedDivider(durationMs: dur, colors: colors)
                    }
                default:
                    EmptyView()
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, hasVisibleContent ? 4 : 0)
    }

    private var hasVisibleContent: Bool {
        if activePhase != nil { return true }
        if let errorKey = activeErrorKey, errorKey != dismissedErrorKey { return true }
        guard let turnStatus else { return false }
        switch turnStatus.phase {
        case .holding, .silent:
            return true
        case .completed:
            return lastMessageIsAgent && (turnStatus.durationMs ?? 0) >= 1_000
        default:
            return false
        }
    }

    private func activeStatusRow(phase: ProjectTurnPhase, colors: VelaMonoColors) -> some View {
        let label = activeLabel(for: phase)
        return TimelineView(.periodic(from: .now, by: 1)) { context in
            HStack(spacing: 8) {
                VelaStatusDot(state: .live, size: 7)
                Text(verbatim: label)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(1)
                if let startedAtMs = activeStartedAtMs {
                    let elapsedMs = max(0, Int(context.date.timeIntervalSince1970 * 1000) - Int(startedAtMs))
                    Text(verbatim: "· \(formatElapsed(elapsedMs))")
                        .font(.caption2.monospaced())
                        .monospacedDigit()
                        .foregroundStyle(colors.inkTertiary)
                }
                Spacer(minLength: 4)
            }
            .padding(.vertical, 2)
            .accessibilityIdentifier("projectTurnStatus_\(phase.rawValue)")
        }
    }

    private func holdingRow(colors: VelaMonoColors) -> some View {
        HStack(spacing: 6) {
            VelaStatusDot(state: .idle, size: 6)
            Text(VelaL10n.r("Holding updates · will summarize shortly", locale: locale))
                .font(.caption2)
                .foregroundStyle(colors.inkTertiary)
                .lineLimit(1)
            Spacer(minLength: 4)
        }
        .accessibilityIdentifier("projectTurnStatus_holding")
    }

    private func silentRow(durationMs: Int?, colors: VelaMonoColors) -> some View {
        HStack(spacing: 6) {
            Text(VelaL10n.r("Finished · No reply needed", locale: locale))
                .font(.caption2)
                .foregroundStyle(colors.inkTertiary)
                .lineLimit(1)
            if let durationMs, durationMs >= 1_000 {
                Text(verbatim: "· \(formatElapsed(durationMs))")
                    .font(.caption2.monospaced())
                    .monospacedDigit()
                    .foregroundStyle(colors.inkTertiary)
            }
            Spacer(minLength: 4)
            if let onOpenSession {
                Button(action: onOpenSession) {
                    Text(VelaL10n.r("Open Session", locale: locale))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(colors.inkSecondary)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("projectTurnOpenSessionButton")
            }
        }
        .accessibilityIdentifier("projectTurnStatus_silent")
    }

    private func completedDivider(durationMs: Int, colors: VelaMonoColors) -> some View {
        let durText = formatElapsed(durationMs)
        return HStack(spacing: 8) {
            Rectangle().fill(colors.hairline).frame(height: 0.5)
            Text(VelaL10n.r("Worked \(durText)", locale: locale))
                .font(.caption2.monospaced())
                .monospacedDigit()
                .foregroundStyle(colors.inkTertiary)
            Rectangle().fill(colors.hairline).frame(height: 0.5)
        }
        .accessibilityIdentifier("projectTurnStatus_completed")
    }

    private func errorAlertCard(detail: String, errorKey: String, colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.caption)
                    .foregroundStyle(colors.blocked)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 2) {
                    Text(VelaL10n.r("Turn failed", locale: locale))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.blocked)
                    Text(verbatim: detail)
                        .font(.caption2)
                        .foregroundStyle(colors.blocked.opacity(0.9))
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 4)
                Button {
                    dismissedErrorKey = errorKey
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(colors.blocked.opacity(0.8))
                        .padding(4)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(VelaL10n.r("Dismiss", locale: locale))
            }

            if onRetry != nil || onOpenSession != nil {
                HStack(spacing: 8) {
                    if let onRetry {
                        Button(action: onRetry) {
                            Label(VelaL10n.r("Retry", locale: locale), systemImage: "arrow.clockwise")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(colors.ink)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(colors.surface, in: Capsule())
                                .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("projectTurnRetryButton")
                    }
                    if let onOpenSession {
                        Button(action: onOpenSession) {
                            Text(VelaL10n.r("Open Session", locale: locale))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(colors.blocked)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("projectTurnOpenSessionButton")
                    }
                    Spacer()
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(colors.blockedRing, lineWidth: 0.75)
        )
        .accessibilityIdentifier("projectTurnStatus_error")
    }

    private func activeLabel(for phase: ProjectTurnPhase) -> String {
        switch phase {
        case .waking:
            return isChannel
                ? VelaL10n.tr("Starting Coordinator…", locale: locale)
                : VelaL10n.tr("Waking thread…", locale: locale)
        case .nudging:
            return VelaL10n.tr("Finishing response…", locale: locale)
        default:
            if isTerminalWorking, let msg = terminal?.status?.msg?.trimmingCharacters(in: .whitespacesAndNewlines), !msg.isEmpty {
                return msg
            }
            return VelaL10n.tr("Working…", locale: locale)
        }
    }

    private func formatElapsed(_ ms: Int) -> String {
        let secs = max(0, ms / 1000)
        if secs < 60 { return "\(secs)s" }
        let mins = secs / 60
        let rem = secs % 60
        return rem > 0 ? "\(mins)m \(rem)s" : "\(mins)m"
    }
}
#endif
