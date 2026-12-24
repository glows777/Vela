import Foundation

// MARK: - Zero-Overhead Full-Message Vela MDX Fast Gate
// Byte-exact Swift port of `hasVelaMdxSignal` from
// `apps/desktop/src/shared/intelligent-ui/{mdx-scanner,mdx-expr}.ts`.

struct ActiveMdxFence {
    let char: UInt8
    let len: Int
}

let mdxJsOpenTagBytes: [UInt8] = Array("vela-js".utf8)

let mdxTopLevelAllowlistedTags: Set<String> = Set(
    VelaUiNodeType.allCases
        .filter { !$0.isSvgElement || $0 == .svg }
        .map(\.rawValue)
)

@inline(__always)
func isMdxHws(_ byte: UInt8) -> Bool {
    byte == 0x20 || byte == 0x09 // ' ' | '\t'
}

@inline(__always)
func isMdxIdentChar(_ byte: UInt8) -> Bool {
    (byte >= 0x41 && byte <= 0x5A) // A-Z
        || (byte >= 0x61 && byte <= 0x7A) // a-z
        || (byte >= 0x30 && byte <= 0x39) // 0-9
        || byte == 0x5F // '_'
        || byte == 0x24 // '$'
}

@inline(__always)
private func isMdxTagNameChar(_ byte: UInt8) -> Bool {
    (byte >= 0x41 && byte <= 0x5A) // A-Z
        || (byte >= 0x61 && byte <= 0x7A) // a-z
        || (byte >= 0x30 && byte <= 0x39) // 0-9
        || byte == 0x5F // '_'
        || byte == 0x2D // '-'
}

@inline(__always)
private func isMdxTagBoundary(_ byte: UInt8) -> Bool {
    byte == 0x3E // '>'
        || byte == 0x20 // ' '
        || byte == 0x09 // '\t'
        || byte == 0x0D // '\r'
        || byte == 0x0A // '\n'
}

private func isJsWhitespaceOnly(_ bytes: [UInt8], from start: Int, to end: Int) -> Bool {
    var hasNonAscii = false
    var i = start
    while i < end {
        let b = bytes[i]
        if b >= 0x80 {
            hasNonAscii = true
            break
        }
        if b != 0x20 && b != 0x09 && b != 0x0D && b != 0x0A && b != 0x0B && b != 0x0C {
            return false
        }
        i += 1
    }
    guard hasNonAscii else { return true }
    let rest = String(decoding: bytes[start..<end], as: UTF8.self)
    return rest.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
}

func matchMdxFenceLine(
    _ bytes: [UInt8],
    lineStart: Int,
    activeFence: ActiveMdxFence?
) -> ActiveMdxFence? {
    let len = bytes.count
    var i = lineStart
    while i < len && isMdxHws(bytes[i]) {
        i += 1
    }
    guard i < len else { return nil }
    let ch = bytes[i]
    guard ch == 0x60 || ch == 0x7E else { return nil } // '`' or '~'
    var count = 0
    while i + count < len && bytes[i + count] == ch {
        count += 1
    }
    guard count >= 3 else { return nil }

    let restStart = i + count
    var lineEnd = restStart
    while lineEnd < len && bytes[lineEnd] != 0x0A { // '\n'
        lineEnd += 1
    }
    var restEnd = lineEnd
    if restEnd > restStart && bytes[restEnd - 1] == 0x0D { // '\r'
        restEnd -= 1
    }

    if let active = activeFence {
        guard ch == active.char, count >= active.len else { return nil }
        guard isJsWhitespaceOnly(bytes, from: restStart, to: restEnd) else { return nil }
        return ActiveMdxFence(char: ch, len: count)
    }

    // CommonMark: backtick fence info strings may not contain backticks.
    if ch == 0x60 {
        var j = restStart
        while j < restEnd {
            if bytes[j] == 0x60 { return nil }
            j += 1
        }
    }
    return ActiveMdxFence(char: ch, len: count)
}

func skipMdxInlineCodeSpan(_ bytes: [UInt8], from pos: Int) -> Int {
    let len = bytes.count
    var ticks = 0
    while pos + ticks < len && bytes[pos + ticks] == 0x60 {
        ticks += 1
    }
    var i = pos + ticks
    while i < len {
        if bytes[i] == 0x60 {
            var run = 0
            while i + run < len && bytes[i + run] == 0x60 {
                run += 1
            }
            if run == ticks {
                return i + run
            }
            i += run
            continue
        }
        if bytes[i] == 0x0A && i + 1 < len && bytes[i + 1] == 0x0A {
            return i
        }
        i += 1
    }
    return len
}

private func matchMdxJsBlockOpen(_ bytes: [UInt8], at pos: Int) -> Int {
    let len = bytes.count
    guard pos < len, bytes[pos] == 0x3C else { return -1 } // '<'
    let nameStart = pos + 1
    let endName = nameStart + mdxJsOpenTagBytes.count
    guard endName < len else { return -1 }
    for offset in 0..<mdxJsOpenTagBytes.count {
        if bytes[nameStart + offset] != mdxJsOpenTagBytes[offset] {
            return -1
        }
    }
    return isMdxTagBoundary(bytes[endName]) ? endName : -1
}

