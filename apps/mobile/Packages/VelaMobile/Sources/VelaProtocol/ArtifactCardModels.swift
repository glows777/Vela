import Foundation

// MARK: - Canonical Artifact Card Models (Aligned with Host `CanonicalDisplaySegment` `artifact_card`)

/// Kind of artifact represented by a native iOS 26 Artifact Card (zero `WKWebView`).
/// Raw values align 1:1 with Desktop `ArtifactKind` (`apps/desktop/src/shared/artifacts.ts`)
/// plus `"code"` for oversized generic code blocks safely offloaded from `Textual`.
public enum ArtifactCardKind: String, Codable, Sendable, Equatable, CaseIterable {
    case html
    case svg
    case jsx
    case tsx
    case mermaid
    case markdown
    case image
    case pdf
    case spreadsheet
    case document
    case presentation
    case archive
    case openArtifacts = "open-artifacts"
    case mcpApp = "mcp-app"
    case code

    /// True when the artifact requires a desktop/web runtime or rich desktop viewer
    /// and should show the "Open on Desktop for interactive preview" guidance on iOS 26.
    public var prefersDesktopInteractivePreview: Bool {
        switch self {
        case .html, .svg, .jsx, .tsx, .mermaid, .openArtifacts, .mcpApp,
             .pdf, .spreadsheet, .document, .presentation, .archive:
            return true
        case .markdown, .image, .code:
            return false
        }
    }
}

/// Wire-compatible metadata for SEP-1865 MCP App tool calls decoded alongside `HerdrTranscriptState`.
public struct McpAppToolMetadata: Codable, Sendable, Equatable {
    public var server: String
    public var tool: String
    public var resourceUri: String
    public var prefersBorder: Bool?

    public init(
        server: String,
        tool: String,
        resourceUri: String,
        prefersBorder: Bool? = nil
    ) {
        self.server = server
        self.tool = tool
        self.resourceUri = resourceUri
        self.prefersBorder = prefersBorder
    }
}

/// Native iOS 26 Artifact Card payload aligned with host `CanonicalDisplaySegment` (`artifact_card`).
/// Carries the canonical summary fields (`artifactId`, `kind`, `title`, `language`, `lineCount`, `byteLength`)
/// plus optional safe client-side inspection metadata (`source`, `referenceUrl`, `workspacePath`, MCP metadata).
public struct CanonicalArtifactCard: Codable, Sendable, Equatable, Identifiable {
    public var id: String { artifactId }

    public var artifactId: String
    public var kind: ArtifactCardKind
    public var title: String
    public var language: String
    public var lineCount: Int
    public var byteLength: Int

    public var source: String?
    public var referenceUrl: String?
    public var workspacePath: String?
    public var mcpServer: String?
    public var mcpTool: String?
    public var resourceUri: String?
    public var isStreaming: Bool

    public init(
        artifactId: String,
        kind: ArtifactCardKind,
        title: String,
        language: String,
        lineCount: Int,
        byteLength: Int,
        source: String? = nil,
        referenceUrl: String? = nil,
        workspacePath: String? = nil,
        mcpServer: String? = nil,
        mcpTool: String? = nil,
        resourceUri: String? = nil,
        isStreaming: Bool = false
    ) {
        self.artifactId = artifactId
        self.kind = kind
        self.title = title
        self.language = language
        self.lineCount = max(0, lineCount)
        self.byteLength = max(0, byteLength)
        self.source = source
        self.referenceUrl = referenceUrl
        self.workspacePath = workspacePath
        self.mcpServer = mcpServer
        self.mcpTool = mcpTool
        self.resourceUri = resourceUri
        self.isStreaming = isStreaming
    }

    /// Primary copyable text for one-tap card Copy actions.
    public var copyablePayload: String? {
        if let source, !source.isEmpty { return source }
        if let referenceUrl, !referenceUrl.isEmpty { return referenceUrl }
        if let workspacePath, !workspacePath.isEmpty { return workspacePath }
        if let resourceUri, !resourceUri.isEmpty { return resourceUri }
        return nil
    }

