import Foundation

// MARK: - Defense-in-Depth Safe Markdown Chunker & Scheme Guard for `VelaMarkdownView` (`Textual`)

/// Prepared segment safe to render inside `VelaMarkdownView` without overflowing
/// iOS's 1 MB main-thread stack in `Textual`'s `TextBuilder` (`ConcatenatedTextStorage`).
public enum SafeMarkdownSegment: Sendable, Equatable {
    /// Safe bounded Markdown chunk suitable for `Textual.StructuredText`.
    case rich(String, enableMath: Bool)
    /// Safe plain-text fallback chunk for pathological high-run single blocks (e.g., thousands
    /// of inline code spans or unbroken minified dumps) rendered via flat SwiftUI `Text`.
    case plainText(String)
    /// Extracted inline Artifact or oversized code fence rendered as a native Artifact Card.
    case artifactCard(CanonicalArtifactCard)
}

public enum SafeMarkdownGuard {
    /// Maximum UTF-8 bytes per `StructuredText` chunk (sized so normal reports stay in 1 block
    /// while multi-kilobyte transcripts chunk cleanly before `TextBuilder` recursion grows deep).
    public static let maxRichChunkBytes = 3_200
    /// Maximum estimated inline `AttributedString` formatting runs per `StructuredText` chunk.
    /// Guarantees `TextBuilder`'s `reduce(+)` chain stays far below iOS's 1 MB stack limit.
    public static let maxEstimatedInlineRuns = 120
    /// Maximum UTF-16/characters per fallback plain `Text` chunk.
    public static let maxPlainTextChunkChars = 2_000
    /// Maximum characters rendered inline as plain `Text` fallback inside chat before
    /// offloading the oversized dense/unformatted payload into a compact native Artifact Card.
    /// Prevents multi-thousand-point eager `VStack` cells from overflowing `LazyVStack` scroll geometry.
    public static let maxInlinePlainTextChars = 1_600
    /// Maximum `$` markers allowed before disabling `.math` pattern expansion on a chunk.
    public static let maxMathDelimitersPerChunk = 24

    private static let allowedImageSchemes: Set<String> = ["http", "https"]

    /// Prepares arbitrary Markdown for safe native iOS 26 rendering:
    /// 1. Extracts substantial inline artifacts (`html`/`svg`/`jsx`/`tsx`/`mermaid`) and oversized
    ///    code blocks into `.artifactCard` so they never reach `Textual`'s Prism + `TextBuilder`.
    /// 2. Neutralizes unsafe non-HTTP(S) image schemes (`vela-artifact:`, `open-artifacts:`,
    ///    `file:`, `javascript:`, giant `data:`) into alt text while preserving `http:`/`https:`.
    /// 3. Bounds each `.rich` `StructuredText` chunk by byte size and estimated inline run count,
    ///    falling back to `.plainText` chunks for single pathological paragraphs.
    public static func prepare(_ raw: String, baseId: String = "md") -> [SafeMarkdownSegment] {
        guard !raw.isEmpty else { return [] }

        let artifactParts = ArtifactContentSplitter.split(raw, baseId: baseId, isStreaming: false)
        var out: [SafeMarkdownSegment] = []
        var textCardOrdinal = 0
        var inlinePlainCharsUsed = 0

        for part in artifactParts {
            switch part {
            case .artifactCard(let card):
                out.append(.artifactCard(card))
            case .markdown(let md):
                let sanitized = sanitizeUnsafeImageSchemes(md)
                appendSafeMarkdownChunks(
                    sanitized,
                    baseId: baseId,
                    textCardOrdinal: &textCardOrdinal,
                    inlinePlainCharsUsed: &inlinePlainCharsUsed,
                    into: &out
                )
            }
        }

        return out
    }

