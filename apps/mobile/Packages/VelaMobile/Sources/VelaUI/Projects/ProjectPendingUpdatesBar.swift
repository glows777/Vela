#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// View-model snapshot passed into `ProjectMainView` / `ChatStageView` for the quiet
/// Main pending-updates bar directly above the Main composer.
public struct ProjectPendingUpdatesBarState {
    public let projectSlug: String
    public let updates: [ProjectPendingMainUpdate]
    public let isBusy: Bool
    public let onSync: () -> Void
    public let onDismiss: () -> Void

    public init(
        projectSlug: String,
        updates: [ProjectPendingMainUpdate],
        isBusy: Bool,
        onSync: @escaping () -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.projectSlug = projectSlug
        self.updates = updates
        self.isBusy = isBusy
        self.onSync = onSync
        self.onDismiss = onDismiss
    }
}

/// Calm single-line Mono bar docked directly above the Main composer when silent thread
/// completions, routine runs, or thread resolutions are queued for piggyback delivery.
public struct ProjectPendingUpdatesBar: View {
    public let state: ProjectPendingUpdatesBarState

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    public init(state: ProjectPendingUpdatesBarState) {
        self.state = state
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let count = state.updates.count

        if count > 0 {
            HStack(spacing: 8) {
                Circle()
                    .fill(colors.live)
                    .frame(width: 6, height: 6)

                VStack(alignment: .leading, spacing: 1) {
                    Text(VelaL10n.r("\(count) thread updates ready", locale: locale))
                        .font(.caption.weight(.medium))
                        .foregroundStyle(colors.ink)
                        .monospacedDigit()
                        .lineLimit(1)
                    if let first = state.updates.first?.threadTitle, !first.isEmpty {
                        let summaryLine = state.updates.map(\.threadTitle).joined(separator: " · ")
                        Text(verbatim: summaryLine)
                            .font(.caption2)
                            .foregroundStyle(colors.inkTertiary)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 4)

                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    state.onSync()
                } label: {
                    HStack(spacing: 5) {
                        if state.isBusy {
                            ProgressView().controlSize(.mini)
                        }
                        Text(
                            state.isBusy
                                ? VelaL10n.r("Syncing…", locale: locale)
                                : VelaL10n.r("Summarize in Main", locale: locale)
                        )
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(colors.surfaceSubtle, in: Capsule())
                    .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
                }
                .buttonStyle(.plain)
                .disabled(state.isBusy)
                .accessibilityIdentifier("projectPendingUpdatesSync_\(state.projectSlug)")

                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    state.onDismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(colors.inkTertiary)
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .disabled(state.isBusy)
                .accessibilityLabel(VelaL10n.r("Dismiss pending updates", locale: locale))
                .accessibilityIdentifier("projectPendingUpdatesDismiss_\(state.projectSlug)")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(colors.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(colors.hairline, lineWidth: 0.75)
            )
            .accessibilityIdentifier("projectPendingUpdatesBar_\(state.projectSlug)")
        }
    }
}
#endif
