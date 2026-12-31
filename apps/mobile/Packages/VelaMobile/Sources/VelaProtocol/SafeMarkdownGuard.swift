import Foundation

// MARK: - Minimal Defense-in-Depth Textual Crash Guard & URL Allowlist
// Desktop Host (`apps/desktop/src/shared/display-projection/`) owns full Markdown/artifact
// classification, reference-link splitting, math/currency protection, and image sanitization.
// iOS keeps only a compact O(N) stack-safety slicer + URL allowlist for unprojected/offline text.

public enum SafeMarkdownSegment: Sendable, Equatable {
    case rich(String, enableMath: Bool)
    case plainText(String)
    case artifactCard(CanonicalArtifactCard)
}

public enum SafeMarkdownGuard {
    public static let maxRichChunkBytes = 3_200
    public static let maxEstimatedInlineRuns = 120
    public static let maxInlinePlainTextChars = 1_600
    public static let maxMathDelimitersPerChunk = 24
    private static let safeInlineCodeMaxLines = 36
    private static let safeInlineCodeMaxBytes = 1_500
    private static let safeInlineCodeMaxLineChars = 280

    /// URL scheme allowlist for opening links externally from chat Markdown.
    public static func isAllowedExternalURL(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        return scheme == "http" || scheme == "https" || scheme == "mailto"
    }

    /// Fast path for host-projected `.prose` segments: Host already split artifacts, chunks,
    /// reference links, math, and unsafe image schemes. Avoids re-scanning on every SwiftUI pass.
    public static func prepareHostProse(
        _ markdown: String,
        hasMath: Bool? = nil,
        baseId: String = "prose"
    ) -> [SafeMarkdownSegment] {
        guard !markdown.isEmpty else { return [] }
        let safeMd = hasPotentialUnsafeImage(markdown) ? sanitizeUnsafeImageSchemes(markdown) : markdown
        if safeMd.utf8.count <= maxRichChunkBytes && estimateInlineRunCount(safeMd) <= maxEstimatedInlineRuns {
            guard !isBlank(safeMd) else { return [] }
            let enableMath = hasMath.map { $0 && shouldEnableMath(for: safeMd) } ?? shouldEnableMath(for: safeMd)
            return [.rich(safeMd, enableMath: enableMath)]
        }
        var out: [SafeMarkdownSegment] = []
        var cardIdx = 0
        var plainChars = 0
        appendBoundedChunks(safeMd, baseId: baseId, hasMathOverride: hasMath, cardIdx: &cardIdx, plainChars: &plainChars, into: &out)
        return out
    }

