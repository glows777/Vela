import Foundation
import VelaProtocol

// MARK: - Cross-Platform Render Segment Policy (Unit-Tested on macOS & iOS)

public enum CanonicalIntelligentUiContext: Sendable, Equatable {
    case assistantTurn(terminal: String, isLiveTurn: Bool, isLatestAssistantTurn: Bool)
    case livePreview(terminal: String, ptySoftWrap: Bool)
    case projectMessage(messageId: String)
}

public struct CanonicalIntelligentUiPresentation: Sendable, Equatable {
    public let blockId: String
    public let isClosed: Bool
    public let isLiveStreaming: Bool
    public let ptySoftWrap: Bool
    public let isFirstIntelligentUi: Bool
}

public enum CanonicalRenderSegmentsPolicy {
    public static func firstIntelligentUiSegmentId(in segments: [CanonicalTurnRenderSegment]) -> String? {
        segments.first {
            if case .intelligentUi = $0 { return true }
            return false
        }?.id
    }

    public static func trailingProseSegment(in segments: [CanonicalTurnRenderSegment]) -> (id: String, markdown: String)? {
        guard let last = segments.last, case .prose(let id, let md, _) = last else { return nil }
        return (id, md)
    }

    public static func intelligentUiPresentation(
        segmentId: String,
        mode: VelaUiCompileMode,
        isClosed: Bool,
        context: CanonicalIntelligentUiContext,
        firstIntelligentUiId: String?
    ) -> CanonicalIntelligentUiPresentation {
        let isFirst = segmentId == firstIntelligentUiId
        switch context {
        case .assistantTurn(_, let isLiveTurn, _):
            let effectiveClosed = mode == .mdx ? (!isLiveTurn && isClosed) : isClosed
            return CanonicalIntelligentUiPresentation(
                blockId: segmentId, isClosed: effectiveClosed, isLiveStreaming: isLiveTurn || !effectiveClosed,
                ptySoftWrap: false, isFirstIntelligentUi: isFirst
            )
        case .livePreview(_, let ptySoftWrap):
            return CanonicalIntelligentUiPresentation(
                blockId: segmentId, isClosed: mode == .mdx ? false : isClosed, isLiveStreaming: true,
                ptySoftWrap: ptySoftWrap, isFirstIntelligentUi: isFirst
            )
        case .projectMessage(let messageId):
            return CanonicalIntelligentUiPresentation(
                blockId: ProjectsMessagesHelpers.scopedIntelligentUiBlockId(segmentId: segmentId, messageId: messageId),
                isClosed: isClosed, isLiveStreaming: false, ptySoftWrap: false, isFirstIntelligentUi: isFirst
            )
        }
    }

    public static func splitStepGroupAskCards(
        _ group: CanonicalTurnStepGroup
    ) -> (remainingGroup: CanonicalTurnStepGroup?, askCards: [HerdrAskCardData]) {
        var askCards: [HerdrAskCardData] = []
        var keptItems: [CanonicalStepItem] = []
        var removedTools = 0, removedRunning = 0, removedErrors = 0
        for item in group.items {
            if case .tool(_, let call) = item, let parsed = HerdrAskCardParser.parse(call) {
                askCards.append(parsed)
                removedTools += 1
                if call.status == .running || call.status == .pending { removedRunning += 1 }
                if call.status == .error || call.isError == true { removedErrors += 1 }
            } else {
                keptItems.append(item)
            }
        }
        guard !askCards.isEmpty else { return (group, []) }
        guard !keptItems.isEmpty else { return (nil, askCards) }
        return (
            CanonicalTurnStepGroup(
                id: group.id, items: keptItems, thoughtCount: group.thoughtCount,
                commandCount: max(0, group.commandCount - removedTools),
                runningCount: max(0, group.runningCount - removedRunning),
                errorCount: max(0, group.errorCount - removedErrors),
                summaryLabel: group.summaryLabel, segmentKey: group.segmentKey,
                localizedSummary: group.localizedSummary
            ),
            askCards
        )
    }
}

#if os(iOS)
import SwiftUI

struct CanonicalStreamingProseReveal {
    let trailingSegmentId: String?
    let syncedSegmentId: String?
    let visibleText: String
    let isStreamingPhase: Bool
    let reduceMotion: Bool
}

/// Shared native SwiftUI renderer for `[CanonicalTurnRenderSegment]` across `ChatAssistantTurnView`,
/// `ChatLivePreviewView`, and `ProjectMessageRowView` (host-projected and fallback thread pills).
struct CanonicalRenderSegmentsView: View {
    let segments: [CanonicalTurnRenderSegment]
    let textSize: ChatTextSize
    let isHostProjectedProse: Bool
    let terminalAddress: String?
    var workspaceRoot: String? = nil
    let session: BridgeSessionModel
    let intelligentUiContext: CanonicalIntelligentUiContext
    var renderSteps: Bool = true
    var splitStepAskCards: Bool = false
    var stepSummariesByKey: [String: HerdrLocalizedSummary] = [:]
    var renderImages: Bool = false
    var renderRichInteractiveSegments: Bool = true
    var proseIdPrefix: String = ""
    var allowedThreadPillTokens: [String: String]? = nil
    var streamingReveal: CanonicalStreamingProseReveal? = nil
    let onSendToAgent: ((String) -> Void)?
    var onSelectProjectThread: ((String) -> Void)? = nil
    var projectInlineHandlers: ProjectInlineActionHandlers? = nil
    var customThreadPill: ((_ threadId: String, _ label: String?, _ status: String?) -> AnyView)? = nil

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let firstIuiId = CanonicalRenderSegmentsPolicy.firstIntelligentUiSegmentId(in: segments)