    /// Prepares a host-projected `.prose` segment for `VelaMarkdownView` without re-running
    /// client-side artifact/fence splitting (the host projector already extracted code/artifact/mdx
    /// segments), while keeping unsafe image-scheme sanitization and `Textual` stack-safety chunking.
    public static func prepareHostProse(
        _ markdown: String,
        hasMath: Bool? = nil,
        baseId: String = "prose"
    ) -> [SafeMarkdownSegment] {
        guard !markdown.isEmpty else { return [] }
        let sanitized = sanitizeUnsafeImageSchemes(markdown)
        var out: [SafeMarkdownSegment] = []
        var textCardOrdinal = 0
        var inlinePlainCharsUsed = 0
        appendSafeMarkdownChunks(
            sanitized,
            baseId: baseId,
            textCardOrdinal: &textCardOrdinal,
            inlinePlainCharsUsed: &inlinePlainCharsUsed,
            into: &out
        )
        guard let hasMath else { return out }
        return out.map { segment in
            switch segment {
            case .rich(let chunk, let detectedMath):
                return .rich(chunk, enableMath: hasMath && detectedMath)
            case .plainText, .artifactCard:
                return segment
            }
        }
    }

    /// Returns true when a URL scheme is safe to open externally from chat Markdown.
    public static func isAllowedExternalURL(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        return scheme == "http" || scheme == "https" || scheme == "mailto"
    }

    /// Neutralizes Markdown image syntax targeting unsupported or dangerous schemes
    /// (`vela-artifact:`, `open-artifacts:`, `file:`, `javascript:`, huge `data:`) so
    /// `Textual`'s `URLAttachmentLoader` never fetches them or decodes giant base64 blobs.
    /// Preserves `http:` / `https:` image URLs untouched.
    public static func sanitizeUnsafeImageSchemes(_ markdown: String) -> String {
        guard markdown.contains("![") else { return markdown }
        let lines = markdown.split(separator: "\n", omittingEmptySubsequences: false)
        var output: [String] = []
        var activeFence: (marker: Character, count: Int)? = nil

        for line in lines {
            if let fence = activeFence {
                output.append(String(line))
                if isClosingFenceLine(line, marker: fence.marker, minCount: fence.count) {
                    activeFence = nil
                }
            } else if let opened = openingFenceLine(line) {
                activeFence = opened
                output.append(String(line))
            } else if line.contains("![") {
                output.append(replaceUnsafeImages(in: String(line)))
            } else {
                output.append(String(line))
            }
        }
        return output.joined(separator: "\n")
    }

    /// Estimates the number of distinct `AttributedString` runs `Textual` / Foundation Markdown
    /// will emit for a prose block (counting inline code spans, emphasis markers, links, HTML
    /// angle tokens, and math delimiters).
    public static func estimateInlineRunCount(_ text: String) -> Int {
        var markers = 0
        var prev: UInt8 = 0
        for byte in text.utf8 {
            switch byte {
            case 0x60: // '`'
                if prev != 0x60 { markers += 1 }
            case 0x2A, 0x5F, 0x7E: // '*', '_', '~'
                if prev != byte { markers += 1 }
            case 0x5B, 0x24: // '[', '$'
                markers += 1
            default:
                break
            }
            prev = byte
        }
        // Each marker pair produces ~2 runs (formatted + plain separator).
        return max(1, markers + 1)
    }

    /// True when the chunk has balanced-looking `$` math delimiters outside code spans/fences
    /// and stays within a safe delimiter count.
    public static func shouldEnableMath(for chunk: String) -> Bool {
        guard chunk.contains("$") else { return false }
        let bytes = Array(chunk.utf8)
        let len = bytes.count
        var dollarCount = 0
        var i = 0
        var inInlineCode = false

        while i < len {
            let b = bytes[i]
            if b == 0x60 { // '`'
                inInlineCode.toggle()
                i += 1
                continue
            }
            if !inInlineCode {
                if b == 0x5C && i + 1 < len { // '\'
                    i += 2
                    continue
                }
                if b == 0x24 { // '$'
                    dollarCount += 1
                    if dollarCount > maxMathDelimitersPerChunk {
                        return false
                    }
                    if i + 1 < len && bytes[i + 1] == 0x24 {
                        i += 2
                        continue
                    }
                }
            }
            i += 1
        }
        return dollarCount >= 2
    }

    // MARK: - Chunking Helpers