    /// Defense-in-depth crash guard for unprojected Markdown (side-chat, library/memory docs,
    /// legacy hosts): offloads oversized/interactive code fences and pathological high-run prose
    /// before `Textual`'s `TextBuilder` can overflow iOS's 1 MB main-thread stack.
    public static func prepare(_ raw: String, baseId: String = "md") -> [SafeMarkdownSegment] {
        guard !raw.isEmpty else { return [] }
        var out: [SafeMarkdownSegment] = []
        var cardIdx = 0
        var plainChars = 0
        let refDefs = raw.contains("]:") ? collectRefDefs(raw) : []
        let hasFence = raw.contains("```") || raw.contains("~~~")
        guard hasFence else {
            let safe = hasPotentialUnsafeImage(raw) ? sanitizeUnsafeImageSchemes(raw) : raw
            appendBoundedChunks(safe, baseId: baseId, hasMathOverride: nil, refDefs: refDefs, cardIdx: &cardIdx, plainChars: &plainChars, into: &out)
            return out
        }

        let lines = raw.split(separator: "\n", omittingEmptySubsequences: false)
        var proseLines: [Substring] = []
        var fence: (marker: Character, count: Int, lang: String, openLine: Substring)? = nil
        var fenceBody: [Substring] = []

        func flushProse() {
            guard !proseLines.isEmpty else { return }
            let chunk = proseLines.joined(separator: "\n")
            proseLines.removeAll(keepingCapacity: true)
            let safe = hasPotentialUnsafeImage(chunk) ? sanitizeUnsafeImageSchemes(chunk) : chunk
            appendBoundedChunks(safe, baseId: baseId, hasMathOverride: nil, refDefs: refDefs, cardIdx: &cardIdx, plainChars: &plainChars, into: &out)
        }

        func emitFence(_ active: (marker: Character, count: Int, lang: String, openLine: Substring), closed: Bool) {
            let body = fenceBody.joined(separator: "\n")
            fenceBody.removeAll(keepingCapacity: true)
            let bytes = body.utf8.count
            let lineCount = body.isEmpty ? 0 : body.split(separator: "\n", omittingEmptySubsequences: false).count
            let maxLine = body.split(separator: "\n", omittingEmptySubsequences: false).reduce(0) { max($0, $1.count) }
            let interactiveKind = interactiveFenceKind(for: active.lang)
            let oversized = lineCount > safeInlineCodeMaxLines || bytes > safeInlineCodeMaxBytes || maxLine > safeInlineCodeMaxLineChars
            let offload = oversized || (interactiveKind != nil && (lineCount >= 3 || bytes >= 120))
            if offload {
                flushProse()
                let kind = interactiveKind ?? .code
                let lang = active.lang.isEmpty ? kind.rawValue : active.lang
                out.append(.artifactCard(CanonicalArtifactCard(
                    artifactId: "\(baseId):art:\(cardIdx)",
                    kind: kind,
                    title: lang.uppercased() == "TEXT" ? "Code Snippet" : "\(lang.uppercased()) Code",
                    language: lang,
                    lineCount: lineCount,
                    byteLength: bytes,
                    source: body
                )))
                cardIdx += 1
            } else {
                proseLines.append(active.openLine)
                if !body.isEmpty { proseLines.append(Substring(body)) }
                if closed { proseLines.append(Substring(String(repeating: active.marker, count: active.count))) }
            }
        }

        for line in lines {
            if let active = fence {
                if isClosingFence(line, marker: active.marker, minCount: active.count) {
                    emitFence(active, closed: true)
                    fence = nil
                } else {
                    fenceBody.append(line)
                }
                continue
            }
            if let opened = openingFence(line) {
                fence = (opened.marker, opened.count, opened.lang, line)
            } else {
                proseLines.append(line)
            }
        }
        if let active = fence { emitFence(active, closed: false) }
        flushProse()
        return out
    }

    public static func estimateInlineRunCount(_ text: String) -> Int {
        var markers = 0
        var prev: UInt8 = 0
        for b in text.utf8 {
            if b == 0x60 || b == 0x2A || b == 0x5F || b == 0x7E {
                if prev != b { markers += 1 }
            } else if b == 0x5B || b == 0x24 {
                markers += 1
            }
            prev = b
        }
        return max(1, markers + 1)
    }

    public static func shouldEnableMath(for chunk: String) -> Bool {
        let utf8 = chunk.utf8
        var i = utf8.startIndex
        let end = utf8.endIndex
        var dollars = 0
        var inCode = false
        while i < end {
            let b = utf8[i]
            if b == 0x60 {
                inCode.toggle()
                utf8.formIndex(after: &i)
                continue
            }
            if !inCode {
                if b == 0x5C {
                    utf8.formIndex(after: &i)
                    if i < end { utf8.formIndex(after: &i) }
                    continue
                }
                if b == 0x24 {
                    dollars += 1
                    if dollars > maxMathDelimitersPerChunk { return false }
                    utf8.formIndex(after: &i)
                    if i < end && utf8[i] == 0x24 { utf8.formIndex(after: &i) }
                    continue
                }
            }
            utf8.formIndex(after: &i)
        }
        return dollars >= 2
    }

