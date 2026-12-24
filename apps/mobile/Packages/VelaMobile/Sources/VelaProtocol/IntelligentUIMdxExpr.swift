import Foundation

// MARK: - Inline MDX `{expr}` Balanced Scanner & Validator
// Exact Swift port of `scanJsBalanced` + `isValidInlineExpression` from
// `apps/desktop/src/shared/intelligent-ui/{jsx-lex,mdx-expr}.ts`.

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
func isMdxAsciiWs(_ b: UInt8) -> Bool {
    b == 0x20 || b == 0x09 || b == 0x0A || b == 0x0D
}

@inline(__always)
func isMdxAsciiAlpha(_ b: UInt8) -> Bool {
    (b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A)
}

@inline(__always)
func isMdxAsciiDigit(_ b: UInt8) -> Bool {
    b >= 0x30 && b <= 0x39
}

func hasMdxBlankLine(_ bytes: [UInt8], from start: Int, to end: Int) -> Bool {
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
    while k >= 0 && isMdxAsciiWs(bytes[k]) { k -= 1 }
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
            while j < limit && isMdxAsciiAlpha(bytes[j]) { j += 1 }
            return j - 1
        }
        j += 1
    }
    return -1
}

func scanMdxBalancedBrace(_ bytes: [UInt8], from start: Int, limit: Int) -> Int {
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
    guard start < limit, isMdxAsciiDigit(bytes[start]) else { return -1 }
    var i = start

    func consumeDigits(_ pred: (UInt8) -> Bool) -> Bool {
        guard i < limit, pred(bytes[i]) else { return false }
        i += 1
        while i < limit {
            if bytes[i] == 0x5F {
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
        if p == 0x78 || p == 0x58 {
            i += 2
            guard consumeDigits({ isMdxAsciiDigit($0) || ($0 >= 0x41 && $0 <= 0x46) || ($0 >= 0x61 && $0 <= 0x66) }) else { return -1 }
            if i < limit && bytes[i] == 0x6E { i += 1 }
            return i
        }
        if p == 0x6F || p == 0x4F {
            i += 2
            guard consumeDigits({ $0 >= 0x30 && $0 <= 0x37 }) else { return -1 }
            if i < limit && bytes[i] == 0x6E { i += 1 }
            return i
        }
        if p == 0x62 || p == 0x42 {
            i += 2
            guard consumeDigits({ $0 == 0x30 || $0 == 0x31 }) else { return -1 }
            if i < limit && bytes[i] == 0x6E { i += 1 }
            return i
        }
    }

    if bytes[i] == 0x30 {
        i += 1
        if i < limit && isMdxAsciiDigit(bytes[i]) { return -1 }
    } else {
        guard consumeDigits(isMdxAsciiDigit) else { return -1 }
    }

    if i < limit && bytes[i] == 0x6E {
        return i + 1
    }

    if i < limit && bytes[i] == 0x2E {
        i += 1
        if i < limit && isMdxAsciiDigit(bytes[i]) {
            guard consumeDigits(isMdxAsciiDigit) else { return -1 }
        }
    }

    if i < limit && (bytes[i] == 0x65 || bytes[i] == 0x45) {
        var e = i + 1
        if e < limit && (bytes[e] == 0x2B || bytes[e] == 0x2D) { e += 1 }
        i = e
        guard consumeDigits(isMdxAsciiDigit) else { return -1 }
    }

    return i
}

func isValidMdxInlineExpression(_ bytes: [UInt8], from rawStart: Int, to rawEnd: Int) -> Bool {
    let rawStr = String(decoding: bytes[rawStart..<rawEnd], as: UTF8.self)
    let trimmed = rawStr.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    let tb = Array(trimmed.utf8)
    let len = tb.count
    if hasMdxBlankLine(tb, from: 0, to: len) { return false }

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

        if isMdxAsciiWs(ch) {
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

        if isMdxAsciiDigit(ch) {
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

        if isMdxAsciiAlpha(ch) || ch == 0x5F || ch == 0x24 {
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
                    while look < len && isMdxAsciiWs(tb[look]) { look += 1 }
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
