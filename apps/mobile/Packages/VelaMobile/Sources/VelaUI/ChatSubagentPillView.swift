#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Compact tappable Liquid Glass pill displaying active and recent subagents for a chat turn.
struct ChatSubagentPillView: View {
    let subagents: [HerdrSubagentItem]
    let onTap: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    private var runningCount: Int {
        subagents.filter { $0.status == .running }.count
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        if !subagents.isEmpty {
            HStack {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    onTap()
                } label: {
                    HStack(spacing: 6) {
                        if runningCount > 0 {
                            VelaStatusMark(state: .working, size: 11)
                        } else {
                            Image(systemName: "cpu")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(colors.inkSecondary)
                        }
                        Text(
                            runningCount > 0
                                ? VelaL10n.r("\(runningCount) subagents running")
                                : VelaL10n.r("\(subagents.count) subagents")
                        )
                        .font(.caption.weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(colors.ink)

                        Image(systemName: "chevron.up")
                            .font(.system(size: 9, weight: .bold))
                            .foregroundStyle(colors.inkTertiary)
                    }
                    .padding(.horizontal, 11)
                    .padding(.vertical, 6)
                    .background(colors.surface, in: Capsule())
                    .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("chatSubagentPill")

                Spacer()
            }
        }
    }
}

/// Native iOS 26 sheet listing active & recent subagents with sidechain JSONL turn/step
/// drill-down (live refresh while running, full read-only history when finished or archived),
/// child terminal output tail, ANSI stripping, one-tap Copy Log, and Open Terminal jump.
struct ChatSubagentSheetView: View {
    let subagents: [HerdrSubagentItem]
    let terminalAddress: String
    var isReadOnly: Bool = false
    let session: BridgeSessionModel
    let onRefreshTranscript: () -> Void
    let onOpenTerminal: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var selectedId: String?
    @State private var childScreenText: String?
    @State private var sidechainResult: HerdrSubagentTranscriptResult?
    @State private var isLoadingSidechain = false
    @State private var promptExpanded = false
    @State private var copiedLog = false

    private var selected: HerdrSubagentItem? {
        guard let selectedId else { return nil }
        return subagents.first(where: { $0.id == selectedId })
    }

    private var copyableOutput: String {
        guard let selected else { return "" }
        if selected.childTerminalAddress != nil, let childScreenText {
            return childScreenText
        }
        if let sidechainResult {
            return HerdrSubagentExtractor.formatTranscriptForCopy(
                sidechainResult,
                fallbackOutput: selected.output
            )
        }
        return selected.output
    }

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            Group {
                if let item = selected {
                    detailView(item, colors: colors)
                } else {
                    listView(colors: colors)
                }
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(selected?.title ?? VelaL10n.tr("Subagents", locale: locale))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if selected != nil {
                        Button(VelaL10n.r("Back")) {
                            selectedId = nil
                            childScreenText = nil
                            sidechainResult = nil
                            isLoadingSidechain = false
                            promptExpanded = false
                        }
                    } else {
                        Button(VelaL10n.r("Done")) {
                            dismiss()
                        }
                    }
                }

                if let item = selected {
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        if !copyableOutput.isEmpty {
                            Button {
                                UIPasteboard.general.string = copyableOutput
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                copiedLog = true
                                Task {
                                    try? await Task.sleep(for: .milliseconds(1400))
                                    await MainActor.run { copiedLog = false }
                                }
                            } label: {
                                Image(systemName: copiedLog ? "checkmark" : "doc.on.doc")
                                    .font(.caption.weight(.semibold))
                            }
                            .accessibilityLabel(copiedLog ? VelaL10n.r("Copied log") : VelaL10n.r("Copy log"))
                        }

                        if let childAddr = item.childTerminalAddress {
                            Button {
                                dismiss()
                                onOpenTerminal(childAddr)
                            } label: {
                                Image(systemName: "terminal")
                                    .font(.caption.weight(.semibold))
                            }
                            .accessibilityLabel(VelaL10n.r("Open Terminal"))
                            .accessibilityIdentifier("subagentOpenTerminalButton")
                        }
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(36)
        .task(id: "\(terminalAddress)::\(selected?.id ?? "")") {
            guard let item = selected else { return }
            await pollSubagentDetail(item)
        }
        .accessibilityIdentifier("chatSubagentSheet")
    }