    private static func forEachNonFencedLine(_ md: String, _ body: (Substring, Bool) -> Void) {
        var fence: (marker: Character, count: Int, bqDepth: Int, indent: Int)? = nil
        for line in md.split(separator: "\n", omittingEmptySubsequences: false) {
            if let f = fence {
                let s = stripContainerPrefix(line, maxCloseIndent: f.indent + 3)
                if s.bqDepth < f.bqDepth {
                    fence = nil
                } else {
                    body(line, true)
                    if isClosingFence(s.rest, marker: f.marker, minCount: f.count, maxSpaces: 0) { fence = nil }
                    continue
                }
            }
            let s = stripContainerPrefix(line, maxCloseIndent: nil)
            if let opened = openingFence(s.rest) {
                fence = (opened.marker, opened.count, s.bqDepth, s.indent)
                body(line, true)
            } else {
                body(line, false)
            }
        }
    }

    /// Strictly O(N) defense-in-depth image URL scheme sanitizer neutralizing non-HTTP(S)
    /// `![alt](dest)` images outside inline backtick spans and top-level / container-nested fences.
    public static func sanitizeUnsafeImageSchemes(_ markdown: String) -> String {
        guard hasPotentialUnsafeImage(markdown) else { return markdown }
        var out: [String] = []
        forEachNonFencedLine(markdown) { line, isFenced in
            out.append(!isFenced && line.contains("![") ? sanitizeImagesOnLine(String(line)) : String(line))
        }
        return out.joined(separator: "\n")
    }

    // MARK: - Compact Private Helpers

    /// Zero-allocation UTF-8 pre-check: returns false when `markdown` contains no `![`
    /// or every simple `![alt](...)` image uses an `http://` or `https://` scheme.
    private static func hasPotentialUnsafeImage(_ markdown: String) -> Bool {
        let utf8 = markdown.utf8
        var i = utf8.startIndex
        let end = utf8.endIndex
        while i < end {
            if utf8[i] == 0x21 { // '!'
                let br = utf8.index(after: i)
                if br < end && utf8[br] == 0x5B { // '['
                    var j = utf8.index(after: br)
                    while j < end && utf8[j] != 0x5D {
                        let c = utf8[j]
                        if c == 0x5B || c == 0x5C || c == 0x0A { return true }
                        utf8.formIndex(after: &j)
                    }
                    guard j < end else { return false }
                    let pa = utf8.index(after: j)
                    guard pa < end, utf8[pa] == 0x28 else { i = pa; continue }
                    var k = utf8.index(after: pa)
                    while k < end && (utf8[k] == 0x20 || utf8[k] == 0x09) { utf8.formIndex(after: &k) }
                    if !hasHttpPrefix(utf8, at: k) { return true }
                    i = k
                    continue
                }
            }
            utf8.formIndex(after: &i)
        }
        return false
    }

    private static func hasHttpPrefix(_ utf8: String.UTF8View, at start: String.UTF8View.Index) -> Bool {
        let end = utf8.endIndex
        @inline(__always) func match(_ idx: inout String.UTF8View.Index, _ lower: UInt8) -> Bool {
            guard idx < end else { return false }
            let b = utf8[idx]
            let ok = (b | 0x20) == lower
            utf8.formIndex(after: &idx)
            return ok
        }
        var p = start
        guard match(&p, 0x68), match(&p, 0x74), match(&p, 0x74), match(&p, 0x70) else { return false }
        if p < end && (utf8[p] | 0x20) == 0x73 { utf8.formIndex(after: &p) } // optional 's'
        guard p < end && utf8[p] == 0x3A else { return false } // ':'
        utf8.formIndex(after: &p)
        guard p < end && utf8[p] == 0x2F else { return false } // '/'
        utf8.formIndex(after: &p)
        return p < end && utf8[p] == 0x2F // '/'
    }

    private static func isBlank(_ text: String) -> Bool {
        var hasNonASCII = false
        for b in text.utf8 {
            if b >= 0x21 && b <= 0x7E { return false }
            if b >= 0x80 { hasNonASCII = true }
        }
        return hasNonASCII ? text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty : true
    }

