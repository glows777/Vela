#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Concentric iOS 26 Liquid Glass Workspace Inspector sheet (`.medium` / `.large`)
/// providing full Desktop-parity `Changes`, `Commits`, and `Files` inspection + Git writes.
public struct WorkspaceInspectorSheetView: View {
    @Bindable private var session: BridgeSessionModel
    private let terminal: HerdrTerminal
    private let onDirtyCountChanged: (Int) -> Void
    private let onMentionFile: ((String) -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dismiss) private var dismiss

    @State private var controller: WorkspaceInspectorController
    @State private var selectedTab: WorkspaceInspectorTab = .changes
    @State private var selectedDetent: PresentationDetent = .large
    @State private var path = NavigationPath()
    @State private var pendingDiscardFile: WorkspaceChangedFile?

    public init(
        session: BridgeSessionModel,
        terminal: HerdrTerminal,
        onDirtyCountChanged: @escaping (Int) -> Void,
        onMentionFile: ((String) -> Void)?
    ) {
        self.session = session
        self.terminal = terminal
        self.onDirtyCountChanged = onDirtyCountChanged
        self.onMentionFile = onMentionFile
        _controller = State(
            initialValue: WorkspaceInspectorController(
                address: terminal.address,
                onDirtyCountChanged: onDirtyCountChanged
            )
        )
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack(path: $path) {
            VStack(spacing: 0) {
                Picker(VelaL10n.r("Inspector"), selection: $selectedTab) {
                    Text(controller.dirtyCount > 0 ? VelaL10n.r("Changes (\(controller.dirtyCount))") : VelaL10n.r("Changes"))
                        .tag(WorkspaceInspectorTab.changes)
                    Text(VelaL10n.r("Commits"))
                        .tag(WorkspaceInspectorTab.commits)
                    Text(VelaL10n.r("Files"))
                        .tag(WorkspaceInspectorTab.files)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 10)
                .accessibilityIdentifier("inspectorTabPicker")

                Divider()

                switch selectedTab {
                case .changes:
                    changesTab(colors: colors)
                case .commits:
                    commitsTab(colors: colors)
                case .files:
                    filesTab(colors: colors)
                }
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(VelaL10n.r("Workspace"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        Task { await refreshActiveTab() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.subheadline.weight(.semibold))
                    }
                    .accessibilityLabel(VelaL10n.r("Refresh inspector"))
                    .accessibilityIdentifier("inspectorRefreshButton")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(VelaL10n.r("Done")) { dismiss() }
                        .accessibilityIdentifier("inspectorDoneButton")
                }
            }
            .navigationDestination(for: WorkspaceInspectorRoute.self) { route in
                destinationView(for: route)
            }
        }
        .presentationDetents([.medium, .large], selection: $selectedDetent)
        .presentationCornerRadius(36)
        .presentationDragIndicator(.visible)
        .task(id: terminal.address) {
            controller.switchTarget(to: terminal.address)
            await controller.loadGitStatus(session: session)
        }
        .onChange(of: selectedTab) { _, tab in
            Task {
                switch tab {
                case .changes:
                    await controller.loadGitStatus(session: session)
                case .commits:
                    if controller.commitLog == nil {
                        await controller.loadGitLog(session: session)
                    }
                case .files:
                    if controller.dirListing == nil {
                        await controller.loadDirectory(controller.currentDir, session: session)
                    }
                }
            }
        }
        .confirmationDialog(
            VelaL10n.r("Discard Changes?"),
            isPresented: Binding(
                get: { pendingDiscardFile != nil },
                set: { if !$0 { pendingDiscardFile = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let file = pendingDiscardFile {
                Button(
                    file.status == .untracked ? VelaL10n.r("Delete Untracked File") : VelaL10n.r("Discard Changes"),
                    role: .destructive
                ) {
                    pendingDiscardFile = nil
                    Task { await controller.discard(file: file, session: session) }
                }
            }
            Button(VelaL10n.r("Cancel"), role: .cancel) { pendingDiscardFile = nil }
        } message: {
            if let file = pendingDiscardFile {
                Text(VelaL10n.r("This permanently discards unstaged edits in \(file.path)."))
            }
        }
    }

    @ViewBuilder
    private func destinationView(for route: WorkspaceInspectorRoute) -> some View {
        switch route {
        case .workingDiff(let filePath, let origPath, let staged, let untracked):
            WorkspaceDiffView(
                session: session,
                target: controller.target,
                title: filePath.split(separator: "/").last.map(String.init) ?? filePath,
                subtitle: filePath,
                loadPatch: {
                    try await session.workspaceGitDiff(
                        target: controller.target,
                        options: WorkspaceDiffOptions(
                            path: filePath,
                            origPath: origPath,
                            staged: staged,
                            untracked: untracked ? true : nil
                        )
                    )
                },
                onMentionFile: onMentionFile != nil ? { relPath in
                    triggerMention(relPath)
                } : nil
            )
        case .commitDetail(let summary):
            WorkspaceCommitDetailView(
                session: session,
                target: controller.target,
                summary: summary,
                onSelectFileDiff: { filePath in
                    path.append(
                        WorkspaceInspectorRoute.commitFileDiff(
                            sha: summary.sha,
                            shortSha: summary.shortSha,
                            path: filePath
                        )
                    )
                }
            )
        case .commitFileDiff(let sha, let shortSha, let filePath):
            WorkspaceDiffView(
                session: session,
                target: controller.target,
                title: "\(shortSha) · \(filePath.split(separator: "/").last.map(String.init) ?? filePath)",
                subtitle: filePath,
                loadPatch: {
                    try await session.workspaceCommitDiff(target: controller.target, sha: sha, path: filePath)
                },
                onMentionFile: onMentionFile != nil ? { relPath in
                    triggerMention(relPath)
                } : nil
            )
        case .filePreview(let filePath):
            let dirtyFile = controller.gitStatus?.files.first(where: { $0.path == filePath && !$0.staged })
                ?? controller.gitStatus?.files.first(where: { $0.path == filePath })
            WorkspaceFilePreviewView(
                session: session,
                target: controller.target,
                path: filePath,
                dirtyFile: dirtyFile,
                onViewDiff: { file in
                    path.append(
                        WorkspaceInspectorRoute.workingDiff(
                            path: file.path,
                            origPath: file.origPath,
                            staged: file.staged,
                            untracked: file.status == .untracked
                        )
                    )
                },
                onMentionFile: onMentionFile != nil ? { relPath in
                    triggerMention(relPath)
                } : nil
            )
        }
    }

    // MARK: - Changes Tab

    private func changesTab(colors: VelaMonoColors) -> some View {
        VStack(spacing: 0) {
            if let status = controller.gitStatus, status.isRepo {
                gitHeaderBar(
                    branch: status.branch,
                    ahead: status.ahead,
                    behind: status.behind,
                    additions: status.totalAdditions,
                    deletions: status.totalDeletions,
                    trailing: EmptyView(),
                    colors: colors
                )
            }

            if controller.gitStatus != nil, let error = controller.statusError {
                inlineBanner(error, isError: true, colors: colors)
            } else if let feedback = controller.commitFeedback {
                inlineBanner(feedback, isError: false, colors: colors)
            }

            if controller.isLoadingStatus && controller.gitStatus == nil {
                ProgressView(VelaL10n.r("Inspecting Git status…"))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if controller.gitStatus == nil {
                ContentUnavailableView {
                    Label(VelaL10n.r("Unable to Load Status"), systemImage: "exclamationmark.triangle")
                } description: {
                    Text(controller.statusError ?? VelaL10n.tr("Could not inspect Git status for this workspace."))
                } actions: {
                    Button(VelaL10n.r("Retry")) {
                        Task { await controller.loadGitStatus(session: session) }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(colors.prominentFill)
                    .foregroundStyle(colors.onProminent)
                    .accessibilityIdentifier("inspectorRetryStatusButton")
                }
            } else if let status = controller.gitStatus, !status.isRepo {
                ContentUnavailableView(
                    VelaL10n.r("Not a Git Repository"),
                    systemImage: "folder",
                    description: Text(VelaL10n.r("Switch to Files to browse this workspace directory."))
                )
            } else if controller.stagedFiles.isEmpty && controller.unstagedFiles.isEmpty {
                let branchLabel = controller.gitStatus?.branch ?? VelaL10n.tr("this branch")
                ContentUnavailableView(
                    VelaL10n.r("Working Tree Clean"),
                    systemImage: "checkmark.circle",
                    description: Text(VelaL10n.r("No staged or unstaged changes on \(branchLabel)."))
                )
            } else {
                List {
                    if !controller.stagedFiles.isEmpty {
                        Section {
                            ForEach(controller.stagedFiles) { file in
                                changedFileRow(file, colors: colors)
                                    .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                                        Button(VelaL10n.r("Unstage")) {
                                            Task {
                                                await controller.unstage(
                                                    paths: .paths([file.path]),
                                                    label: file.path,
                                                    session: session
                                                )
                                            }
                                        }
                                        .tint(.secondary)
                                    }
                            }
                        } header: {
                            HStack {
                                Text(VelaL10n.r("Staged (\(controller.stagedFiles.count))"))
                                Spacer()
                                Button(VelaL10n.r("Unstage All")) {
                                    Task {
                                        await controller.unstage(paths: .all, label: "all", session: session)
                                    }
                                }
                                .font(.caption2.weight(.semibold))
                                .textCase(nil)
                                .accessibilityIdentifier("unstageAllButton")
                            }
                        }
                    }

                    if !controller.unstagedFiles.isEmpty {
                        Section {
                            ForEach(controller.unstagedFiles) { file in
                                changedFileRow(file, colors: colors)
                                    .swipeActions(edge: .leading, allowsFullSwipe: true) {
                                        Button(VelaL10n.r("Stage")) {
                                            Task {
                                                await controller.stage(
                                                    paths: .paths([file.path]),
                                                    label: file.path,
                                                    session: session
                                                )
                                            }
                                        }
                                        .tint(colors.live)
                                    }
                                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                        Button(VelaL10n.r("Discard"), role: .destructive) {
                                            pendingDiscardFile = file
                                        }
                                    }
                            }
                        } header: {
                            HStack {
                                Text(VelaL10n.r("Unstaged (\(controller.unstagedFiles.count))"))
                                Spacer()
                                Button(VelaL10n.r("Stage All")) {
                                    Task {
                                        await controller.stage(paths: .all, label: "all", session: session)
                                    }
                                }
                                .font(.caption2.weight(.semibold))
                                .textCase(nil)
                                .accessibilityIdentifier("stageAllButton")
                            }
                        }
                    }
                }
                .listStyle(.insetGrouped)
            }

            if controller.gitStatus?.isRepo == true {
                commitComposerBar(colors: colors)
            }
        }
    }

    private func changedFileRow(_ file: WorkspaceChangedFile, colors: VelaMonoColors) -> some View {
        HStack(spacing: 8) {
            Button {
                path.append(
                    WorkspaceInspectorRoute.workingDiff(
                        path: file.path,
                        origPath: file.origPath,
                        staged: file.staged,
                        untracked: file.status == .untracked
                    )
                )
            } label: {
                HStack(spacing: 8) {
                    GitStatusCodeBadge(code: file.status)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(file.path.split(separator: "/").last.map(String.init) ?? file.path)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(colors.ink)
                            .lineLimit(1)
                        if file.path.contains("/") {
                            Text(file.path)
                                .font(.caption2.monospaced())
                                .foregroundStyle(colors.inkTertiary)
                                .lineLimit(1)
                                .truncationMode(.head)
                        }
                    }
                    Spacer(minLength: 4)
                    DiffStatLabel(additions: file.additions, deletions: file.deletions, binary: file.binary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("changedFile_\(file.staged ? "staged" : "unstaged")_\(file.path)")

            Button {
                Task {
                    if file.staged {
                        await controller.unstage(paths: .paths([file.path]), label: file.path, session: session)
                    } else {
                        await controller.stage(paths: .paths([file.path]), label: file.path, session: session)
                    }
                }
            } label: {
                Image(systemName: file.staged ? "minus.circle" : "plus.circle")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(file.staged ? colors.inkSecondary : colors.live)
            }
            .buttonStyle(.plain)
            .disabled(controller.mutatingAction != nil)
            .accessibilityLabel(file.staged ? VelaL10n.r("Unstage \(file.path)") : VelaL10n.r("Stage \(file.path)"))
            .accessibilityIdentifier("toggleStage_\(file.path)")
        }
    }

    private func commitComposerBar(colors: VelaMonoColors) -> some View {
        let trimmed = controller.commitMessage.trimmingCharacters(in: .whitespacesAndNewlines)
        let canCommitStaged = !trimmed.isEmpty && !controller.stagedFiles.isEmpty && !controller.isCommitting
        let canStageAllAndCommit = !trimmed.isEmpty && controller.dirtyCount > 0 && !controller.isCommitting

        return VStack(alignment: .leading, spacing: 8) {
            if let commitError = controller.commitError {
                Text(commitError)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(colors.blocked)
            }

            TextField(VelaL10n.r("Commit message…"), text: $controller.commitMessage, axis: .vertical)
                .lineLimit(1...3)
                .font(.callout)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .disabled(controller.isCommitting)
                .accessibilityIdentifier("inspectorCommitInput")

            HStack(spacing: 8) {
                Button {
                    Task { await controller.commit(stageAll: false, session: session) }
                } label: {
                    Text(VelaL10n.r("Commit"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(canCommitStaged ? colors.onProminent : colors.inkTertiary)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                        .background(
                            canCommitStaged ? colors.prominentFill : colors.surfaceSubtle,
                            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                        )
                }
                .buttonStyle(.plain)
                .disabled(!canCommitStaged)
                .accessibilityIdentifier("inspectorCommitButton")

                Button {
                    Task { await controller.commit(stageAll: true, session: session) }
                } label: {
                    Text(VelaL10n.r("Stage All & Commit"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(canStageAllAndCommit ? colors.ink : colors.inkTertiary)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                        .background(
                            colors.surfaceSubtle,
                            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .stroke(canStageAllAndCommit ? colors.hairlineStrong : colors.hairline, lineWidth: 0.75)
                        )
                }
                .buttonStyle(.plain)
                .disabled(!canStageAllAndCommit)
                .accessibilityIdentifier("inspectorStageAllCommitButton")
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(colors.surface)
        .overlay(alignment: .top) {
            Rectangle().fill(colors.hairline).frame(height: 0.5)
        }
    }

    // MARK: - Commits Tab

    private func commitsTab(colors: VelaMonoColors) -> some View {
        VStack(spacing: 0) {
            if let log = controller.commitLog, log.isRepo {
                gitHeaderBar(
                    branch: log.branch,
                    ahead: log.ahead,
                    behind: log.behind,
                    additions: nil,
                    deletions: nil,
                    trailing: Button {
                        Task { await controller.push(session: session) }
                    } label: {
                        HStack(spacing: 4) {
                            if controller.isPushing {
                                ProgressView().controlSize(.mini)
                            } else {
                                Image(systemName: "arrow.up.circle.fill")
                                    .font(.caption.weight(.semibold))
                            }
                            Text(log.ahead > 0 ? VelaL10n.r("Push (\(log.ahead))") : VelaL10n.r("Push"))
                                .font(.caption.weight(.semibold))
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(colors.prominentFill)
                    .foregroundStyle(colors.onProminent)
                    .controlSize(.small)
                    .disabled(controller.isPushing)
                    .accessibilityIdentifier("inspectorPushButton"),
                    colors: colors
                )
            }

            if let pushError = controller.pushError {
                inlineBanner(pushError, isError: true, colors: colors)
            } else if let pushFeedback = controller.pushFeedback {
                inlineBanner(pushFeedback, isError: false, colors: colors)
            }

            if controller.isLoadingLog && controller.commitLog == nil {
                ProgressView(VelaL10n.r("Loading commit log…"))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let logError = controller.logError {
                ContentUnavailableView(VelaL10n.r("Unable to Load Commits"), systemImage: "exclamationmark.triangle", description: Text(verbatim: logError))
            } else if let log = controller.commitLog, !log.isRepo {
                ContentUnavailableView(VelaL10n.r("Not a Git Repository"), systemImage: "clock.arrow.circlepath")
            } else if let commits = controller.commitLog?.commits, !commits.isEmpty {
                List(commits) { commit in
                    Button {
                        path.append(WorkspaceInspectorRoute.commitDetail(commit))
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                Text(commit.shortSha)
                                    .font(.caption2.monospaced().weight(.bold))
                                    .foregroundStyle(colors.ink)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(colors.surfaceSubtle, in: Capsule())
                                if commit.unpushed {
                                    Text(VelaL10n.r("Unpushed"))
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(colors.live)
                                }
                                Spacer()
                                Text(commit.relativeTime)
                                    .font(.caption2)
                                    .foregroundStyle(colors.inkTertiary)
                            }
                            Text(commit.subject)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(colors.ink)
                                .lineLimit(2)
                            Text(commit.author)
                                .font(.caption2)
                                .foregroundStyle(colors.inkSecondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, 2)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("commitRow_\(commit.shortSha)")
                }
                .listStyle(.insetGrouped)
            } else {
                ContentUnavailableView(VelaL10n.r("No Commits Yet"), systemImage: "clock.arrow.circlepath")
            }
        }
    }

    // MARK: - Files Tab

    private func filesTab(colors: VelaMonoColors) -> some View {
        let isSearching = !controller.fileSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let rawEntries = isSearching
            ? (controller.searchResult?.entries ?? [])
            : (controller.dirListing?.entries ?? [])
        let entries = WorkspaceInspectorHelpers.sortEntries(rawEntries)
        let dirtyMap = controller.dirtyStatusMap

        return VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .font(.caption)
                    .foregroundStyle(colors.inkTertiary)
                TextField(VelaL10n.r("Filter files…"), text: $controller.fileSearchQuery)
                    .font(.callout)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("inspectorFileSearchInput")
                if !controller.fileSearchQuery.isEmpty {
                    Button {
                        controller.fileSearchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(colors.inkTertiary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(colors.surfaceSubtle, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .task(id: controller.fileSearchQuery) {
                let q = controller.fileSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
                if q.isEmpty {
                    await controller.runFileSearch(session: session)
                } else {
                    try? await Task.sleep(for: .milliseconds(180))
                    guard !Task.isCancelled else { return }
                    await controller.runFileSearch(session: session)
                }
            }

            if !isSearching {
                let crumbs = WorkspaceInspectorHelpers.breadcrumbs(
                    for: controller.currentDir,
                    rootName: controller.dirListing?.rootName ?? VelaL10n.tr("Workspace")
                )
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 4) {
                        ForEach(Array(crumbs.enumerated()), id: \.element.id) { idx, crumb in
                            if idx > 0 {
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 9, weight: .bold))
                                    .foregroundStyle(colors.inkTertiary)
                            }
                            Button(crumb.label) {
                                Task { await controller.loadDirectory(crumb.path, session: session) }
                            }
                            .font(.caption.weight(idx == crumbs.count - 1 ? .bold : .medium))
                            .foregroundStyle(idx == crumbs.count - 1 ? colors.ink : colors.inkSecondary)
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.bottom, 8)
                }
            }

            if let filesError = controller.filesError {
                inlineBanner(filesError, isError: true, colors: colors)
            }

            if controller.isLoadingFiles && entries.isEmpty {
                ProgressView(VelaL10n.r("Loading files…"))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if entries.isEmpty {
                ContentUnavailableView(
                    isSearching ? VelaL10n.r("No Matching Files") : VelaL10n.r("Empty Directory"),
                    systemImage: isSearching ? "magnifyingglass" : "folder"
                )
            } else {
                List(entries) { entry in
                    Button {
                        if entry.kind == .dir {
                            controller.fileSearchQuery = ""
                            Task { await controller.loadDirectory(entry.path, session: session) }
                        } else {
                            path.append(WorkspaceInspectorRoute.filePreview(path: entry.path))
                        }
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: entry.kind == .dir ? "folder.fill" : "doc.text")
                                .font(.subheadline)
                                .foregroundStyle(entry.kind == .dir ? colors.ink : colors.inkSecondary)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(entry.name)
                                    .font(.subheadline.weight(entry.kind == .dir ? .semibold : .regular))
                                    .foregroundStyle(colors.ink)
                                    .lineLimit(1)
                                if isSearching {
                                    Text(entry.path)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(colors.inkTertiary)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                            }
                            Spacer()
                            if entry.kind == .file, let statusCode = dirtyMap[entry.path] {
                                GitStatusCodeBadge(code: statusCode)
                            } else if entry.kind == .dir,
                                WorkspaceInspectorHelpers.dirHasDirtyDescendant(dirPath: entry.path, dirtyStatusMap: dirtyMap)
                            {
                                Circle()
                                    .fill(colors.live)
                                    .frame(width: 7, height: 7)
                            }
                            if let size = entry.size, entry.kind == .file {
                                Text(VelaL10n.formatByteSize(size))
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(colors.inkTertiary)
                            }
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(colors.inkTertiary)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("fileEntry_\(entry.path)")
                }
                .listStyle(.insetGrouped)
            }
        }
    }

    // MARK: - Helpers

    private func gitHeaderBar<Trailing: View>(
        branch: String,
        ahead: Int,
        behind: Int,
        additions: Int?,
        deletions: Int?,
        trailing: Trailing,
        colors: VelaMonoColors
    ) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "arrow.triangle.branch")
                .font(.caption.weight(.bold))
                .foregroundStyle(colors.inkSecondary)
            Text(branch.isEmpty ? "HEAD" : branch)
                .font(.caption.monospaced().weight(.semibold))
                .foregroundStyle(colors.ink)
                .lineLimit(1)

            if ahead > 0 || behind > 0 {
                Text(verbatim: "↑\(ahead) ↓\(behind)")
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(colors.live)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(colors.liveSoft, in: Capsule())
            }

            Spacer()

            if let additions, let deletions, (additions > 0 || deletions > 0) {
                DiffStatLabel(additions: additions, deletions: deletions, binary: false)
            }

            trailing
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(colors.surface)
        .overlay(alignment: .bottom) {
            Rectangle().fill(colors.hairline).frame(height: 0.5)
        }
    }

    private func inlineBanner(_ text: String, isError: Bool, colors: VelaMonoColors) -> some View {
        HStack(spacing: 6) {
            Image(systemName: isError ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                .font(.caption)
            Text(text)
                .font(.caption.weight(.medium))
                .lineLimit(2)
            Spacer()
        }
        .foregroundStyle(isError ? colors.blocked : colors.live)
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(isError ? colors.blockedSoft : colors.liveSoft)
    }

    private func triggerMention(_ relPath: String) {
        guard let onMentionFile else { return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        onMentionFile(relPath)
        dismiss()
    }

    private func refreshActiveTab() async {
        switch selectedTab {
        case .changes:
            await controller.loadGitStatus(session: session)
        case .commits:
            await controller.loadGitLog(session: session)
        case .files:
            if controller.fileSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                await controller.loadDirectory(controller.currentDir, session: session)
            } else {
                await controller.runFileSearch(session: session)
            }
        }
    }
}
#endif
