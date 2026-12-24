import Foundation

// MARK: - Pre-Signal Streaming MDX Mask (`maskStreamingPreMdxText`)
// Exact Swift port of `maskStreamingPreMdxText` + `parseMarkdownParts` from
// `apps/desktop/src/shared/intelligent-ui/{mdx-scanner,mdx-expr,jsx-lex}.ts`.

private let mdxMaxHoldExprChars = 600
private let mdxJsCloseTagBytes: [UInt8] = Array("</vela-js>".utf8)
private let mdxAllSignalNames: [String] = ["vela-js"] + Array(mdxTopLevelAllowlistedTags)

private let mdxStatementStartKeywords: Set<String> = [
    "const", "let", "var", "function", "if", "for", "while", "return",
    "class", "switch", "try", "throw", "import", "export", "do", "with", "debugger",
]

private let mdxPrefixExprKeywords: Set<String> = ["typeof", "void", "delete", "new"]
private let mdxBinaryExprKeywords: Set<String> = ["in", "instanceof", "as"]
private let mdxRegexPrefixKeywords: Set<String> = [
    "return", "case", "throw", "yield", "await", "default",
    "else", "do", "in", "of", "typeof", "void",
]

private enum MdxMaskPart {
    case text(String)
    case expr
}

private enum MdxExprTokKind {
    case val, prefix, op, open, close, dot
}

private enum MdxDelimKind {
    case root, paren, bracket, brace, tpl
}

private struct MdxDelimFrame {
    let kind: MdxDelimKind
    var ternary: Int
    let isCall: Bool
}

@inline(__always)
private func isAsciiWs(_ b: UInt8) -> Bool {
    b == 0x20 || b == 0x09 || b == 0x0A || b == 0x0D
}

@inline(__always)
private func isAsciiAlpha(_ b: UInt8) -> Bool {
    (b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A)
}

@inline(__always)
private func isAsciiDigit(_ b: UInt8) -> Bool {
    b >= 0x30 && b <= 0x39
}

private func isPendingMdxTagPrefixAtTail(_ bytes: [UInt8], at pos: Int) -> Bool {
    let len = bytes.count
    guard pos < len, bytes[pos] == 0x3C else { return false } // '<'
    let tailStart = pos + 1
    for idx in tailStart..<len {
        let b = bytes[idx]
        if b == 0x3E || b == 0x0A || b == 0x0D { return false } // '>' | '\n' | '\r'
    }
    if tailStart == len { return true }
    if bytes[tailStart] == 0x2F { // '/'
        let sliceLen = len - pos
        guard sliceLen <= mdxJsCloseTagBytes.count else { return false }
        for k in 0..<sliceLen where bytes[pos + k] != mdxJsCloseTagBytes[k] {
            return false
        }
        return true
    }
    if bytes[len - 1] == 0x2F { // trailing '/' e.g. `<Divider/`
        let stem = String(decoding: bytes[tailStart..<(len - 1)], as: UTF8.self)
        return mdxTopLevelAllowlistedTags.contains(stem)
    }
    guard isAsciiAlpha(bytes[tailStart]) else { return false }
    for idx in (tailStart + 1)..<len {
        let b = bytes[idx]
        if !isAsciiAlpha(b) && !isAsciiDigit(b) && b != 0x2D { return false } // '-'
    }
    let tail = String(decoding: bytes[tailStart..<len], as: UTF8.self)
    return mdxAllSignalNames.contains(where: { $0.hasPrefix(tail) })
}

