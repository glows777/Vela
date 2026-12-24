import Foundation

// MARK: - Pre-Signal Streaming MDX Mask (`maskStreamingPreMdxText`)
// Exact Swift port of `maskStreamingPreMdxText` + `parseMarkdownParts` (`healFences: false`)
// from `apps/desktop/src/shared/intelligent-ui/{mdx-scanner,mdx-expr}.ts`.

private let mdxMaxHoldExprChars = 600
private let mdxJsCloseTagBytes: [UInt8] = Array("</vela-js>".utf8)
private let mdxAllSignalNames: [String] = ["vela-js"] + Array(mdxTopLevelAllowlistedTags)

private enum MdxMaskPart {
    case text(String)
    case expr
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
    guard isMdxAsciiAlpha(bytes[tailStart]) else { return false }
    for idx in (tailStart + 1)..<len {
        let b = bytes[idx]
        if !isMdxAsciiAlpha(b) && !isMdxAsciiDigit(b) && b != 0x2D { return false } // '-'
    }
    let tail = String(decoding: bytes[tailStart..<len], as: UTF8.self)
    return mdxAllSignalNames.contains(where: { $0.hasPrefix(tail) })
}

private func appendMdxTailSuffix(_ parts: inout [MdxMaskPart], _ suffix: String) {
    if case .text(let prev) = parts.last {
        parts[parts.count - 1] = .text(prev + suffix)
    } else {
        parts.append(.text(suffix))
    }
}

private func healMdxStreamingMarkdownTail(_ parts: inout [MdxMaskPart]) {
    guard !parts.isEmpty else { return }

    let fullText = parts.map { part -> String in
        switch part {
        case .text(let value): return value
        case .expr: return "x"
        }
    }.joined()
    guard !fullText.isEmpty else { return }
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
    if activeFence != nil {
        return
    }

    var lastNl = -1
    for idx in stride(from: fullBytes.count - 1, through: 0, by: -1) where fullBytes[idx] == 0x0A {
        lastNl = idx
        break
    }
    let tailBytes = Array(fullBytes[(lastNl + 1)..<fullBytes.count])
    // Leave 0-3 space partial line-start fence openers (` or ``, ~ or ~~) untouched for fence holdback.
    var p = 0
    while p < tailBytes.count && tailBytes[p] == 0x20 && p < 3 { p += 1 }
    var tailEnd = tailBytes.count
    if tailEnd > p && tailBytes[tailEnd - 1] == 0x0D { tailEnd -= 1 }
    let rem = tailEnd - p
    if (rem == 1 || rem == 2) && (tailBytes[p] == 0x60 || tailBytes[p] == 0x7E)
        && (rem == 1 || tailBytes[p + 1] == tailBytes[p])
    {
        return
    }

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
        appendMdxTailSuffix(&parts, String(repeating: "`", count: openTicks))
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
        if afterBold.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            if case .text(let lastValue) = parts.last, lastValue.hasSuffix("**") {
                let trimmed = String(lastValue.dropLast(2))
                if trimmed.isEmpty {
                    parts.removeLast()
                } else {
                    parts[parts.count - 1] = .text(trimmed)
                }
            }
            return
        }
        guard case .text(let lastValue) = parts.last else {
            parts.append(.text("**"))
            return
        }
        var wsCount = 0
        for ch in lastValue.reversed() {
            if ch == " " || ch == "\t" {
                wsCount += 1
            } else {
                break
            }
        }
        let splitIdx = lastValue.index(lastValue.endIndex, offsetBy: -wsCount)
        let core = String(lastValue[..<splitIdx])
        let trailingWs = String(lastValue[splitIdx...])
        let closeStars = (core.hasSuffix("*") && !core.hasSuffix("\\*")) ? "*" : "**"
        parts[parts.count - 1] = .text("\(core)\(closeStars)\(trailingWs)")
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

        if nextLineStart >= len && p < lineEnd && isPendingMdxTagPrefixAtTail(bytes, at: p) {
            effectiveEnd = pos
            break
        }

        let scan = scanMdxLineForInlineJs(bytes, from: p, initialLineEnd: lineEnd)
        if scan.nextLineStart >= len && scan.pendingTailPos >= 0 {
            effectiveEnd = scan.pendingTailPos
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
                    if i > 0 && prefixBytes[i - 1] == 0x2F {
                        i += 1
                        continue
                    }
                    let closeIdx = scanMdxBalancedBrace(prefixBytes, from: i + 1, limit: pLen)
                    if closeIdx < 0 {
                        let tailUtf16Count = String(decoding: prefixBytes[i..<pLen], as: UTF8.self).utf16.count
                        if tailUtf16Count <= mdxMaxHoldExprChars
                            && !hasMdxBlankLine(prefixBytes, from: i, to: pLen)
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

    healMdxStreamingMarkdownTail(&parts)

    return parts.map { part -> String in
        switch part {
        case .text(let value): return value
        case .expr: return "…"
        }
    }.joined()
}
