#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Navigation route inside `WorkspaceInspectorSheetView`.
enum WorkspaceInspectorRoute: Hashable {
    case workingDiff(path: String, origPath: String?, staged: Bool, untracked: Bool)
    case commitDetail(WorkspaceCommitSummary)
    case commitFileDiff(sha: String, shortSha: String, path: String)
    case filePreview(path: String)
}

/// 2D-scrolling line-numbered Unified Diff viewer (`inspector-diff-viewer.tsx` parity).
struct WorkspaceDiffView: View {
    @Bindable var session: BridgeSessionModel
    let target: WorkspaceInspectorTarget
    let title: String
    let subtitle: String
    let loadPatch: () async throws -> WorkspaceDiffPatch
    let onMentionFile: ((String) -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @State private var patch: WorkspaceDiffPatch?
    @State private var isLoading = true
    @State private var errorMessage: String?

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        Group {
            if isLoading {
                ProgressView(VelaL10n.r("Loading diff…"))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let errorMessage {
                ContentUnavailableView(
                    VelaL10n.r("Unable to Load Diff"),
                    systemImage: "exclamationmark.triangle",
                    description: Text(verbatim: errorMessage)
                )
            } else if let patch {
                if patch.binary {
                    ContentUnavailableView(
                        VelaL10n.r("Binary File"),
                        systemImage: "doc.zipper",
                        description: Text(VelaL10n.r("Binary diff preview is not available for \(patch.path)."))
                    )
                } else {
                    let rows = WorkspaceUnifiedDiffParser.parse(patch.text)
                    if rows.isEmpty {
                        ContentUnavailableView(
                            VelaL10n.r("No Diff Changes"),
                            systemImage: "checkmark.circle",
                            description: Text(VelaL10n.r("No text differences found for \(patch.path)."))
                        )
                    } else {
                        VStack(spacing: 0) {
                            HStack(spacing: 8) {
                                Text(patch.path)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(colors.inkSecondary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                Spacer()
                                if patch.truncated {
                                    Label(VelaL10n.r("Truncated"), systemImage: "scissors")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(colors.blocked)
                                }
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                            .background(colors.surfaceSubtle)

                            ScrollView([.vertical, .horizontal]) {
                                LazyVStack(alignment: .leading, spacing: 0) {
                                    ForEach(rows) { row in
                                        diffRowView(row, colors: colors)
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .topLeading)
                                .padding(.vertical, 8)
                            }
                            .defaultScrollAnchor(.topLeading)
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                            .textSelection(.enabled)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                    }
                }
            }
        }
        .background(colors.canvas.ignoresSafeArea())
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let onMentionFile {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        onMentionFile(subtitle)
                    } label: {
                        Label(VelaL10n.r("@ Mention"), systemImage: "at")
                            .font(.caption.weight(.semibold))
                    }
                    .accessibilityIdentifier("diffMentionButton")
                }
            }
        }
        .accessibilityIdentifier("workspaceDiffView")
        .task {
            await fetch()
        }
    }

    private func fetch() async {
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do {
            patch = try await loadPatch()
        } catch is CancellationError {
            return
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func diffRowView(_ row: WorkspaceParsedDiffRow, colors: VelaMonoColors) -> some View {
        let bg: Color = switch row.kind {
        case .add: colors.liveSoft
        case .del: colors.blockedSoft
        case .hunk: colors.surfaceSubtle
        case .meta, .ctx: Color.clear
        }
        let fg: Color = switch row.kind {
        case .add: colors.live
        case .del: colors.blocked
        case .hunk: colors.inkSecondary
        case .meta: colors.inkTertiary
        case .ctx: colors.ink
        }

        return HStack(alignment: .firstTextBaseline, spacing: 0) {
            if row.kind == .meta || row.kind == .hunk {
                Text(row.text.isEmpty ? " " : row.text)
                    .font(.system(size: 11.5, weight: row.kind == .hunk ? .semibold : .regular, design: .monospaced))
                    .foregroundStyle(fg)
                    .fixedSize(horizontal: true, vertical: false)
            } else {
                Text(row.oldLine.map(String.init) ?? "")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(colors.inkTertiary)
                    .frame(width: 28, alignment: .trailing)
                    .padding(.trailing, 5)
                Text(row.newLine.map(String.init) ?? "")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(colors.inkTertiary)
                    .frame(width: 28, alignment: .trailing)
                    .padding(.trailing, 8)
                Text(row.text.isEmpty ? " " : row.text)
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(fg)
                    .fixedSize(horizontal: true, vertical: false)
            }
            Spacer(minLength: 16)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 2.5)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(bg)
    }
}

/// Commit detail view showing full message, copyable SHA, and changed files jumping to per-file diffs.
struct WorkspaceCommitDetailView: View {
    @Bindable var session: BridgeSessionModel
    let target: WorkspaceInspectorTarget
    let summary: WorkspaceCommitSummary
    let onSelectFileDiff: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var detail: WorkspaceCommitDetail?
    @State private var isLoading = true
    @State private var errorMessage: String?
    @State private var copiedSha = false

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let activeCommit = detail?.commit ?? summary

        List {
            Section {
                VStack(alignment: .leading, spacing: 8) {
                    Text(activeCommit.subject)
                        .font(.headline)
                        .foregroundStyle(colors.ink)

                    if let body = activeCommit.body, !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text(body)
                            .font(.footnote)
                            .foregroundStyle(colors.inkSecondary)
                            .textSelection(.enabled)
                    }

                    HStack(spacing: 8) {
                        Text(activeCommit.shortSha)
                            .font(.caption.monospaced().weight(.bold))
                            .foregroundStyle(colors.ink)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(colors.surfaceSubtle, in: Capsule())

                        if activeCommit.unpushed {
                            Text(VelaL10n.r("Unpushed"))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(colors.live)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(colors.liveSoft, in: Capsule())
                        }

                        Spacer()

                        Button {
                            UIPasteboard.general.string = activeCommit.sha
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            copiedSha = true
                            Task {
                                try? await Task.sleep(for: .seconds(1.5))
                                copiedSha = false
                            }
                        } label: {
                            Label(
                                copiedSha ? VelaL10n.r("Copied") : VelaL10n.r("Copy SHA"),
                                systemImage: copiedSha ? "checkmark" : "doc.on.doc"
                            )
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .accessibilityIdentifier("copyCommitShaButton")
                    }

                    Text(verbatim: "\(activeCommit.author) · \(activeCommit.relativeTime)")
                        .font(.caption)
                        .foregroundStyle(colors.inkTertiary)
                }
                .padding(.vertical, 4)
            }

            Section(VelaL10n.r("Changed Files (\(detail?.files.count ?? 0))")) {
                if isLoading && detail == nil {
                    HStack(spacing: 8) {
                        ProgressView()
                        Text(VelaL10n.r("Loading commit files…"))
                            .font(.footnote)
                            .foregroundStyle(colors.inkSecondary)
                    }
                } else if let errorMessage {
                    Text(errorMessage)
                        .font(.footnote)
                        .foregroundStyle(colors.blocked)
                } else if let files = detail?.files, !files.isEmpty {
                    ForEach(files) { file in
                        Button {
                            onSelectFileDiff(file.path)
                        } label: {
                            HStack(spacing: 8) {
                                GitStatusCodeBadge(code: file.status)
                                Text(file.path)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(colors.ink)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                Spacer()
                                DiffStatLabel(additions: file.additions, deletions: file.deletions, binary: file.binary)
                                Image(systemName: "chevron.right")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(colors.inkTertiary)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                } else {
                    Text(VelaL10n.r("No file changes recorded."))
                        .font(.footnote)
                        .foregroundStyle(colors.inkSecondary)
                }
            }
        }
        .navigationTitle(activeCommit.shortSha)
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("workspaceCommitDetailView")
        .task(id: summary.sha) {
            isLoading = true
            errorMessage = nil
            defer { isLoading = false }
            do {
                detail = try await session.workspaceCommitDetail(target: target, sha: summary.sha)
            } catch is CancellationError {
                return
            } catch {
                errorMessage = error.localizedDescription
            }
        }
    }
}

/// Line-numbered read-only file preview with `View Diff` jump and `@ Mention` insertion into Chat.
struct WorkspaceFilePreviewView: View {
    @Bindable var session: BridgeSessionModel
    let target: WorkspaceInspectorTarget
    let path: String
    let dirtyFile: WorkspaceChangedFile?
    let onViewDiff: (WorkspaceChangedFile) -> Void
    let onMentionFile: ((String) -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @State private var preview: WorkspaceFilePreview?
    @State private var isLoading = true
    @State private var errorMessage: String?

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let filename = path.split(separator: "/").last.map(String.init) ?? path

        Group {
            if isLoading {
                ProgressView(VelaL10n.r("Loading file…"))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let errorMessage {
                ContentUnavailableView(
                    VelaL10n.r("Unable to Read File"),
                    systemImage: "exclamationmark.triangle",
                    description: Text(verbatim: errorMessage)
                )
            } else if let preview {
                if preview.binary {
                    let formattedSize = VelaL10n.formatByteSize(preview.size)
                    ContentUnavailableView(
                        VelaL10n.r("Binary File"),
                        systemImage: "doc.zipper",
                        description: Text(VelaL10n.r("\(preview.path) (\(formattedSize)) cannot be previewed as text."))
                    )
                } else {
                    let lines = preview.content.components(separatedBy: "\n")
                    let formattedSize = VelaL10n.formatByteSize(preview.size)
                    VStack(spacing: 0) {
                        HStack(spacing: 8) {
                            Text(preview.path)
                                .font(.caption2.monospaced())
                                .foregroundStyle(colors.inkSecondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer()
                            Text(VelaL10n.r("\(preview.lineCount)L · \(formattedSize)"))
                                .font(.caption2.monospaced())
                                .foregroundStyle(colors.inkTertiary)
                            if preview.truncated {
                                Text(VelaL10n.r("Truncated"))
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(colors.blocked)
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(colors.surfaceSubtle)

                        ScrollView([.vertical, .horizontal]) {
                            LazyVStack(alignment: .leading, spacing: 0) {
                                ForEach(Array(lines.enumerated()), id: \.offset) { idx, line in
                                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                                        Text(verbatim: "\(idx + 1)")
                                            .font(.system(size: 11, design: .monospaced))
                                            .foregroundStyle(colors.inkTertiary)
                                            .frame(width: 40, alignment: .trailing)
                                        Text(line.isEmpty ? " " : line)
                                            .font(.system(size: 12, design: .monospaced))
                                            .foregroundStyle(colors.ink)
                                            .fixedSize(horizontal: true, vertical: false)
                                    }
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 1.5)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .topLeading)
                            .padding(.vertical, 8)
                        }
                        .defaultScrollAnchor(.topLeading)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                        .textSelection(.enabled)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                }
            }
        }
        .background(colors.canvas.ignoresSafeArea())
        .navigationTitle(filename)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if let dirtyFile {
                    Button {
                        onViewDiff(dirtyFile)
                    } label: {
                        Text(VelaL10n.r("View Diff"))
                            .font(.caption.weight(.semibold))
                    }
                    .accessibilityIdentifier("filePreviewViewDiffButton")
                }

                if let onMentionFile {
                    Button {
                        onMentionFile(path)
                    } label: {
                        Label(VelaL10n.r("@ Mention"), systemImage: "at")
                            .font(.caption.weight(.semibold))
                    }
                    .accessibilityIdentifier("filePreviewMentionButton")
                }
            }
        }
        .accessibilityIdentifier("workspaceFilePreviewView")
        .task(id: path) {
            isLoading = true
            errorMessage = nil
            defer { isLoading = false }
            do {
                preview = try await session.workspaceReadFile(target: target, path: path)
            } catch is CancellationError {
                return
            } catch {
                errorMessage = error.localizedDescription
            }
        }
    }
}

struct GitStatusCodeBadge: View {
    let code: WorkspaceFileStatusCode
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        let tint: Color = switch code {
        case .added, .untracked: colors.live
        case .deleted, .unmerged: colors.blocked
        case .modified, .renamed, .copied: colors.ink
        }
        Text(code.rawValue)
            .font(.system(size: 10, weight: .bold, design: .monospaced))
            .foregroundStyle(tint)
            .frame(width: 18, height: 18)
            .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
    }
}

struct DiffStatLabel: View {
    let additions: Int?
    let deletions: Int?
    let binary: Bool
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        if binary {
            Text(verbatim: "BIN")
                .font(.caption2.monospaced().weight(.semibold))
                .foregroundStyle(colors.inkTertiary)
        } else {
            HStack(spacing: 4) {
                if let additions, additions > 0 {
                    Text(verbatim: "+\(additions)")
                        .foregroundStyle(colors.live)
                }
                if let deletions, deletions > 0 {
                    Text(verbatim: "-\(deletions)")
                        .foregroundStyle(colors.blocked)
                }
            }
            .font(.caption2.monospaced().weight(.semibold))
        }
    }
}
#endif
