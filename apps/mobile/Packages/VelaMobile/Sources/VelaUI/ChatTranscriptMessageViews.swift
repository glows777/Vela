#if os(iOS)
import SwiftUI
import VelaProtocol

/// Right-aligned Mono user turn bubble with `<hc from="...">` clickable sub-agent report jump cards.
struct ChatUserTurnView: View {
    let display: HerdrDisplayMessage
    let textSize: ChatTextSize
    let highlighted: Bool
    let onJumpToSubagent: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let reports = HerdrHcParser.extractReports(from: display.message.text)
        let bodyText = reports.isEmpty
            ? display.message.text.trimmingCharacters(in: .whitespacesAndNewlines)
            : HerdrHcParser.strippingHcReports(from: display.message.text)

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
                            Text("From \(report.from)")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(colors.ink)
                                .lineLimit(1)
                            Spacer(minLength: 6)
                            Image(systemName: "arrow.up.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(colors.inkTertiary)
                        }
                        if !report.body.isEmpty {
                            Text(report.body)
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
                    Text(bodyText)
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
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

/// Full-bleed Mono assistant turn with real brand engine icon, collapsible flat
/// `Thought + Commands` step blocks, rich `Textual` Markdown, and output image chips.
struct ChatAssistantTurnView: View {
    let display: HerdrDisplayMessage
    let engine: String?
    let textSize: ChatTextSize
    let highlighted: Bool
    let isLiveTurn: Bool
    let session: BridgeSessionModel
    let onSendToAgent: ((String) -> Void)?

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let segments = HerdrTurnMerger.segments(for: display)
        let speaker = HerdrChatHelpers.assistantLabel(for: engine)

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                EngineIcon(engine: engine, size: 16)
                Text(speaker)
                    .font(.caption.weight(.bold))
                    .foregroundStyle(colors.ink)
                if let duration = formattedDuration(display.message.durationMs) {
                    Text("· \(duration)")
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                }
                Spacer()
            }

            ForEach(segments) { segment in
                switch segment {
                case .steps(let group):
                    ChatStepGroupCard(group: group, textSize: textSize)
                case .markdown(_, let text):
                    VelaMarkdownView(markdown: text, textSize: textSize)
                case .intelligentUi(let id, let source, let isClosed):
                    IntelligentUIBlockView(
                        blockId: id,
                        source: source,
                        isClosed: isClosed,
                        isLiveStreaming: isLiveTurn || !isClosed,
                        session: session,
                        textSize: textSize,
                        onSendToAgent: onSendToAgent
                    )
                case .image(_, let image):
                    HStack(spacing: 6) {
                        Image(systemName: "photo")
                            .font(.caption)
                            .foregroundStyle(colors.inkSecondary)
                        Text(image.name)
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
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(highlighted ? 10 : 0)
        .background(
            highlighted ? colors.liveSoft : Color.clear,
            in: RoundedRectangle(cornerRadius: 16, style: .continuous)
        )
    }

    private func formattedDuration(_ ms: Double?) -> String? {
        guard let ms, ms.isFinite, ms >= 500 else { return nil }
        let sec = ms / 1000.0
        if sec < 60 { return String(format: "%.1fs", sec) }
        let mins = Int(sec) / 60
        let rem = Int(sec) % 60
        return "\(mins)m \(rem)s"
    }
}

/// Collapsible flat `Thought + Commands` rollup block matching Desktop's calm editorial cadence.
struct ChatStepGroupCard: View {
    let group: HerdrTurnStepGroup
    let textSize: ChatTextSize

    @Environment(\.colorScheme) private var colorScheme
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

                    Text(group.summaryLabel)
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
                            Text(text)
                                .font(.system(size: max(11.5, textSize.pointSize - 1.5)))
                                .foregroundStyle(colors.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        case .tool(let call):
                            toolCallRow(call, colors: colors)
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
                Text(call.name)
                    .font(.caption.monospaced().weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                if let argSummary = toolInputSummary(call.input) {
                    Text(argSummary)
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                        .lineLimit(1)
                }
                Spacer()
                if let dur = call.durationMs, dur >= 100 {
                    Text(String(format: "%.1fs", dur / 1000.0))
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                }
            }
            if let output = call.output?.trimmingCharacters(in: .whitespacesAndNewlines), !output.isEmpty {
                Text(output.prefix(240))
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

/// Live streaming `HerdrLivePreview` prose/thinking surface with ~3.5-line soft glow,
/// interleaved interactive `vela-ui` blocks, and Reduce Motion / instant-snap support.
struct ChatLivePreviewView: View {
    let preview: HerdrLivePreview
    let engine: String?
    let textSize: ChatTextSize
    let session: BridgeSessionModel
    let onSendToAgent: ((String) -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let speaker = HerdrChatHelpers.assistantLabel(for: engine ?? preview.engine)
        let thinking = preview.thinking?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let prose = preview.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let parts = prose.isEmpty ? [] : indexedLiveParts(from: prose)

        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                EngineIcon(engine: engine ?? preview.engine, size: 16)
                Text(speaker)
                    .font(.caption.weight(.bold))
                    .foregroundStyle(colors.ink)
                VelaStatusMark(state: prose.isEmpty ? .thinking : .working, size: 12)
                Text(preview.phase == .settling ? "Settling…" : (prose.isEmpty ? "Thinking…" : "Streaming…"))
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(colors.inkSecondary)
                Spacer()
            }

            if !thinking.isEmpty {
                Text(thinking)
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

            ForEach(parts) { entry in
                switch entry.part {
                case .markdown(let md):
                    let isLast = entry.id == parts.last?.id
                    VelaMarkdownView(markdown: md, textSize: textSize)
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
                case .intelligentUi(let source, let isClosed):
                    IntelligentUIBlockView(
                        blockId: entry.id,
                        source: source,
                        isClosed: isClosed,
                        isLiveStreaming: true,
                        session: session,
                        textSize: textSize,
                        onSendToAgent: onSendToAgent
                    )
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("chatLivePreview")
    }

    private struct IndexedLivePart: Identifiable {
        let id: String
        let part: VelaUiMarkdownPart
    }

    private func indexedLiveParts(from prose: String) -> [IndexedLivePart] {
        let raw = VelaUiFenceSplitter.split(prose)
        var mdIdx = 0
        var iuiIdx = 0
        return raw.map { part in
            switch part {
            case .markdown:
                defer { mdIdx += 1 }
                return IndexedLivePart(id: "live:\(preview.terminal):md:\(mdIdx)", part: part)
            case .intelligentUi:
                defer { iuiIdx += 1 }
                return IndexedLivePart(id: "live:\(preview.terminal):iui:\(iuiIdx)", part: part)
            }
        }
    }
}
#endif
