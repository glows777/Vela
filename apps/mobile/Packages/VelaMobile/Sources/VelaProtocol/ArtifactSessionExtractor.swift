import Foundation

// MARK: - Turn-Level Artifact Discovery (Workspace Deliverables, Open Artifacts & MCP Apps)

public enum ArtifactSessionExtractor {
    private static let writeToolNames: Set<String> = [
        "write", "edit", "multiedit", "write_file", "edit_file",
        "write_to_file", "replace_file_content", "multi_replace_file_content",
        "filechange", "apply_patch", "create_file",
    ]

    private static let previewableExtensionKinds: [String: ArtifactCardKind] = [
        "html": .html,
        "htm": .html,
        "svg": .svg,
        "pdf": .pdf,
        "xlsx": .spreadsheet,
        "docx": .document,
        "pptx": .presentation,
        "zip": .archive,
        "mmd": .mermaid,
        "mermaid": .mermaid,
        "png": .image,
        "jpg": .image,
        "jpeg": .image,
        "webp": .image,
        "gif": .image,
    ]

    private static let agyBrainMdRegex = try! NSRegularExpression(
        pattern: #"(?:^|/)brain/[^/]+/[^/]+\.md$"#,
        options: [.caseInsensitive]
    )
    private static let oaFragmentPathRegex = try! NSRegularExpression(
        pattern: #"(?:^|/)project/(?:slides|artboards)/[^/]+\.html?$"#,
        options: [.caseInsensitive]
    )
    private static let patchFileRegex = try! NSRegularExpression(
        pattern: #"(?m)^\*\*\*\s+(?:Add|Update)\s+File:\s+(.+)$"#
    )
    private static let oaMarkdownLinkRegex = try! NSRegularExpression(
        pattern: #"\[([^\]]{1,120})\]\(((?:open-artifacts://artifact/|https?://(?:127\.0\.0\.1|localhost)(?::\d+)?/a/)([A-Za-z0-9_-]+)(?:[^)\s]*))\)"#
    )
    private static let oaBareUrlRegex = try! NSRegularExpression(
        pattern: #"((?:open-artifacts://artifact/|https?://(?:127\.0\.0\.1|localhost)(?::\d+)?/a/)([A-Za-z0-9_-]+))"#
    )
    private static let mcpUiUriRegex = try! NSRegularExpression(
        pattern: #"\b(ui://[A-Za-z0-9._~:/?#@!$&'()*+,;=-]+)"#
    )

