#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol

/// Unified real directory tree for `Overview > Library` (`Artifacts/` pinned first + folders
/// + linked folders + files, `Type` filter, sort menu, NO artificial Uploaded/Generated split,
/// NO big dashed dropzone).
public struct ProjectOverviewLibraryTab: View {
    @Bindable private var session: BridgeSessionModel
    private let projectSlug: String
    private let onOpenSourceThread: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale

    @State private var typeFilter: ProjectLibraryFileTypeFilter = .all
    @State private var sortBy: ProjectLibrarySortField = .name
    @State private var sortDir: ProjectLibrarySortDirection = .asc
    @State private var expandedFolders: Set<String> = [ProjectsHelpers.artifactsDirectoryName]
    @State private var previewTarget: ProjectLibraryNode?
    @State private var showNewFolderAlert = false
    @State private var newFolderName = ""
    @State private var actionError: String?

    public init(
        session: BridgeSessionModel,
        projectSlug: String,
        onOpenSourceThread: @escaping (String) -> Void
    ) {
        self.session = session
        self.projectSlug = projectSlug
        self.onOpenSourceThread = onOpenSourceThread
    }

    private var projectsModel: ProjectsSessionModel {
        session.projects
    }

    private var tree: ProjectLibraryTreeResult? {
        projectsModel.libraryBySlug[projectSlug]
    }

    private var orderedRootNodes: [ProjectLibraryNode] {
        ProjectsHelpers.orderedLibraryNodes(tree?.nodes ?? [])
    }