private func findPendingInlineJsPrefixAtTail(
    _ bytes: [UInt8],
    from: Int,
    initialLineEnd: Int
) -> Int {
    let len = bytes.count
    var curLineEnd = initialLineEnd
    var i = from
    while i < curLineEnd {
        let ch = bytes[i]
        if ch == 0x60 {
            i = skipMdxInlineCodeSpan(bytes, from: i)
            if i > curLineEnd {
                curLineEnd = indexOfNewline(bytes, from: i)
            }
            continue
        }
        if ch == 0x3C && (i == 0 || !isMdxIdentChar(bytes[i - 1])) {
            let tailStart = i + 1
            var valid = true
            for idx in tailStart..<len {
                let b = bytes[idx]
                if b == 0x3E || b == 0x0A || b == 0x0D {
                    valid = false
                    break
                }
            }
            if valid {
                if tailStart == len {
                    return i
                }
                var lowerDash = bytes[tailStart] >= 0x61 && bytes[tailStart] <= 0x7A
                if lowerDash {
                    for idx in (tailStart + 1)..<len {
                        let b = bytes[idx]
                        if !(b >= 0x61 && b <= 0x7A) && b != 0x2D {
                            lowerDash = false
                            break
                        }
                    }
                }
                if lowerDash {
                    let tail = String(decoding: bytes[tailStart..<len], as: UTF8.self)
                    if "vela-js".hasPrefix(tail) {
                        return i
                    }
                }
            }
        }
        i += 1
    }
    return -1
}

private func hasBlankLine(_ bytes: [UInt8], from start: Int, to end: Int) -> Bool {
    var i = start
    while i < end {
        if bytes[i] == 0x0A {
            var j = i + 1
            while j < end && (bytes[j] == 0x20 || bytes[j] == 0x09) {
                j += 1
            }
            if j < end && bytes[j] == 0x0D { j += 1 }
            if j < end && bytes[j] == 0x0A { return true }
        }
        i += 1
    }
    return false
}

private func canStartMdxRegexBefore(_ bytes: [UInt8], slashIdx: Int) -> Bool {
    var k = slashIdx - 1
    while k >= 0 && isAsciiWs(bytes[k]) { k -= 1 }
    if k < 0 { return true }
    let prev = bytes[k]
    switch prev {
    case 0x28, 0x5B, 0x7B, 0x2C, 0x3A, 0x3F, 0x3D, 0x26, 0x7C, 0x21, 0x3B,
         0x2B, 0x2D, 0x2A, 0x25, 0x3C, 0x3E:
        return true
    default:
        break
    }
    if isMdxIdentChar(prev) || prev == 0x2D {
        var start = k
        while start > 0 && (isMdxIdentChar(bytes[start - 1]) || bytes[start - 1] == 0x2D) {
            start -= 1
        }
        let word = String(decoding: bytes[start...k], as: UTF8.self)
        return mdxRegexPrefixKeywords.contains(word)
    }
    return false
}

private func scanMdxRegexLiteralEnd(_ bytes: [UInt8], slashIdx: Int, limit: Int) -> Int {
    var j = slashIdx + 1
    var inClass = false
    while j < limit {
        let ch = bytes[j]
        if ch == 0x0A || ch == 0x0D { return -1 }
        if ch == 0x5C && j + 1 < limit {
            j += 2
            continue
        }
        if ch == 0x5B {
            inClass = true
            j += 1
            continue
        }
        if ch == 0x5D && inClass {
            inClass = false
            j += 1
            continue
        }
        if ch == 0x2F && !inClass {
            j += 1
            while j < limit && isAsciiAlpha(bytes[j]) { j += 1 }
            return j - 1
        }
        j += 1
    }
    return -1
}

private func scanMdxBalancedBrace(_ bytes: [UInt8], from start: Int, limit: Int) -> Int {
    var depth = 1
    var quote: UInt8 = 0
    var templateDepths: [Int] = []
    var i = start

    while i < limit {
        let ch = bytes[i]
        let next: UInt8 = i + 1 < limit ? bytes[i + 1] : 0

        if quote != 0 {
            if ch == 0x5C {
                i += 2
                continue
            }
            if quote == 0x60 && ch == 0x24 && next == 0x7B {
                templateDepths.append(depth)
                depth += 1
                quote = 0
                i += 2
                continue
            }
            if ch == quote {
                quote = 0
            }
            i += 1
            continue
        }

        if ch == 0x2F && next == 0x2F {
            var nl = i + 2
            while nl < limit && bytes[nl] != 0x0A { nl += 1 }
            if nl >= limit { return -1 }
            i = nl + 1
            continue
        }
        if ch == 0x2F && next == 0x2A {
            var close = i + 2
            var found = false
            while close + 1 < limit {
                if bytes[close] == 0x2A && bytes[close + 1] == 0x2F {
                    found = true
                    break
                }
                close += 1
            }
            if !found { return -1 }
            i = close + 2
            continue
        }
        if ch == 0x2F && canStartMdxRegexBefore(bytes, slashIdx: i) {
            let regexEnd = scanMdxRegexLiteralEnd(bytes, slashIdx: i, limit: limit)
            if regexEnd >= 0 {
                i = regexEnd + 1
                continue
            }
        }
        if ch == 0x22 || ch == 0x27 || ch == 0x60 {
            quote = ch
            i += 1
            continue
        }
        if ch == 0x7B {
            depth += 1
        } else if ch == 0x7D {
            depth -= 1
            if depth == 0 { return i }
            if depth < 0 { depth = 0 }
            if let last = templateDepths.last, last == depth {
                templateDepths.removeLast()
                quote = 0x60
            }
        }
        i += 1
    }
    return -1
}