    private static func interactiveFenceKind(for lang: String) -> ArtifactCardKind? {
        switch lang {
        case "html", "htm": .html
        case "svg": .svg
        case "jsx": .jsx
        case "tsx": .tsx
        case "mermaid", "mmd": .mermaid
        default: nil
        }
    }

    private struct RefDef {
        let key: String
        let rawLine: String
    }

    private static func normalizeRefLabel(_ raw: Substring) -> String {
        raw.split(whereSeparator: { $0 == " " || $0 == "\t" || $0 == "\n" || $0 == "\r" })
            .joined(separator: " ")
            .lowercased()
    }

    private static func parseRefDef(_ line: Substring) -> RefDef? {
        let trimmed = line.drop { $0 == " " }
        guard line.count - trimmed.count <= 3, trimmed.first == "[" else { return nil }
        var i = trimmed.index(after: trimmed.startIndex)
        let end = trimmed.endIndex
        var escaped = false
        while i < end {
            let ch = trimmed[i]
            if escaped { escaped = false }
            else if ch == "\\" { escaped = true }
            else if ch == "[" { return nil }
            else if ch == "]" { break }
            trimmed.formIndex(after: &i)
        }
        guard i < end, trimmed[i] == "]" else { return nil }
        let afterClose = trimmed.index(after: i)
        guard afterClose < end, trimmed[afterClose] == ":" else { return nil }
        let label = normalizeRefLabel(trimmed[trimmed.index(after: trimmed.startIndex)..<i])
        guard !label.isEmpty else { return nil }
        let dest = trimmed[trimmed.index(after: afterClose)...].trimmingCharacters(in: .whitespacesAndNewlines)
        guard !dest.isEmpty else { return nil }
        return RefDef(key: label, rawLine: String(line))
    }

    private static func collectRefDefs(_ md: String) -> [RefDef] {
        var defs: [RefDef] = []
        var seen = Set<String>()
        var totalBytes = 0
        forEachNonFencedLine(md) { line, isFenced in
            guard !isFenced, defs.count < 128, line.contains("]:"),
                  let def = parseRefDef(line), seen.insert(def.key).inserted
            else { return }
            let bytes = def.rawLine.utf8.count + 1
            guard totalBytes + bytes <= 16_384 else { return }
            totalBytes += bytes
            defs.append(def)
        }
        return defs
    }

    private static func attachNeededRefDefs(_ chunk: String, defs: [RefDef]) -> String {
        guard !defs.isEmpty, chunk.contains("[") else { return chunk }
        let localDefined = Set(collectRefDefs(chunk).map(\.key))
        var referenced = Set<String>()
        forEachNonFencedLine(chunk) { line, isFenced in
            guard !isFenced, referenced.count < 200, line.contains("[") else { return }
            var unclosedTicks = Set<Int>()
            var i = line.startIndex
            let end = line.endIndex
            while i < end && referenced.count < 200 {
                let ch = line[i]
                if ch == "\\" {
                    line.formIndex(after: &i)
                    if i < end { line.formIndex(after: &i) }
                    continue
                }
                if ch == "`" {
                    var tickEnd = i
                    var ticks = 0
                    while tickEnd < end && line[tickEnd] == "`" { ticks += 1; line.formIndex(after: &tickEnd) }
                    if !unclosedTicks.contains(ticks) {
                        var j = tickEnd
                        var closed = false
                        while j < end {
                            if line[j] == "`" {
                                var runEnd = j
                                var run = 0
                                while runEnd < end && line[runEnd] == "`" { run += 1; line.formIndex(after: &runEnd) }
                                if run == ticks { i = runEnd; closed = true; break }
                                j = runEnd; continue
                            }
                            line.formIndex(after: &j)
                        }
                        if closed { continue }
                        unclosedTicks.insert(ticks)
                    }
                    i = tickEnd
                    continue
                }
                if ch == "[" {
                    var j = line.index(after: i)
                    var esc = false
                    while j < end {
                        let c = line[j]
                        if esc { esc = false }
                        else if c == "\\" { esc = true }
                        else if c == "[" { break }
                        else if c == "]" {
                            let label = normalizeRefLabel(line[line.index(after: i)..<j])
                            if !label.isEmpty { referenced.insert(label) }
                            break
                        }
                        line.formIndex(after: &j)
                    }
                }
                line.formIndex(after: &i)
            }
        }
        let needed = defs.filter { referenced.contains($0.key) && !localDefined.contains($0.key) }
        guard !needed.isEmpty else { return chunk }
        return chunk + "\n\n" + needed.map(\.rawLine).joined(separator: "\n")
    }