        ForEach(segments) { segment in
            switch segment {
            case .steps(_, let group) where renderSteps:
                stepsView(group)
            case .prose(let segId, let text, let hasMath):
                proseView(segId: proseIdPrefix + segId, text: text, hasMath: hasMath, colors: colors)
            case .code(_, let lang, let code, let isClosed):
                VelaCodeSegmentView(lang: lang, code: code, isClosed: isClosed, textSize: textSize)
            case .artifactCard(_, let card) where renderRichInteractiveSegments:
                ArtifactCardView(card: card, terminalAddress: terminalAddress, workspaceRoot: workspaceRoot, session: session)
            case .projectInline(_, let inline) where renderRichInteractiveSegments:
                if let customThreadPill, case .threadPill(let tid, let label, let status, _) = inline {
                    customThreadPill(tid, label, status)
                } else {
                    ProjectInlineSegmentView(inline: inline, onSelectThread: onSelectProjectThread, handlers: projectInlineHandlers)
                }
            case .intelligentUi(let id, let source, let isClosed, let mode) where renderRichInteractiveSegments:
                intelligentUiView(id: id, source: source, isClosed: isClosed, mode: mode, firstIuiId: firstIuiId)
            case .image(_, let image) where renderImages:
                HStack(spacing: 6) {
                    Image(systemName: "photo").font(.caption).foregroundStyle(colors.inkSecondary)
                    Text(verbatim: image.name).font(.caption.monospaced()).foregroundStyle(colors.ink)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .velaMonoCard(colors: colors, cornerRadius: 12)
            default:
                EmptyView()
            }
        }
    }

    @ViewBuilder
    private func stepsView(_ group: CanonicalTurnStepGroup) -> some View {
        if splitStepAskCards {
            let split = CanonicalRenderSegmentsPolicy.splitStepGroupAskCards(group)
            if let filteredGroup = split.remainingGroup {
                let liveSummary = filteredGroup.segmentKey.flatMap { stepSummariesByKey[$0] }
                ChatStepGroupCard(group: filteredGroup, textSize: textSize, localizedSummary: liveSummary ?? filteredGroup.localizedSummary)
            }
            ForEach(split.askCards) { ChatAskQuestionCardView(card: $0, textSize: textSize) }
        } else {
            ChatStepGroupCard(group: group, textSize: textSize)
        }
    }

    @ViewBuilder
    private func proseView(segId: String, text: String, hasMath: Bool?, colors: VelaMonoColors) -> some View {
        let isTrailingActive = streamingReveal.map {
            segId == $0.trailingSegmentId && !$0.reduceMotion && $0.isStreamingPhase
        } ?? false
        let renderedMd: String = {
            guard isTrailingActive, let reveal = streamingReveal else { return text }
            return reveal.syncedSegmentId == segId ? reveal.visibleText : ""
        }()
        if streamingReveal == nil || !renderedMd.isEmpty {
            VelaMarkdownView(
                markdown: renderedMd, textSize: textSize, baseId: segId,
                isHostProjectedProse: isHostProjectedProse, hostHasMath: hasMath,
                terminalAddress: terminalAddress, session: session,
                allowedThreadPillTokens: allowedThreadPillTokens, onOpenProjectThread: onSelectProjectThread
            )
            .overlay(alignment: .bottom) {
                if isTrailingActive {
                    LinearGradient(colors: [colors.canvas.opacity(0), colors.canvas.opacity(0.65)], startPoint: .top, endPoint: .bottom)
                        .frame(height: textSize.pointSize * 3.5)
                        .allowsHitTesting(false)
                }
            }
        }
    }

    private func intelligentUiView(id: String, source: String, isClosed: Bool, mode: VelaUiCompileMode, firstIuiId: String?) -> some View {
        let spec = CanonicalRenderSegmentsPolicy.intelligentUiPresentation(
            segmentId: id, mode: mode, isClosed: isClosed, context: intelligentUiContext, firstIntelligentUiId: firstIuiId
        )
        let handoffRole: IntelligentUISandboxHandoffRole = switch (spec.isFirstIntelligentUi, intelligentUiContext) {
        case (true, .assistantTurn(let terminal, _, true)): .committedTurn(terminal: terminal, mode: mode)
        case (true, .livePreview(let terminal, _)): .livePreview(terminal: terminal, mode: mode)
        default: .none
        }
        return IntelligentUIBlockView(
            blockId: spec.blockId, source: source, isClosed: spec.isClosed, isLiveStreaming: spec.isLiveStreaming,
            mode: mode, ptySoftWrap: spec.ptySoftWrap, handoffRole: handoffRole,
            session: session, textSize: textSize, onSendToAgent: onSendToAgent
        )
    }
}
#endif
