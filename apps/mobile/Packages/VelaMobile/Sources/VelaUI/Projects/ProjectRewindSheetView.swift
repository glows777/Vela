#if os(iOS)
import SwiftUI
import VelaProtocol

/// Projects v3 `Messages`-mode adapter over `ChatRewindSheetView`.
/// Reuses all checkpoint, mode-card, diff preview, and confirmation UI with zero duplication,
/// and surfaces the Main Channel Threads-untouched notice whenever the project has Threads.
struct ProjectRewindSheetView: View {
    let projectsModel: ProjectsSessionModel
    let projectSlug: String
    let target: String
    let initialMessageId: String?
    let onRewound: (_ restoredContent: String?, _ appliedMode: HerdrRewindMode) -> Void

    @Environment(\.locale) private var locale

    var body: some View {
        ChatRewindSheetView(
            initialMessageId: initialMessageId,
            backend: RewindSheetBackend(
                allowBranch: false,
                missingInitialPointMessage: VelaL10n.tr(
                    "This message is outside the active session history (for example after Handoff or compaction).",
                    locale: locale
                ),
                loadPoints: {
                    let fetched = try await projectsModel.listRewindPoints(slug: projectSlug, target: target)
                    let mapped = HerdrRewindInfo(
                        supported: fetched.supported,
                        reason: fetched.reason,
                        agent: fetched.agent,
                        canRestoreConversation: fetched.canRestoreConversation,
                        canRestoreCode: fetched.canRestoreCode,
                        points: fetched.points.map { pt in
                            HerdrRewindPoint(
                                id: pt.projectMessageId,
                                text: pt.content,
                                time: VelaL10n.formatRelativeTime(timestampMs: Int64(pt.timestamp), locale: locale),
                                canRestoreCode: pt.canRestoreCode,
                                modes: pt.modes,
                                checkpointSource: pt.checkpointSource
                            )
                        }
                    )
                    let notice: String? =
                        (target == ProjectsMessagesHelpers.channelTarget && fetched.hasThreads == true)
                        ? VelaL10n.tr(
                            "Rewinding Main Channel only rewinds the Coordinator conversation. Existing Threads and their Git worktrees remain untouched.",
                            locale: locale
                        )
                        : nil
                    return (info: mapped, infoNotice: notice)
                },
                preview: { pointId in
                    try await projectsModel.previewRewind(
                        slug: projectSlug,
                        target: target,
                        messageId: pointId
                    )
                },
                execute: { pointId, mode in
                    let result = try await projectsModel.rewindMessage(
                        slug: projectSlug,
                        target: target,
                        messageId: pointId,
                        mode: mode
                    )
                    switch result {
                    case .`true`(_, _, let appliedMode, _, let restoredContent, _, _, _, _):
                        onRewound(appliedMode == .code ? nil : restoredContent, appliedMode)
                        return nil
                    case .`false`(_, let message):
                        return message
                    }
                }
            )
        )
    }
}
#endif