private func matchJsNumber(_ bytes: [UInt8], from start: Int, limit: Int) -> Int {
    guard start < limit, isAsciiDigit(bytes[start]) else { return -1 }
    var i = start

    func consumeDigits(_ pred: (UInt8) -> Bool) -> Bool {
        guard i < limit, pred(bytes[i]) else { return false }
        i += 1
        while i < limit {
            if bytes[i] == 0x5F { // '_'
                guard i + 1 < limit, pred(bytes[i + 1]) else { return false }
                i += 2
            } else if pred(bytes[i]) {
                i += 1
            } else {
                break
            }
        }
        return true
    }

    if bytes[i] == 0x30 && i + 1 < limit {
        let p = bytes[i + 1]
        if p == 0x78 || p == 0x58 { // 0x
            i += 2
            guard consumeDigits({ isAsciiDigit($0) || ($0 >= 0x41 && $0 <= 0x46) || ($0 >= 0x61 && $0 <= 0x66) }) else { return -1 }
            if i < limit && bytes[i] == 0x6E { i += 1 }
            return i
        }
        if p == 0x6F || p == 0x4F { // 0o
            i += 2
            guard consumeDigits({ $0 >= 0x30 && $0 <= 0x37 }) else { return -1 }
            if i < limit && bytes[i] == 0x6E { i += 1 }
            return i
        }
        if p == 0x62 || p == 0x42 { // 0b
            i += 2
            guard consumeDigits({ $0 == 0x30 || $0 == 0x31 }) else { return -1 }
            if i < limit && bytes[i] == 0x6E { i += 1 }
            return i
        }
    }

    if bytes[i] == 0x30 {
        i += 1
        if i < limit && isAsciiDigit(bytes[i]) { return -1 }
    } else {
        guard consumeDigits(isAsciiDigit) else { return -1 }
    }

    if i < limit && bytes[i] == 0x6E { // BigInt 'n'
        return i + 1
    }

    if i < limit && bytes[i] == 0x2E { // '.'
        i += 1
        if i < limit && isAsciiDigit(bytes[i]) {
            guard consumeDigits(isAsciiDigit) else { return -1 }
        }
    }

    if i < limit && (bytes[i] == 0x65 || bytes[i] == 0x45) { // exponent
        var e = i + 1
        if e < limit && (bytes[e] == 0x2B || bytes[e] == 0x2D) { e += 1 }
        i = e
        guard consumeDigits(isAsciiDigit) else { return -1 }
    }

    return i
}

