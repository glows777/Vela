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

                    VelaDiffStatBadge(
                        additions: summary.totalAdded,
                        deletions: summary.totalRemoved,
                        useUnicodeMinus: true,
                        spacing: 6
                    )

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
                        VelaDiffStatBadge(
                            additions: summary.totalAdded,
                            deletions: summary.totalRemoved,
                            useUnicodeMinus: true,
                            font: .caption.monospaced().weight(.bold),
                            spacing: 8
                        )
                    }
                    .padding(.horizontal, 4)

                    LazyVStack(spacing: 8) {
                        ForEach(summary.files) { file in
                            let base = file.displayBase ?? (file.path as NSString).lastPathComponent
                            let dir = file.displayDir
                            let isExpanded = expandedPaths.contains(file.path)
                            VelaExpandableFileDiffCard(
                                title: base,
                                subtitle: (dir?.isEmpty == false) ? dir : nil,
                                additions: file.added,
                                deletions: file.removed,
                                isExpanded: isExpanded,
                                hunkGroups: file.hunks.map { hunk in
                                    hunk.previewLines.enumerated().map { idx, line in
                                        VelaDiffLineEntry.from(line, index: idx)
                                    }
                                },
                                cornerRadius: 16,
                                fillCanvas: false,
                                compactHeader: false
                            ) {
                                withAnimation(.easeInOut(duration: 0.16)) {
                                    if isExpanded { expandedPaths.remove(file.path) }
                                    else { expandedPaths.insert(file.path) }
                                }
                            }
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
}
#endif