    private func listView(colors: VelaMonoColors) -> some View {
        ScrollView {
            VStack(spacing: 0) {
                let ordered = Array(subagents.reversed())
                ForEach(Array(ordered.enumerated()), id: \.element.id) { idx, item in
                    Button {
                        childScreenText = nil
                        sidechainResult = nil
                        isLoadingSidechain = false
                        promptExpanded = false
                        selectedId = item.id
                    } label: {
                        HStack(spacing: 10) {
                            VelaStatusMark(state: statusMark(for: item.status), size: 12)

                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: item.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(colors.ink)
                                    .lineLimit(1)

                                HStack(spacing: 6) {
                                    if !item.agentKind.isEmpty {
                                        Text(verbatim: localizedKind(item.agentKind))
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(colors.inkSecondary)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 1.5)
                                            .background(colors.surfaceSubtle, in: Capsule())
                                    }
                                    Text(verbatim: statusText(for: item))
                                        .font(.caption2)
                                        .foregroundStyle(item.status == .error ? colors.blocked : colors.inkTertiary)
                                }
                            }

                            Spacer(minLength: 4)

                            if let dur = VelaL10n.formatDuration(ms: item.durationMs, locale: locale) {
                                Text(verbatim: dur)
                                    .font(.caption2.monospaced())
                                    .monospacedDigit()
                                    .foregroundStyle(colors.inkTertiary)
                            }

                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(colors.inkTertiary)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 11)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("subagentRow_\(item.id)")

                    if idx < ordered.count - 1 {
                        Divider().padding(.leading, 36)
                    }
                }
            }
            .background(colors.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .stroke(colors.hairline, lineWidth: 0.75)
            )
            .padding(16)
        }
    }

