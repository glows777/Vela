import Foundation
import VelaProtocol

/// Localized single-line summary formatter for folded Projects v2 messages.
public enum ProjectForwardedFormatter {
    private static func wakeStateLabel(
        _ state: ProjectForwardedWakeState,
        locale: Locale,
        bundle: Bundle
    ) -> String {
        switch state {
        case .waitingHuman:
            return VelaL10n.tr("waiting for input", locale: locale, bundle: bundle)
        case .completed:
            return VelaL10n.tr("completed", locale: locale, bundle: bundle)
        case .failed:
            return VelaL10n.tr("failed", locale: locale, bundle: bundle)
        }
    }

    public static func label(
        for item: ParsedProjectForwardedMessage,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        switch item.kind {
        case .forwardedPrompt:
            return VelaL10n.tr("1 message forwarded from project chat", locale: locale, bundle: bundle)
        case .threadUpdate:
            if item.count > 1 {
                return VelaL10n.tr("\(item.count) thread updates forwarded", locale: locale, bundle: bundle)
            }
            if let target = item.threadTitle ?? item.routineName ?? item.threadId, !target.isEmpty {
                if let state = item.state {
                    let stateText = wakeStateLabel(state, locale: locale, bundle: bundle)
                    return VelaL10n.tr("Thread update · \(target) (\(stateText))", locale: locale, bundle: bundle)
                }
                return VelaL10n.tr("Thread update · \(target)", locale: locale, bundle: bundle)
            }
            return VelaL10n.tr("1 thread update forwarded", locale: locale, bundle: bundle)
        case .crossProject:
            let project = item.fromName ?? item.fromSlug ?? ""
            return VelaL10n.tr("Message forwarded from \(project)", locale: locale, bundle: bundle)
        case .mainHandoff:
            let project = item.projectName ?? item.projectSlug ?? ""
            return VelaL10n.tr("Main handoff context · \(project)", locale: locale, bundle: bundle)
        case .routineTrigger:
            let name = item.routineName ?? ""
            return VelaL10n.tr("Routine triggered · \(name)", locale: locale, bundle: bundle)
        case .coordinatorRelay:
            return VelaL10n.tr("Message from Coordinator", locale: locale, bundle: bundle)
        case .projectWake:
            switch item.wakeReason {
            case "event":
                if let eventKind = item.eventKind, !eventKind.isEmpty {
                    return VelaL10n.tr("Project event · \(eventKind)", locale: locale, bundle: bundle)
                }
                return VelaL10n.tr("Project wake", locale: locale, bundle: bundle)
            case "turn_unclosed_nudge":
                return VelaL10n.tr("Turn completion reminder", locale: locale, bundle: bundle)
            case "routine":
                return VelaL10n.tr("Routine wake", locale: locale, bundle: bundle)
            case "time_limit_wake", "quiet_wake", "catch_up_wake":
                return VelaL10n.tr("Follow-up wake", locale: locale, bundle: bundle)
            default:
                return VelaL10n.tr("Project wake", locale: locale, bundle: bundle)
            }
        }
    }
}

#if os(iOS)
import SwiftUI

/// Quiet, default-collapsed disclosure row matching Desktop `ProjectForwardedTurn`.
struct ProjectForwardedDisclosureView: View {
    let item: ParsedProjectForwardedMessage
    let textSize: ChatTextSize
    var highlighted: Bool = false

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @State private var isExpanded = false

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let label = ProjectForwardedFormatter.label(for: item, locale: locale)

        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.easeOut(duration: 0.16)) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 5) {
                    Text(verbatim: label)
                        .font(.system(size: max(12, textSize.pointSize - 2)))
                        .foregroundStyle(highlighted ? colors.live : colors.inkTertiary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(highlighted ? colors.live : colors.inkTertiary)
                }
                .padding(.vertical, 3)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("projectForwardedToggle_\(item.kind.rawValue)")

            if isExpanded {
                HStack(alignment: .top, spacing: 0) {
                    Rectangle()
                        .fill(colors.hairlineStrong)
                        .frame(width: 2)
                    Text(verbatim: item.body)
                        .font(.system(size: max(12, textSize.pointSize - 2)))
                        .foregroundStyle(colors.inkSecondary)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                }
                .background(
                    colors.surfaceSubtle,
                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                )
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .accessibilityIdentifier("projectForwardedBody_\(item.kind.rawValue)")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("projectForwarded_\(item.kind.rawValue)")
    }
}
#endif
