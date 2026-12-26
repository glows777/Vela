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

/// Native iOS 26 sheet listing active & recent subagents with live child terminal output tail,
/// ANSI stripping, one-tap Copy Log, and Open Terminal jump.
struct ChatSubagentSheetView: View {
    let subagents: [HerdrSubagentItem]
    let session: BridgeSessionModel
    let onRefreshTranscript: () -> Void
    let onOpenTerminal: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var selectedId: String?
    @State private var childScreenText: String?
    @State private var copiedLog = false

    private var selected: HerdrSubagentItem? {
        guard let selectedId else { return nil }
        return subagents.first(where: { $0.id == selectedId })
    }

    private var liveOutput: String {
        guard let selected else { return "" }
        if selected.childTerminalAddress != nil, let childScreenText {
            return childScreenText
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
                        }
                    } else {
                        Button(VelaL10n.r("Done")) {
                            dismiss()
                        }
                    }
                }

                if let item = selected {
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        if !liveOutput.isEmpty {
                            Button {
                                UIPasteboard.general.string = liveOutput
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
        .task(id: selected?.id ?? "") {
            guard let item = selected else { return }
            await pollSubagentOutput(item)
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
                                        Text(verbatim: item.agentKind)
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

    private func detailView(_ item: HerdrSubagentItem, colors: VelaMonoColors) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if !item.prompt.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text(VelaL10n.r("Prompt"))
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(colors.inkTertiary)
                    Text(verbatim: item.prompt)
                        .font(.caption)
                        .foregroundStyle(colors.ink)
                        .lineLimit(4)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(colors.surface)
                Divider()
            }

            ScrollView {
                Text(
                    verbatim: liveOutput.isEmpty
                        ? VelaL10n.tr("Waiting for subagent output…", locale: locale)
                        : liveOutput
                )
                .font(.system(size: 11.5, design: .monospaced))
                .foregroundStyle(liveOutput.isEmpty ? colors.inkSecondary : colors.ink)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(14)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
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

    private func pollSubagentOutput(_ item: HerdrSubagentItem) async {
        guard item.childTerminalAddress != nil || item.status == .running else { return }
        while !Task.isCancelled {
            if let childAddr = item.childTerminalAddress {
                if let res = try? await session.readScreen(terminal: childAddr) {
                    childScreenText = HerdrSubagentExtractor.stripAnsi(res.text)
                }
            } else if item.status == .running {
                onRefreshTranscript()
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
