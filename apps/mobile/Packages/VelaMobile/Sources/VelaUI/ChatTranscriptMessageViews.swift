#if os(iOS)
import SwiftUI
import VelaProtocol

/// Right-aligned Mono user turn bubble consuming host-projected `displayText` (stripped of
/// single-turn UI contracts), `<hc from="...">` clickable sub-agent report cards, and
/// context-menu actions for Rewind & Branch.
struct ChatUserTurnView: View {
    let display: CanonicalTurn
    let textSize: ChatTextSize
    let highlighted: Bool
    var isLeadingThreadPrompt: Bool = false
    let onJumpToSubagent: (String) -> Void
    var onRewindHere: (() -> Void)? = nil
    var onBranchHere: (() -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let sourceText = display.resolvedDisplayText
        let forwarded: ParsedProjectForwardedMessage? = {
            if let runtime = ProjectForwardedParser.parse(sourceText) {
                return runtime
            }
            if isLeadingThreadPrompt {
                return ProjectForwardedParser.classifyLeadingThreadPrompt(sourceText)
            }
            return nil
        }()

        if let forwarded {
            ProjectForwardedDisclosureView(
                item: forwarded,
                textSize: textSize,
                highlighted: highlighted
            )
        } else {
            userTurnContent(sourceText: sourceText, colors: colors)
        }
    }

