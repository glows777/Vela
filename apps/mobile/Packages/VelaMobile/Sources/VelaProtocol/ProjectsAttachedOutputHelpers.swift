import Foundation

// MARK: - Project-Scoped Previewable File & Library Output Helpers

/// Linked local folder metadata used for safe project-scoped host path resolution.
public struct ProjectLinkedFolderScope: Sendable, Equatable {
    public let id: String
    public let hostPath: String
    public let broken: Bool

    public init(id: String, hostPath: String, broken: Bool = false) {
        self.id = id
        self.hostPath = hostPath
        self.broken = broken
    }
}

public extension ProjectsMessagesHelpers {
    /// All 22 previewable artifact extensions supported across Desktop & Projects v3.
    static let previewableFileExtensions: Set<String> = [
        "html", "htm", "svg", "md", "markdown", "mmd", "mermaid", "jsx", "tsx",
        "png", "jpg", "jpeg", "webp", "gif", "avif", "ico", "bmp",
        "pdf", "xlsx", "docx", "pptx", "zip",
    ]

    /// True when `path` ends with one of the 22 previewable artifact extensions.
    static func isPreviewableFileExtension(_ path: String) -> Bool {
        let clean = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return false }
        let base = clean.split(separator: "/", omittingEmptySubsequences: false).last.map(String.init) ?? clean
        guard let dot = base.lastIndex(of: "."), dot > base.startIndex else { return false }
        let extStart = base.index(after: dot)
        guard extStart < base.endIndex else { return false }
        return previewableFileExtensions.contains(String(base[extStart...]).lowercased())
    }

    /// Extracts active `ProjectLinkedFolderScope` roots from a `ProjectLibraryTreeResult`.
    static func linkedFolders(from tree: ProjectLibraryTreeResult?) -> [ProjectLinkedFolderScope] {
        guard let nodes = tree?.nodes else { return [] }
        return nodes.compactMap { node in
            guard node.kind == .linkedFolder,
                let id = node.linkedFolderId?.trimmingCharacters(in: .whitespacesAndNewlines),
                !id.isEmpty,
                let hostPath = node.linkedHostPath?.trimmingCharacters(in: .whitespacesAndNewlines),
                !hostPath.isEmpty
            else { return nil }
            return ProjectLinkedFolderScope(id: id, hostPath: hostPath, broken: node.broken == true)
        }
    }

    private static func hasControlBytes(_ value: String) -> Bool {
        value.unicodeScalars.contains { scalar in
            scalar.value < 0x20 || scalar.value == 0x7f
        }
    }

    private static func normalizeSafeAbsolutePosixFilePath(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
            trimmed.hasPrefix("/"),
            !trimmed.hasSuffix("/"),
            !hasControlBytes(trimmed),
            !trimmed.contains("\\"),
            !trimmed.contains("://")
        else { return nil }
        let segments = trimmed.dropFirst().split(separator: "/", omittingEmptySubsequences: false)
        guard !segments.isEmpty,
            !segments.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." })
        else { return nil }
        return "/" + segments.joined(separator: "/")
    }

    private static func normalizeSafeAbsoluteRootPath(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
            trimmed.hasPrefix("/"),
            !hasControlBytes(trimmed),
            !trimmed.contains("\\"),
            !trimmed.contains("://")
        else { return nil }
        var stripped = trimmed
        while stripped.count > 1 && stripped.hasSuffix("/") {
            stripped.removeLast()
        }
        guard stripped.count > 1 else { return nil }
        let segments = stripped.dropFirst().split(separator: "/", omittingEmptySubsequences: false)
        guard !segments.isEmpty,
            !segments.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." })
        else { return nil }
        return "/" + segments.joined(separator: "/")
    }

    private static func relativePathInsideRoot(_ absFilePath: String, rootPath: String) -> String? {
        guard let cleanFile = normalizeSafeAbsolutePosixFilePath(absFilePath),
            let cleanRoot = normalizeSafeAbsoluteRootPath(rootPath)
        else { return nil }
        let prefix = cleanRoot + "/"
        guard cleanFile.hasPrefix(prefix) else { return nil }
        let rel = String(cleanFile.dropFirst(prefix.count))
        guard !rel.isEmpty else { return nil }
        let segments = rel.split(separator: "/", omittingEmptySubsequences: false)
        guard !segments.isEmpty,
            !segments.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." })
        else { return nil }
        return segments.joined(separator: "/")
    }

    /// Builds a `ProjectLibraryNode` target for previewable `.artifact` / project-scoped `.file` outputs,
    /// matching safe relative Library paths and (for agent messages) previewable absolute host paths strictly
    /// inside `linkedFolders` or `libraryRootPath`, rejecting traversal (`..`), prefix confusion, and escapes.
    static func libraryPreviewNode(
        for output: ProjectAttachedOutput,
        linkedFolders: [ProjectLinkedFolderScope] = [],
        libraryRootPath: String? = nil,
        isAgentMessage: Bool = true
    ) -> ProjectLibraryNode? {
        guard output.kind == .artifact || output.kind == .file else { return nil }
        let rawTrimmed = output.pathOrUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawTrimmed.isEmpty, !hasControlBytes(rawTrimmed) else { return nil }
        if output.kind == .file && isPreviewableRasterImageOutput(output) {
            return nil
        }

        if rawTrimmed.hasPrefix("/") {
            guard output.kind == .file, isAgentMessage, isPreviewableFileExtension(rawTrimmed) else {
                return nil
            }
            let sortedLinked = linkedFolders
                .compactMap { folder -> (id: String, root: String)? in
                    let id = folder.id.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !folder.broken,
                        !id.isEmpty,
                        id != ".",
                        id != "..",
                        !id.contains("/"),
                        !id.contains("\\"),
                        !hasControlBytes(id),
                        let root = normalizeSafeAbsoluteRootPath(folder.hostPath)
                    else { return nil }
                    return (id, root)
                }
                .sorted { $0.root.count > $1.root.count }

            for folder in sortedLinked {
                if let rel = relativePathInsideRoot(rawTrimmed, rootPath: folder.root) {
                    let fileName = rel.split(separator: "/").last.map(String.init) ?? output.label
                    return ProjectLibraryNode(
                        path: "@linked/\(folder.id)/\(rel)",
                        name: output.label.isEmpty ? fileName : output.label,
                        kind: .file,
                        sizeBytes: 0,
                        updatedAt: 0,
                        linkedFolderId: folder.id
                    )
                }
            }

            if let libraryRootPath,
                let rel = relativePathInsideRoot(rawTrimmed, rootPath: libraryRootPath),
                rel != ".manifest.json",
                !rel.hasPrefix("@linked/")
            {
                let fileName = rel.split(separator: "/").last.map(String.init) ?? output.label
                return ProjectLibraryNode(
                    path: rel,
                    name: output.label.isEmpty ? fileName : output.label,
                    kind: .file,
                    sizeBytes: 0,
                    updatedAt: 0
                )
            }
            return nil
        }

        var normalized = rawTrimmed
        if normalized.hasPrefix("./") {
            normalized = String(normalized.dropFirst(2))
        }
        if normalized.hasPrefix("library/") {
            normalized = String(normalized.dropFirst("library/".count))
        }
        guard !normalized.isEmpty,
            !normalized.hasPrefix("/"),
            !normalized.hasPrefix("~"),
            !normalized.contains("://"),
            !normalized.contains("\\"),
            !normalized.contains("\0")
        else { return nil }
        let components = normalized.split(separator: "/", omittingEmptySubsequences: false)
        guard !components.isEmpty,
            !components.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." })
        else { return nil }
        if output.kind == .file {
            guard isAgentMessage, isPreviewableFileExtension(normalized) else { return nil }
        }
        let fileName = components.last.map(String.init) ?? output.label
        return ProjectLibraryNode(
            path: normalized,
            name: output.label.isEmpty ? fileName : output.label,
            kind: .file,
            sizeBytes: 0,
            updatedAt: 0
        )
    }
}
