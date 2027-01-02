#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

// MARK: - Localized Formatting Helpers

internal enum ProjectMaintenanceL10n {
    static func coordinatorActionLabel(
        _ action: ProjectFlushCoordinatorAction,
        locale: Locale
    ) -> String {
        switch action {
        case .notified:
            VelaL10n.tr("Coordinator notified", locale: locale)
        case .queued:
            VelaL10n.tr("Coordinator flush queued", locale: locale)
        case .skippedBlocked:
            VelaL10n.tr("Coordinator blocked (skipped wake)", locale: locale)
        case .skippedPaused:
            VelaL10n.tr("Queue paused (skipped wake)", locale: locale)
        case .skippedOffline:
            VelaL10n.tr("Coordinator offline (compacted locally)", locale: locale)
        case .skipped:
            VelaL10n.tr("Local compaction only", locale: locale)
        }
    }

    static func flushSummary(
        _ result: ProjectFlushMemoryCompactResult,
        locale: Locale
    ) -> String {
        var parts = [
            VelaL10n.tr("MEMORY.md compacted (\(result.dreamReport.indexLines) lines)", locale: locale)
        ]
        if result.dreamReport.mergedGroupCount > 0 {
            parts.append(
                VelaL10n.tr("\(result.dreamReport.mergedGroupCount) duplicates merged", locale: locale)
            )
        }
        parts.append(coordinatorActionLabel(result.coordinatorAction, locale: locale))
        return parts.joined(separator: " · ")
    }

    static func cleanupSummary(
        _ result: ProjectCleanupLandedWorktreesResult,
        locale: Locale
    ) -> (summary: String, detail: String?, isError: Bool) {
        var parts: [String] = []
        if result.cleanedCount > 0 {
            if result.reclaimedBytes > 0 {
                let size = VelaL10n.formatByteSize(result.reclaimedBytes, locale: locale)
                parts.append(
                    VelaL10n.tr("Cleaned \(result.cleanedCount) worktrees · Reclaimed \(size)", locale: locale)
                )
            } else {
                parts.append(
                    VelaL10n.tr("Cleaned \(result.cleanedCount) worktrees", locale: locale)
                )
            }
        } else {
            parts.append(VelaL10n.tr("No landed worktrees were cleaned.", locale: locale))
        }
        if result.skippedCount > 0 {
            parts.append(VelaL10n.tr("\(result.skippedCount) skipped", locale: locale))
        }
        if result.errorCount > 0 {
            parts.append(VelaL10n.tr("\(result.errorCount) failed", locale: locale))
        }
        let details: [String] = result.errors.map { "\($0.threadId): \($0.error)" }
            + result.skipped.map { "\($0.threadId) (\($0.reason))" }
        return (
            summary: parts.joined(separator: " · "),
            detail: details.isEmpty ? nil : details.joined(separator: " · "),
            isError: result.errorCount > 0
        )
    }
}

// MARK: - Shared Menu Action & Feedback Strip Primitives

public struct ProjectFlushMemoryMenuButton: View {
    @Bindable var session: BridgeSessionModel
    let projectSlug: String

    @Environment(\.locale) private var locale

    public init(session: BridgeSessionModel, projectSlug: String) {
        self.session = session
        self.projectSlug = projectSlug
    }

    public var body: some View {
        let model = session.projects
        let isBusy = model.isFlushingMemory(for: projectSlug)
        Button {
            Task { await model.flushMemoryAndCompact(slug: projectSlug) }
        } label: {
            Label(
                isBusy
                    ? VelaL10n.r("Flushing & compacting…", locale: locale)
                    : VelaL10n.r("Flush Memory & Compact", locale: locale),
                systemImage: "sparkles"
            )
        }
        .disabled(
            model.project(for: projectSlug) == nil
                || !session.connectionStatus.isConnected
                || isBusy
        )
    }
}

