#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Native SwiftUI renderer for a single canonical `ProjectMessage` in the pure Message Log.
/// Consumes host-projected `displaySegments` (prose, code, `ArtifactCardView`, interactive
/// `IntelligentUIBlockView`, and `project_inline` pills/cards) with graceful fallback to
/// `VelaMarkdownView` + `[[thread:<id>]]` pills for older hosts, plus verbatim quoted snippets
/// and `attachedOutputs` cards. ZERO thinking, ZERO tool calls, ZERO raw CLI chatter, ZERO `WKWebView`.
public struct ProjectMessageRowView: View {
    public let message: ProjectMessage
    public let target: String
    public let threads: [ProjectThreadRef]
    public let snapshot: HerdrSnapshot?
    public let textSize: ChatTextSize
    public let session: BridgeSessionModel
    public let terminalAddress: String?
    public let workspaceRoot: String?
    public let linkedFolders: [ProjectLinkedFolderScope]
    public let libraryRootPath: String?
    public let suppressQuotedMessageId: String?
    public let isConsecutiveAgent: Bool
    public let projectInlineHandlers: ProjectInlineActionHandlers?
    public let onSendToAgent: ((String) -> Void)?
    public let onOpenThread: (String) -> Void
    public let onOpenLibraryNode: (ProjectLibraryNode) -> Void
    public let canEditHumanMessage: Bool
    public let canRewindHumanMessage: Bool
    public let onEditHumanMessage: (() -> Void)?
    public let onRewindHumanMessage: (() -> Void)?
    public let isDecisionSubmitting: Bool
    public let decisionDisabled: Bool
    public let onSubmitDecision: ((String, [ProjectDecisionSelection]) async throws -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    @State private var isRelayExpanded = false

    public init(
        message: ProjectMessage,
        target: String = ProjectsMessagesHelpers.channelTarget,
        threads: [ProjectThreadRef],
        snapshot: HerdrSnapshot?,
        textSize: ChatTextSize,
        session: BridgeSessionModel,
        terminalAddress: String? = nil,
        workspaceRoot: String? = nil,
        linkedFolders: [ProjectLinkedFolderScope] = [],
        libraryRootPath: String? = nil,
        suppressQuotedMessageId: String? = nil,
        isConsecutiveAgent: Bool = false,
        projectInlineHandlers: ProjectInlineActionHandlers? = nil,
        onSendToAgent: ((String) -> Void)? = nil,
        onOpenThread: @escaping (String) -> Void,
        onOpenLibraryNode: @escaping (ProjectLibraryNode) -> Void,
        canEditHumanMessage: Bool = false,
        canRewindHumanMessage: Bool = false,
        onEditHumanMessage: (() -> Void)? = nil,
        onRewindHumanMessage: (() -> Void)? = nil,
        isDecisionSubmitting: Bool = false,
        decisionDisabled: Bool = false,
        onSubmitDecision: ((String, [ProjectDecisionSelection]) async throws -> Void)? = nil
    ) {
        self.message = message
        self.target = target
        self.threads = threads
        self.snapshot = snapshot
        self.textSize = textSize
        self.session = session
        self.terminalAddress = terminalAddress
        self.workspaceRoot = workspaceRoot
        self.linkedFolders = linkedFolders
        self.libraryRootPath = libraryRootPath
        self.suppressQuotedMessageId = suppressQuotedMessageId
        self.isConsecutiveAgent = isConsecutiveAgent
        self.projectInlineHandlers = projectInlineHandlers
        self.onSendToAgent = onSendToAgent
        self.onOpenThread = onOpenThread
        self.onOpenLibraryNode = onOpenLibraryNode
        self.canEditHumanMessage = canEditHumanMessage
        self.canRewindHumanMessage = canRewindHumanMessage
        self.onEditHumanMessage = onEditHumanMessage
        self.onRewindHumanMessage = onRewindHumanMessage
        self.isDecisionSubmitting = isDecisionSubmitting
        self.decisionDisabled = decisionDisabled
        self.onSubmitDecision = onSubmitDecision
    }

    private var visibleQuotedMessage: ProjectQuotedMessageSnapshot? {
        guard let quoted = message.quotedMessage else { return nil }
        if let suppressQuotedMessageId, quoted.id == suppressQuotedMessageId {
            return nil
        }
        return quoted
    }

    private var isHuman: Bool {
        if case .human = message.author { return true }
        return false
    }

    private var isInterAgent: Bool {
        ProjectsMessagesHelpers.isInterAgentMessage(target: target, author: message.author)
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        if isHuman {
            humanMessageRow(colors: colors)
        } else if isInterAgent {
            collapsedInterAgentRow(colors: colors)
        } else {
            agentMessageRow(colors: colors)
        }
    }

    // MARK: - Human Message

    private func humanMessageRow(colors: VelaMonoColors) -> some View {
        let trimmedText = message.content.trimmingCharacters(in: .whitespacesAndNewlines)
        return VStack(alignment: .trailing, spacing: 6) {
            if let quoted = visibleQuotedMessage {
                HStack {
                    Spacer(minLength: 36)
                    inlineQuoteView(quoted, colors: colors)
                }
            }

            if !trimmedText.isEmpty {
                HStack {
                    Spacer(minLength: 36)
                    Text(verbatim: message.content)
                        .font(.system(size: textSize.pointSize))
                        .foregroundStyle(colors.ink)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .velaMonoCard(colors: colors, cornerRadius: 18, border: colors.hairlineStrong)
                }
            }

            if let outputs = message.attachedOutputs, !outputs.isEmpty {
                ProjectAttachedOutputsView(
                    messageId: message.id,
                    outputs: outputs,
                    terminalAddress: terminalAddress,
                    session: session,
                    alignment: .trailing,
                    linkedFolders: linkedFolders,
                    libraryRootPath: libraryRootPath,
                    isAgentMessage: false,
                    onOpenLibraryNode: onOpenLibraryNode
                )
            }

            Text(verbatim: VelaL10n.formatRelativeTime(timestampMs: Int64(message.timestamp), locale: locale))
                .font(.caption2.monospaced())
                .foregroundStyle(colors.inkTertiary)
                .padding(.trailing, 6)
        }
        .contextMenu {
            if !trimmedText.isEmpty {
                Button {
                    UIPasteboard.general.string = message.content
                } label: {
                    Label(VelaL10n.r("Copy", locale: locale), systemImage: "doc.on.doc")
                }
            }
            if let onEditHumanMessage {
                Button {
                    onEditHumanMessage()
                } label: {
                    Label(VelaL10n.r("Edit & Resend", locale: locale), systemImage: "pencil")
                }
                .disabled(!canEditHumanMessage)
            }
            if let onRewindHumanMessage {
                Button {
                    onRewindHumanMessage()
                } label: {
                    Label(VelaL10n.r("Rewind to Here…", locale: locale), systemImage: "arrow.counterclockwise")
                }
                .disabled(!canRewindHumanMessage)
            }
        }
        .accessibilityIdentifier("projectHumanMessage_\(message.id)")
    }

    // MARK: - Collapsed Main <-> Thread Inter-Agent Disclosure

    private var relaySenderLabel: String {
        switch message.author {
        case .coordinator:
            return VelaL10n.tr("Coordinator", locale: locale)
        default:
            return VelaL10n.tr("From \(authorLabel)", locale: locale)
        }
    }

    private var relaySnippet: String {
        ProjectsMessagesHelpers.relayPreviewSnippet(for: message)
    }

    private func collapsedInterAgentRow(colors: VelaMonoColors) -> some View {
        let attachmentCount = message.attachedOutputs?.count ?? 0

        return VStack(alignment: .leading, spacing: 8) {
            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                withAnimation(.easeOut(duration: 0.16)) {
                    isRelayExpanded.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: isRelayExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(colors.inkTertiary)
                    Text(verbatim: relaySenderLabel)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(colors.inkSecondary)
                        .lineLimit(1)
                    if !isRelayExpanded && !relaySnippet.isEmpty {
                        Text(verbatim: relaySnippet)
                            .font(.caption)
                            .foregroundStyle(colors.inkTertiary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    Spacer(minLength: 4)
                    if attachmentCount > 0 {
                        HStack(spacing: 2) {
                            Image(systemName: "paperclip")
                                .font(.system(size: 9.5, weight: .semibold))
                            Text(verbatim: "\(attachmentCount)")
                                .font(.caption2.monospaced())
                        }
                        .foregroundStyle(colors.inkTertiary)
                    }
                    Text(verbatim: VelaL10n.formatRelativeTime(timestampMs: Int64(message.timestamp), locale: locale))
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity, alignment: .leading)
                .velaMonoCard(colors: colors, cornerRadius: 10, fill: colors.surfaceSubtle, lineWidth: 0.5)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("projectRelayToggle_\(message.id)")

            if isRelayExpanded {
                HStack(alignment: .top, spacing: 10) {
                    RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                        .fill(colors.hairlineStrong)
                        .frame(width: 2)
                    VStack(alignment: .leading, spacing: 8) {
                        if let quoted = visibleQuotedMessage {
                            inlineQuoteView(quoted, colors: colors)
                        }
                        messageContentBody(colors: colors)
                        if let outputs = message.attachedOutputs, !outputs.isEmpty {
                            ProjectAttachedOutputsView(
                                messageId: message.id,
                                outputs: outputs,
                                terminalAddress: resolvedRelayTerminalAddress,
                                session: session,
                                alignment: .leading,
                                linkedFolders: linkedFolders,
                                libraryRootPath: libraryRootPath,
                                isAgentMessage: true,
                                onOpenLibraryNode: onOpenLibraryNode
                            )
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.leading, 4)
                .accessibilityIdentifier("projectRelayBody_\(message.id)")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("projectRelayMessage_\(message.id)")
    }

    // MARK: - Coordinator / Thread / System Message

    private func agentMessageRow(colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if isConsecutiveAgent {
                Rectangle()
                    .fill(colors.hairline)
                    .frame(height: 0.75)
                    .padding(.bottom, 6)
            }

            HStack(spacing: 6) {
                Text(verbatim: authorLabel)
                    .font(.caption.weight(.bold))
                    .foregroundStyle(colors.inkSecondary)

                if message.notify == false {
                    Text(VelaL10n.r("Silent", locale: locale))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(colors.inkTertiary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .velaCapsulePill(fill: colors.surfaceSubtle, border: colors.hairline, lineWidth: 0.5)
                }

                Spacer(minLength: 4)

                Text(verbatim: VelaL10n.formatRelativeTime(timestampMs: Int64(message.timestamp), locale: locale))
                    .font(.caption2.monospaced())
                    .foregroundStyle(colors.inkTertiary)
            }

            if let quoted = visibleQuotedMessage {
                inlineQuoteView(quoted, colors: colors)
            }

            messageContentBody(colors: colors)

            if let outputs = message.attachedOutputs, !outputs.isEmpty {
                ProjectAttachedOutputsView(
                    messageId: message.id,
                    outputs: outputs,
                    terminalAddress: terminalAddress,
                    session: session,
                    alignment: .leading,
                    linkedFolders: linkedFolders,
                    libraryRootPath: libraryRootPath,
                    isAgentMessage: true,
                    onOpenLibraryNode: onOpenLibraryNode
                )
            }

            if let decisions = message.decisions, !decisions.isEmpty {
                ProjectDecisionCardView(
                    messageId: message.id,
                    decisions: decisions,
                    resolution: message.decisionResolution,
                    isSubmitting: isDecisionSubmitting,
                    isDisabled: decisionDisabled,
                    onSubmit: onSubmitDecision
                )
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contextMenu {
            if !message.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Button {
                    UIPasteboard.general.string = message.content
                } label: {
                    Label(VelaL10n.r("Copy", locale: locale), systemImage: "doc.on.doc")
                }
            }
        }
        .accessibilityIdentifier("projectAgentMessage_\(message.id)")
    }

    private func resolvedThreadPillLabel(threadId: String, explicitLabel: String?) -> String {
        let trimmed = explicitLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let trimmed, !trimmed.isEmpty { return trimmed }
        if let matched = threads.first(where: { $0.id == threadId }) { return matched.title }
        return threadId
    }

    private func resolvedThreadPillMark(threadId: String, fallbackStatus: String?) -> HerdrStatusMarkState {
        if let matched = threads.first(where: { $0.id == threadId }) {
            switch ProjectsHelpers.effectiveThreadStatus(for: matched, snapshot: snapshot) {
            case .waitingHuman: return .blocked
            case .working: return .working
            case .readyForReview, .done: return .done
            }
        }
        switch fallbackStatus?.lowercased() {
        case "blocked", "waiting", "waiting_human", "needs_input", "error": return .blocked
        case "thinking": return .thinking
        case "ready_for_review", "ready", "done": return .done
        default: return .working
        }
    }

    private func inlinePillGlyph(for mark: HerdrStatusMarkState) -> String {
        switch mark {
        case .blocked: "◉"
        case .done: "✓"
        case .working, .thinking, .loading, .thought: "●"
        }
    }

    private var resolvedRelayTerminalAddress: String? {
        if case .thread(let threadId, _) = message.author,
           let matched = threads.first(where: { $0.id == threadId })
        {
            return matched.terminalAddress
        }
        return terminalAddress
    }

    @ViewBuilder
    private func messageContentBody(colors: VelaMonoColors) -> some View {
        let resolved: (segments: [CanonicalTurnRenderSegment], isHostProjected: Bool, spacing: CGFloat)? = {
            if let rawSegments = ProjectsMessagesHelpers.hostRenderSegments(for: message) {
                return (rawSegments, true, 10)
            }
            guard !message.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return nil
            }
            let synthSegments: [CanonicalTurnRenderSegment] = ProjectsMessagesHelpers
                .parseThreadPillBlocks(message.content)
                .enumerated()
                .map { idx, block in
                    switch block {
                    case .markdown(let chunk):
                        .prose(id: "pmsg_\(message.id)_\(idx)", markdown: chunk, hasMath: nil)
                    case .threadPill(let threadId, let explicitLabel):
                        .projectInline(
                            id: "pmsg_\(message.id)_pill_\(idx)",
                            inline: .threadPill(threadId: threadId, label: explicitLabel, status: nil, raw: "")
                        )
                    }
                }
            return (synthSegments, false, 8)
        }()

        if let resolved {
            let coalesced = ProjectsMessagesHelpers.coalesceInlineThreadPillSegmentsWithTokens(
                resolved.segments
            ) { threadId, explicitLabel, fallbackStatus in
                let label = resolvedThreadPillLabel(threadId: threadId, explicitLabel: explicitLabel)
                let mark = resolvedThreadPillMark(threadId: threadId, fallbackStatus: fallbackStatus)
                return (label: label, glyph: inlinePillGlyph(for: mark))
            }
            VStack(alignment: .leading, spacing: resolved.spacing) {
                CanonicalRenderSegmentsView(
                    segments: coalesced.segments,
                    textSize: textSize,
                    isHostProjectedProse: resolved.isHostProjected,
                    terminalAddress: terminalAddress,
                    workspaceRoot: workspaceRoot,
                    session: session,
                    intelligentUiContext: .projectMessage(messageId: message.id),
                    renderSteps: false,
                    allowedThreadPillTokens: coalesced.allowedThreadPillTokens.isEmpty
                        ? nil
                        : coalesced.allowedThreadPillTokens,
                    onSendToAgent: onSendToAgent,
                    onSelectProjectThread: onOpenThread,
                    projectInlineHandlers: projectInlineHandlers,
                    customThreadPill: { threadId, explicitLabel, status in
                        AnyView(
                            threadPillButton(
                                threadId: threadId,
                                explicitLabel: explicitLabel,
                                fallbackStatus: status,
                                colors: colors
                            )
                        )
                    }
                )
            }
        }
    }

    private var authorLabel: String {
        switch message.author {
        case .human:
            return ""
        case .coordinator:
            return VelaL10n.tr("Coordinator", locale: locale)
        case .thread(let threadId, let threadTitle):
            if let title = threadTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
                return title
            }
            if let matched = threads.first(where: { $0.id == threadId }) {
                return matched.title
            }
            return VelaL10n.tr("Thread", locale: locale)
        case .system:
            return VelaL10n.tr("System", locale: locale)
        }
    }

    private func inlineQuoteView(_ quoted: ProjectQuotedMessageSnapshot, colors: VelaMonoColors) -> some View {
        HStack(alignment: .top, spacing: 8) {
            RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                .fill(colors.inkTertiary)
                .frame(width: 2.5)
            VStack(alignment: .leading, spacing: 2) {
                Text(VelaL10n.r("Quoted from Project Chat", locale: locale))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(colors.inkTertiary)
                Text(verbatim: quoted.content)
                    .font(.caption)
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(4)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func threadPillButton(
        threadId: String,
        explicitLabel: String?,
        fallbackStatus: String? = nil,
        colors: VelaMonoColors
    ) -> some View {
        let label = resolvedThreadPillLabel(threadId: threadId, explicitLabel: explicitLabel)
        let mark = resolvedThreadPillMark(threadId: threadId, fallbackStatus: fallbackStatus)
        return Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onOpenThread(threadId)
        } label: {
            ProjectThreadPillCapsuleLabel(label: label, markState: mark, colors: colors)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(VelaL10n.r("Project thread \(label)", locale: locale))
        .accessibilityIdentifier("projectMessageThreadPill_\(threadId)")
    }
}
#endif