    @ViewBuilder
    private func detailView(_ item: HerdrSubagentItem, colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            detailMetaBar(item, colors: colors)
            Divider()

            if item.childTerminalAddress != nil {
                rawOutputScroll(
                    prompt: item.prompt,
                    output: childScreenText ?? item.output,
                    note: nil,
                    colors: colors
                )
            } else if item.toolUseId != nil {
                sidechainDetailBody(item, colors: colors)
            } else {
                rawOutputScroll(
                    prompt: item.prompt,
                    output: item.output,
                    note: nil,
                    colors: colors
                )
            }
        }
    }

    private func detailMetaBar(_ item: HerdrSubagentItem, colors: VelaMonoColors) -> some View {
        let kind = sidechainResult?.agentType ?? item.agentKind
        let turns = resolvedTurns(for: sidechainResult)
        let toolCount = HerdrSubagentExtractor.countToolCalls(in: turns)
        let running = item.status == .running && !isReadOnly && sidechainResult?.finished != true

        return HStack(spacing: 6) {
            VelaStatusMark(
                state: running ? .working : (item.status == .error ? .blocked : .done),
                size: 11
            )
            Text(verbatim: running ? VelaL10n.tr("Working", locale: locale) : statusText(for: item))
                .font(.caption.weight(.medium))
                .foregroundStyle(item.status == .error ? colors.blocked : colors.inkSecondary)

            if !kind.isEmpty {
                Text(verbatim: localizedKind(kind))
                    .font(.caption2.monospaced())
                    .foregroundStyle(colors.inkSecondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(colors.surfaceSubtle, in: Capsule())
            }

            if toolCount > 0 {
                Text(VelaL10n.r("\(toolCount) tool calls"))
                    .font(.caption2.monospaced())
                    .monospacedDigit()
                    .foregroundStyle(colors.inkTertiary)
            }

            Spacer()

            if isReadOnly {
                Text(VelaL10n.r("Read-Only"))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(colors.surfaceSubtle, in: Capsule())
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(colors.surface)
    }

    @ViewBuilder
    private func sidechainDetailBody(_ item: HerdrSubagentItem, colors: VelaMonoColors) -> some View {
        if isLoadingSidechain && sidechainResult == nil {
            VStack(spacing: 10) {
                ProgressView()
                Text(VelaL10n.r("Loading subagent transcript…"))
                    .font(.caption)
                    .foregroundStyle(colors.inkSecondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityIdentifier("subagentSidechainLoading")
        } else if let result = sidechainResult {
            switch result.status {
            case .ready:
                sidechainTurnsScroll(item: item, result: result, colors: colors)
            case .missing, .unsupported:
                rawOutputScroll(
                    prompt: item.prompt,
                    output: item.output,
                    note: VelaL10n.tr("No sidechain transcript available for this subagent.", locale: locale),
                    colors: colors
                )
            case .error:
                VStack(alignment: .leading, spacing: 10) {
                    Label(VelaL10n.r("Couldn't load subagent transcript"), systemImage: "exclamationmark.triangle")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(colors.blocked)
                    if let err = result.error, !err.isEmpty {
                        Text(verbatim: err)
                            .font(.caption)
                            .foregroundStyle(colors.inkSecondary)
                    }
                    if !item.output.isEmpty {
                        rawOutputScroll(prompt: "", output: item.output, note: nil, colors: colors)
                    }
                    Spacer(minLength: 0)
                }
                .padding(14)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
        } else {
            rawOutputScroll(prompt: item.prompt, output: item.output, note: nil, colors: colors)
        }
    }

    private func sidechainTurnsScroll(
        item: HerdrSubagentItem,
        result: HerdrSubagentTranscriptResult,
        colors: VelaMonoColors
    ) -> some View {
        let turns = resolvedTurns(for: result)
        let firstIsUser = turns.first?.message.role == .user
        let promptText = firstIsUser
            ? (turns.first?.resolvedDisplayText.trimmingCharacters(in: .whitespacesAndNewlines) ?? item.prompt)
            : item.prompt
        let bodyTurns = firstIsUser ? Array(turns.dropFirst()) : turns
        let liveRunning = item.status == .running && !result.finished && !isReadOnly

        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                if result.hasEarlier {
                    Text(VelaL10n.r("Showing latest \(result.totalLines) lines"))
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                }

                if !promptText.isEmpty {
                    promptCard(promptText, colors: colors)
                }

                if bodyTurns.isEmpty {
                    Text(
                        verbatim: item.output.isEmpty
                            ? VelaL10n.tr("Waiting for subagent output…", locale: locale)
                            : item.output
                    )
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(colors.inkSecondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    ForEach(bodyTurns) { turn in
                        if turn.message.role == .user {
                            let text = turn.resolvedDisplayText.trimmingCharacters(in: .whitespacesAndNewlines)
                            if !text.isEmpty {
                                Text(verbatim: text)
                                    .font(.caption)
                                    .foregroundStyle(colors.inkSecondary)
                                    .padding(10)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(colors.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            }
                        } else {
                            VStack(alignment: .leading, spacing: 8) {
                                ForEach(turn.renderSegments) { seg in
                                    switch seg {
                                    case .steps(_, let group):
                                        ChatStepGroupCard(
                                            group: group,
                                            textSize: session.chatTextSize
                                        )
                                    case .prose(let segId, let md, let hasMath):
                                        VelaMarkdownView(
                                            markdown: md,
                                            textSize: session.chatTextSize,
                                            baseId: "sub:\(segId)",
                                            isHostProjectedProse: turn.displaySegments != nil,
                                            hostHasMath: hasMath,
                                            terminalAddress: terminalAddress,
                                            session: session
                                        )
                                    case .code(_, let lang, let code, let isClosed):
                                        VelaCodeSegmentView(
                                            lang: lang,
                                            code: code,
                                            isClosed: isClosed,
                                            textSize: session.chatTextSize
                                        )
                                    case .artifactCard, .projectInline, .intelligentUi, .image:
                                        EmptyView()
                                    }
                                }
                            }
                            .accessibilityIdentifier("subagentTurn_\(turn.id)")
                        }
                    }
                }

                if liveRunning {
                    HStack {
                        Spacer()
                        VelaStatusMark(state: .working, size: 12)
                        Spacer()
                    }
                    .padding(.vertical, 4)
                }
            }
            .padding(14)
        }
        .accessibilityIdentifier("subagentSidechainReady")
    }

    private func promptCard(_ promptText: String, colors: VelaMonoColors) -> some View {
        let isLong = promptText.count > 220 || promptText.split(whereSeparator: \.isNewline).count > 4
        return VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(VelaL10n.r("Prompt"))
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(colors.inkTertiary)
                Spacer()
                if isLong {
                    Button(promptExpanded ? VelaL10n.r("Show less") : VelaL10n.r("Show full task")) {
                        promptExpanded.toggle()
                    }
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                    .buttonStyle(.plain)
                }
            }
            Text(verbatim: promptText)
                .font(.caption)
                .foregroundStyle(colors.ink)
                .lineLimit(promptExpanded ? nil : 4)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
    }

    private func rawOutputScroll(
        prompt: String,
        output: String,
        note: String?,
        colors: VelaMonoColors
    ) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                if !prompt.isEmpty {
                    promptCard(prompt, colors: colors)
                }
                if let note, !note.isEmpty {
                    Text(verbatim: note)
                        .font(.caption)
                        .foregroundStyle(colors.inkTertiary)
                }
                Text(
                    verbatim: output.isEmpty
                        ? VelaL10n.tr("Waiting for subagent output…", locale: locale)
                        : output
                )
                .font(.system(size: 11.5, design: .monospaced))
                .foregroundStyle(output.isEmpty ? colors.inkSecondary : colors.ink)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(14)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func resolvedTurns(for result: HerdrSubagentTranscriptResult?) -> [CanonicalTurn] {
        guard let result, result.status == .ready else { return [] }
        if let canonical = result.canonicalTurns, !canonical.isEmpty {
            return canonical
        }
        return result.messages.map { HerdrChatHelpers.canonicalTurn(for: $0) }
    }

    private func statusMark(for status: HerdrSubagentItem.Status) -> HerdrStatusMarkState {
        switch status {
        case .running: .working
        case .done: .done
        case .error: .blocked
        }
    }

    private func statusText(for item: HerdrSubagentItem) -> String {
        switch item.status {
        case .running: VelaL10n.tr("Working", locale: locale)
        case .done: VelaL10n.tr("Done", locale: locale)
        case .error: VelaL10n.tr("Error", locale: locale)
        }
    }

    private func localizedKind(_ kind: String) -> String {
        switch kind {
        case "teammate": VelaL10n.tr("teammate", locale: locale)
        case "background": VelaL10n.tr("background", locale: locale)
        default: kind
        }
    }

    private func pollSubagentDetail(_ item: HerdrSubagentItem) async {
        if let childAddr = item.childTerminalAddress {
            while !Task.isCancelled {
                if let res = try? await session.readScreen(terminal: childAddr) {
                    childScreenText = HerdrSubagentExtractor.stripAnsi(res.text)
                }
                do {
                    try await Task.sleep(for: .seconds(2))
                } catch {
                    return
                }
            }
            return
        }

        guard let toolUseId = item.toolUseId else { return }
        isLoadingSidechain = true
        while !Task.isCancelled {
            do {
                let res = try await session.getSubagentTranscript(
                    terminal: terminalAddress,
                    toolUseId: toolUseId
                )
                guard !Task.isCancelled else { return }
                sidechainResult = res
                isLoadingSidechain = false
                let shouldContinue = !isReadOnly
                    && !res.finished
                    && (res.status == .ready || (res.status == .missing && item.status == .running))
                if !shouldContinue {
                    return
                }
                onRefreshTranscript()
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled else { return }
                sidechainResult = HerdrSubagentTranscriptResult(
                    status: .error,
                    toolUseId: toolUseId,
                    finished: true,
                    messages: [],
                    totalLines: 0,
                    hasEarlier: false,
                    error: error.localizedDescription
                )
                isLoadingSidechain = false
                return
            }
            do {
                try await Task.sleep(for: .seconds(2))
            } catch {
                return
            }
        }
    }
}
#endif