private struct ProjectMaintenanceFeedbackStrip: View {
    let summary: String
    let detail: String?
    let systemImage: String?
    let isError: Bool
    let accessibilityId: String
    let onDismiss: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        HStack(alignment: detail == nil ? .center : .top, spacing: 8) {
            if let systemImage {
                Image(systemName: systemImage)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(isError ? colors.blocked : colors.live)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: summary)
                    .font(.caption.weight(.medium))
                    .monospacedDigit()
                    .foregroundStyle(isError ? colors.blocked : (systemImage == nil ? colors.inkSecondary : colors.ink))
                    .lineLimit(3)
                if let detail {
                    Text(verbatim: detail)
                        .font(.caption2)
                        .foregroundStyle(isError ? colors.blocked : colors.inkTertiary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(isError ? colors.blocked : colors.inkTertiary)
                    .frame(width: 20, height: 20)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(VelaL10n.r("Dismiss", locale: locale))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            isError ? colors.blockedSoft : colors.surfaceSubtle,
            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(isError ? colors.blockedRing : colors.hairline, lineWidth: 0.5)
        )
        .accessibilityIdentifier(accessibilityId)
    }
}

// MARK: - Conditional Landed Worktrees Batch Cleanup Banner (`count >= 3`)

public struct ProjectOverviewWorktreeCleanupBanner: View {
    @Bindable private var session: BridgeSessionModel
    private let projectSlug: String

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    public init(session: BridgeSessionModel, projectSlug: String) {
        self.session = session
        self.projectSlug = projectSlug
    }

    private var projectsModel: ProjectsSessionModel { session.projects }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let showBanner = projectsModel.shouldShowLandedWorktreeBanner(for: projectSlug)
        let cleanable = projectsModel.cleanableLandedWorktrees(for: projectSlug)
        let cleanupResult = projectsModel.maintenanceState.lastCleanupResultBySlug[projectSlug]
        let cleanupError = projectsModel.maintenanceState.lastCleanupErrorBySlug[projectSlug]
        let isBusy = projectsModel.isCleaningLandedWorktrees(for: projectSlug)

        if showBanner || cleanupResult != nil || cleanupError != nil {
            VStack(alignment: .leading, spacing: 8) {
                if showBanner, let cleanable {
                    promptBanner(cleanable: cleanable, isBusy: isBusy, colors: colors)
                }
                if let cleanupError {
                    ProjectMaintenanceFeedbackStrip(
                        summary: cleanupError,
                        detail: nil,
                        systemImage: nil,
                        isError: true,
                        accessibilityId: "overviewLandedWorktreeCleanupFeedback",
                        onDismiss: { projectsModel.clearCleanupFeedback(for: projectSlug) }
                    )
                } else if let cleanupResult {
                    let formatted = ProjectMaintenanceL10n.cleanupSummary(cleanupResult, locale: locale)
                    ProjectMaintenanceFeedbackStrip(
                        summary: formatted.summary,
                        detail: formatted.detail,
                        systemImage: nil,
                        isError: formatted.isError,
                        accessibilityId: "overviewLandedWorktreeCleanupFeedback",
                        onDismiss: { projectsModel.clearCleanupFeedback(for: projectSlug) }
                    )
                }
            }
        }
    }

