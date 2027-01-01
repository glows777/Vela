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
                    .velaCapsulePill(fill: colors.surface, border: colors.hairlineStrong)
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

    private var selected: HerdrSubagentItem? {
        guard let selectedId else { return nil }
        return subagents.first(where: { $0.id == selectedId })
    }

    private var copyableOutput: String {
        guard let selected else { return "" }
        if selected.childTerminalAddress != nil, let childScreenText {
            return childScreenText
        }
        if let sidechainResult, sidechainResult.status == .ready,
            let copyText = sidechainResult.copyText, !copyText.isEmpty
        {
            return copyText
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
                            VelaCopyFeedbackButton(text: copyableOutput) { copiedLog in
                                Image(systemName: copiedLog ? "checkmark" : "doc.on.doc")
                                    .font(.caption.weight(.semibold))
                                    .accessibilityLabel(copiedLog ? VelaL10n.r("Copied log") : VelaL10n.r("Copy log"))
                            }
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
            await watchSubagentDetail(item)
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

                            Image(systemName: "chevron.right").font(.caption2.weight(.bold)).foregroundStyle(colors.inkTertiary)
                        }
                        .padding(EdgeInsets(top: 11, leading: 14, bottom: 11, trailing: 14))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("subagentRow_\(item.id)")

                    if idx < ordered.count - 1 {
                        Divider().padding(.leading, 36)
                    }
                }
            }
            .velaMonoCard(colors: colors, cornerRadius: 20)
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
        let toolCount = sidechainResult?.toolCallCount ?? 0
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
                                CanonicalRenderSegmentsView(
                                    segments: turn.renderSegments,
                                    textSize: session.chatTextSize,
                                    isHostProjectedProse: turn.displaySegments != nil,
                                    terminalAddress: terminalAddress,
                                    session: session,
                                    intelligentUiContext: .projectMessage(messageId: "sub:\(turn.id)"),
                                    renderRichInteractiveSegments: false,
                                    proseIdPrefix: "sub:",
                                    onSendToAgent: nil
                                )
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
        .velaMonoCard(colors: colors, cornerRadius: 14)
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

    private func applySubagentDetail(_ detail: HerdrSubagentDetailState) {
        if detail.childTerminal != nil {
            if let text = detail.childScreenText {
                childScreenText = text
            }
            return
        }
        if let transcript = detail.transcript {
            sidechainResult = transcript
        } else if let err = detail.error, !err.isEmpty, let toolUseId = detail.toolUseId {
            sidechainResult = HerdrSubagentTranscriptResult(
                status: .error,
                toolUseId: toolUseId,
                finished: true,
                messages: [],
                totalLines: 0,
                hasEarlier: false,
                error: err
            )
        }
        isLoadingSidechain = detail.loading
    }

    private func loadLegacySubagentDetailOnce(_ item: HerdrSubagentItem) async {
        if let childAddr = item.childTerminalAddress {
            if let res = try? await session.readScreen(terminal: childAddr) {
                childScreenText = res.plainText ?? res.text
            }
            return
        }
        guard let toolUseId = item.toolUseId else { return }
        isLoadingSidechain = true
        do {
            let res = try await session.getSubagentTranscript(
                terminal: terminalAddress,
                toolUseId: toolUseId
            )
            guard !Task.isCancelled else { return }
            sidechainResult = res
            isLoadingSidechain = false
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
        }
    }

    private func watchSubagentDetail(_ item: HerdrSubagentItem) async {
        if isReadOnly {
            await loadLegacySubagentDetailOnce(item)
            return
        }
        guard item.childTerminalAddress != nil || item.toolUseId != nil else { return }
        if item.childTerminalAddress == nil {
            isLoadingSidechain = true
        }
        let eventStream = await session.eventsStream()
        let subagentId = item.id
        let address = terminalAddress

        let listenerTask = Task { @MainActor in
            for await event in eventStream {
                guard !Task.isCancelled else { return }
                if case .interaction(let state) = event,
                    state.terminal == address,
                    let detail = state.subagentDetails?[subagentId]
                {
                    applySubagentDetail(detail)
                }
            }
        }
        defer { listenerTask.cancel() }

        do {
            let initial = try await session.watchSubagent(
                terminal: address,
                subagentId: subagentId,
                toolUseId: item.childTerminalAddress == nil ? item.toolUseId : nil,
                childTerminal: item.childTerminalAddress
            )
            guard !Task.isCancelled else {
                await session.unwatchSubagent(terminal: address, subagentId: subagentId)
                return
            }
            applySubagentDetail(initial)
        } catch is CancellationError {
            await session.unwatchSubagent(terminal: address, subagentId: subagentId)
            return
        } catch let error as BridgeClientError where error.isUnsupportedMethodError {
            listenerTask.cancel()
            await loadLegacySubagentDetailOnce(item)
            return
        } catch {
            guard !Task.isCancelled else { return }
            if let toolUseId = item.toolUseId, item.childTerminalAddress == nil {
                sidechainResult = HerdrSubagentTranscriptResult(
                    status: .error,
                    toolUseId: toolUseId,
                    finished: true,
                    messages: [],
                    totalLines: 0,
                    hasEarlier: false,
                    error: error.localizedDescription
                )
            }
            isLoadingSidechain = false
            return
        }

        await withTaskCancellationHandler {
            await listenerTask.value
        } onCancel: {
            listenerTask.cancel()
        }

        await session.unwatchSubagent(terminal: address, subagentId: subagentId)
    }
}
#endif