private func matchMdxAllowlistedTag(_ bytes: [UInt8], at pos: Int) -> Bool {
    let len = bytes.count
    guard pos < len, bytes[pos] == 0x3C else { return false } // '<'
    if pos > 0 && isMdxIdentChar(bytes[pos - 1]) {
        return false
    }
    var end = pos + 1
    guard end < len, bytes[end] >= 0x41, bytes[end] <= 0x5A else { return false } // A-Z
    while end < len && isMdxTagNameChar(bytes[end]) {
        end += 1
    }
    guard end < len else { return false }
    let tagName = String(decoding: bytes[(pos + 1)..<end], as: UTF8.self)
    guard mdxTopLevelAllowlistedTags.contains(tagName) else { return false }
    let next = bytes[end]
    if isMdxTagBoundary(next) {
        return true
    }
    return next == 0x2F && end + 1 < len && bytes[end + 1] == 0x3E // "/>"
}

func indexOfNewline(_ bytes: [UInt8], from start: Int) -> Int {
    var i = start
    let len = bytes.count
    while i < len {
        if bytes[i] == 0x0A { return i }
        i += 1
    }
    return len
}

func scanMdxLineForInlineJs(
    _ bytes: [UInt8],
    from: Int,
    initialLineEnd: Int
) -> (jsFound: Bool, pendingTailPos: Int, nextLineStart: Int) {
    let len = bytes.count
    var curLineEnd = initialLineEnd
    var pendingTailPos = -1
    var i = from
    while i < curLineEnd {
        let ch = bytes[i]
        if ch == 0x60 { // '`'
            i = skipMdxInlineCodeSpan(bytes, from: i)
            if i > curLineEnd {
                curLineEnd = indexOfNewline(bytes, from: i)
            }
            continue
        }
        if ch == 0x3C && (i == 0 || !isMdxIdentChar(bytes[i - 1])) {
            if matchMdxJsBlockOpen(bytes, at: i) >= 0 {
                return (true, -1, curLineEnd < len ? curLineEnd + 1 : len)
            }
            if pendingTailPos < 0 && curLineEnd >= len {
                let tailStart = i + 1
                var noBreakOrClose = true
                for idx in tailStart..<len {
                    let b = bytes[idx]
                    if b == 0x3E || b == 0x0A || b == 0x0D {
                        noBreakOrClose = false
                        break
                    }
                }
                if noBreakOrClose {
                    if tailStart == len {
                        pendingTailPos = i
                    } else if bytes[tailStart] >= 0x61 && bytes[tailStart] <= 0x7A {
                        var lowerDash = true
                        for idx in (tailStart + 1)..<len {
                            let b = bytes[idx]
                            if !(b >= 0x61 && b <= 0x7A) && b != 0x2D {
                                lowerDash = false
                                break
                            }
                        }
                        if lowerDash {
                            let tail = String(decoding: bytes[tailStart..<len], as: UTF8.self)
                            if "vela-js".hasPrefix(tail) {
                                pendingTailPos = i
                            }
                        }
                    }
                }
            }
        }
        i += 1
    }
    return (false, pendingTailPos, curLineEnd < len ? curLineEnd + 1 : len)
}

/// Zero-overhead fast gate deciding whether an assistant message uses full-message
/// Vela MDX (`<vela-js>` or a top-level allowlisted Vela primitive / `<Svg>` tag).
///
/// Matches `hasVelaMdxSignal` in `apps/desktop/src/shared/intelligent-ui/mdx-scanner.ts`
/// byte-for-byte: skips fenced code blocks (`` ``` `` / `~~~`) and inline backtick spans
/// (including multiline spans) so plain Markdown, TypeScript generics (`Array<T>`),
/// HTML/JSX tutorials, JSON, and historical `` ```vela-ui `` blocks always return `false`.
public func hasVelaMdxSignal(_ text: String) -> Bool {
    let bytes = Array(text.utf8)
    guard bytes.contains(0x3C) else { return false } // '<'

    let len = bytes.count
    var activeFence: ActiveMdxFence? = nil
    var lineStart = 0

    while lineStart < len {
        let lineEnd = indexOfNewline(bytes, from: lineStart)

        if let fence = matchMdxFenceLine(bytes, lineStart: lineStart, activeFence: activeFence) {
            activeFence = activeFence == nil ? fence : nil
            lineStart = lineEnd + 1
            continue
        }

        if activeFence == nil {
            var p = lineStart
            while p < lineEnd && isMdxHws(bytes[p]) {
                p += 1
            }
            if p < lineEnd && bytes[p] == 0x3C {
                if matchMdxJsBlockOpen(bytes, at: p) >= 0 {
                    return true
                }
                if matchMdxAllowlistedTag(bytes, at: p) {
                    return true
                }
            }
            let scan = scanMdxLineForInlineJs(bytes, from: p, initialLineEnd: lineEnd)
            if scan.jsFound {
                return true
            }
            lineStart = scan.nextLineStart
            continue
        }

        lineStart = lineEnd + 1
    }

    return false
}