    private func promptBanner(
        cleanable: ProjectInspectCleanableLandedWorktreesResult,
        isBusy: Bool,
        colors: VelaMonoColors
    ) -> some View {
        let titleText: String = if cleanable.estimatedBytes > 0 {
            VelaL10n.tr(
                "\(cleanable.count) landed worktrees can be cleaned · ~\(VelaL10n.formatByteSize(cleanable.estimatedBytes, locale: locale))",
                locale: locale
            )
        } else {
            VelaL10n.tr("\(cleanable.count) landed worktrees can be cleaned", locale: locale)
        }

        return HStack(spacing: 8) {
            Image(systemName: "arrow.triangle.branch")
                .font(.caption.weight(.semibold))
                .foregroundStyle(colors.inkSecondary)

            Text(verbatim: titleText)
                .font(.caption.weight(.medium))
                .monospacedDigit()
                .foregroundStyle(colors.ink)
                .lineLimit(2)

            Spacer(minLength: 4)

            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                Task { await projectsModel.cleanupLandedWorktrees(slug: projectSlug) }
            } label: {
                if isBusy {
                    HStack(spacing: 4) {
                        ProgressView()
                            .controlSize(.mini)
                        Text(VelaL10n.r("Cleaning…", locale: locale))
                            .font(.caption2.weight(.semibold))
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                } else {
                    Text(VelaL10n.r("Clean Up", locale: locale))
                        .font(.caption2.weight(.semibold))
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
            }
            .buttonStyle(.plain)
            .foregroundStyle(colors.ink)
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(colors.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(colors.hairlineStrong, lineWidth: 0.5)
            )
            .disabled(isBusy || !session.connectionStatus.isConnected)
            .accessibilityIdentifier("overviewCleanupLandedWorktreesButton")

            Button {
                projectsModel.dismissLandedWorktreeBanner(for: projectSlug)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(colors.inkTertiary)
                    .frame(width: 22, height: 22)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(VelaL10n.r("Dismiss", locale: locale))
            .accessibilityIdentifier("overviewDismissLandedCleanupButton")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(colors.hairline, lineWidth: 0.5)
        )
        .accessibilityIdentifier("overviewLandedWorktreeCleanupBanner")
    }
}

// MARK: - Flush Memory & Compact Status Banner

public struct ProjectFlushMemoryFeedbackBanner: View {
    @Bindable private var session: BridgeSessionModel
    private let projectSlug: String

    @Environment(\.locale) private var locale

    public init(session: BridgeSessionModel, projectSlug: String) {
        self.session = session
        self.projectSlug = projectSlug
    }

    public var body: some View {
        let state = session.projects.maintenanceState
        let result = state.lastFlushResultBySlug[projectSlug]
        let error = state.lastFlushErrorBySlug[projectSlug]

        if let error {
            ProjectMaintenanceFeedbackStrip(
                summary: error,
                detail: nil,
                systemImage: "exclamationmark.triangle",
                isError: true,
                accessibilityId: "projectFlushMemoryFeedbackBanner",
                onDismiss: { session.projects.clearFlushFeedback(for: projectSlug) }
            )
        } else if let result {
            ProjectMaintenanceFeedbackStrip(
                summary: ProjectMaintenanceL10n.flushSummary(result, locale: locale),
                detail: nil,
                systemImage: "checkmark.circle",
                isError: false,
                accessibilityId: "projectFlushMemoryFeedbackBanner",
                onDismiss: { session.projects.clearFlushFeedback(for: projectSlug) }
            )
        }
    }
}

// MARK: - Lightweight Collapsible Active Work Disclosure (Strictly Hidden When Absent)

public struct ProjectOverviewActiveWorkCard: View {
    public let activeWork: ProjectActiveWorkProjection
    public let onOpenMemory: (() -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var isExpanded = false

    public init(
        activeWork: ProjectActiveWorkProjection,
        onOpenMemory: (() -> Void)? = nil
    ) {
        self.activeWork = activeWork
        self.onOpenMemory = onOpenMemory
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        VStack(alignment: .leading, spacing: 0) {
            Button {
                if reduceMotion {
                    isExpanded.toggle()
                } else {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        isExpanded.toggle()
                    }
                }
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(colors.inkTertiary)
                        .frame(width: 12)

                    Image(systemName: "doc.text")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(colors.inkSecondary)

                    Text(VelaL10n.r("Active Work", locale: locale))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.ink)

                    Spacer()

                    Text(VelaL10n.r("\(activeWork.totalLines) lines", locale: locale))
                        .font(.caption2.monospaced())
                        .monospacedDigit()
                        .foregroundStyle(colors.inkTertiary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("overviewActiveWorkToggle")

            if isExpanded {
                Divider()
                VStack(alignment: .leading, spacing: 8) {
                    if !activeWork.description.isEmpty {
                        Text(verbatim: activeWork.description)
                            .font(.caption2)
                            .foregroundStyle(colors.inkTertiary)
                    }

                    Text(
                        verbatim: activeWork.preview.isEmpty
                            ? VelaL10n.tr("No content yet.", locale: locale)
                            : activeWork.preview
                    )
                    .font(.caption)
                    .foregroundStyle(colors.inkSecondary)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("overviewActiveWorkPreview")

                    HStack {
                        Text(verbatim: activeWork.filename)
                            .font(.caption2.monospaced())
                            .foregroundStyle(colors.inkTertiary)
                            .lineLimit(1)
                        Spacer()
                        if let onOpenMemory {
                            Button(action: onOpenMemory) {
                                Text(VelaL10n.r("Open in Memory", locale: locale))
                                    .font(.caption2.weight(.semibold))
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                                    .foregroundStyle(colors.ink)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(
                                        colors.surface,
                                        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    )
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                                            .strokeBorder(colors.hairlineStrong, lineWidth: 0.5)
                                    )
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("overviewActiveWorkOpenMemoryButton")
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
            }
        }
        .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(colors.hairline, lineWidth: 0.5)
        )
        .accessibilityIdentifier("overviewActiveWorkCard")
    }
}
#endif
