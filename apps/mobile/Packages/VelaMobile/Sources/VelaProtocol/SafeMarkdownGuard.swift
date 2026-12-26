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
            out.append(.rich(pendingRich, enableMath: shouldEnableMath(for: pendingRich)))
            pendingRich = ""
            pendingBytes = 0
            pendingRuns = 0
        }

        for block in blocks {
            let blockBytes = block.utf8.count
            let blockRuns = estimateInlineRunCount(block)

            if blockBytes > maxRichChunkBytes || blockRuns > maxEstimatedInlineRuns {
                flushPendingRich()
                // Try splitting on single lines if multi-line; offload any oversized dense/plain
                // fallback exceeding `maxInlinePlainTextChars` to a compact native Artifact Card.
                appendOversizedBlock(
                    block,
                    baseId: baseId,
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
                out.append(.rich(lineGroup, enableMath: shouldEnableMath(for: lineGroup)))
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

    /// Linear O(N), zero-backtracking scanner neutralizing unsafe `![alt](dest)` schemes.
    /// Avoids regex catastrophic backtracking on huge or unclosed `data:` base64 payloads.
    private static func replaceUnsafeImages(in line: String) -> String {
        var out = ""
        out.reserveCapacity(line.count)
        var i = line.startIndex

        while i < line.endIndex {
            let next = line.index(after: i)
            guard line[i] == "!", next < line.endIndex, line[next] == "[" else {
                out.append(line[i])
                i = next
                continue
            }

            // Scan `[alt]` allowing balanced inner `[...]`.
            let altStart = line.index(after: next)
            var j = altStart
            var bracketDepth = 1
            while j < line.endIndex, bracketDepth > 0 {
                let ch = line[j]
                if ch == "\\" {
                    j = line.index(after: j)
                    if j < line.endIndex { j = line.index(after: j) }
                    continue
                }
                if ch == "[" { bracketDepth += 1 }
                else if ch == "]" { bracketDepth -= 1 }
                if bracketDepth > 0 { j = line.index(after: j) }
            }

            guard bracketDepth == 0, j < line.endIndex else {
                out.append(line[i])
                i = next
                continue
            }
            let altEnd = j
            let afterBracket = line.index(after: altEnd)
            guard afterBracket < line.endIndex, line[afterBracket] == "(" else {
                out.append(line[i])
                i = next
                continue
            }

            // Scan `(dest ...)` with balanced parens and optional `<...>` destination.
            var k = line.index(after: afterBracket)
            while k < line.endIndex, line[k] == " " || line[k] == "\t" {
                k = line.index(after: k)
            }
            let destStart = k
            var destEnd = destStart
            var closeParen: String.Index?

            if k < line.endIndex, line[k] == "<" {
                k = line.index(after: k)
                let innerStart = k
                while k < line.endIndex, line[k] != ">", line[k] != "\n" {
                    k = line.index(after: k)
                }
                destEnd = k
                if k < line.endIndex, line[k] == ">" {
                    k = line.index(after: k)
                }
                while k < line.endIndex, line[k] != ")" {
                    k = line.index(after: k)
                }
                if k < line.endIndex { closeParen = k }
                let dest = String(line[innerStart..<destEnd]).trimmingCharacters(in: .whitespacesAndNewlines)
                let alt = String(line[altStart..<altEnd])
                if let cp = closeParen {
                    let afterClose = line.index(after: cp)
                    if isSafeImageDestination(dest) {
                        out.append(contentsOf: line[i..<afterClose])
                    } else {
                        out.append(alt.isEmpty ? "[image]" : alt)
                    }
                    i = afterClose
                    continue
                }
            } else {
                var parenDepth = 1
                var sawWhitespaceAfterDest = false
                while k < line.endIndex, parenDepth > 0 {
                    let ch = line[k]
                    if ch == "\\" {
                        k = line.index(after: k)
                        if k < line.endIndex { k = line.index(after: k) }
                        if !sawWhitespaceAfterDest { destEnd = k }
                        continue
                    }
                    if ch == "(" {
                        parenDepth += 1
                    } else if ch == ")" {
                        parenDepth -= 1
                        if parenDepth == 0 {
                            if !sawWhitespaceAfterDest { destEnd = k }
                            closeParen = k
                            break
                        }
                    } else if (ch == " " || ch == "\t") && parenDepth == 1 && !sawWhitespaceAfterDest {
                        destEnd = k
                        sawWhitespaceAfterDest = true
                    }
                    k = line.index(after: k)
                    if !sawWhitespaceAfterDest { destEnd = k }
                }

                let dest = String(line[destStart..<destEnd]).trimmingCharacters(in: .whitespacesAndNewlines)
                let alt = String(line[altStart..<altEnd])
                if let cp = closeParen {
                    let afterClose = line.index(after: cp)
                    if isSafeImageDestination(dest) {
                        out.append(contentsOf: line[i..<afterClose])
                    } else {
                        out.append(alt.isEmpty ? "[image]" : alt)
                    }
                    i = afterClose
                    continue
                } else if !dest.isEmpty && !isSafeImageDestination(dest) {
                    // Truncated/unclosed unsafe scheme (e.g. streaming base64 `data:` URI): neutralize to alt.
                    out.append(alt.isEmpty ? "[image]" : alt)
                    return out
                }
            }

            out.append(line[i])
            i = next
        }
        return out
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