    /// Converts a host-projected `CanonicalDisplayArtifactCard` wire payload into a native `CanonicalArtifactCard`.
    public init(from wire: CanonicalDisplayArtifactCard) {
        let mappedKind = ArtifactCardKind(rawValue: wire.kind.rawValue) ?? .code
        self.init(
            artifactId: wire.artifactId,
            kind: mappedKind,
            title: wire.title,
            language: wire.language ?? wire.kind.rawValue,
            lineCount: wire.lineCount,
            byteLength: wire.byteLength,
            source: wire.inlineSource,
            referenceUrl: wire.url,
            workspacePath: wire.sourcePath,
            mcpServer: wire.mcpServer,
            mcpTool: wire.mcpTool,
            resourceUri: wire.resourceUri,
            isStreaming: wire.isStreaming ?? false
        )
    }
}

// MARK: - Inline Artifact & Oversized Code Fence Splitter

public enum ArtifactContentPart: Sendable, Equatable {
    case markdown(String)
    case artifactCard(CanonicalArtifactCard)
}

/// Splits Markdown text into safe prose/small-code chunks and native `CanonicalArtifactCard` entries.
///
/// Primary crash defense for iOS 26:
/// `Textual`'s `TextBuilder` concatenates syntax-highlighted runs linearly with `reduce(+)`,
/// creating an O(N)-deep `ConcatenatedTextStorage` chain that overflows iOS's 1 MB main-thread
/// stack on fenced `html`/`svg`/`jsx`/`tsx`/`mermaid` artifacts and large code blocks.
/// Extracting substantial artifacts and oversized code fences before `Textual` eliminates the
/// stack overflow completely while preserving Desktop-style Artifact Cards with 0 `WKWebView`.
public enum ArtifactContentSplitter {
    /// Safe upper bounds for inline syntax-highlighted code blocks rendered by `Textual`.
    /// Sized conservatively for real iPhone's 1 MB main-thread stack (~<= 350 Prism tokens).
    public static let safeInlineCodeMaxLines = 36
    public static let safeInlineCodeMaxBytes = 1_500
    public static let safeInlineCodeMaxLineChars = 280

    private static let rawDocumentMinLines = 12
    private static let rawDocumentMinBytes = 600

    private struct ActiveFence {
        let marker: Character
        let count: Int
        let language: String
        let openingLine: String
    }

    private struct LineSlice {
        let content: Substring
        let lineBreak: Substring
    }

    public static func split(
        _ text: String,
        baseId: String,
        isStreaming: Bool = false
    ) -> [ArtifactContentPart] {
        guard !text.isEmpty else { return [] }
        let hasFenceMarker = text.contains("```") || text.contains("~~~")
        let hasRawDocSignal = text.contains("<!") || text.contains("<html") || text.contains("<HTML") || text.contains("<svg") || text.contains("<SVG")
        guard hasFenceMarker || hasRawDocSignal else {
            return [.markdown(text)]
        }

        let lines = splitLinesPreservingEndings(text)
        var parts: [ArtifactContentPart] = []
        var markdownBuffer = ""
        var activeFence: ActiveFence? = nil
        var fenceBody = ""
        var artifactOrdinal = 0
        var extractedAny = false

        func flushMarkdown() {
            guard !markdownBuffer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                markdownBuffer = ""
                return
            }
            let rawPieces = extractRawUnfencedDocuments(
                markdownBuffer,
                baseId: baseId,
                isStreaming: isStreaming,
                artifactOrdinal: &artifactOrdinal,
                extractedAny: &extractedAny
            )
            parts.append(contentsOf: rawPieces)
            markdownBuffer = ""
        }

