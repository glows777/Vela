#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Compact tappable `+N −M` changed-files summary pill rendered below settled assistant turns.
struct ChatTurnChangesPillView: View {
    let summary: TurnChangesSummary
    let workspaceRoot: String?
    let onOpenWorkspaceInspector: (() -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @State private var showSheet = false

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        if !summary.isEmpty {
            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                showSheet = true
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "doc.text.magnifyingglass")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(colors.inkSecondary)

                    Text(VelaL10n.r("\(summary.files.count) files"))
                        .font(.caption2.weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(colors.inkSecondary)

                    if summary.totalAdded > 0 {
                        Text(verbatim: "+\(summary.totalAdded)")
                            .font(.caption2.monospaced().weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(colors.live)
                    }
                    if summary.totalRemoved > 0 {
                        Text(verbatim: "−\(summary.totalRemoved)")
                            .font(.caption2.monospaced().weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(colors.blocked)
                    }

                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(colors.inkTertiary)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(colors.surface, in: Capsule())
                .overlay(Capsule().stroke(colors.hairline, lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("turnChangesPill")
            .sheet(isPresented: $showSheet) {
                ChatTurnChangesSheetView(
                    summary: summary,
                    workspaceRoot: workspaceRoot,
                    onOpenWorkspaceInspector: onOpenWorkspaceInspector
                )
            }
        }
    }
}

/// Native iOS 26 sheet presenting per-turn changed files and expandable inline edit diffs.
struct ChatTurnChangesSheetView: View {
    let summary: TurnChangesSummary
    let workspaceRoot: String?
    let onOpenWorkspaceInspector: (() -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss

    @State private var expandedPaths: Set<String> = []

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 8) {
                        Text(VelaL10n.r("\(summary.files.count) files changed"))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Spacer()
                        if summary.totalAdded > 0 {
                            Text(verbatim: "+\(summary.totalAdded)")
                                .font(.caption.monospaced().weight(.bold))
                                .monospacedDigit()
                                .foregroundStyle(colors.live)
                        }
                        if summary.totalRemoved > 0 {
                            Text(verbatim: "−\(summary.totalRemoved)")
                                .font(.caption.monospaced().weight(.bold))
                                .monospacedDigit()
                                .foregroundStyle(colors.blocked)
                        }
                    }
                    .padding(.horizontal, 4)

                    LazyVStack(spacing: 8) {
                        ForEach(summary.files) { file in
                            fileDiffCard(file, colors: colors)
                        }
                    }
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(VelaL10n.r("Turn Changes"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Done")) { dismiss() }
                }
                if let onOpenWorkspaceInspector {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            dismiss()
                            onOpenWorkspaceInspector()
                        } label: {
                            Label(VelaL10n.r("Inspector"), systemImage: "folder")
                                .font(.caption.weight(.semibold))
                        }
                        .accessibilityIdentifier("turnChangesOpenInspector")
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(36)
        .onAppear {
            if expandedPaths.isEmpty, let first = summary.files.first?.path {
                expandedPaths = [first]
            }
        }
        .accessibilityIdentifier("turnChangesSheet")
    }

    private func fileDiffCard(_ file: TurnChangedFile, colors: VelaMonoColors) -> some View {
        let parts = HerdrTurnChangesExtractor.relativeDisplayPath(file.path, workspaceRoot: workspaceRoot)
        let isExpanded = expandedPaths.contains(file.path)

        return VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.easeInOut(duration: 0.16)) {
                    if isExpanded { expandedPaths.remove(file.path) }
                    else { expandedPaths.insert(file.path) }
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(colors.inkTertiary)

                    VStack(alignment: .leading, spacing: 1) {
                        Text(verbatim: parts.base)
                            .font(.footnote.monospaced().weight(.semibold))
                            .foregroundStyle(colors.ink)
                            .lineLimit(1)
                        if !parts.dir.isEmpty {
                            Text(verbatim: parts.dir)
                                .font(.caption2.monospaced())
                                .foregroundStyle(colors.inkTertiary)
                                .lineLimit(1)
                                .truncationMode(.head)
                        }
                    }

                    Spacer(minLength: 6)

                    HStack(spacing: 5) {
                        if file.added > 0 {
                            Text(verbatim: "+\(file.added)")
                                .font(.caption2.monospaced().weight(.semibold))
                                .foregroundStyle(colors.live)
                        }
                        if file.removed > 0 {
                            Text(verbatim: "−\(file.removed)")
                                .font(.caption2.monospaced().weight(.semibold))
                                .foregroundStyle(colors.blocked)
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded {
                Divider()
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(file.hunks) { hunk in
                        let lines = HerdrTurnChangesExtractor.previewLines(for: hunk)
                        ScrollView(.horizontal, showsIndicators: false) {
                            VStack(alignment: .leading, spacing: 1) {
                                ForEach(lines) { line in
                                    let prefix = line.kind == .add ? "+" : (line.kind == .remove ? "-" : " ")
                                    let fg = line.kind == .add ? colors.live : (line.kind == .remove ? colors.blocked : colors.inkSecondary)
                                    Text(verbatim: "\(prefix)\(line.text)")
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(fg)
                                        .fixedSize(horizontal: true, vertical: false)
                                }
                            }
                            .padding(8)
                        }
                        .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                }
                .padding(10)
            }
        }
        .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(colors.hairline, lineWidth: 0.75)
        )
    }
}
#endif
