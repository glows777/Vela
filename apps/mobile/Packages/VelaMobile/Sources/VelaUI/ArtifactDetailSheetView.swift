import Foundation
import VelaProtocol

// MARK: - Bounded Safe Source Slicer (Cross-Platform, Unit-Tested on macOS)

/// Safely slices arbitrarily large artifact source payloads for read-only mobile inspection
/// with O(1) stack depth and hard line, per-line character, and UTF-8 byte caps.
public struct ArtifactSourcePreviewSlice: Sendable, Equatable {
    public static let defaultMaxDisplayLines = 2_000
    public static let defaultMaxLineChars = 1_500
    public static let defaultMaxDisplayBytes = 256 * 1024

    public let lines: [String]
    public let totalLines: Int
    public let wasTruncated: Bool

    public static func slice(
        _ source: String,
        maxDisplayLines: Int = defaultMaxDisplayLines,
        maxLineChars: Int = defaultMaxLineChars,
        maxDisplayBytes: Int = defaultMaxDisplayBytes
    ) -> ArtifactSourcePreviewSlice {
        guard !source.isEmpty else {
            return ArtifactSourcePreviewSlice(lines: [], totalLines: 0, wasTruncated: false)
        }
        let lineLimit = max(1, maxDisplayLines)
        let charLimit = max(32, maxLineChars)
        let byteLimit = max(1_024, maxDisplayBytes)

        var lines: [String] = []
        lines.reserveCapacity(min(lineLimit, 256))
        var totalLines = 0
        var accumulatedBytes = 0
        var truncated = false

        var lineStart = source.startIndex
        var idx = source.startIndex

        func finishLine(end: String.Index) {
            totalLines += 1
            guard lines.count < lineLimit, accumulatedBytes < byteLimit else {
                truncated = true
                return
            }
            let rawLine = source[lineStart..<end]
            let displayLine: String
            if rawLine.count > charLimit {
                displayLine = String(rawLine.prefix(charLimit)) + "…"
                truncated = true
            } else {
                displayLine = String(rawLine)
            }
            let lineBytes = displayLine.utf8.count + 1
            if accumulatedBytes + lineBytes > byteLimit && !lines.isEmpty {
                truncated = true
                return
            }
            lines.append(displayLine)
            accumulatedBytes += lineBytes
        }

        while idx < source.endIndex {
            let ch = source[idx]
            if ch == "\r\n" || ch == "\n" || ch == "\r" {
                finishLine(end: idx)
                idx = source.index(after: idx)
                lineStart = idx
            } else {
                idx = source.index(after: idx)
            }
        }
        finishLine(end: source.endIndex)

        return ArtifactSourcePreviewSlice(
            lines: lines,
            totalLines: totalLines,
            wasTruncated: truncated
        )
    }
}

#if os(iOS)
import SwiftUI
import UIKit

/// Safe native read-only Artifact & Source Inspection sheet (zero `WKWebView`, zero `Textual`
/// syntax-tree recursion on code). Renders line-numbered source inside a bounded `LazyVStack`,
/// offers optional `[Preview | Code]` for Markdown artifacts, supports on-demand read-only
/// workspace file loading over the Host Bridge, and provides one-tap Copy.
public struct ArtifactDetailSheetView: View {
    private enum DisplayTab: String {
        case preview
        case code
    }

    public let card: CanonicalArtifactCard
    public var terminalAddress: String?
    public var workspaceRoot: String?
    public var session: BridgeSessionModel?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss

    @State private var activeTab: DisplayTab = .code
    @State private var loadedWorkspaceText: String?
    @State private var isLoadingWorkspaceFile = false
    @State private var workspaceLoadError: String?
    @State private var copied = false

    public init(
        card: CanonicalArtifactCard,
        terminalAddress: String? = nil,
        workspaceRoot: String? = nil,
        session: BridgeSessionModel? = nil
    ) {
        self.card = card
        self.terminalAddress = terminalAddress
        self.workspaceRoot = workspaceRoot
        self.session = session
        _activeTab = State(initialValue: card.kind == .markdown ? .preview : .code)
    }