        func emitFence(fence: ActiveFence, body: String, isClosed: Bool) {
            let trimmedBody = trimTrailingSingleNewline(body)
            let stats = measureSource(trimmedBody)
            let artifactKind = inlineArtifactKind(for: fence.language)
            let exceedsSafeInline =
                stats.lineCount > safeInlineCodeMaxLines
                || stats.byteLength > safeInlineCodeMaxBytes
                || stats.maxLineChars > safeInlineCodeMaxLineChars

            let shouldExtractAsArtifact: Bool
            if let artifactKind {
                if isSubstantialInlineArtifact(kind: artifactKind, content: trimmedBody) || exceedsSafeInline {
                    shouldExtractAsArtifact = true
                } else if !isClosed && (stats.nonEmptyLines >= 3 || stats.byteLength >= 120) {
                    shouldExtractAsArtifact = true
                } else {
                    shouldExtractAsArtifact = false
                }
            } else {
                shouldExtractAsArtifact = exceedsSafeInline
            }

            if shouldExtractAsArtifact {
                flushMarkdown()
                let resolvedKind = artifactKind ?? .code
                let normalizedLang = normalizedDisplayLanguage(fence.language, fallbackKind: resolvedKind)
                let title = deriveInlineTitle(kind: resolvedKind, language: normalizedLang, content: trimmedBody)
                let card = CanonicalArtifactCard(
                    artifactId: "\(baseId):artifact:\(artifactOrdinal)",
                    kind: resolvedKind,
                    title: title,
                    language: normalizedLang,
                    lineCount: stats.lineCount,
                    byteLength: stats.byteLength,
                    source: trimmedBody,
                    isStreaming: !isClosed && isStreaming
                )
                artifactOrdinal += 1
                extractedAny = true
                parts.append(.artifactCard(card))
            } else {
                markdownBuffer.append(fence.openingLine)
                markdownBuffer.append(body)
                if isClosed {
                    markdownBuffer.append(String(repeating: fence.marker, count: fence.count))
                    markdownBuffer.append("\n")
                }
            }
        }

        for slice in lines {
            if let fence = activeFence {
                if isClosingFence(slice.content, marker: fence.marker, minCount: fence.count) {
                    emitFence(fence: fence, body: fenceBody, isClosed: true)
                    activeFence = nil
                    fenceBody = ""
                } else {
                    fenceBody.append(contentsOf: slice.content)
                    fenceBody.append(contentsOf: slice.lineBreak)
                }
                continue
            }

            if let opening = parseOpeningFence(slice.content, lineBreak: slice.lineBreak) {
                activeFence = opening
                fenceBody = ""
            } else {
                markdownBuffer.append(contentsOf: slice.content)
                markdownBuffer.append(contentsOf: slice.lineBreak)
            }
        }

        if let fence = activeFence {
            emitFence(fence: fence, body: fenceBody, isClosed: false)
        }
        flushMarkdown()