    /// Extracts deduplicated turn-level Artifact Cards for workspace deliverables,
    /// Open Artifacts references, and MCP App tool calls (aligned with Desktop `artifact-discovery.ts`).
    public static func extractTurnArtifacts(
        from turn: CanonicalTurn,
        mcpAppsByToolId: [String: McpAppToolMetadata] = [:]
    ) -> [CanonicalArtifactCard] {
        guard turn.message.role == .assistant else { return [] }
        var cards: [CanonicalArtifactCard] = []
        var seenKeys = Set<String>()

        let tools = collectTools(from: turn)

        // 1. MCP Apps (from decoded `tools[].mcpApp` metadata or `ui://` resource references)
        for tool in tools where tool.status != .error && tool.isError != true {
            if let meta = mcpAppsByToolId[tool.id] {
                let dedupeKey = "mcp:\(meta.server):\(meta.tool):\(meta.resourceUri)"
                if seenKeys.insert(dedupeKey).inserted {
                    let outputText = tool.output?.trimmingCharacters(in: .whitespacesAndNewlines)
                    let stats = ArtifactContentSplitter.measureSource(outputText ?? "")
                    cards.append(
                        CanonicalArtifactCard(
                            artifactId: "mcp:\(turn.id):\(tool.id)",
                            kind: .mcpApp,
                            title: formatMcpAppTitle(tool: meta.tool, resourceUri: meta.resourceUri),
                            language: "mcp-app",
                            lineCount: stats.lineCount,
                            byteLength: stats.byteLength,
                            source: (outputText?.isEmpty == false) ? outputText : nil,
                            mcpServer: meta.server,
                            mcpTool: meta.tool,
                            resourceUri: meta.resourceUri
                        )
                    )
                }
            } else if let uri = extractMcpUiUri(from: tool) {
                let dedupeKey = "mcp:tool:\(tool.name):\(uri)"
                if seenKeys.insert(dedupeKey).inserted {
                    let outputText = tool.output?.trimmingCharacters(in: .whitespacesAndNewlines)
                    let stats = ArtifactContentSplitter.measureSource(outputText ?? "")
                    cards.append(
                        CanonicalArtifactCard(
                            artifactId: "mcp:\(turn.id):\(tool.id)",
                            kind: .mcpApp,
                            title: formatMcpAppTitle(tool: tool.name, resourceUri: uri),
                            language: "mcp-app",
                            lineCount: stats.lineCount,
                            byteLength: stats.byteLength,
                            source: (outputText?.isEmpty == false) ? outputText : nil,
                            mcpTool: tool.name,
                            resourceUri: uri
                        )
                    )
                }
            }
        }

        // 2. Open Artifacts links & tool outputs (`open-artifacts://artifact/<id>` or `http://127.0.0.1:<port>/a/<id>`)
        var searchTexts: [String] = []
        for seg in turn.segments {
            if case .markdown(_, let md) = seg, !md.isEmpty {
                searchTexts.append(md)
            }
        }
        if searchTexts.isEmpty, !turn.message.text.isEmpty {
            searchTexts.append(turn.message.text)
        }
        for tool in tools where tool.status != .error && tool.isError != true {
            if let out = tool.output, !out.isEmpty { searchTexts.append(out) }
        }

        for text in searchTexts {
            let prefix = String(text.prefix(32_768))
            let ns = prefix as NSString
            let range = NSRange(location: 0, length: ns.length)

            for match in oaMarkdownLinkRegex.matches(in: prefix, range: range) {
                let label = ns.substring(with: match.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
                let url = ns.substring(with: match.range(at: 2)).trimmingCharacters(in: .whitespacesAndNewlines)
                let oaId = ns.substring(with: match.range(at: 3))
                let dedupeKey = "oa:\(oaId)"
                guard seenKeys.insert(dedupeKey).inserted else { continue }
                cards.append(
                    CanonicalArtifactCard(
                        artifactId: "oa:\(turn.id):\(oaId)",
                        kind: .openArtifacts,
                        title: label.isEmpty ? "Interactive Artifact" : label,
                        language: "artifact",
                        lineCount: 0,
                        byteLength: 0,
                        referenceUrl: url
                    )
                )
            }

            for match in oaBareUrlRegex.matches(in: prefix, range: range) {
                let url = ns.substring(with: match.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
                let oaId = ns.substring(with: match.range(at: 2))
                let dedupeKey = "oa:\(oaId)"
                guard seenKeys.insert(dedupeKey).inserted else { continue }
                cards.append(
                    CanonicalArtifactCard(
                        artifactId: "oa:\(turn.id):\(oaId)",
                        kind: .openArtifacts,
                        title: "Interactive Artifact",
                        language: "artifact",
                        lineCount: 0,
                        byteLength: 0,
                        referenceUrl: url
                    )
                )
            }
        }

        // 3. Previewable workspace file artifacts created/edited by tool calls
        for tool in tools where tool.status != .error && tool.isError != true {
            for candidate in extractWriteDeliverables(from: tool) {
                let normalized = normalizePosix(candidate.rawPath)
                guard !normalized.isEmpty else { continue }
                if isOpenArtifactsFragment(path: normalized, inlineContent: candidate.inlineContent) {
                    continue
                }
                let kind: ArtifactCardKind
                let ext = extensionOf(normalized)
                if let mapped = previewableExtensionKinds[ext] {
                    kind = mapped
                } else if matchesRegex(agyBrainMdRegex, in: normalized) {
                    kind = .markdown
                } else {
                    continue
                }

                let dedupeKey = "ws:\(normalized.lowercased())"
                guard seenKeys.insert(dedupeKey).inserted else { continue }
                let inlineSource = candidate.inlineContent
                let stats = ArtifactContentSplitter.measureSource(inlineSource ?? "")
                let title: String
                if kind == .markdown, let inlineSource {
                    title = ArtifactContentSplitter.deriveInlineTitle(kind: .markdown, language: "md", content: inlineSource)
                } else {
                    title = basenamePosix(normalized)
                }
                cards.append(
                    CanonicalArtifactCard(
                        artifactId: "ws:\(turn.id):\(normalized)",
                        kind: kind,
                        title: title,
                        language: ext.isEmpty ? "file" : ext,
                        lineCount: stats.lineCount,
                        byteLength: stats.byteLength,
                        source: inlineSource,
                        workspacePath: normalized
                    )
                )
            }
        }

        return cards
    }

    // MARK: - Internal Extraction Helpers

    private struct WriteDeliverable {
        let rawPath: String
        let inlineContent: String?
    }

    private static func collectTools(from turn: CanonicalTurn) -> [MessageToolCall] {
        var out: [MessageToolCall] = []
        var seen = Set<String>()
        for seg in turn.segments {
            if case .steps(_, let group) = seg {
                for item in group.items {
                    if case .tool(_, let call) = item, seen.insert(call.id).inserted {
                        out.append(call)
                    }
                }
            }
        }
        for call in turn.message.tools ?? [] where seen.insert(call.id).inserted {
            out.append(call)
        }
        return out
    }

    private static func extractWriteDeliverables(from tool: MessageToolCall) -> [WriteDeliverable] {
        let lowerName = tool.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard writeToolNames.contains(lowerName), let input = tool.input else { return [] }

        var results: [WriteDeliverable] = []
        switch input {
        case .string(let str):
            if lowerName == "apply_patch" {
                for path in extractPatchPaths(from: str) {
                    results.append(WriteDeliverable(rawPath: path, inlineContent: nil))
                }
            } else {
                let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    results.append(WriteDeliverable(rawPath: trimmed, inlineContent: nil))
                }
            }
        case .object(let dict):
            if case .array(let changes) = dict["changes"] {
                for item in changes {
                    if let path = item.objectValue?["path"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                        !path.isEmpty
                    {
                        results.append(WriteDeliverable(rawPath: path, inlineContent: nil))
                    }
                }
            }
            if let patchStr = dict["patch"]?.stringValue {
                for path in extractPatchPaths(from: patchStr) {
                    results.append(WriteDeliverable(rawPath: path, inlineContent: nil))
                }
            }
            let inlineContent = ["Content", "CodeContent", "content", "text"].compactMap { key -> String? in
                guard let val = dict[key]?.stringValue, !val.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    return nil
                }
                return val
            }.first
            for key in ["file_path", "path", "Path", "TargetFile", "AbsolutePath", "filePath"] {
                if let path = dict[key]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !path.isEmpty {
                    results.append(WriteDeliverable(rawPath: path, inlineContent: inlineContent))
                    break
                }
            }
        default:
            break
        }
        return results
    }

    private static func extractPatchPaths(from text: String) -> [String] {
        let prefix = String(text.prefix(16_384))
        let ns = prefix as NSString
        return patchFileRegex.matches(in: prefix, range: NSRange(location: 0, length: ns.length)).compactMap { match in
            guard match.range(at: 1).location != NSNotFound else { return nil }
            let path = ns.substring(with: match.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
            return path.isEmpty ? nil : path
        }
    }

    private static func extractMcpUiUri(from tool: MessageToolCall) -> String? {
        if let output = tool.output, output.contains("ui://") {
            let prefix = String(output.prefix(8_192))
            let ns = prefix as NSString
            if let match = mcpUiUriRegex.firstMatch(in: prefix, range: NSRange(location: 0, length: ns.length)),
                match.range(at: 1).location != NSNotFound
            {
                return ns.substring(with: match.range(at: 1))
            }
        }
        if let obj = tool.input?.objectValue {
            for key in ["resourceUri", "uri", "uiResourceUri"] {
                if let val = obj[key]?.stringValue, val.lowercased().hasPrefix("ui://") {
                    return val
                }
            }
        }
        return nil
    }

    private static func isOpenArtifactsFragment(path: String, inlineContent: String?) -> Bool {
        guard matchesRegex(oaFragmentPathRegex, in: path) else { return false }
        guard let inlineContent else { return true }
        let lower = inlineContent.lowercased()
        return !lower.contains("<!doctype html") && !lower.contains("<html")
    }

    private static func matchesRegex(_ regex: NSRegularExpression, in text: String) -> Bool {
        let ns = text as NSString
        return regex.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)) != nil
    }