    private static func appendSafeMarkdownChunks(
        _ markdown: String,
        baseId: String,
        textCardOrdinal: inout Int,
        inlinePlainCharsUsed: inout Int,
        into out: inout [SafeMarkdownSegment]
    ) {
        guard !markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }

        // Fast path: typical messages fit comfortably in a single StructuredText block.
        if markdown.utf8.count <= maxRichChunkBytes && estimateInlineRunCount(markdown) <= maxEstimatedInlineRuns {
            out.append(.rich(markdown, enableMath: shouldEnableMath(for: markdown)))
            return
        }

        // Collect Markdown reference-link definitions outside fences so splitting into
        // multiple `.rich` chunks never breaks `[label][ref]` / `[ref]` link resolution.
        let refDefinitions = extractReferenceLinkDefinitions(from: markdown)

        // Split by blank lines while keeping fenced code blocks intact.
        let blocks = splitTopLevelBlocks(markdown)
        var pendingRich = ""
        var pendingBytes = 0
        var pendingRuns = 0

        func flushPendingRich() {
            guard !pendingRich.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                pendingRich = ""
                pendingBytes = 0
                pendingRuns = 0
                return
            }
            if !refDefinitions.isEmpty && isOnlyReferenceDefinitionsBlock(pendingRich) {
                pendingRich = ""
                pendingBytes = 0
                pendingRuns = 0
                return
            }
            let enriched = attachReferencedDefinitions(to: pendingRich, definitions: refDefinitions)
            out.append(.rich(enriched, enableMath: shouldEnableMath(for: enriched)))
            pendingRich = ""
            pendingBytes = 0
            pendingRuns = 0
        }

        for block in blocks {
            if !refDefinitions.isEmpty && isOnlyReferenceDefinitionsBlock(block) {
                continue
            }

            let blockBytes = block.utf8.count
            let blockRuns = estimateInlineRunCount(block)

            if blockBytes > maxRichChunkBytes || blockRuns > maxEstimatedInlineRuns {
                flushPendingRich()
                // Try splitting on single lines if multi-line; offload any oversized dense/plain
                // fallback exceeding `maxInlinePlainTextChars` to a compact native Artifact Card.
                appendOversizedBlock(
                    block,
                    baseId: baseId,
                    refDefinitions: refDefinitions,
                    textCardOrdinal: &textCardOrdinal,
                    inlinePlainCharsUsed: &inlinePlainCharsUsed,
                    into: &out
                )
                continue
            }

            if !pendingRich.isEmpty
                && (pendingBytes + blockBytes + 2 > maxRichChunkBytes
                    || pendingRuns + blockRuns > maxEstimatedInlineRuns)
            {
                flushPendingRich()
            }

            if pendingRich.isEmpty {
                pendingRich = block
                pendingBytes = blockBytes
                pendingRuns = blockRuns
            } else {
                pendingRich += "\n\n" + block
                pendingBytes += blockBytes + 2
                pendingRuns += blockRuns
            }
        }
        flushPendingRich()
    }

    private static func appendOversizedBlock(
        _ block: String,
        baseId: String,
        refDefinitions: [ReferenceLinkDefinition],
        textCardOrdinal: inout Int,
        inlinePlainCharsUsed: inout Int,
        into out: inout [SafeMarkdownSegment]
    ) {
        let lines = block.components(separatedBy: "\n")
        if lines.count > 1 {
            var lineGroup = ""
            var groupBytes = 0
            var groupRuns = 0

            func flushGroup() {
                guard !lineGroup.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    lineGroup = ""
                    groupBytes = 0
                    groupRuns = 0
                    return
                }
                let enriched = attachReferencedDefinitions(to: lineGroup, definitions: refDefinitions)
                out.append(.rich(enriched, enableMath: shouldEnableMath(for: enriched)))
                lineGroup = ""
                groupBytes = 0
                groupRuns = 0
            }

            for line in lines {
                let lb = line.utf8.count
                let lr = estimateInlineRunCount(line)
                if lb > maxRichChunkBytes || lr > maxEstimatedInlineRuns {
                    flushGroup()
                    appendPlainTextOrCard(
                        line,
                        baseId: baseId,
                        textCardOrdinal: &textCardOrdinal,
                        inlinePlainCharsUsed: &inlinePlainCharsUsed,
                        into: &out
                    )
                    continue
                }
                if !lineGroup.isEmpty
                    && (groupBytes + lb + 1 > maxRichChunkBytes || groupRuns + lr > maxEstimatedInlineRuns)
                {
                    flushGroup()
                }
                if lineGroup.isEmpty {
                    lineGroup = line
                    groupBytes = lb
                    groupRuns = lr
                } else {
                    lineGroup += "\n" + line
                    groupBytes += lb + 1
                    groupRuns += lr
                }
            }
            flushGroup()
            return
        }

        appendPlainTextOrCard(
            block,
            baseId: baseId,
            textCardOrdinal: &textCardOrdinal,
            inlinePlainCharsUsed: &inlinePlainCharsUsed,
            into: &out
        )
    }

    // MARK: - Reference-Link Definition Preservation Across Rich Chunks

    private struct ReferenceLinkDefinition {
        let normalizedLabel: String
        let rawLine: String
    }

    private static let maxCollectedReferenceDefinitions = 128
    private static let maxReferenceDefinitionsTotalBytes = 8_192

    private static func normalizeReferenceLabel(_ raw: Substring) -> String {
        raw.split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
            .lowercased()
    }

    private static func parseReferenceDefinitionLine(_ line: Substring) -> ReferenceLinkDefinition? {
        var idx = line.startIndex
        var leadingSpaces = 0
        while idx < line.endIndex, line[idx] == " " {
            leadingSpaces += 1
            if leadingSpaces > 3 { return nil }
            idx = line.index(after: idx)
        }
        guard idx < line.endIndex, line[idx] == "[" else { return nil }
        let labelStart = line.index(after: idx)
        var cursor = labelStart
        while cursor < line.endIndex, line[cursor] != "]" {
            if line[cursor] == "\\" {
                cursor = line.index(after: cursor)
                if cursor < line.endIndex { cursor = line.index(after: cursor) }
                continue
            }
            if line[cursor] == "[" { return nil }
            cursor = line.index(after: cursor)
        }
        guard cursor < line.endIndex, line[cursor] == "]" else { return nil }
        let rawLabel = line[labelStart..<cursor]
        guard !rawLabel.isEmpty, rawLabel.count <= 200 else { return nil }

        let afterBracket = line.index(after: cursor)
        guard afterBracket < line.endIndex, line[afterBracket] == ":" else { return nil }
        var rest = line[line.index(after: afterBracket)...].drop { $0 == " " || $0 == "\t" }
        guard !rest.isEmpty else { return nil }
        // Must have a non-empty destination token (either `<...>` or non-whitespace URL/path).
        if rest.first == "<" {
            guard rest.dropFirst().contains(">") else { return nil }
        } else {
            let destToken = rest.prefix { $0 != " " && $0 != "\t" && $0 != "\r" }
            guard !destToken.isEmpty else { return nil }
            rest = rest.dropFirst(destToken.count)
            _ = rest
        }

        let normalized = normalizeReferenceLabel(rawLabel)
        guard !normalized.isEmpty else { return nil }
        return ReferenceLinkDefinition(normalizedLabel: normalized, rawLine: String(line))
    }

    private static func extractReferenceLinkDefinitions(from markdown: String) -> [ReferenceLinkDefinition] {
        guard markdown.contains("]:") else { return [] }
        let lines = markdown.split(separator: "\n", omittingEmptySubsequences: false)
        var activeFence: (marker: Character, count: Int)? = nil
        var defs: [ReferenceLinkDefinition] = []
        var seen = Set<String>()
        var totalBytes = 0

        for line in lines {
            if let fence = activeFence {
                if isClosingFenceLine(line, marker: fence.marker, minCount: fence.count) {
                    activeFence = nil
                }
                continue
            }
            if let opened = openingFenceLine(line) {
                activeFence = opened
                continue
            }
            if let def = parseReferenceDefinitionLine(line),
                seen.insert(def.normalizedLabel).inserted
            {
                let lineBytes = def.rawLine.utf8.count + 1
                if defs.count >= maxCollectedReferenceDefinitions
                    || totalBytes + lineBytes > maxReferenceDefinitionsTotalBytes
                {
                    break
                }
                defs.append(def)
                totalBytes += lineBytes
            }
        }
        return defs
    }

    private static func isOnlyReferenceDefinitionsBlock(_ block: String) -> Bool {
        let lines = block.split(separator: "\n", omittingEmptySubsequences: false)
        var sawDefinition = false
        for line in lines {
            if line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
            guard parseReferenceDefinitionLine(line) != nil else { return false }
            sawDefinition = true
        }
        return sawDefinition
    }

    private static func attachReferencedDefinitions(
        to chunk: String,
        definitions: [ReferenceLinkDefinition]
    ) -> String {
        guard !definitions.isEmpty, chunk.contains("[") else { return chunk }

        var localDefined = Set<String>()
        if chunk.contains("]:") {
            for def in extractReferenceLinkDefinitions(from: chunk) {
                localDefined.insert(def.normalizedLabel)
            }
        }

        // Collect all bracketed `[...]` spans in the chunk (O(N) linear scan outside fences).
        var referencedLabels = Set<String>()
        let lines = chunk.split(separator: "\n", omittingEmptySubsequences: false)
        var activeFence: (marker: Character, count: Int)? = nil

        for line in lines {
            if let fence = activeFence {
                if isClosingFenceLine(line, marker: fence.marker, minCount: fence.count) {
                    activeFence = nil
                }
                continue
            }
            if let opened = openingFenceLine(line) {
                activeFence = opened
                continue
            }
            if parseReferenceDefinitionLine(line) != nil { continue }

            var idx = line.startIndex
            while idx < line.endIndex {
                if line[idx] == "\\" {
                    idx = line.index(after: idx)
                    if idx < line.endIndex { idx = line.index(after: idx) }
                    continue
                }
                if line[idx] == "[" {
                    let start = line.index(after: idx)
                    var end = start
                    var closed = false
                    while end < line.endIndex {
                        let ch = line[end]
                        if ch == "\\" {
                            end = line.index(after: end)
                            if end < line.endIndex { end = line.index(after: end) }
                            continue
                        }
                        if ch == "[" { break }
                        if ch == "]" {
                            closed = true
                            break
                        }
                        end = line.index(after: end)
                    }
                    if closed {
                        let rawLabel = line[start..<end]
                        if !rawLabel.isEmpty && rawLabel.count <= 200 {
                            let normalized = normalizeReferenceLabel(rawLabel)
                            if !normalized.isEmpty {
                                referencedLabels.insert(normalized)
                            }
                        }
                        idx = line.index(after: end)
                        continue
                    }
                }
                idx = line.index(after: idx)
            }
        }

        guard !referencedLabels.isEmpty else { return chunk }
        let needed = definitions.filter { def in
            referencedLabels.contains(def.normalizedLabel) && !localDefined.contains(def.normalizedLabel)
        }
        guard !needed.isEmpty else { return chunk }
        return chunk + "\n\n" + needed.map(\.rawLine).joined(separator: "\n")
    }

    private static func appendPlainTextOrCard(
        _ text: String,
        baseId: String,
        textCardOrdinal: inout Int,
        inlinePlainCharsUsed: inout Int,
        into out: inout [SafeMarkdownSegment]
    ) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        if inlinePlainCharsUsed + trimmed.count <= maxInlinePlainTextChars {
            inlinePlainCharsUsed += trimmed.count
            out.append(.plainText(text))
            return
        }

        let stats = ArtifactContentSplitter.measureSource(trimmed)
        let card = CanonicalArtifactCard(
            artifactId: "\(baseId):text:\(textCardOrdinal)",
            kind: .code,
            title: "Large Text Output",
            language: "text",
            lineCount: stats.lineCount,
            byteLength: stats.byteLength,
            source: trimmed
        )
        textCardOrdinal += 1
        out.append(.artifactCard(card))
    }

    private static func splitTopLevelBlocks(_ markdown: String) -> [String] {
        let lines = markdown.split(separator: "\n", omittingEmptySubsequences: false)
        var blocks: [String] = []
        var current: [Substring] = []
        var activeFence: (marker: Character, count: Int)? = nil

        func flush() {
            guard !current.isEmpty else { return }
            let joined = current.joined(separator: "\n")
            if !joined.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                blocks.append(joined)
            }
            current.removeAll(keepingCapacity: true)
        }

        for line in lines {
            if let fence = activeFence {
                current.append(line)
                if isClosingFenceLine(line, marker: fence.marker, minCount: fence.count) {
                    activeFence = nil
                }
                continue
            }
            if let opened = openingFenceLine(line) {
                activeFence = opened
                current.append(line)
                continue
            }
            if line.trimmingCharacters(in: .whitespaces).isEmpty {
                flush()
            } else {
                current.append(line)
            }
        }
        flush()
        return blocks
    }

    /// Strictly O(N) linear-time scanner neutralizing unsafe `![alt](dest)` schemes.
    /// Precomputes matching `[...]` and `(...)` indices in one forward pass so repeated
    /// malformed/unclosed `![` or `![alt](` markers never degrade into O(N^2) suffix rescans.
    private static func replaceUnsafeImages(in line: String) -> String {
        let bytes = Array(line.utf8)
        let n = bytes.count
        guard n >= 4 else { return line }

        // Pass 1 (O(N)): match balanced unescaped `[` -> `]` and `(` -> `)`, plus track rightmost `)`.
        var matchingBracket = [Int: Int]()
        var matchingParen = [Int: Int]()
        var bracketStack: [Int] = []
        var parenStack: [Int] = []
        var lastCloseParen = -1

        var scan = 0
        while scan < n {
            let b = bytes[scan]
            if b == 0x5C { // '\'
                scan += 2
                continue
            }
            if b == 0x5B { // '['
                bracketStack.append(scan)
            } else if b == 0x5D { // ']'
                if let open = bracketStack.popLast() {
                    matchingBracket[open] = scan
                }
            } else if b == 0x28 { // '('
                parenStack.append(scan)
            } else if b == 0x29 { // ')'
                lastCloseParen = scan
                if let open = parenStack.popLast() {
                    matchingParen[open] = scan
                }
            }
            scan += 1
        }

        // Fast exit: if there is no `]` and no `(` anywhere on the line, no image syntax can exist.
        guard !matchingBracket.isEmpty else { return line }

        // Pass 2 (O(N)): walk forward, resolving every `![` via O(1) matching-index lookups.
        var outBytes: [UInt8] = []
        outBytes.reserveCapacity(n)
        var i = 0
        var noAngleCloseFrom = n

        while i < n {
            guard bytes[i] == 0x21, // '!'
                i + 1 < n,
                bytes[i + 1] == 0x5B, // '['
                let altEnd = matchingBracket[i + 1],
                altEnd + 1 < n,
                bytes[altEnd + 1] == 0x28 // '('
            else {
                outBytes.append(bytes[i])
                i += 1
                continue
            }

            let altStart = i + 2
            let openParen = altEnd + 1
            var k = openParen + 1
            while k < n && (bytes[k] == 0x20 || bytes[k] == 0x09) {
                k += 1
            }

            if k < n && bytes[k] == 0x3C { // '<'
                // Angle-bracketed destination `<...>` up to `>` then `)`.
                if k < noAngleCloseFrom && k <= lastCloseParen {
                    let innerStart = k + 1
                    var gt = innerStart
                    while gt < n && bytes[gt] != 0x3E && bytes[gt] != 0x0A { // '>' / '\n'
                        gt += 1
                    }
                    if gt < n && bytes[gt] == 0x3E {
                        var cp = gt + 1
                        while cp < n && bytes[cp] != 0x29 { // ')'
                            cp += 1
                        }
                        if cp < n {
                            let dest = utf8Slice(bytes, innerStart..<gt).trimmingCharacters(in: .whitespacesAndNewlines)
                            if isSafeImageDestination(dest) {
                                outBytes.append(contentsOf: bytes[i...cp])
                            } else {
                                appendAltFallback(bytes: bytes, altStart: altStart, altEnd: altEnd, into: &outBytes)
                            }
                            i = cp + 1
                            continue
                        }
                    } else {
                        noAngleCloseFrom = min(noAngleCloseFrom, k)
                    }
                }
                outBytes.append(bytes[i])
                i += 1
                continue
            }

            if let closeParen = matchingParen[openParen] {
                var destEnd = k
                var parenDepth = 0
                while destEnd < closeParen {
                    let b = bytes[destEnd]
                    if b == 0x5C {
                        destEnd = min(destEnd + 2, closeParen)
                        continue
                    }
                    if b == 0x28 { parenDepth += 1 }
                    else if b == 0x29 && parenDepth > 0 { parenDepth -= 1 }
                    else if (b == 0x20 || b == 0x09) && parenDepth == 0 { break }
                    destEnd += 1
                }
                let dest = utf8Slice(bytes, k..<destEnd).trimmingCharacters(in: .whitespacesAndNewlines)
                if isSafeImageDestination(dest) {
                    outBytes.append(contentsOf: bytes[i...closeParen])
                } else {
                    appendAltFallback(bytes: bytes, altStart: altStart, altEnd: altEnd, into: &outBytes)
                }
                i = closeParen + 1
                continue
            }

            // Unclosed `![alt](dest...` — inspect only the bounded scheme prefix (O(1)).
            let probeEnd = min(k + 32, n)
            var destPrefixEnd = k
            while destPrefixEnd < probeEnd && bytes[destPrefixEnd] != 0x20 && bytes[destPrefixEnd] != 0x09 {
                destPrefixEnd += 1
            }
            let destPrefix = utf8Slice(bytes, k..<destPrefixEnd).trimmingCharacters(in: .whitespacesAndNewlines)
            if !destPrefix.isEmpty && !isSafeImageDestination(destPrefix) && destPrefix.contains(":") {
                // Truncated/unclosed unsafe scheme (e.g. streaming base64 `data:` URI): neutralize to alt.
                appendAltFallback(bytes: bytes, altStart: altStart, altEnd: altEnd, into: &outBytes)
                break
            }

            outBytes.append(bytes[i])
            i += 1
        }

        return String(decoding: outBytes, as: UTF8.self)
    }

    private static func utf8Slice(_ bytes: [UInt8], _ range: Range<Int>) -> String {
        guard range.lowerBound < range.upperBound else { return "" }
        return String(decoding: bytes[range], as: UTF8.self)
    }

    private static func appendAltFallback(
        bytes: [UInt8],
        altStart: Int,
        altEnd: Int,
        into outBytes: inout [UInt8]
    ) {
        if altStart < altEnd {
            outBytes.append(contentsOf: bytes[altStart..<altEnd])
        } else {
            outBytes.append(contentsOf: "[image]".utf8)
        }
    }

    private static func isSafeImageDestination(_ dest: String) -> Bool {
        guard let colon = dest.firstIndex(of: ":") else { return false }
        let scheme = String(dest[..<colon]).lowercased()
        return allowedImageSchemes.contains(scheme)
    }

    private static func openingFenceLine(_ line: Substring) -> (marker: Character, count: Int)? {
        let trimmed = line.drop { $0 == " " }
        guard line.count - trimmed.count <= 3,
            let marker = trimmed.first,
            marker == "`" || marker == "~"
        else { return nil }
        let count = trimmed.prefix { $0 == marker }.count
        guard count >= 3 else { return nil }
        if marker == "`", trimmed.dropFirst(count).contains("`") { return nil }
        return (marker, count)
    }

    private static func isClosingFenceLine(_ line: Substring, marker: Character, minCount: Int) -> Bool {
        let trimmed = line.drop { $0 == " " }
        guard line.count - trimmed.count <= 3 else { return false }
        let count = trimmed.prefix { $0 == marker }.count
        guard count >= minCount else { return false }
        return trimmed.dropFirst(count).allSatisfy { $0 == " " || $0 == "\t" || $0 == "\r" }
    }
}
