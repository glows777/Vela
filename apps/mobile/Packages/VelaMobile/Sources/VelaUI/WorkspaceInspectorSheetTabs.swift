#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

extension WorkspaceInspectorSheetView {
    // MARK: - Commits Tab

    func commitsTab(colors: VelaMonoColors) -> some View {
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

    func filesTab(colors: VelaMonoColors) -> some View {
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

    func gitHeaderBar<Trailing: View>(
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

    func inlineBanner(_ text: String, isError: Bool, colors: VelaMonoColors) -> some View {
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

    func triggerMention(_ relPath: String) {
        guard let onMentionFile else { return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        onMentionFile(relPath)
        dismiss()
    }

    func refreshActiveTab() async {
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