    private static func formatMcpAppTitle(tool: String, resourceUri: String) -> String {
        var cleaned = tool
        if cleaned.lowercased().hasPrefix("get_") || cleaned.lowercased().hasPrefix("get-") {
            cleaned = String(cleaned.dropFirst(4))
        }
        cleaned = cleaned
            .replacingOccurrences(of: "_", with: " ")
            .replacingOccurrences(of: "-", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleaned.isEmpty {
            return cleaned.split(whereSeparator: \.isWhitespace).map { word in
                word.prefix(1).uppercased() + word.dropFirst()
            }.joined(separator: " ")
        }
        let stem = basenamePosix(resourceUri.replacingOccurrences(of: "ui://", with: ""))
            .replacingOccurrences(of: #"\.[A-Za-z0-9]+$"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: "_", with: " ")
            .replacingOccurrences(of: "-", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return stem.isEmpty ? "Interactive App" : stem
    }

    private static func normalizePosix(_ rawPath: String) -> String {
        var path = rawPath.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: .whitespacesAndNewlines)
        while path.contains("//") {
            path = path.replacingOccurrences(of: "//", with: "/")
        }
        return path
    }

    private static func basenamePosix(_ path: String) -> String {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        return trimmed.split(separator: "/").last.map(String.init) ?? trimmed
    }

    private static func extensionOf(_ path: String) -> String {
        let base = basenamePosix(path)
        guard let dot = base.lastIndex(of: "."), dot > base.startIndex else { return "" }
        let afterDot = base.index(after: dot)
        guard afterDot < base.endIndex else { return "" }
        return String(base[afterDot...]).lowercased()
    }
}

// MARK: - Workspace Relative Path Resolver (Matching Host `validateRelativePath`)

/// Converts tool-reported artifact paths (relative or absolute) into strict workspace-relative
/// POSIX paths accepted by Host Bridge `workspace.readFile` (`validateRelativePath`), rejecting
/// traversal or paths outside the terminal's workspace root cleanly.
public enum ArtifactWorkspacePathResolver {
    public static let maxRelativePathLength = 4_096

    public static func resolveRelativePath(
        _ rawPath: String,
        workspaceRoot: String?
    ) -> String? {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= maxRelativePathLength else { return nil }
        guard !containsControlCharacters(trimmed) else { return nil }

        let posix = trimmed.replacingOccurrences(of: "\\", with: "/")

        // Reject Windows drive-letter paths (e.g., `C:/foo`) since workspace inspector targets POSIX paths.
        if posix.count >= 2,
            let first = posix.first,
            first.isLetter,
            posix[posix.index(after: posix.startIndex)] == ":"
        {
            return nil
        }

        if posix.hasPrefix("/") {
            guard let rawRoot = workspaceRoot?.trimmingCharacters(in: .whitespacesAndNewlines),
                !rawRoot.isEmpty,
                !containsControlCharacters(rawRoot)
            else { return nil }
            let posixRoot = rawRoot.replacingOccurrences(of: "\\", with: "/")
            guard posixRoot.hasPrefix("/") else { return nil }

            guard let normalizedPath = canonicalAbsoluteSegments(posix),
                let normalizedRoot = canonicalAbsoluteSegments(posixRoot)
            else { return nil }

            let pathSegs = stripMacOSPrivateAlias(normalizedPath)
            let rootSegs = stripMacOSPrivateAlias(normalizedRoot)
            guard pathSegs.count > rootSegs.count else { return nil }
            for idx in 0..<rootSegs.count where pathSegs[idx] != rootSegs[idx] {
                return nil
            }
            let relative = pathSegs[rootSegs.count...].joined(separator: "/")
            return isValidHostRelativePath(relative) ? relative : nil
        }

        // Relative path: strip optional leading `./` segments, then verify strict host confinement.
        var candidate = posix
        while candidate.hasPrefix("./") {
            candidate = String(candidate.dropFirst(2))
        }
        return isValidHostRelativePath(candidate) ? candidate : nil
    }

    private static func isValidHostRelativePath(_ path: String) -> Bool {
        guard !path.isEmpty,
            path.count <= maxRelativePathLength,
            !path.hasPrefix("/"),
            !path.contains("\\"),
            !containsControlCharacters(path)
        else { return false }

        for segment in path.split(separator: "/", omittingEmptySubsequences: false) {
            if segment.isEmpty || segment == "." || segment == ".." {
                return false
            }
        }
        return true
    }

    private static func canonicalAbsoluteSegments(_ posixAbsolutePath: String) -> [String]? {
        var stack: [String] = []
        for rawSeg in posixAbsolutePath.split(separator: "/", omittingEmptySubsequences: true) {
            if rawSeg == "." { continue }
            if rawSeg == ".." {
                if stack.isEmpty { return nil }
                stack.removeLast()
            } else {
                stack.append(String(rawSeg))
            }
        }
        return stack
    }

    private static func stripMacOSPrivateAlias(_ segments: [String]) -> [String] {
        if segments.count >= 2,
            segments[0] == "private",
            (segments[1] == "tmp" || segments[1] == "var")
        {
            return Array(segments.dropFirst())
        }
        return segments
    }

    private static func containsControlCharacters(_ text: String) -> Bool {
        for scalar in text.unicodeScalars {
            if scalar.value < 0x20 || scalar.value == 0x7F {
                return true
            }
        }
        return false
    }
}
