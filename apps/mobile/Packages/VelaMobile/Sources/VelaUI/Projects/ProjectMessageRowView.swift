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
    public let suppressQuotedMessageId: String?
    public let projectInlineHandlers: ProjectInlineActionHandlers?
    public let onSendToAgent: ((String) -> Void)?
    public let onOpenThread: (String) -> Void
    public let onOpenLibraryNode: (ProjectLibraryNode) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.openURL) private var openURL

    @State private var copiedOutputKey: String?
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
        suppressQuotedMessageId: String? = nil,
        projectInlineHandlers: ProjectInlineActionHandlers? = nil,
        onSendToAgent: ((String) -> Void)? = nil,
        onOpenThread: @escaping (String) -> Void,
        onOpenLibraryNode: @escaping (ProjectLibraryNode) -> Void
    ) {
        self.message = message
        self.target = target
        self.threads = threads
        self.snapshot = snapshot
        self.textSize = textSize
        self.session = session
        self.terminalAddress = terminalAddress
        self.workspaceRoot = workspaceRoot
        self.suppressQuotedMessageId = suppressQuotedMessageId
        self.projectInlineHandlers = projectInlineHandlers
        self.onSendToAgent = onSendToAgent
        self.onOpenThread = onOpenThread
        self.onOpenLibraryNode = onOpenLibraryNode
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
        VStack(alignment: .trailing, spacing: 4) {
            HStack {
                Spacer(minLength: 36)
                VStack(alignment: .leading, spacing: 8) {
                    if let quoted = visibleQuotedMessage {
                        inlineQuoteView(quoted, colors: colors)
                    }
                    if !message.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text(verbatim: message.content)
                            .font(.system(size: textSize.pointSize))
                            .foregroundStyle(colors.ink)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if let outputs = message.attachedOutputs, !outputs.isEmpty {
                        attachedOutputsStack(outputs, colors: colors)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(colors.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .stroke(colors.hairlineStrong, lineWidth: 0.75)
                )
            }

            Text(verbatim: VelaL10n.formatRelativeTime(timestampMs: Int64(message.timestamp), locale: locale))
                .font(.caption2.monospaced())
                .foregroundStyle(colors.inkTertiary)
                .padding(.trailing, 6)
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
                .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(colors.hairline, lineWidth: 0.5)
                )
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
                            attachedOutputsStack(outputs, colors: colors)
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
            HStack(spacing: 6) {
                Text(verbatim: authorLabel)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)

                if message.notify == false {
                    Text(VelaL10n.r("Silent", locale: locale))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(colors.inkTertiary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(colors.surfaceSubtle, in: Capsule())
                        .overlay(Capsule().stroke(colors.hairline, lineWidth: 0.5))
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
                attachedOutputsStack(outputs, colors: colors)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("projectAgentMessage_\(message.id)")
    }

    @ViewBuilder
    private func messageContentBody(colors: VelaMonoColors) -> some View {
        if let renderSegments = ProjectsMessagesHelpers.hostRenderSegments(for: message) {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(renderSegments) { segment in
                    switch segment {
                    case .prose(let segId, let text, let hasMath):
                        VelaMarkdownView(
                            markdown: text,
                            textSize: textSize,
                            baseId: segId,
                            isHostProjectedProse: true,
                            hostHasMath: hasMath,
                            terminalAddress: terminalAddress,
                            session: session
                        )
                    case .code(_, let lang, let code, let isClosed):
                        VelaCodeSegmentView(
                            lang: lang,
                            code: code,
                            isClosed: isClosed,
                            textSize: textSize
                        )
                    case .artifactCard(_, let card):
                        ArtifactCardView(
                            card: card,
                            terminalAddress: terminalAddress,
                            workspaceRoot: workspaceRoot,
                            session: session
                        )
                    case .projectInline(_, let inline):
                        if case .threadPill(let threadId, let explicitLabel, let status, _) = inline {
                            threadPillButton(
                                threadId: threadId,
                                explicitLabel: explicitLabel,
                                fallbackStatus: status,
                                colors: colors
                            )
                        } else {
                            ProjectInlineSegmentView(
                                inline: inline,
                                onSelectThread: onOpenThread,
                                handlers: projectInlineHandlers
                            )
                        }
                    case .intelligentUi(let id, let source, let isClosed, let mode):
                        IntelligentUIBlockView(
                            blockId: ProjectsMessagesHelpers.scopedIntelligentUiBlockId(
                                segmentId: id,
                                messageId: message.id
                            ),
                            source: source,
                            isClosed: isClosed,
                            isLiveStreaming: false,
                            mode: mode,
                            ptySoftWrap: false,
                            handoffRole: .none,
                            session: session,
                            textSize: textSize,
                            onSendToAgent: onSendToAgent
                        )
                    case .steps, .image:
                        EmptyView()
                    }
                }
            }
        } else if !message.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let blocks = ProjectsMessagesHelpers.parseThreadPillBlocks(message.content)
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(blocks.enumerated()), id: \.offset) { idx, block in
                    switch block {
                    case .markdown(let chunk):
                        VelaMarkdownView(
                            markdown: chunk,
                            textSize: textSize,
                            baseId: "pmsg_\(message.id)_\(idx)",
                            terminalAddress: terminalAddress,
                            session: session
                        )
                    case .threadPill(let threadId, let explicitLabel):
                        threadPillButton(threadId: threadId, explicitLabel: explicitLabel, colors: colors)
                    }
                }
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
        let matched = threads.first(where: { $0.id == threadId })
        let trimmedExplicit = explicitLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = (trimmedExplicit?.isEmpty == false ? trimmedExplicit : nil) ?? matched?.title ?? threadId
        let effective = matched.map { ProjectsHelpers.effectiveThreadStatus(for: $0, snapshot: snapshot) }
        let signal: VelaSignalState = if let effective {
            switch effective {
            case .waitingHuman: .blocked
            case .working: .live
            case .readyForReview: .unread
            case .done: .idle
            }
        } else if let raw = fallbackStatus?.lowercased() {
            switch raw {
            case "working", "running": .live
            case "blocked", "waiting", "waiting_human", "needs_input", "error": .blocked
            case "ready_for_review": .unread
            default: .idle
            }
        } else {
            .idle
        }
        let isWaiting = signal == .blocked

        return Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            onOpenThread(threadId)
        } label: {
            HStack(spacing: 6) {
                VelaStatusDot(state: signal, size: 6.5)
                Text(verbatim: label)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(isWaiting ? colors.blocked : colors.ink)
                    .lineLimit(1)
                Image(systemName: "arrow.up.right")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(isWaiting ? colors.blocked.opacity(0.8) : colors.inkTertiary)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background(isWaiting ? colors.blockedSoft : colors.surface, in: Capsule())
            .overlay(
                Capsule().stroke(isWaiting ? colors.blockedRing : colors.hairlineStrong, lineWidth: 0.75)
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(VelaL10n.r("Project thread \(label)", locale: locale))
        .accessibilityIdentifier("projectMessageThreadPill_\(threadId)")
    }

    // MARK: - `attachedOutputs` Cards

    private func attachedOutputsStack(
        _ outputs: [ProjectAttachedOutput],
        colors: VelaMonoColors
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(outputs.enumerated()), id: \.offset) { index, output in
                attachedOutputCard(output, key: "\(message.id)_\(index)", colors: colors)
            }
        }
    }

    private func attachedOutputCard(
        _ output: ProjectAttachedOutput,
        key: String,
        colors: VelaMonoColors
    ) -> some View {
        let previewNode = ProjectsMessagesHelpers.libraryPreviewNode(for: output)
        let externalURL = ProjectsMessagesHelpers.safeExternalURL(for: output)
        let isCopied = copiedOutputKey == key

        return Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            if let previewNode {
                onOpenLibraryNode(previewNode)
            } else if let externalURL {
                openURL(externalURL)
            } else {
                UIPasteboard.general.string = output.pathOrUrl
                copiedOutputKey = key
                Task {
                    try? await Task.sleep(for: .seconds(1.5))
                    if copiedOutputKey == key { copiedOutputKey = nil }
                }
            }
        } label: {
            HStack(spacing: 10) {
                Image(systemName: iconName(for: output.kind))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                    .frame(width: 22)

                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: output.label)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    Text(verbatim: output.description?.isEmpty == false ? output.description! : output.pathOrUrl)
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }

                Spacer(minLength: 4)

                if isCopied {
                    Text(VelaL10n.r("Copied path", locale: locale))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(colors.live)
                } else {
                    Image(systemName: trailingIcon(for: output.kind, canPreview: previewNode != nil, canOpenURL: externalURL != nil))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.inkTertiary)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(colors.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(colors.hairlineStrong, lineWidth: 0.75)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibilityLabel(for: output, canPreview: previewNode != nil, canOpenURL: externalURL != nil))
        .accessibilityIdentifier("projectAttachedOutput_\(key)")
    }

    private func iconName(for kind: ProjectAttachedOutputKind) -> String {
        switch kind {
        case .artifact: "doc.richtext"
        case .file: "doc.text"
        case .url: "link"
        }
    }

    private func trailingIcon(
        for kind: ProjectAttachedOutputKind,
        canPreview: Bool,
        canOpenURL: Bool
    ) -> String {
        if canPreview { return "chevron.right" }
        if kind == .url && canOpenURL { return "arrow.up.right" }
        return "doc.on.doc"
    }

    private func accessibilityLabel(
        for output: ProjectAttachedOutput,
        canPreview: Bool,
        canOpenURL: Bool
    ) -> LocalizedStringResource {
        if canPreview { return VelaL10n.r("Open attachment", locale: locale) }
        if output.kind == .url && canOpenURL { return VelaL10n.r("Open link", locale: locale) }
        return VelaL10n.r("Copy path", locale: locale)
    }
}
#endif