private func isValidMdxInlineExpression(_ bytes: [UInt8], from rawStart: Int, to rawEnd: Int) -> Bool {
    let rawStr = String(decoding: bytes[rawStart..<rawEnd], as: UTF8.self)
    let trimmed = rawStr.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    let tb = Array(trimmed.utf8)
    let len = tb.count
    if hasBlankLine(tb, from: 0, to: len) { return false }

    var delimStack: [MdxDelimFrame] = [MdxDelimFrame(kind: .root, ternary: 0, isCall: false)]
    var prevKind: MdxExprTokKind? = nil
    var tokenCount = 0

    func inBraceScope() -> Bool {
        delimStack.contains(where: { $0.kind == .brace })
    }

    func skipTemplateLiteral(from idx: Int) -> Int {
        var j = idx + 1
        while j < len {
            let c = tb[j]
            if c == 0x5C {
                j += 2
                continue
            }
            if c == 0x24 && j + 1 < len && tb[j + 1] == 0x7B {
                delimStack.append(MdxDelimFrame(kind: .tpl, ternary: 0, isCall: false))
                return j + 1
            }
            if c == 0x60 { return j }
            j += 1
        }
        return -1
    }

    var i = 0
    while i < len {
        let ch = tb[i]
        let next: UInt8 = i + 1 < len ? tb[i + 1] : 0

        if isAsciiWs(ch) {
            i += 1
            continue
        }
        if ch == 0x2F && next == 0x2F {
            while i < len && tb[i] != 0x0A { i += 1 }
            continue
        }
        if ch == 0x2F && next == 0x2A {
            var end = i + 2
            var found = false
            while end + 1 < len {
                if tb[end] == 0x2A && tb[end + 1] == 0x2F {
                    found = true
                    break
                }
                end += 1
            }
            guard found else { return false }
            i = end + 2
            continue
        }

        let atTop = delimStack.count == 1

        if ch == 0x22 || ch == 0x27 {
            if prevKind == .val || prevKind == .close || prevKind == .dot { return false }
            var j = i + 1
            while j < len && tb[j] != ch {
                j += tb[j] == 0x5C ? 2 : 1
            }
            guard j < len else { return false }
            i = j + 1
            prevKind = .val
            tokenCount += 1
            continue
        }

        if ch == 0x60 {
            if prevKind == .close || prevKind == .dot { return false }
            let end = skipTemplateLiteral(from: i)
            guard end >= 0 else { return false }
            prevKind = tb[end] == 0x60 ? .val : .open
            tokenCount += 1
            i = end + 1
            continue
        }

        if isAsciiDigit(ch) {
            if prevKind == .val || prevKind == .close || prevKind == .dot { return false }
            let end = matchJsNumber(tb, from: i, limit: len)
            guard end > i else { return false }
            if end < len && (isMdxIdentChar(tb[end]) || tb[end] == 0x2E) {
                return false
            }
            i = end
            prevKind = .val
            tokenCount += 1
            continue
        }

        if isAsciiAlpha(ch) || ch == 0x5F || ch == 0x24 {
            var end = i + 1
            while end < len && isMdxIdentChar(tb[end]) { end += 1 }
            let word = String(decoding: tb[i..<end], as: UTF8.self)
            i = end
            if tokenCount == 0 && mdxStatementStartKeywords.contains(word) { return false }
            if prevKind == .dot {
                prevKind = .val
            } else if mdxPrefixExprKeywords.contains(word)
                || (inBraceScope() && mdxStatementStartKeywords.contains(word))
            {
                if prevKind == .val || prevKind == .close { return false }
                prevKind = .prefix
            } else if mdxBinaryExprKeywords.contains(word) {
                if prevKind != .val && prevKind != .close { return false }
                prevKind = .op
            } else {
                if prevKind == .val || prevKind == .close { return false }
                prevKind = .val
            }
            tokenCount += 1
            continue
        }

        if ch == 0x28 || ch == 0x5B || ch == 0x7B {
            if prevKind == .dot { return false }
            if ch == 0x7B && !inBraceScope() && (prevKind == .val || prevKind == .close) {
                return false
            }
            let kind: MdxDelimKind = ch == 0x28 ? .paren : (ch == 0x5B ? .bracket : .brace)
            delimStack.append(
                MdxDelimFrame(
                    kind: kind,
                    ternary: 0,
                    isCall: ch == 0x28 && (prevKind == .val || prevKind == .close)
                )
            )
            prevKind = .open
            tokenCount += 1
            i += 1
            continue
        }

        if ch == 0x29 || ch == 0x5D || ch == 0x7D {
            let frame = delimStack[delimStack.count - 1]
            if frame.ternary != 0 { return false }
            if ch == 0x29 {
                guard frame.kind == .paren else { return false }
                if prevKind == .open && !frame.isCall {
                    var look = i + 1
                    while look < len && isAsciiWs(tb[look]) { look += 1 }
                    guard look + 1 < len, tb[look] == 0x3D, tb[look + 1] == 0x3E else {
                        return false
                    }
                }
                delimStack.removeLast()
            } else if ch == 0x5D {
                guard frame.kind == .bracket else { return false }
                delimStack.removeLast()
            } else {
                guard frame.kind == .brace || frame.kind == .tpl else { return false }
                delimStack.removeLast()
                if frame.kind == .tpl {
                    let end = skipTemplateLiteral(from: i)
                    guard end >= 0 else { return false }
                    prevKind = tb[end] == 0x60 ? .val : .open
                    tokenCount += 1
                    i = end + 1
                    continue
                }
            }
            prevKind = .close
            tokenCount += 1
            i += 1
            continue
        }

        if atTop && (ch == 0x2C || ch == 0x3B) { return false }

        if ch == 0x2E || (ch == 0x3F && next == 0x2E) {
            if ch == 0x3F && next == 0x2E { i += 1 }
            guard prevKind == .val || prevKind == .close else { return false }
            prevKind = .dot
            tokenCount += 1
            i += 1
            continue
        }

        if ch == 0x3F && next != 0x3F {
            guard prevKind == .val || prevKind == .close else { return false }
            delimStack[delimStack.count - 1].ternary += 1
            prevKind = .op
            tokenCount += 1
            i += 1
            continue
        }

        if ch == 0x3A {
            guard prevKind == .val || prevKind == .close else { return false }
            let lastIdx = delimStack.count - 1
            if delimStack[lastIdx].ternary > 0 {
                delimStack[lastIdx].ternary -= 1
            } else if delimStack[lastIdx].kind != .brace {
                return false
            }
            prevKind = .op
            tokenCount += 1
            i += 1
            continue
        }

        let three = i + 3 <= len ? String(decoding: tb[i..<(i + 3)], as: UTF8.self) : ""
        if three == "===" || three == "!==" || three == ">>>" || three == "..." {
            if three != "..." && prevKind != .val && prevKind != .close { return false }
            prevKind = three == "..." ? .prefix : .op
            tokenCount += 1
            i += 3
            continue
        }

        let two = i + 2 <= len ? String(decoding: tb[i..<(i + 2)], as: UTF8.self) : ""
        if two == "==" || two == "!=" || two == "<=" || two == ">="
            || two == "&&" || two == "||" || two == "??" || two == "=>"
            || two == "**" || two == "<<" || two == ">>"
        {
            guard prevKind == .val || prevKind == .close else { return false }
            prevKind = .op
            tokenCount += 1
            i += 2
            continue
        }

        if atTop && ch == 0x3D { return false }

        if ch == 0x21 || ch == 0x7E || ch == 0x2B || ch == 0x2D {
            prevKind =
                (prevKind == nil || prevKind == .op || prevKind == .open || prevKind == .prefix)
                ? .prefix : .op
            tokenCount += 1
            i += 1
            continue
        }

        switch ch {
        case 0x2A, 0x2F, 0x25, 0x3C, 0x3E, 0x26, 0x7C, 0x5E, 0x2C, 0x3D:
            guard prevKind == .val || prevKind == .close else { return false }
            prevKind = .op
            tokenCount += 1
            i += 1
            continue
        default:
            return false
        }
    }

    return delimStack.count == 1
        && delimStack[0].ternary == 0
        && tokenCount > 0
        && (prevKind == .val || prevKind == .close)
}