    @ViewBuilder
    private func userTurnContent(sourceText: String, colors: VelaMonoColors) -> some View {
        let reports = HerdrHcParser.extractReports(from: sourceText)
        let bodyText = reports.isEmpty
            ? sourceText.trimmingCharacters(in: .whitespacesAndNewlines)
            : HerdrHcParser.strippingHcReports(from: sourceText)

        VStack(alignment: .trailing, spacing: 8) {
            ForEach(reports) { report in
                Button {
                    onJumpToSubagent(report.reach ?? report.from)
                } label: {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) {
                            Image(systemName: "arrow.turn.down.right")
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(colors.live)
                            Text(VelaL10n.r("From \(report.from)"))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(colors.ink)
                                .lineLimit(1)
                            Spacer(minLength: 6)
                            Image(systemName: "arrow.up.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(colors.inkTertiary)
                        }
                        if !report.body.isEmpty {
                            Text(verbatim: report.body)
                                .font(.system(size: max(12, textSize.pointSize - 1)))
                                .foregroundStyle(colors.inkSecondary)
                                .lineLimit(4)
                                .multilineTextAlignment(.leading)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(12)
                    .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .stroke(colors.hairlineStrong, lineWidth: 0.75)
                    )
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("hcReportCard_\(report.from)")
            }

            if !bodyText.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text(verbatim: bodyText)
                        .font(.system(size: textSize.pointSize))
                        .foregroundStyle(colors.ink)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)

                    if let images = display.message.images, !images.isEmpty {
                        HStack(spacing: 6) {
                            ForEach(Array(images.enumerated()), id: \.offset) { _, image in
                                let name: String = switch image {
                                case .original(let n), .retained(let n), .draft(let n, _): n
                                }
                                Label(name, systemImage: "photo")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(colors.inkSecondary)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(colors.surfaceSubtle, in: Capsule())
                            }
                        }
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(colors.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 20, style: .continuous)
                        .stroke(highlighted ? colors.live : colors.hairline, lineWidth: highlighted ? 1.5 : 0.75)
                )
                .frame(maxWidth: 320, alignment: .trailing)
                .contextMenu {
                    if let onRewindHere {
                        Button(action: onRewindHere) {
                            Label(VelaL10n.r("Rewind to Here…"), systemImage: "arrow.counterclockwise")
                        }
                    }
                    if let onBranchHere {
                        Button(action: onBranchHere) {
                            Label(VelaL10n.r("Branch from Here"), systemImage: "arrow.triangle.branch")
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

/// Full-bleed Mono assistant turn consuming host-projected `CanonicalDisplaySegment` directly
/// (`prose`, `code`, `mdx`, `artifact_card`, `project_inline`) alongside collapsible step blocks
/// and settled per-turn changed-file summary pills.
struct ChatAssistantTurnView: View {
    let display: CanonicalTurn
    let terminalAddress: String
    let workspaceRoot: String?
    let engine: String?
    let textSize: ChatTextSize
    let highlighted: Bool
    let isLiveTurn: Bool
    let isLatestAssistantTurn: Bool
    let mcpAppsByToolId: [String: McpAppToolMetadata]
    var stepSummariesByKey: [String: HerdrLocalizedSummary] = [:]
    let session: BridgeSessionModel
    let onSendToAgent: ((String) -> Void)?
    var onOpenWorkspaceInspector: (() -> Void)? = nil
    var onSelectProjectThread: ((String) -> Void)? = nil
    var projectInlineHandlers: ProjectInlineActionHandlers? = nil

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let speaker = HerdrChatHelpers.assistantLabel(for: engine)
        let isHostProjected = display.displaySegments != nil
        let renderSegs = display.renderSegments(isStreaming: isLiveTurn, mcpAppsByToolId: mcpAppsByToolId)
        let firstIuiId = renderSegs.first {
            if case .intelligentUi = $0 { return true }
            return false
        }?.id

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                EngineIcon(engine: engine, size: 16)
                Text(verbatim: speaker)
                    .font(.caption.weight(.bold))
                    .foregroundStyle(colors.ink)
                if let duration = VelaL10n.formatDuration(ms: display.message.durationMs) {
                    Text(verbatim: "· \(duration)")
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                }
                Spacer()
            }

            ForEach(renderSegs) { segment in
                switch segment {
                case .steps(_, let group):
                    let split = Self.splitStepGroupAskCards(group)
                    if let filteredGroup = split.remainingGroup {
                        let liveSummary = filteredGroup.segmentKey.flatMap { stepSummariesByKey[$0] }
                        ChatStepGroupCard(
                            group: filteredGroup,
                            textSize: textSize,
                            localizedSummary: liveSummary ?? filteredGroup.localizedSummary
                        )
                    }
                    ForEach(split.askCards) { askCard in
                        ChatAskQuestionCardView(card: askCard, textSize: textSize)
                    }
                case .prose(let segId, let text, let hasMath):
                    VelaMarkdownView(
                        markdown: text,
                        textSize: textSize,
                        baseId: segId,
                        isHostProjectedProse: isHostProjected,
                        hostHasMath: hasMath,
                        terminalAddress: terminalAddress,
                        session: session
                    )
                case .code(_, let lang, let code, let isClosed):
                    VelaCodeSegmentView(lang: lang, code: code, isClosed: isClosed, textSize: textSize)
                case .artifactCard(_, let card):
                    ArtifactCardView(
                        card: card,
                        terminalAddress: terminalAddress,
                        workspaceRoot: workspaceRoot,
                        session: session
                    )
                case .projectInline(_, let inline):
                    ProjectInlineSegmentView(
                        inline: inline,
                        onSelectThread: onSelectProjectThread,
                        handlers: projectInlineHandlers
                    )
                case .intelligentUi(let id, let source, let isClosed, let mode):
                    let effectiveClosed = mode == .mdx ? (!isLiveTurn && isClosed) : isClosed
                    let handoffRole: IntelligentUISandboxHandoffRole =
                        (isLatestAssistantTurn && id == firstIuiId)
                        ? .committedTurn(terminal: terminalAddress, mode: mode)
                        : .none
                    IntelligentUIBlockView(
                        blockId: id,
                        source: source,
                        isClosed: effectiveClosed,
                        isLiveStreaming: isLiveTurn || !effectiveClosed,
                        mode: mode,
                        ptySoftWrap: false,
                        handoffRole: handoffRole,
                        session: session,
                        textSize: textSize,
                        onSendToAgent: onSendToAgent
                    )
                case .image(_, let image):
                    HStack(spacing: 6) {
                        Image(systemName: "photo")
                            .font(.caption)
                            .foregroundStyle(colors.inkSecondary)
                        Text(verbatim: image.name)
                            .font(.caption.monospaced())
                            .foregroundStyle(colors.ink)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(colors.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(colors.hairline, lineWidth: 0.75)
                    )
                }
            }

            if !isLiveTurn {
                let turnChanges = HerdrTurnChangesExtractor.collectCached(from: display)
                if !turnChanges.isEmpty {
                    ChatTurnChangesPillView(
                        summary: turnChanges,
                        workspaceRoot: workspaceRoot,
                        onOpenWorkspaceInspector: onOpenWorkspaceInspector
                    )
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(highlighted ? 10 : 0)
        .background(
            highlighted ? colors.liveSoft : Color.clear,
            in: RoundedRectangle(cornerRadius: 16, style: .continuous)
        )
    }
    private static func splitStepGroupAskCards(
        _ group: CanonicalTurnStepGroup
    ) -> (remainingGroup: CanonicalTurnStepGroup?, askCards: [HerdrAskCardData]) {
        var askCards: [HerdrAskCardData] = []
        var keptItems: [CanonicalStepItem] = []
        var removedTools = 0
        var removedRunning = 0
        var removedErrors = 0

        for item in group.items {
            if case .tool(_, let call) = item, let parsed = HerdrAskCardParser.parse(call) {
                askCards.append(parsed)
                removedTools += 1
                if call.status == .running || call.status == .pending {
                    removedRunning += 1
                }
                if call.status == .error || call.isError == true {
                    removedErrors += 1
                }
            } else {
                keptItems.append(item)
            }
        }

        if askCards.isEmpty {
            return (group, [])
        }
        if keptItems.isEmpty {
            return (nil, askCards)
        }
        let nextGroup = CanonicalTurnStepGroup(
            id: group.id,
            items: keptItems,
            thoughtCount: group.thoughtCount,
            commandCount: max(0, group.commandCount - removedTools),
            runningCount: max(0, group.runningCount - removedRunning),
            errorCount: max(0, group.errorCount - removedErrors),
            summaryLabel: group.summaryLabel,
            segmentKey: group.segmentKey,
            localizedSummary: group.localizedSummary
        )
        return (nextGroup, askCards)
    }
}

/// Collapsible flat `Thought + Commands` rollup block matching Desktop's calm editorial cadence.
struct ChatStepGroupCard: View {
    let group: CanonicalTurnStepGroup
    let textSize: ChatTextSize
    var localizedSummary: HerdrLocalizedSummary? = nil

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @State private var expanded: Bool = false

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.easeInOut(duration: 0.18)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    if group.isRunning {
                        VelaStatusMark(state: .working, size: 13)
                    } else if group.hasError {
                        VelaStatusMark(state: .blocked, size: 13)
                    } else {
                        VelaStatusMark(state: .thought, size: 13)
                    }

                    Text(verbatim: VelaL10n.stepGroupSummary(
                        group,
                        localizedSummary: localizedSummary,
                        locale: locale
                    ))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(colors.inkSecondary)
                        .lineLimit(1)

                    Spacer()

                    Image(systemName: expanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(colors.inkTertiary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("stepGroupToggle_\(group.id)")

            if expanded {
                Divider()
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(group.items) { item in
                        switch item {
                        case .thought(_, let text), .commentary(_, let text):
                            Text(verbatim: text)
                                .font(.system(size: max(11.5, textSize.pointSize - 1.5)))
                                .foregroundStyle(colors.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        case .tool(_, let call):
                            if let askCard = HerdrAskCardParser.parse(call) {
                                ChatAskQuestionCardView(card: askCard, textSize: textSize)
                            } else {
                                toolCallRow(call, colors: colors)
                            }
                        }
                    }
                }
                .padding(12)
            }
        }
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(group.hasError ? colors.blockedRing : colors.hairline, lineWidth: 0.75)
        )
    }

    private func toolCallRow(_ call: MessageToolCall, colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                if call.status == .running || call.status == .pending {
                    VelaStatusMark(state: .working, size: 11)
                } else if call.status == .error || call.isError == true {
                    VelaStatusMark(state: .blocked, size: 11)
                } else {
                    VelaStatusMark(state: .done, size: 11)
                }
                Text(verbatim: call.name)
                    .font(.caption.monospaced().weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                if let argSummary = toolInputSummary(call.input) {
                    Text(verbatim: argSummary)
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                        .lineLimit(1)
                }
                Spacer()
                if let durText = VelaL10n.formatDuration(ms: call.durationMs, minimumMs: 100) {
                    Text(verbatim: durText)
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                }
            }
            if let output = call.output?.trimmingCharacters(in: .whitespacesAndNewlines), !output.isEmpty {
                Text(verbatim: String(output.prefix(240)))
                    .font(.caption2.monospaced())
                    .foregroundStyle(call.isError == true ? colors.blocked : colors.inkSecondary)
                    .lineLimit(4)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
        }
    }

    private func toolInputSummary(_ input: AnyJSON?) -> String? {
        guard let obj = input?.objectValue else { return nil }
        for key in ["path", "command", "cmd", "file_path", "pattern", "query"] {
            if let val = obj[key]?.stringValue, !val.isEmpty {
                return val
            }
        }
        return nil
    }
}

/// Drives smooth 60fps `ByWord` reveal pacing for the trailing host-projected prose segment
/// in `ChatLivePreviewView`, snapping instantly under Reduce Motion or settling phase.
@MainActor
@Observable
final class StreamingRevealDriver {
    private var pacer = StreamingRevealPacer()
    private var activeSegmentId: String?
    private var loopTask: Task<Void, Never>?
    private var lastTickUptime: TimeInterval = 0

    public private(set) var visibleText: String = ""
    public private(set) var syncedSegmentId: String?

    func sync(segmentId: String?, targetText: String, streaming: Bool, reduceMotion: Bool) {
        guard let segmentId else {
            stop()
            activeSegmentId = nil
            syncedSegmentId = nil
            visibleText = ""
            pacer.reset("")
            return
        }

        let nowMs = ProcessInfo.processInfo.systemUptime * 1000
        if activeSegmentId != segmentId {
            activeSegmentId = segmentId
            pacer.reset("", nowMs: nowMs, streaming: streaming)
        }

        let shouldSnap = reduceMotion || !streaming
        pacer.setTarget(targetText, snap: shouldSnap, streaming: streaming, nowMs: nowMs)
        syncedSegmentId = segmentId
        visibleText = pacer.currentText

        if shouldSnap || !pacer.isAnimating {
            stop()
        } else {
            startLoopIfNeeded()
        }
    }

    func stop() {
        loopTask?.cancel()
        loopTask = nil
    }

    private func startLoopIfNeeded() {
        guard loopTask == nil else { return }
        lastTickUptime = ProcessInfo.processInfo.systemUptime
        loopTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .milliseconds(16))
                } catch {
                    return
                }
                guard let self, !Task.isCancelled else { return }
                let now = ProcessInfo.processInfo.systemUptime
                let dtMs = max(1, (now - self.lastTickUptime) * 1000)
                self.lastTickUptime = now
                let step = self.pacer.step(dtMs: dtMs)
                self.visibleText = step.text
                if step.done {
                    self.loopTask = nil
                    return
                }
            }
        }
    }
}

/// Live streaming `HerdrLivePreview` surface rendering directly from host-projected
/// `displaySegments` with `ByWord` smooth reveal pacing, soft edge gradient, and Reduce Motion snap.
struct ChatLivePreviewView: View {
    let preview: HerdrLivePreview
    let engine: String?
    let textSize: ChatTextSize
    let session: BridgeSessionModel
    let onSendToAgent: ((String) -> Void)?
    var onSelectProjectThread: ((String) -> Void)? = nil
    var projectInlineHandlers: ProjectInlineActionHandlers? = nil

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var revealDriver = StreamingRevealDriver()

    private struct RevealSyncKey: Equatable {
        let terminal: String
        let turn: Int
        let phase: HerdrLivePreviewPhase
        let reduceMotion: Bool
        let segmentId: String?
        let markdown: String
    }

    private var trailingProseTarget: (id: String, markdown: String)? {
        guard let last = preview.renderSegments.last,
            case .prose(let id, let md, _) = last
        else { return nil }
        return (id, md)
    }

    private var revealSyncKey: RevealSyncKey {
        let target = trailingProseTarget
        return RevealSyncKey(
            terminal: preview.terminal,
            turn: preview.turn,
            phase: preview.phase,
            reduceMotion: reduced,
            segmentId: target?.id,
            markdown: target?.markdown ?? ""
        )
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let speaker = HerdrChatHelpers.assistantLabel(for: engine ?? preview.engine)
        let thinking = preview.thinking?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let segments = preview.renderSegments
        let isHostProjected = preview.displaySegments != nil
        let hasProseOrSegments = !segments.isEmpty
        let firstIuiId = segments.first {
            if case .intelligentUi = $0 { return true }
            return false
        }?.id

        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                EngineIcon(engine: engine ?? preview.engine, size: 16)
                Text(verbatim: speaker)
                    .font(.caption.weight(.bold))
                    .foregroundStyle(colors.ink)
                VelaStatusMark(state: hasProseOrSegments ? .working : .thinking, size: 12)
                Text(
                    preview.phase == .settling
                        ? VelaL10n.r("Settling…")
                        : (!hasProseOrSegments ? VelaL10n.r("Thinking…") : VelaL10n.r("Streaming…"))
                )
                .font(.caption2.weight(.medium))
                .foregroundStyle(colors.inkSecondary)
                Spacer()
            }

            if !thinking.isEmpty {
                Text(verbatim: thinking)
                    .font(.system(size: max(11.5, textSize.pointSize - 1.5)))
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(4)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(colors.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(colors.hairline, lineWidth: 0.75)
                    )
            }

            ForEach(segments) { segment in
                switch segment {
                case .steps(_, let group):
                    ChatStepGroupCard(
                        group: group,
                        textSize: textSize
                    )
                case .prose(let segId, let md, let hasMath):
                    let isLast = segId == segments.last?.id
                    let renderedMd: String = {
                        guard isLast && !reduced && preview.phase == .streaming else {
                            return md
                        }
                        if revealDriver.syncedSegmentId == segId {
                            return revealDriver.visibleText
                        }
                        return ""
                    }()
                    if !renderedMd.isEmpty {
                        VelaMarkdownView(
                            markdown: renderedMd,
                            textSize: textSize,
                            baseId: segId,
                            isHostProjectedProse: isHostProjected,
                            hostHasMath: hasMath,
                            terminalAddress: preview.terminal,
                            session: session
                        )
                        .overlay(alignment: .bottom) {
                            if isLast && !reduced && preview.phase == .streaming {
                                LinearGradient(
                                    colors: [colors.canvas.opacity(0), colors.canvas.opacity(0.65)],
                                    startPoint: .top,
                                    endPoint: .bottom
                                )
                                .frame(height: textSize.pointSize * 3.5)
                                .allowsHitTesting(false)
                            }
                        }
                    }
                case .code(_, let lang, let code, let isClosed):
                    VelaCodeSegmentView(lang: lang, code: code, isClosed: isClosed, textSize: textSize)
                case .artifactCard(_, let card):
                    ArtifactCardView(
                        card: card,
                        terminalAddress: preview.terminal,
                        session: session
                    )
                case .projectInline(_, let inline):
                    ProjectInlineSegmentView(
                        inline: inline,
                        onSelectThread: onSelectProjectThread,
                        handlers: projectInlineHandlers
                    )
                case .intelligentUi(let id, let source, let isClosed, let mode):
                    let handoffRole: IntelligentUISandboxHandoffRole =
                        (id == firstIuiId)
                        ? .livePreview(terminal: preview.terminal, mode: mode)
                        : .none
                    IntelligentUIBlockView(
                        blockId: id,
                        source: source,
                        isClosed: mode == .mdx ? false : isClosed,
                        isLiveStreaming: true,
                        mode: mode,
                        ptySoftWrap: preview.source == .pty,
                        handoffRole: handoffRole,
                        session: session,
                        textSize: textSize,
                        onSendToAgent: onSendToAgent
                    )
                case .image:
                    EmptyView()
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onChange(of: revealSyncKey, initial: true) { _, _ in
            let target = trailingProseTarget
            revealDriver.sync(
                segmentId: target?.id,
                targetText: target?.markdown ?? "",
                streaming: preview.phase == .streaming,
                reduceMotion: reduced
            )
        }
        .onDisappear {
            revealDriver.stop()
        }
        .accessibilityIdentifier("chatLivePreview")
    }
}
#endif