    private var effectiveWorkspaceRoot: String? {
        if let workspaceRoot {
            let trimmed = workspaceRoot.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        guard let terminalAddress, let terminal = session?.terminal(for: terminalAddress) else {
            return nil
        }
        if let fgCwd = terminal.foreground?.cwd.trimmingCharacters(in: .whitespacesAndNewlines),
            !fgCwd.isEmpty
        {
            return fgCwd
        }
        let cwd = terminal.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        return cwd.isEmpty ? nil : cwd
    }

    private var resolvedWorkspaceRelativePath: String? {
        guard let path = card.workspacePath, !path.isEmpty else { return nil }
        return ArtifactWorkspacePathResolver.resolveRelativePath(path, workspaceRoot: effectiveWorkspaceRoot)
    }

    private var effectiveSource: String? {
        if let source = card.source, !source.isEmpty {
            return source
        }
        if let loaded = loadedWorkspaceText, !loaded.isEmpty {
            return loaded
        }
        return nil
    }

    private var copyableText: String? {
        if let effectiveSource { return effectiveSource }
        return card.copyablePayload
    }

    private var canFetchWorkspaceText: Bool {
        guard card.source == nil,
            resolvedWorkspaceRelativePath != nil,
            terminalAddress != nil,
            let session,
            session.connectionStatus.isConnected
        else { return false }
        switch card.kind {
        case .html, .svg, .jsx, .tsx, .mermaid, .markdown, .code:
            return true
        case .image, .pdf, .spreadsheet, .document, .presentation, .archive, .openArtifacts, .mcpApp:
            return false
        }
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)

        NavigationStack {
            VStack(spacing: 0) {
                metadataHeader(colors: colors)

                if card.kind.prefersDesktopInteractivePreview {
                    desktopPreviewNotice(colors: colors)
                }

                if card.kind == .markdown, effectiveSource != nil {
                    Picker(VelaL10n.r("Artifact view"), selection: $activeTab) {
                        Text(VelaL10n.r("Preview")).tag(DisplayTab.preview)
                        Text(VelaL10n.r("Source")).tag(DisplayTab.code)
                    }
                    .pickerStyle(.segmented)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                }

                Divider()

                contentArea(colors: colors)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(card.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Done")) {
                        dismiss()
                    }
                }
                if let copyableText {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            UIPasteboard.general.string = copyableText
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            copied = true
                            Task {
                                try? await Task.sleep(for: .milliseconds(1400))
                                await MainActor.run { copied = false }
                            }
                        } label: {
                            Label(
                                copied ? VelaL10n.r("Copied") : VelaL10n.r("Copy"),
                                systemImage: copied ? "checkmark" : "doc.on.doc"
                            )
                            .font(.caption.weight(.semibold))
                        }
                        .accessibilityIdentifier("artifactSheetCopyButton")
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(36)
        .task {
            await loadWorkspaceFileIfNeeded()
        }
        .accessibilityIdentifier("artifactDetailSheet")
    }

    private func metadataHeader(colors: VelaMonoColors) -> some View {
        HStack(spacing: 8) {
            Image(systemName: ArtifactCardView.symbolName(for: card.kind))
                .font(.caption.weight(.semibold))
                .foregroundStyle(colors.inkSecondary)

            Text(verbatim: VelaL10n.artifactKindLabel(card.kind, locale: locale))
                .font(.caption.weight(.semibold))
                .foregroundStyle(colors.ink)

            if !card.language.isEmpty {
                Text(verbatim: card.language.uppercased())
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(colors.surface, in: Capsule())
            }

            Spacer()

            if card.lineCount > 0 || card.byteLength > 0 {
                Text(
                    verbatim: VelaL10n.artifactMetricsSummary(
                        lineCount: card.lineCount,
                        byteLength: card.byteLength,
                        locale: locale
                    )
                )
                    .font(.caption2.monospaced())
                    .monospacedDigit()
                    .foregroundStyle(colors.inkTertiary)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(colors.surfaceSubtle)
    }

    private func desktopPreviewNotice(colors: VelaMonoColors) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "desktopcomputer")
                .font(.caption.weight(.semibold))
                .foregroundStyle(colors.inkSecondary)
            Text(VelaL10n.r("Open on Desktop for interactive preview"))
                .font(.caption)
                .foregroundStyle(colors.inkSecondary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(colors.surface)
        .overlay(alignment: .top) {
            Rectangle().fill(colors.hairline).frame(height: 0.5)
        }
    }

    @ViewBuilder
    private func contentArea(colors: VelaMonoColors) -> some View {
        if isLoadingWorkspaceFile {
            ProgressView(VelaL10n.r("Loading artifact source…"))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let source = effectiveSource {
            if card.kind == .markdown && activeTab == .preview {
                ScrollView {
                    VelaMarkdownView(markdown: source, textSize: session?.chatTextSize ?? .default)
                        .padding(16)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                safeSourceViewer(source: source, colors: colors)
            }
        } else {
            metadataOnlyBody(colors: colors)
        }
    }

    private func safeSourceViewer(source: String, colors: VelaMonoColors) -> some View {
        let previewSlice = ArtifactSourcePreviewSlice.slice(source)

        return VStack(spacing: 0) {
            if previewSlice.wasTruncated {
                HStack(spacing: 6) {
                    Image(systemName: "scissors")
                        .font(.caption2.weight(.semibold))
                    Text(VelaL10n.r("Showing a safe excerpt for mobile viewing. Use Copy to copy the full source."))
                        .font(.caption2)
                    Spacer(minLength: 0)
                }
                .foregroundStyle(colors.inkSecondary)
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .background(colors.surfaceSubtle)
                .overlay(alignment: .bottom) {
                    Rectangle().fill(colors.hairline).frame(height: 0.5)
                }
            }

            ScrollView([.vertical, .horizontal]) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(previewSlice.lines.enumerated()), id: \.offset) { idx, line in
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Text(verbatim: "\(idx + 1)")
                                .font(.system(size: 11, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(colors.inkTertiary)
                                .frame(width: 42, alignment: .trailing)
                            Text(verbatim: line.isEmpty ? " " : line)
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundStyle(colors.ink)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 1.5)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .topLeading)
                .padding(.vertical, 10)
            }
            .defaultScrollAnchor(.topLeading)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func metadataOnlyBody(colors: VelaMonoColors) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 8) {
                    if let path = card.workspacePath, !path.isEmpty {
                        metadataRow(label: VelaL10n.r("Workspace path"), value: path, colors: colors)
                    }
                    if let url = card.referenceUrl, !url.isEmpty {
                        metadataRow(label: VelaL10n.r("Reference"), value: url, colors: colors)
                    }
                    if let server = card.mcpServer, !server.isEmpty {
                        metadataRow(label: VelaL10n.r("Server"), value: server, colors: colors)
                    }
                    if let tool = card.mcpTool, !tool.isEmpty {
                        metadataRow(label: VelaL10n.r("Tool"), value: tool, colors: colors)
                    }
                    if let uri = card.resourceUri, !uri.isEmpty {
                        metadataRow(label: VelaL10n.r("Resource"), value: uri, colors: colors)
                    }
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(colors.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(colors.hairline, lineWidth: 0.75)
                )

                if let workspaceLoadError {
                    Text(verbatim: workspaceLoadError)
                        .font(.caption)
                        .foregroundStyle(colors.blocked)
                        .padding(.horizontal, 4)
                }

                Text(VelaL10n.r("Interactive previews for web, diagram, and workspace artifacts run in Vela Desktop's isolated preview drawer."))
                    .font(.footnote)
                    .foregroundStyle(colors.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 4)
            }
            .padding(16)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func metadataRow(
        label: LocalizedStringResource,
        value: String,
        colors: VelaMonoColors
    ) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(colors.inkTertiary)
            Text(verbatim: value)
                .font(.caption.monospaced())
                .foregroundStyle(colors.ink)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func loadWorkspaceFileIfNeeded() async {
        guard canFetchWorkspaceText,
            let relativePath = resolvedWorkspaceRelativePath,
            let terminalAddress,
            let session
        else { return }
        isLoadingWorkspaceFile = true
        workspaceLoadError = nil
        defer { isLoadingWorkspaceFile = false }
        do {
            let preview = try await session.workspaceReadFile(
                target: .herdr(address: terminalAddress),
                path: relativePath
            )
            if !preview.binary, !preview.content.isEmpty {
                loadedWorkspaceText = preview.content
            }
        } catch is CancellationError {
            return
        } catch {
            workspaceLoadError = error.localizedDescription
        }
    }
}
#endif