private func healMdxStreamingMarkdownTail(_ parts: inout [MdxMaskPart]) {
    guard case .text(let lastValue) = parts.last, !lastValue.isEmpty else { return }

    let fullText = parts.map { part -> String in
        switch part {
        case .text(let value): return value
        case .expr: return "x"
        }
    }.joined()
    let fullBytes = Array(fullText.utf8)

    var activeFence: ActiveMdxFence? = nil
    var lineStart = 0
    while lineStart < fullBytes.count {
        let lineEnd = indexOfNewline(fullBytes, from: lineStart)
        if let fence = matchMdxFenceLine(fullBytes, lineStart: lineStart, activeFence: activeFence) {
            activeFence = activeFence == nil ? fence : nil
        }
        lineStart = lineEnd + 1
    }
    if let activeFence {
        let closeChar = activeFence.char == 0x60 ? "`" : "~"
        let close = String(repeating: closeChar, count: activeFence.len)
        let healed = lastValue.hasSuffix("\n") ? "\(lastValue)\(close)" : "\(lastValue)\n\(close)"
        parts[parts.count - 1] = .text(healed)
        return
    }

    var lastNl = -1
    for idx in stride(from: fullBytes.count - 1, through: 0, by: -1) where fullBytes[idx] == 0x0A {
        lastNl = idx
        break
    }
    let tailBytes = Array(fullBytes[(lastNl + 1)..<fullBytes.count])

    var openTicks = 0
    var i = 0
    while i < tailBytes.count {
        if tailBytes[i] == 0x60 {
            var run = 0
            while i + run < tailBytes.count && tailBytes[i + run] == 0x60 { run += 1 }
            if openTicks == 0 {
                openTicks = run
            } else if run == openTicks {
                openTicks = 0
            }
            i += run
            continue
        }
        i += 1
    }
    if openTicks > 0 {
        let ticks = String(repeating: "`", count: openTicks)
        parts[parts.count - 1] = .text("\(lastValue)\(ticks)")
        return
    }

    var boldCount = 0
    var lastBoldEnd = -1
    i = 0
    while i < tailBytes.count {
        if tailBytes[i] == 0x60 {
            i = skipMdxInlineCodeSpan(tailBytes, from: i)
            continue
        }
        if tailBytes[i] == 0x2A
            && i + 1 < tailBytes.count && tailBytes[i + 1] == 0x2A
            && (i == 0 || tailBytes[i - 1] != 0x5C)
        {
            boldCount += 1
            lastBoldEnd = i + 2
            i += 2
            continue
        }
        i += 1
    }
    if boldCount % 2 == 1 {
        let afterBold = lastBoldEnd >= 0 && lastBoldEnd <= tailBytes.count
            ? String(decoding: tailBytes[lastBoldEnd..<tailBytes.count], as: UTF8.self)
            : ""
        if afterBold.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && lastValue.hasSuffix("**") {
            let trimmed = String(lastValue.dropLast(2))
            if trimmed.isEmpty {
                parts.removeLast()
            } else {
                parts[parts.count - 1] = .text(trimmed)
            }
        } else {
            parts[parts.count - 1] = .text("\(lastValue)**")
        }
    }
}