    private static func appendBoundedChunks(
        _ md: String,
        baseId: String,
        hasMathOverride: Bool?,
        refDefs: [RefDef] = [],
        cardIdx: inout Int,
        plainChars: inout Int,
        into out: inout [SafeMarkdownSegment]
    ) {
        guard !isBlank(md) else { return }
        if md.utf8.count <= maxRichChunkBytes && estimateInlineRunCount(md) <= maxEstimatedInlineRuns {
            let finalMd = refDefs.isEmpty ? md : attachNeededRefDefs(md, defs: refDefs)
            let math = hasMathOverride.map { $0 && shouldEnableMath(for: finalMd) } ?? shouldEnableMath(for: finalMd)
            out.append(.rich(finalMd, enableMath: math))
            return
        }

        // Split into blank-line-separated blocks while keeping small code fences intact.
        var blocks: [String] = []
        var cur: [Substring] = []
        var fence: (marker: Character, count: Int)? = nil
        for line in md.split(separator: "\n", omittingEmptySubsequences: false) {
            if let f = fence {
                cur.append(line)
                if isClosingFence(line, marker: f.marker, minCount: f.count) { fence = nil }
            } else if let o = openingFence(line) {
                fence = (o.marker, o.count)
                cur.append(line)
            } else if line.trimmingCharacters(in: .whitespaces).isEmpty {
                if !cur.isEmpty { blocks.append(cur.joined(separator: "\n")); cur.removeAll(keepingCapacity: true) }
            } else {
                cur.append(line)
            }
        }
        if !cur.isEmpty { blocks.append(cur.joined(separator: "\n")) }

        var pending = ""
        var pBytes = 0
        var pRuns = 0
        func flush() {
            guard !isBlank(pending) else {
                pending = ""; pBytes = 0; pRuns = 0; return
            }
            let finalMd = refDefs.isEmpty ? pending : attachNeededRefDefs(pending, defs: refDefs)
            let math = hasMathOverride.map { $0 && shouldEnableMath(for: finalMd) } ?? shouldEnableMath(for: finalMd)
            out.append(.rich(finalMd, enableMath: math))
            pending = ""; pBytes = 0; pRuns = 0
        }
        func emitOversizedLine(_ text: String) {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            if plainChars + trimmed.count <= maxInlinePlainTextChars {
                plainChars += trimmed.count
                out.append(.plainText(text))
            } else {
                out.append(.artifactCard(CanonicalArtifactCard(
                    artifactId: "\(baseId):text:\(cardIdx)",
                    kind: .code,
                    title: "Large Text Output",
                    language: "text",
                    lineCount: max(1, trimmed.split(separator: "\n", omittingEmptySubsequences: false).count),
                    byteLength: trimmed.utf8.count,
                    source: trimmed
                )))
                cardIdx += 1
            }
        }

        for block in blocks {
            let bb = block.utf8.count
            let br = estimateInlineRunCount(block)
            if bb > maxRichChunkBytes || br > maxEstimatedInlineRuns {
                flush()
                let subLines = block.split(separator: "\n", omittingEmptySubsequences: false)
                if subLines.count <= 1 {
                    emitOversizedLine(block)
                    continue
                }
                for rawLine in subLines {
                    let s = String(rawLine)
                    let lb = s.utf8.count
                    let lr = estimateInlineRunCount(s)
                    if lb > maxRichChunkBytes || lr > maxEstimatedInlineRuns {
                        flush(); emitOversizedLine(s); continue
                    }
                    if !pending.isEmpty && (pBytes + lb + 1 > maxRichChunkBytes || pRuns + lr > maxEstimatedInlineRuns) { flush() }
                    if pending.isEmpty { pending = s; pBytes = lb } else { pending += "\n" + s; pBytes += lb + 1 }
                    pRuns += lr
                }
                flush()
                continue
            }
            if !pending.isEmpty && (pBytes + bb + 2 > maxRichChunkBytes || pRuns + br > maxEstimatedInlineRuns) { flush() }
            if pending.isEmpty { pending = block; pBytes = bb } else { pending += "\n\n" + block; pBytes += bb + 2 }
            pRuns += br
        }
        flush()
    }