        if !extractedAny {
            return [.markdown(text)]
        }
        return parts
    }

    // MARK: - Raw Un-fenced HTML / SVG Document Detection

    private static func extractRawUnfencedDocuments(
        _ text: String,
        baseId: String,
        isStreaming: Bool,
        artifactOrdinal: inout Int,
        extractedAny: inout Bool
    ) -> [ArtifactContentPart] {
        let lowerQuick = text.lowercased()
        guard lowerQuick.contains("<!doctype html") || lowerQuick.contains("<html") || lowerQuick.contains("<svg") else {
            return [.markdown(text)]
        }

        let lines = splitLinesPreservingEndings(text)
        var parts: [ArtifactContentPart] = []
        var proseBuf = ""
        var activeFence: ActiveFence? = nil
        var i = 0

        func flushProse() {
            guard !proseBuf.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                proseBuf = ""
                return
            }
            parts.append(.markdown(proseBuf))
            proseBuf = ""
        }

        while i < lines.count {
            if let fence = activeFence {
                proseBuf.append(contentsOf: lines[i].content)
                proseBuf.append(contentsOf: lines[i].lineBreak)
                if isClosingFence(lines[i].content, marker: fence.marker, minCount: fence.count) {
                    activeFence = nil
                }
                i += 1
                continue
            }

            if let opening = parseOpeningFence(lines[i].content, lineBreak: lines[i].lineBreak) {
                activeFence = opening
                proseBuf.append(contentsOf: lines[i].content)
                proseBuf.append(contentsOf: lines[i].lineBreak)
                i += 1
                continue
            }

            let trimmed = lines[i].content.trimmingCharacters(in: .whitespaces).lowercased()
            let detectedKind: ArtifactCardKind?
            let closeTag: String
            if trimmed.hasPrefix("<!doctype html") || trimmed.hasPrefix("<html") {
                detectedKind = .html
                closeTag = "</html>"
            } else if trimmed.hasPrefix("<svg") {
                detectedKind = .svg
                closeTag = "</svg>"
            } else {
                detectedKind = nil
                closeTag = ""
            }

            if let kind = detectedKind {
                var docBuf = ""
                var j = i
                var foundClose = false
                while j < lines.count {
                    docBuf.append(contentsOf: lines[j].content)
                    docBuf.append(contentsOf: lines[j].lineBreak)
                    if lines[j].content.lowercased().contains(closeTag) {
                        foundClose = true
                        j += 1
                        break
                    }
                    j += 1
                }
                let trimmedDoc = trimTrailingSingleNewline(docBuf)
                let stats = measureSource(trimmedDoc)
                let isSubstantial =
                    foundClose
                    || stats.lineCount >= rawDocumentMinLines
                    || stats.byteLength >= rawDocumentMinBytes

                if isSubstantial && (stats.lineCount >= 4 || stats.byteLength >= 220) {
                    flushProse()
                    let lang = kind == .svg ? "svg" : "html"
                    let title = deriveInlineTitle(kind: kind, language: lang, content: trimmedDoc)
                    let card = CanonicalArtifactCard(
                        artifactId: "\(baseId):artifact:\(artifactOrdinal)",
                        kind: kind,
                        title: title,
                        language: lang,
                        lineCount: stats.lineCount,
                        byteLength: stats.byteLength,
                        source: trimmedDoc,
                        isStreaming: !foundClose && isStreaming
                    )
                    artifactOrdinal += 1
                    extractedAny = true
                    parts.append(.artifactCard(card))
                    i = j
                    continue
                }
            }

            proseBuf.append(contentsOf: lines[i].content)
            proseBuf.append(contentsOf: lines[i].lineBreak)
            i += 1
        }

        flushProse()
        return parts
    }

    // MARK: - Classification & Title Derivation (Matching Desktop `artifact-discovery.ts`)

    static func inlineArtifactKind(for rawLanguage: String) -> ArtifactCardKind? {
        switch rawLanguage.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "html", "htm": return .html
        case "svg": return .svg
        case "jsx": return .jsx
        case "tsx": return .tsx
        case "mermaid", "mmd": return .mermaid
        default: return nil
        }
    }

    static func isSubstantialInlineArtifact(kind: ArtifactCardKind, content: String) -> Bool {
        let trimmed = content.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }

        switch kind {
        case .mermaid:
            return trimmed.count >= 8

        case .svg:
            let lower = trimmed.lowercased()
            return lower.contains("<svg") && lower.contains("</svg>")

        case .html:
            let lower = trimmed.lowercased()
            if lower.contains("<!doctype html") || lower.contains("<html") {
                return true
            }
            let nonEmptyLines = trimmed.split(whereSeparator: \.isNewline).filter {
                !$0.trimmingCharacters(in: .whitespaces).isEmpty
            }.count
            let richTags = ["<body", "<main", "<section", "<article", "<style", "<script", "<canvas", "<svg", "<form", "<table", "<header", "<nav", "<dialog"]
            let hasRichTag = richTags.contains(where: { lower.contains($0) })
            let hasAnyTag = trimmed.range(of: #"<[a-zA-Z][a-zA-Z0-9-]*(?:\s|>)"#, options: .regularExpression) != nil
            return hasAnyTag && ((hasRichTag && nonEmptyLines >= 4) || nonEmptyLines >= 8 || trimmed.count >= 220)

        case .jsx, .tsx:
            let nonEmptyLines = trimmed.split(whereSeparator: \.isNewline).filter {
                !$0.trimmingCharacters(in: .whitespaces).isEmpty
            }.count
            let hasJsxTag = trimmed.range(of: #"<[A-Za-z][A-Za-z0-9.]*(?:\s|\/|>)"#, options: .regularExpression) != nil
            let hasComponentShape = trimmed.range(
                of: #"\b(?:export\s+default|function\s+[A-Z]|const\s+[A-Z][A-Za-z0-9]*\s*=|return\s*\()"#,
                options: .regularExpression
            ) != nil
            return hasJsxTag && hasComponentShape && (nonEmptyLines >= 8 || trimmed.count >= 220)

        default:
            return false
        }
    }

    static func deriveInlineTitle(kind: ArtifactCardKind, language: String, content: String) -> String {
        switch kind {
        case .html:
            if let title = firstCapture(in: content, pattern: #"<title[^>]*>([^<]{1,120})</title>"#, caseInsensitive: true) {
                return title
            }
            if let h1 = firstCapture(in: content, pattern: #"<h1[^>]*>([^<]{1,120})</h1>"#, caseInsensitive: true) {
                return h1
            }
            return "Interactive Preview"

        case .svg:
            if let title = firstCapture(in: content, pattern: #"<title[^>]*>([^<]{1,120})</title>"#, caseInsensitive: true) {
                return title
            }
            if let aria = firstCapture(in: content, pattern: #"\baria-label=["']([^"']{1,120})["']"#, caseInsensitive: true) {
                return aria
            }
            return "Vector Graphic"

        case .jsx, .tsx:
            let patterns = [
                #"export\s+default\s+function\s+([A-Z][A-Za-z0-9_]*)"#,
                #"function\s+([A-Z][A-Za-z0-9_]*)\s*\("#,
                #"const\s+([A-Z][A-Za-z0-9_]*)\s*(?::[^=]+)?=\s*(?:\(|async\s*\()"#,
            ]
            for pattern in patterns {
                if let name = firstCapture(in: content, pattern: pattern, caseInsensitive: false) {
                    return splitCamelTitle(name)
                }
            }
            return "Interactive Component"

        case .mermaid:
            if let title = firstCapture(in: content, pattern: #"(?im)^\s*%%\s*title\s*:\s*(.+)$"#, caseInsensitive: false) {
                return String(title.prefix(80))
            }
            if let title = firstCapture(in: content, pattern: #"(?im)^\s*title\s+(.+)$"#, caseInsensitive: false) {
                return String(title.prefix(80))
            }
            let first = content
                .components(separatedBy: .newlines)
                .map { $0.trimmingCharacters(in: .whitespaces) }
                .first { !$0.isEmpty && !$0.hasPrefix("%%") } ?? ""
            let lower = first.lowercased()
            if lower.hasPrefix("flowchart") || lower.hasPrefix("graph") { return "Flowchart" }
            if lower.hasPrefix("sequencediagram") { return "Sequence Diagram" }
            if lower.hasPrefix("classdiagram") { return "Class Diagram" }
            if lower.hasPrefix("statediagram") { return "State Diagram" }
            if lower.hasPrefix("erdiagram") { return "Entity Diagram" }
            if lower.hasPrefix("gantt") || lower.hasPrefix("timeline") { return "Timeline" }
            if lower.hasPrefix("architecture") { return "Architecture Diagram" }
            if lower.hasPrefix("pie") { return "Pie Chart" }
            if lower.hasPrefix("mindmap") { return "Mind Map" }
            if lower.hasPrefix("gitgraph") { return "Git Graph" }
            if lower.hasPrefix("xychart") { return "Chart" }
            return "Diagram"

        case .markdown:
            if let heading = firstCapture(in: content, pattern: #"(?m)^\s*#\s+(.+)$"#, caseInsensitive: false) {
                return String(heading.prefix(100))
            }
            return "Document"

        case .code:
            let upper = language.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
            return upper.isEmpty || upper == "TEXT" ? "Code Snippet" : "\(upper) Code"

        default:
            return "Artifact"
        }
    }

    static func splitCamelTitle(_ raw: String) -> String {
        var out = ""
        let chars = Array(raw)
        for i in 0..<chars.count {
            let ch = chars[i]
            if i > 0, ch.isUppercase, (chars[i - 1].isLowercase || chars[i - 1].isNumber) {
                out.append(" ")
            }
            if ch == "_" || ch == "-" {
                out.append(" ")
            } else {
                out.append(ch)
            }
        }
        return out.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    static func measureSource(_ source: String) -> (lineCount: Int, nonEmptyLines: Int, byteLength: Int, maxLineChars: Int) {
        let byteLength = source.utf8.count
        guard !source.isEmpty else { return (0, 0, 0, 0) }
        var lineCount = 0
        var nonEmptyLines = 0
        var maxLineChars = 0
        var currentLineChars = 0
        var currentLineHasNonWs = false

        for scalar in source.unicodeScalars {
            if scalar == "\n" {
                lineCount += 1
                if currentLineHasNonWs { nonEmptyLines += 1 }
                if currentLineChars > maxLineChars { maxLineChars = currentLineChars }
                currentLineChars = 0
                currentLineHasNonWs = false
            } else if scalar != "\r" {
                currentLineChars += 1
                if scalar != " " && scalar != "\t" {
                    currentLineHasNonWs = true
                }
            }
        }
        lineCount += 1
        if currentLineHasNonWs { nonEmptyLines += 1 }
        if currentLineChars > maxLineChars { maxLineChars = currentLineChars }
        return (lineCount, nonEmptyLines, byteLength, maxLineChars)
    }

    // MARK: - Low-Level Line & Fence Helpers

    private static func normalizedDisplayLanguage(_ raw: String, fallbackKind: ArtifactCardKind) -> String {
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !lower.isEmpty {
            if lower == "htm" { return "html" }
            if lower == "mmd" { return "mermaid" }
            return lower
        }
        switch fallbackKind {
        case .html: return "html"
        case .svg: return "svg"
        case .jsx: return "jsx"
        case .tsx: return "tsx"
        case .mermaid: return "mermaid"
        case .markdown: return "md"
        default: return "text"
        }
    }

    private static func firstCapture(in text: String, pattern: String, caseInsensitive: Bool) -> String? {
        // Bound scan window so gigantic files never spend time scanning megabytes for a header title.
        let prefixText = String(text.prefix(8_192))
        let options: NSRegularExpression.Options = caseInsensitive ? [.caseInsensitive] : []
        guard let regex = try? NSRegularExpression(pattern: pattern, options: options) else { return nil }
        let ns = prefixText as NSString
        guard let match = regex.firstMatch(in: prefixText, range: NSRange(location: 0, length: ns.length)),
            match.numberOfRanges >= 2,
            match.range(at: 1).location != NSNotFound
        else { return nil }
        let raw = ns.substring(with: match.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
        return raw.isEmpty ? nil : raw
    }

    private static func splitLinesPreservingEndings(_ text: String) -> [LineSlice] {
        var slices: [LineSlice] = []
        var lineStart = text.startIndex
        var idx = text.startIndex
        while idx < text.endIndex {
            let ch = text[idx]
            if ch == "\r\n" || ch == "\n" || ch == "\r" {
                let nextIdx = text.index(after: idx)
                slices.append(LineSlice(content: text[lineStart..<idx], lineBreak: text[idx..<nextIdx]))
                idx = nextIdx
                lineStart = idx
            } else {
                idx = text.index(after: idx)
            }
        }
        if lineStart < text.endIndex {
            slices.append(LineSlice(content: text[lineStart..<text.endIndex], lineBreak: text[text.endIndex..<text.endIndex]))
        }
        return slices
    }

    private static func parseOpeningFence(_ line: Substring, lineBreak: Substring) -> ActiveFence? {
        var idx = line.startIndex
        var leadingSpaces = 0
        while idx < line.endIndex, line[idx] == " " {
            leadingSpaces += 1
            if leadingSpaces > 3 { return nil }
            idx = line.index(after: idx)
        }
        guard idx < line.endIndex else { return nil }
        let marker = line[idx]
        guard marker == "`" || marker == "~" else { return nil }
        var count = 0
        while idx < line.endIndex, line[idx] == marker {
            count += 1
            idx = line.index(after: idx)
        }
        guard count >= 3 else { return nil }
        let info = line[idx...].trimmingCharacters(in: .whitespaces)
        if marker == "`", info.contains("`") { return nil }
        let firstToken = info.split(whereSeparator: \.isWhitespace).first.map(String.init)?.lowercased() ?? ""
        return ActiveFence(
            marker: marker,
            count: count,
            language: firstToken,
            openingLine: String(line) + String(lineBreak)
        )
    }

    private static func isClosingFence(_ line: Substring, marker: Character, minCount: Int) -> Bool {
        var idx = line.startIndex
        var leadingSpaces = 0
        while idx < line.endIndex, line[idx] == " " {
            leadingSpaces += 1
            if leadingSpaces > 3 { return false }
            idx = line.index(after: idx)
        }
        var count = 0
        while idx < line.endIndex, line[idx] == marker {
            count += 1
            idx = line.index(after: idx)
        }
        guard count >= minCount else { return false }
        while idx < line.endIndex {
            if line[idx] != " " && line[idx] != "\t" { return false }
            idx = line.index(after: idx)
        }
        return true
    }

    private static func trimTrailingSingleNewline(_ raw: String) -> String {
        if raw.hasSuffix("\r\n") || raw.hasSuffix("\n") || raw.hasSuffix("\r") {
            return String(raw.dropLast())
        }
        return raw
    }
}