/// Masks pre-signal live streaming text (`isStreaming && !hasVelaMdxSignal(text)`)
/// so opening MDX prose before the first complete `<vela-js>` or allowlisted primitive
/// tag never flashes raw `{expr}` template braces, partial `{...` expressions, or
/// incomplete `<vela-js` / `<Stack` tag prefixes, while keeping fenced code blocks,
/// inline backtick spans, TypeScript generics (`Array<T>`), JSON (`{"ok": true}`),
/// and route templates (`GET /users/{id}`) byte-for-byte intact.
public func maskStreamingPreMdxText(_ text: String) -> String {
    let bytes = Array(text.utf8)
    guard bytes.contains(0x7B) || bytes.contains(0x3C) else { return text }

    let len = bytes.count
    var activeFence: ActiveMdxFence? = nil
    var effectiveEnd = len
    var pos = 0

    while pos < len {
        let lineEnd = indexOfNewline(bytes, from: pos)
        let nextLineStart = lineEnd < len ? lineEnd + 1 : len

        if let fence = matchMdxFenceLine(bytes, lineStart: pos, activeFence: activeFence) {
            activeFence = activeFence == nil ? fence : nil
            pos = nextLineStart
            continue
        }
        if activeFence != nil {
            pos = nextLineStart
            continue
        }

        var p = pos
        while p < lineEnd && isMdxHws(bytes[p]) { p += 1 }

        if nextLineStart >= len {
            if p < lineEnd && isPendingMdxTagPrefixAtTail(bytes, at: p) {
                effectiveEnd = pos
                break
            }
            let inlineJsTail = findPendingInlineJsPrefixAtTail(bytes, from: p, initialLineEnd: lineEnd)
            if inlineJsTail >= 0 {
                effectiveEnd = inlineJsTail
                break
            }
        }

        let scan = scanMdxLineForInlineJs(bytes, from: p, initialLineEnd: lineEnd)
        if scan.nextLineStart >= len && scan.nextLineStart > nextLineStart {
            break
        }
        pos = scan.nextLineStart
    }

    let prefixBytes = effectiveEnd < len ? Array(bytes[0..<effectiveEnd]) : bytes
    guard prefixBytes.contains(0x7B) else {
        return effectiveEnd < len ? String(decoding: prefixBytes, as: UTF8.self) : text
    }

    let pLen = prefixBytes.count
    var parts: [MdxMaskPart] = []
    var hasExpr = false
    var heldTail = false
    var textStart = 0
    var exprFence: ActiveMdxFence? = nil
    var lineStart = 0

    func pushText(_ start: Int, _ end: Int) {
        guard end > start else { return }
        let slice = String(decoding: prefixBytes[start..<end], as: UTF8.self)
        if case .text(let prev) = parts.last {
            parts[parts.count - 1] = .text(prev + slice)
        } else {
            parts.append(.text(slice))
        }
    }

    while lineStart < pLen {
        var lineEnd = indexOfNewline(prefixBytes, from: lineStart)
        var nextLineStart = lineEnd < pLen ? lineEnd + 1 : pLen

        if let fence = matchMdxFenceLine(prefixBytes, lineStart: lineStart, activeFence: exprFence) {
            exprFence = exprFence == nil ? fence : nil
            lineStart = nextLineStart
            continue
        }

        if exprFence == nil {
            func syncLineBounds(_ newPos: Int) {
                guard newPos > lineEnd else { return }
                let nl = indexOfNewline(prefixBytes, from: newPos)
                lineEnd = nl
                nextLineStart = nl < pLen ? nl + 1 : pLen
            }

            var i = lineStart
            while i < lineEnd {
                let ch = prefixBytes[i]
                if ch == 0x60 {
                    i = skipMdxInlineCodeSpan(prefixBytes, from: i)
                    syncLineBounds(i)
                    continue
                }
                if ch == 0x5C && i + 1 < lineEnd && prefixBytes[i + 1] == 0x7B {
                    i += 2
                    continue
                }
                if ch == 0x7B {
                    if i > 0 && prefixBytes[i - 1] == 0x2F { // skip `/path/{id}`
                        i += 1
                        continue
                    }
                    let closeIdx = scanMdxBalancedBrace(prefixBytes, from: i + 1, limit: pLen)
                    if closeIdx < 0 {
                        let tailUtf16Count = String(decoding: prefixBytes[i..<pLen], as: UTF8.self).utf16.count
                        if tailUtf16Count <= mdxMaxHoldExprChars
                            && !hasBlankLine(prefixBytes, from: i, to: pLen)
                        {
                            pushText(textStart, i)
                            heldTail = true
                            textStart = pLen
                            nextLineStart = pLen
                            break
                        }
                        i += 1
                        continue
                    }
                    if isValidMdxInlineExpression(prefixBytes, from: i + 1, to: closeIdx) {
                        pushText(textStart, i)
                        parts.append(.expr)
                        hasExpr = true
                        textStart = closeIdx + 1
                    }
                    i = closeIdx + 1
                    syncLineBounds(i)
                    continue
                }
                i += 1
            }
        }

        lineStart = nextLineStart
    }

    if textStart < pLen {
        pushText(textStart, pLen)
    }

    if !hasExpr && !heldTail {
        return effectiveEnd < len ? String(decoding: prefixBytes, as: UTF8.self) : text
    }

    if !parts.isEmpty {
        healMdxStreamingMarkdownTail(&parts)
    }

    return parts.map { part -> String in
        switch part {
        case .text(let value): return value
        case .expr: return "…"
        }
    }.joined()
}