    private static func openingFence(_ line: Substring) -> (marker: Character, count: Int, lang: String)? {
        let trimmed = line.drop { $0 == " " }
        guard line.count - trimmed.count <= 3, let marker = trimmed.first, marker == "`" || marker == "~" else { return nil }
        let count = trimmed.prefix { $0 == marker }.count
        guard count >= 3 else { return nil }
        let info = trimmed.dropFirst(count)
        if marker == "`", info.contains("`") { return nil }
        let lang = info.trimmingCharacters(in: .whitespaces).split(whereSeparator: \.isWhitespace).first.map { String($0).lowercased() } ?? ""
        return (marker, count, lang)
    }

    private static func isClosingFence(_ line: Substring, marker: Character, minCount: Int, maxSpaces: Int = 3) -> Bool {
        let trimmed = line.drop { $0 == " " }
        guard line.count - trimmed.count <= maxSpaces else { return false }
        let count = trimmed.prefix { $0 == marker }.count
        return count >= minCount && trimmed.dropFirst(count).allSatisfy { $0 == " " || $0 == "\t" || $0 == "\r" }
    }

    private static func stripContainerPrefix(_ line: Substring, maxCloseIndent: Int?) -> (rest: Substring, bqDepth: Int, indent: Int) {
        var rest = line
        var bqDepth = 0
        var indent = 0
        while true {
            var probe = rest
            var sp = 0
            while sp < 3, probe.first == " " { probe = probe.dropFirst(); sp += 1 }
            if probe.first == ">" {
                probe = probe.dropFirst(); bqDepth += 1; indent += sp + 1
                if probe.first == " " || probe.first == "\t" { probe = probe.dropFirst(); indent += 1 }
                rest = probe; continue
            }
            if maxCloseIndent == nil, let f = probe.first {
                if (f == "-" || f == "*" || f == "+"), let next = probe.dropFirst().first, next == " " || next == "\t" {
                    indent += sp + 2; rest = probe.dropFirst(2); continue
                }
                if f.isASCII && f.isNumber {
                    let digits = probe.prefix { $0.isASCII && $0.isNumber }
                    let afterDigits = probe.dropFirst(digits.count)
                    if digits.count <= 9, let p = afterDigits.first, p == "." || p == ")",
                        let ws = afterDigits.dropFirst().first, ws == " " || ws == "\t"
                    {
                        indent += sp + digits.count + 2; rest = afterDigits.dropFirst(2); continue
                    }
                }
            }
            break
        }
        if let maxCloseIndent {
            var stripped = 0
            while stripped < maxCloseIndent, rest.first == " " { rest = rest.dropFirst(); stripped += 1 }
        }
        return (rest, bqDepth, indent)
    }

