import Foundation

// MARK: - Strictly O(N) Unsafe Markdown Image Sanitizer & Container-Aware Fence Tracker

/// Neutralizes Markdown image syntax targeting unsupported or dangerous schemes
/// (`vela-artifact:`, `open-artifacts:`, `file:`, `javascript:`, huge `data:`) in
/// strictly O(N) time while preserving inline backtick code spans, escaped markers,
/// top-level code fences, and container-nested (`>` blockquote / list) code fences.
enum SafeMarkdownImageSanitizer {
    private static let allowedImageSchemes: Set<String> = ["http", "https"]

    private struct ActiveFence {
        let marker: Character
        let count: Int
        let blockquoteDepth: Int
        let containerIndent: Int
    }

    static func sanitizeUnsafeImageSchemes(_ markdown: String) -> String {
        guard markdown.contains("![") else { return markdown }
        let lines = markdown.split(separator: "\n", omittingEmptySubsequences: false)
        var output: [String] = []
        output.reserveCapacity(lines.count)
        var activeFence: ActiveFence? = nil

        for line in lines {
            if let fence = activeFence {
                let stripped = stripContainerPrefixes(line, maxIndentForClose: fence.containerIndent + 3)
                if stripped.blockquoteDepth < fence.blockquoteDepth {
                    // Exited the enclosing blockquote: close the fence and process this line normally.
                    activeFence = nil
                } else {
                    output.append(String(line))
                    if isClosingFenceLine(stripped.content, marker: fence.marker, minCount: fence.count, maxLeadingSpaces: 0) {
                        activeFence = nil
                    }
                    continue
                }
            }

            let stripped = stripContainerPrefixes(line, maxIndentForClose: nil)
            if let opened = openingFenceLine(stripped.content) {
                activeFence = ActiveFence(
                    marker: opened.marker,
                    count: opened.count,
                    blockquoteDepth: stripped.blockquoteDepth,
                    containerIndent: stripped.containerIndent
                )
                output.append(String(line))
            } else if line.contains("![") {
                output.append(replaceUnsafeImages(in: String(line)))
            } else {
                output.append(String(line))
            }
        }
        return output.joined(separator: "\n")
    }