    private var loadKey: String {
        "\(projectSlug)::\(typeFilter.rawValue)::\(sortBy.rawValue)::\(sortDir.rawValue)"
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        VStack(spacing: 0) {
            toolbarRow(colors: colors)
            Divider()

            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    if let error = projectsModel.libraryError ?? actionError {
                        HStack(spacing: 8) {
                            VelaStatusDot(state: .blocked, size: 7)
                            Text(verbatim: error)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(colors.blocked)
                            Spacer()
                        }
                        .padding(10)
                        .background(colors.blockedSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    if projectsModel.isLoadingLibrary && tree == nil {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text(VelaL10n.r("Loading library…", locale: locale))
                                .font(.subheadline)
                                .foregroundStyle(colors.inkSecondary)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 36)
                    } else if orderedRootNodes.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(VelaL10n.r("Library Is Empty", locale: locale))
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(colors.ink)
                            Text(VelaL10n.r("Files, linked folders, and thread Artifacts appear here as a unified directory tree.", locale: locale))
                                .font(.footnote)
                                .foregroundStyle(colors.inkSecondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                        .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .stroke(colors.hairline, lineWidth: 0.75)
                        )
                    } else {
                        VStack(spacing: 0) {
                            ForEach(orderedRootNodes) { node in
                                libraryNodeRows(node, depth: 0, colors: colors)
                            }
                        }
                        .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .stroke(colors.hairline, lineWidth: 0.75)
                        )
                        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .refreshable {
                await reloadLibrary()
            }

            if let tree {
                Divider()
                HStack {
                    Text(VelaL10n.r("\(tree.totalFiles) files", locale: locale))
                        .font(.caption2.monospaced())
                        .monospacedDigit()
                        .foregroundStyle(colors.inkTertiary)
                    Spacer()
                    Text(verbatim: HerdrPathHelpers.shortenedCwd(tree.rootPath))
                        .font(.caption2.monospaced())
                        .foregroundStyle(colors.inkTertiary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(colors.canvas)
            }
        }
        .task(id: loadKey) {
            await reloadLibrary()
        }
        .sheet(item: $previewTarget) { node in
            ProjectLibraryPreviewSheet(
                session: session,
                projectSlug: projectSlug,
                node: node,
                onOpenSourceThread: { threadId in
                    previewTarget = nil
                    onOpenSourceThread(threadId)
                }
            )
        }
        .alert(VelaL10n.r("New Folder", locale: locale), isPresented: $showNewFolderAlert) {
            TextField(VelaL10n.r("Folder name", locale: locale), text: $newFolderName)
            Button(VelaL10n.r("Cancel", locale: locale), role: .cancel) { newFolderName = "" }
            Button(VelaL10n.r("Create", locale: locale)) {
                let trimmed = newFolderName.trimmingCharacters(in: .whitespacesAndNewlines)
                newFolderName = ""
                guard !trimmed.isEmpty else { return }
                Task { await createFolder(trimmed) }
            }
        }
    }

    private func toolbarRow(colors: VelaMonoColors) -> some View {
        HStack(spacing: 8) {
            Menu {
                ForEach(
                    [
                        ProjectLibraryFileTypeFilter.all,
                        .folders,
                        .markdown,
                        .json,
                        .code,
                        .image,
                        .other,
                    ],
                    id: \.rawValue
                ) { option in
                    Button {
                        typeFilter = option
                    } label: {
                        if typeFilter == option {
                            Label(VelaL10n.projectLibraryTypeFilterLabel(option, locale: locale), systemImage: "checkmark")
                        } else {
                            Text(verbatim: VelaL10n.projectLibraryTypeFilterLabel(option, locale: locale))
                        }
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Text(verbatim: VelaL10n.projectLibraryTypeFilterLabel(typeFilter, locale: locale))
                        .font(.caption.weight(.semibold))
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .bold))
                }
                .foregroundStyle(colors.ink)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(colors.surface, in: Capsule())
                .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
            }
            .accessibilityIdentifier("libraryTypeFilterMenu")

            Menu {
                ForEach([ProjectLibrarySortField.name, .modifiedAt, .size], id: \.rawValue) { field in
                    Button {
                        if sortBy == field {
                            sortDir = sortDir == .asc ? .desc : .asc
                        } else {
                            sortBy = field
                            sortDir = field == .name ? .asc : .desc
                        }
                    } label: {
                        if sortBy == field {
                            Label(
                                VelaL10n.projectLibrarySortLabel(field, locale: locale),
                                systemImage: sortDir == .asc ? "arrow.up" : "arrow.down"
                            )
                        } else {
                            Text(verbatim: VelaL10n.projectLibrarySortLabel(field, locale: locale))
                        }
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "arrow.up.arrow.down")
                        .font(.system(size: 10, weight: .semibold))
                    Text(verbatim: VelaL10n.projectLibrarySortLabel(sortBy, locale: locale))
                        .font(.caption.weight(.semibold))
                }
                .foregroundStyle(colors.inkSecondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(colors.surfaceSubtle, in: Capsule())
            }

            Spacer()

            Button {
                showNewFolderAlert = true
            } label: {
                Image(systemName: "folder.badge.plus")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .frame(width: 30, height: 28)
                    .background(colors.surface, in: Capsule())
                    .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(VelaL10n.r("New folder", locale: locale))
            .accessibilityIdentifier("libraryNewFolderButton")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
    }

    private func libraryNodeRows(_ node: ProjectLibraryNode, depth: Int, colors: VelaMonoColors) -> AnyView {
        let isFolder = node.kind == .directory || node.kind == .linkedFolder
        let isExpanded = expandedFolders.contains(node.path)
        let children = ProjectsHelpers.orderedLibraryNodes(node.children ?? [])

        return AnyView(
            VStack(spacing: 0) {
                Button {
                    if isFolder {
                        withAnimation(.easeInOut(duration: 0.16)) {
                            if isExpanded {
                                expandedFolders.remove(node.path)
                            } else {
                                expandedFolders.insert(node.path)
                            }
                        }
                    } else {
                        previewTarget = node
                    }
                } label: {
                    HStack(spacing: 8) {
                        if isFolder {
                            Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                .font(.system(size: 9, weight: .bold))
                                .foregroundStyle(colors.inkTertiary)
                                .frame(width: 10)
                        } else {
                            Color.clear.frame(width: 10)
                        }

                        Image(systemName: symbolName(for: node))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(
                                node.name == ProjectsHelpers.artifactsDirectoryName && node.kind == .directory
                                    ? colors.live
                                    : colors.inkSecondary
                            )
                            .frame(width: 16)

                        VStack(alignment: .leading, spacing: 1) {
                            HStack(spacing: 5) {
                                Text(verbatim: node.name)
                                    .font(.subheadline.weight(isFolder ? .semibold : .regular))
                                    .foregroundStyle(node.broken == true ? colors.blocked : colors.ink)
                                    .lineLimit(1)

                                if node.kind == .linkedFolder {
                                    Text(VelaL10n.r("linked", locale: locale))
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(colors.inkTertiary)
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1)
                                        .background(colors.surfaceSubtle, in: Capsule())
                                }
                            }

                            if let threadTitle = node.sourceThreadTitle, !threadTitle.isEmpty {
                                Text(verbatim: threadTitle)
                                    .font(.caption2)
                                    .foregroundStyle(colors.inkTertiary)
                                    .lineLimit(1)
                            }
                        }

                        Spacer(minLength: 6)

                        if !isFolder {
                            Text(verbatim: VelaL10n.formatByteSize(node.sizeBytes, locale: locale))
                                .font(.caption2.monospaced())
                                .monospacedDigit()
                                .foregroundStyle(colors.inkTertiary)
                        }
                    }
                    .padding(.leading, CGFloat(12 + depth * 16))
                    .padding(.trailing, 12)
                    .padding(.vertical, 10)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .contextMenu {
                    if !isFolder {
                        Button {
                            previewTarget = node
                        } label: {
                            Label(VelaL10n.r("Preview", locale: locale), systemImage: "doc.text.magnifyingglass")
                        }
                    }
                    if let sourceThreadId = node.sourceThreadId {
                        Button {
                            onOpenSourceThread(sourceThreadId)
                        } label: {
                            Label(VelaL10n.r("Open source thread", locale: locale), systemImage: "arrow.up.right")
                        }
                    }
                    if node.kind != .linkedFolder && node.readOnly != true && node.path != ProjectsHelpers.artifactsDirectoryName {
                        Button(role: .destructive) {
                            Task { await removeEntry(node.path) }
                        } label: {
                            Label(VelaL10n.r("Remove", locale: locale), systemImage: "trash")
                        }
                    }
                }
                .accessibilityIdentifier("libraryNode_\(node.path)")

                Divider().padding(.leading, CGFloat(38 + depth * 16))

                if isFolder && isExpanded {
                    ForEach(children) { child in
                        libraryNodeRows(child, depth: depth + 1, colors: colors)
                    }
                }
            }
        )
    }

    private func symbolName(for node: ProjectLibraryNode) -> String {
        switch node.kind {
        case .directory:
            return node.name == ProjectsHelpers.artifactsDirectoryName ? "shippingbox" : "folder"
        case .linkedFolder:
            return "folder.badge.person.crop"
        case .file:
            switch node.fileCategory {
            case .markdown: return "doc.richtext"
            case .json: return "curlybraces"
            case .code: return "chevron.left.forwardslash.chevron.right"
            case .image: return "photo"
            case .other, nil: return "doc"
            }
        }
    }

    private func reloadLibrary() async {
        await projectsModel.refreshLibrary(
            slug: projectSlug,
            type: typeFilter,
            sortBy: sortBy,
            sortDir: sortDir
        )
    }

    private func createFolder(_ name: String) async {
        do {
            _ = try await session.createProjectLibraryFolder(slug: projectSlug, relativePath: name)
            actionError = nil
            await reloadLibrary()
        } catch {
            actionError = error.localizedDescription
        }
    }

    private func removeEntry(_ targetPath: String) async {
        do {
            _ = try await session.removeProjectLibraryEntry(slug: projectSlug, targetPath: targetPath)
            actionError = nil
            await reloadLibrary()
        } catch {
            actionError = error.localizedDescription
        }
    }
}

// MARK: - Safe Read-Only Library Preview Sheet (0 WKWebView, Chunked `library.readFile`)

public struct ProjectLibraryPreviewSheet: View {
    private enum DisplayMode: String {
        case preview
        case source
    }

    @Bindable private var session: BridgeSessionModel
    private let projectSlug: String
    private let node: ProjectLibraryNode
    private let onOpenSourceThread: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var displayMode: DisplayMode
    @State private var accumulatedText = ""
    @State private var latestChunk: ProjectLibraryReadFileResult?
    @State private var isLoading = false
    @State private var loadError: String?
    @State private var copied = false

    public init(
        session: BridgeSessionModel,
        projectSlug: String,
        node: ProjectLibraryNode,
        onOpenSourceThread: @escaping (String) -> Void
    ) {
        self.session = session
        self.projectSlug = projectSlug
        self.node = node
        self.onOpenSourceThread = onOpenSourceThread
        let isMd = ProjectsHelpers.isMarkdownPath(node.path, mimeType: node.mimeType)
        _displayMode = State(initialValue: isMd ? .preview : .source)
    }

    private var isMarkdown: Bool {
        ProjectsHelpers.isMarkdownPath(node.path, mimeType: latestChunk?.mimeType ?? node.mimeType)
    }

    private var sourceThreadId: String? {
        latestChunk?.sourceThreadId ?? node.sourceThreadId
    }

    private var sourceThreadTitle: String? {
        latestChunk?.sourceThreadTitle ?? node.sourceThreadTitle
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            VStack(spacing: 0) {
                if let threadId = sourceThreadId {
                    HStack {
                        Button {
                            onOpenSourceThread(threadId)
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "arrow.up.right.square")
                                    .font(.caption.weight(.semibold))
                                Text(
                                    VelaL10n.r(
                                        "Open \(sourceThreadTitle ?? threadId) →",
                                        locale: locale
                                    )
                                )
                                .font(.caption.weight(.semibold))
                            }
                            .foregroundStyle(colors.ink)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(colors.surface, in: Capsule())
                            .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("libraryPreviewOpenSourceThread")
                        Spacer()
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .background(colors.surfaceSubtle)
                    Divider()
                }

                if isMarkdown && !accumulatedText.isEmpty && latestChunk?.isBinary != true {
                    Picker(VelaL10n.r("View mode", locale: locale), selection: $displayMode) {
                        Text(VelaL10n.r("Preview", locale: locale)).tag(DisplayMode.preview)
                        Text(VelaL10n.r("Source", locale: locale)).tag(DisplayMode.source)
                    }
                    .pickerStyle(.segmented)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    Divider()
                }

                contentBody(colors: colors)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(node.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Done", locale: locale)) { dismiss() }
                }
                if !accumulatedText.isEmpty && latestChunk?.isBinary != true {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            UIPasteboard.general.string = accumulatedText
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            copied = true
                            Task {
                                try? await Task.sleep(for: .milliseconds(1400))
                                await MainActor.run { copied = false }
                            }
                        } label: {
                            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                                .font(.caption.weight(.semibold))
                        }
                        .accessibilityLabel(copied ? VelaL10n.r("Copied", locale: locale) : VelaL10n.r("Copy", locale: locale))
                    }
                }
            }
            .task {
                await loadNextChunk(offset: 0)
            }
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(36)
        .accessibilityIdentifier("projectLibraryPreviewSheet")
    }

    @ViewBuilder
    private func contentBody(colors: VelaMonoColors) -> some View {
        if isLoading && latestChunk == nil {
            ProgressView(VelaL10n.r("Loading file…", locale: locale))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let loadError {
            VStack(spacing: 10) {
                Text(verbatim: loadError)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(colors.blocked)
                    .multilineTextAlignment(.center)
                Button(VelaL10n.r("Retry", locale: locale)) {
                    Task { await loadNextChunk(offset: 0) }
                }
                .buttonStyle(.bordered)
            }
            .padding(24)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let chunk = latestChunk, chunk.isBinary {
            VStack(spacing: 8) {
                Image(systemName: "doc.fill")
                    .font(.title2)
                    .foregroundStyle(colors.inkSecondary)
                Text(VelaL10n.r("\(node.name) (\(chunk.mimeType)) cannot be previewed as text.", locale: locale))
                    .font(.subheadline)
                    .foregroundStyle(colors.inkSecondary)
                    .multilineTextAlignment(.center)
                Text(verbatim: VelaL10n.formatByteSize(chunk.totalBytes, locale: locale))
                    .font(.caption.monospaced())
                    .foregroundStyle(colors.inkTertiary)
            }
            .padding(24)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if isMarkdown && displayMode == .preview {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    VelaMarkdownView(markdown: accumulatedText, textSize: session.chatTextSize)
                    loadMoreButton(colors: colors)
                }
                .padding(16)
            }
        } else {
            let sliced = ArtifactSourcePreviewSlice.slice(accumulatedText)
            ScrollView([.vertical, .horizontal]) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(sliced.lines.enumerated()), id: \.offset) { idx, line in
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Text(verbatim: "\(idx + 1)")
                                .font(.system(size: 11, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(colors.inkTertiary)
                                .frame(width: 40, alignment: .trailing)
                            Text(verbatim: line.isEmpty ? " " : line)
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundStyle(colors.ink)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 1.5)
                    }
                    loadMoreButton(colors: colors)
                        .padding(12)
                }
                .padding(.vertical, 10)
            }
            .textSelection(.enabled)
        }
    }

    @ViewBuilder
    private func loadMoreButton(colors: VelaMonoColors) -> some View {
        if let chunk = latestChunk, chunk.hasMore {
            let loadedStr = VelaL10n.formatByteSize(chunk.nextOffset, locale: locale)
            let totalStr = VelaL10n.formatByteSize(chunk.totalBytes, locale: locale)
            Button {
                Task { await loadNextChunk(offset: chunk.nextOffset) }
            } label: {
                HStack(spacing: 6) {
                    if isLoading {
                        ProgressView().controlSize(.mini)
                    }
                    Text(VelaL10n.r("Load more (\(loadedStr) / \(totalStr))", locale: locale))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colors.ink)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(colors.surface, in: Capsule())
                .overlay(Capsule().stroke(colors.hairlineStrong, lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .disabled(isLoading)
            .accessibilityIdentifier("libraryPreviewLoadMoreButton")
        }
    }

    private func loadNextChunk(offset: Int) async {
        guard !isLoading else { return }
        isLoading = true
        loadError = nil
        defer { isLoading = false }
        do {
            let target = ProjectsHelpers.libraryReadTarget(for: node)
            let chunk = try await session.readProjectLibraryFile(
                slug: projectSlug,
                targetPath: target.targetPath,
                offset: offset,
                maxBytes: ProjectsHelpers.defaultLibraryReadChunkBytes,
                linkedFolderId: target.linkedFolderId
            )
            latestChunk = chunk
            if offset == 0 {
                accumulatedText = chunk.isBinary ? "" : chunk.content
            } else if !chunk.isBinary {
                accumulatedText += chunk.content
            }
        } catch {
            loadError = error.localizedDescription
        }
    }
}
#endif