    private static func sanitizeImagesOnLine(_ line: String) -> String {
        let b = Array(line.utf8)
        let n = b.count
        guard n >= 4 else { return line }
        var codeEnd = [Int: Int]()
        var unclosedTicks = Set<Int>()
        var matchBr = [Int: Int]()
        var matchPa = [Int: Int]()
        var brStack: [Int] = []
        var paStack: [Int] = []
        var lastClosePa = -1
        var s = 0
        while s < n {
            if b[s] == 0x5C { s += 2; continue }
            if b[s] == 0x60 {
                var t = 0
                while s + t < n && b[s + t] == 0x60 { t += 1 }
                if !unclosedTicks.contains(t) {
                    var j = s + t
                    var found = -1
                    while j < n {
                        if b[j] == 0x60 {
                            var r = 0
                            while j + r < n && b[j + r] == 0x60 { r += 1 }
                            if r == t { found = j + r; break }
                            j += r; continue
                        }
                        j += 1
                    }
                    if found > 0 { codeEnd[s] = found; s = found; continue }
                    unclosedTicks.insert(t)
                }
                s += t; continue
            }
            if b[s] == 0x5B { brStack.append(s) }
            else if b[s] == 0x5D, let o = brStack.popLast() { matchBr[o] = s }
            else if b[s] == 0x28 { paStack.append(s) }
            else if b[s] == 0x29 { lastClosePa = s; if let o = paStack.popLast() { matchPa[o] = s } }
            s += 1
        }
        guard !matchBr.isEmpty else { return line }
        var out: [UInt8] = []
        out.reserveCapacity(n)
        var i = 0
        var noAngleFrom = n
        func isSafeDest(_ dest: String) -> Bool {
            guard let c = dest.firstIndex(of: ":") else { return false }
            let sch = dest[..<c].lowercased()
            return sch == "http" || sch == "https"
        }
        func emitAlt(_ start: Int, _ end: Int) {
            if start < end { out.append(contentsOf: b[start..<end]) }
            else { out.append(contentsOf: "[image]".utf8) }
        }
        while i < n {
            if b[i] == 0x5C && i + 1 < n { out.append(b[i]); out.append(b[i + 1]); i += 2; continue }
            if let end = codeEnd[i] { out.append(contentsOf: b[i..<end]); i = end; continue }
            guard b[i] == 0x21, i + 1 < n, b[i + 1] == 0x5B, let altEnd = matchBr[i + 1], altEnd + 1 < n, b[altEnd + 1] == 0x28 else {
                out.append(b[i]); i += 1; continue
            }
            var k = altEnd + 2
            while k < n && (b[k] == 0x20 || b[k] == 0x09) { k += 1 }
            if k < n && b[k] == 0x3C {
                if k < noAngleFrom && k < lastClosePa {
                    var gt = k + 1
                    while gt < lastClosePa && b[gt] != 0x3E && b[gt] != 0x0A { gt += 1 }
                    if gt < lastClosePa && b[gt] == 0x3E {
                        var cp = gt + 1
                        while cp <= lastClosePa && b[cp] != 0x29 { cp += 1 }
                        if cp <= lastClosePa && b[cp] == 0x29 {
                            let dest = String(decoding: b[(k + 1)..<gt], as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
                            if isSafeDest(dest) { out.append(contentsOf: b[i...cp]) } else { emitAlt(i + 2, altEnd) }
                            i = cp + 1; continue
                        }
                    }
                    noAngleFrom = min(noAngleFrom, k)
                }
                out.append(b[i]); i += 1; continue
            }
            if let cp = matchPa[altEnd + 1] {
                var de = k; var depth = 0
                while de < cp {
                    if b[de] == 0x5C { de = min(de + 2, cp); continue }
                    if b[de] == 0x28 { depth += 1 }
                    else if b[de] == 0x29 && depth > 0 { depth -= 1 }
                    else if (b[de] == 0x20 || b[de] == 0x09) && depth == 0 { break }
                    de += 1
                }
                let dest = String(decoding: b[k..<de], as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
                if isSafeDest(dest) { out.append(contentsOf: b[i...cp]) } else { emitAlt(i + 2, altEnd) }
                i = cp + 1; continue
            }
            let pe = min(k + 32, n)
            var de = k
            while de < pe && b[de] != 0x20 && b[de] != 0x09 { de += 1 }
            let prefix = String(decoding: b[k..<de], as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            if prefix.contains(":") && !isSafeDest(prefix) { emitAlt(i + 2, altEnd); break }
            out.append(b[i]); i += 1
        }
        return String(decoding: out, as: UTF8.self)
    }
}