    static func openingFenceLine(_ line: Substring) -> (marker: Character, count: Int)? {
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

    static func isClosingFenceLine(
        _ line: Substring,
        marker: Character,
        minCount: Int,
        maxLeadingSpaces: Int = 3
    ) -> Bool {
        let trimmed = line.drop { $0 == " " }
        guard line.count - trimmed.count <= maxLeadingSpaces else { return false }
        let count = trimmed.prefix { $0 == marker }.count
        guard count >= minCount else { return false }
        return trimmed.dropFirst(count).allSatisfy { $0 == " " || $0 == "\t" || $0 == "\r" }
    }

    // MARK: - Container Prefix Stripping (Blockquotes & List Items)

    private struct StrippedContainerLine {
        let content: Substring
        let blockquoteDepth: Int
        let containerIndent: Int
    }

    /// Strips CommonMark blockquote (`>`) and list-item (`- `, `* `, `+ `, `1. `, `1) `)
    /// container prefixes so fences nested inside blockquotes or list items are tracked identically
    /// to host display projection (`apps/desktop/src/shared/display-projection/fence-scanner.ts`).
    private static func stripContainerPrefixes(
        _ line: Substring,
        maxIndentForClose: Int?
    ) -> StrippedContainerLine {
        var rest = line
        var blockquoteDepth = 0
        var containerIndent = 0

        while true {
            // Up to 3 leading spaces before a blockquote marker `>`.
            var probe = rest
            var spaces = 0
            while spaces < 3, let first = probe.first, first == " " {
                probe = probe.dropFirst()
                spaces += 1
            }
            if probe.first == ">" {
                probe = probe.dropFirst()
                blockquoteDepth += 1
                containerIndent += spaces + 1
                if let after = probe.first, after == " " || after == "\t" {
                    probe = probe.dropFirst()
                    containerIndent += 1
                }
                rest = probe
                continue
            }

            // Optional list marker (`- `, `* `, `+ `, or `1. ` / `1) `) when opening a fence.
            if maxIndentForClose == nil, let listRest = stripListMarker(from: probe) {
                containerIndent += spaces + listRest.consumed
                rest = listRest.remainder
                continue
            }

            break
        }

        // When checking for a closing fence inside a list item, strip up to `maxIndentForClose` spaces.
        if let maxIndentForClose {
            var stripped = 0
            while stripped < maxIndentForClose, let first = rest.first, first == " " {
                rest = rest.dropFirst()
                stripped += 1
            }
        }

        return StrippedContainerLine(
            content: rest,
            blockquoteDepth: blockquoteDepth,
            containerIndent: containerIndent
        )
    }

    private static func stripListMarker(from sub: Substring) -> (remainder: Substring, consumed: Int)? {
        guard let first = sub.first else { return nil }
        if first == "-" || first == "*" || first == "+" {
            let afterMarker = sub.dropFirst()
            guard let next = afterMarker.first, next == " " || next == "\t" else { return nil }
            let afterSpace = afterMarker.dropFirst()
            return (afterSpace, 2)
        }
        if first.isASCII && first.isNumber {
            var idx = sub.startIndex
            var digits = 0
            while idx < sub.endIndex && digits < 9 && sub[idx].isASCII && sub[idx].isNumber {
                idx = sub.index(after: idx)
                digits += 1
            }
            guard digits > 0, idx < sub.endIndex else { return nil }
            let punct = sub[idx]
            guard punct == "." || punct == ")" else { return nil }
            let afterPunct = sub.index(after: idx)
            guard afterPunct < sub.endIndex else { return nil }
            let space = sub[afterPunct]
            guard space == " " || space == "\t" else { return nil }
            let remainder = sub[sub.index(after: afterPunct)...]
            return (remainder, digits + 2)
        }
        return nil
    }

    // MARK: - Strictly O(N) Single-Line Image Sanitizer

    /// Finds the byte index right after a matching inline backtick code span starting at `start`,
    /// or `-1` if unclosed on this line.
    private static func findCodeSpanEnd(bytes: [UInt8], start: Int) -> Int {
        let n = bytes.count
        var ticks = 0
        while start + ticks < n && bytes[start + ticks] == 0x60 {
            ticks += 1
        }
        var j = start + ticks
        while j < n {
            if bytes[j] == 0x60 {
                var run = 0
                while j + run < n && bytes[j + run] == 0x60 {
                    run += 1
                }
                if run == ticks {
                    return j + run
                }
                j += run
                continue
            }
            j += 1
        }
        return -1
    }

    /// Strictly O(N) linear-time scanner neutralizing unsafe `![alt](dest)` schemes outside inline
    /// backtick code spans and escapes. Precomputes inline code spans and matching `[...]` / `(...)`
    /// indices in Pass 1 and guarantees monotonic O(N) progress on angle-bracketed destinations.
    private static func replaceUnsafeImages(in line: String) -> String {
        let bytes = Array(line.utf8)
        let n = bytes.count
        guard n >= 4 else { return line }

        // Pass 1 (O(N)): match inline code spans, balanced unescaped `[` -> `]` and `(` -> `)`,
        // and track rightmost `)` outside code spans.
        var codeSpanEnd = [Int: Int]()
        var unclosedTickLens = Set<Int>()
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
            if b == 0x60 { // '`'
                var ticks = 0
                while scan + ticks < n && bytes[scan + ticks] == 0x60 {
                    ticks += 1
                }
                if !unclosedTickLens.contains(ticks) {
                    let end = findCodeSpanEnd(bytes: bytes, start: scan)
                    if end > 0 {
                        codeSpanEnd[scan] = end
                        scan = end
                        continue
                    }
                    unclosedTickLens.insert(ticks)
                }
                scan += ticks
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

        // Fast exit: if there is no matched `[...]` outside code spans, no image syntax exists.
        guard !matchingBracket.isEmpty else { return line }

        // Pass 2 (O(N)): walk forward, copying escaped chars & inline code spans verbatim and
        // resolving every `![alt](dest)` in amortized O(1).
        var outBytes: [UInt8] = []
        outBytes.reserveCapacity(n)
        var i = 0
        var noAngleCloseFrom = n

        while i < n {
            if bytes[i] == 0x5C && i + 1 < n {
                outBytes.append(bytes[i])
                outBytes.append(bytes[i + 1])
                i += 2
                continue
            }
            if let spanEnd = codeSpanEnd[i] {
                outBytes.append(contentsOf: bytes[i..<spanEnd])
                i = spanEnd
                continue
            }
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
                // Angle-bracketed destination `<...>` requires `>` strictly before `lastCloseParen`.
                if k < noAngleCloseFrom && k < lastCloseParen {
                    let innerStart = k + 1
                    var gt = innerStart
                    while gt < lastCloseParen && bytes[gt] != 0x3E && bytes[gt] != 0x0A { // '>' / '\n'
                        gt += 1
                    }
                    if gt < lastCloseParen && bytes[gt] == 0x3E {
                        var cp = gt + 1
                        while cp <= lastCloseParen && bytes[cp] != 0x29 { // ')'
                            cp += 1
                        }
                        if cp <= lastCloseParen && bytes[cp] == 0x29 {
                            let dest = utf8Slice(bytes, innerStart..<gt).trimmingCharacters(in: .whitespacesAndNewlines)
                            if isSafeImageDestination(dest) {
                                outBytes.append(contentsOf: bytes[i...cp])
                            } else {
                                appendAltFallback(bytes: bytes, altStart: altStart, altEnd: altEnd, into: &outBytes)
                            }
                            i = cp + 1
                            continue
                        }
                    }
                    // No valid `>` before `lastCloseParen`: memoize so later `![a](<` skip in O(1).
                    noAngleCloseFrom = min(noAngleCloseFrom, k)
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
}
