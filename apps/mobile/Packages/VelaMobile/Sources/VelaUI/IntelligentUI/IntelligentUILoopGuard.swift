import Foundation
import VelaProtocol

/// Converts raw sandbox/compiler errors into calm user-facing copy with zero internal
/// runtime/engine jargon (`JavaScriptCore`, `QuickJS`, `sucrase`, `Sandbox trace`).
public enum VelaUiErrorPresentation {
    public struct Summary: Sendable, Equatable {
        public let title: String
        public let detail: String
        public let badge: String
    }

    public static func describe(
        _ error: VelaUiError,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> Summary {
        switch error.code {
        case .timeout:
            return Summary(
                title: VelaL10n.tr("Interactive view paused — exceeded execution budget", locale: locale, bundle: bundle),
                detail: VelaL10n.tr("A long-running script was stopped cleanly without freezing the app. You can inspect the code or ask the agent to fix it.", locale: locale, bundle: bundle),
                badge: VelaL10n.tr("Interrupted", locale: locale, bundle: bundle)
            )
        case .memoryLimit:
            return Summary(
                title: VelaL10n.tr("Interactive view paused — exceeded memory budget", locale: locale, bundle: bundle),
                detail: VelaL10n.tr("This view required more memory than allowed for inline rendering. Inspect the code or ask the agent to simplify it.", locale: locale, bundle: bundle),
                badge: VelaL10n.tr("Limit reached", locale: locale, bundle: bundle)
            )
        case .securityError:
            return Summary(
                title: VelaL10n.tr("Blocked at isolation boundary", locale: locale, bundle: bundle),
                detail: sanitizeInternalTerms(error.message, locale: locale, bundle: bundle),
                badge: VelaL10n.tr("Restricted", locale: locale, bundle: bundle)
            )
        case .nodeLimit, .depthLimit:
            return Summary(
                title: VelaL10n.tr("Interactive view too complex to render inline", locale: locale, bundle: bundle),
                detail: sanitizeInternalTerms(error.message, locale: locale, bundle: bundle),
                badge: VelaL10n.tr("Size limit", locale: locale, bundle: bundle)
            )
        case .compileError:
            return Summary(
                title: VelaL10n.tr("Unable to render interactive view", locale: locale, bundle: bundle),
                detail: sanitizeInternalTerms(error.message, locale: locale, bundle: bundle),
                badge: VelaL10n.tr("Syntax", locale: locale, bundle: bundle)
            )
        case .disabled:
            return Summary(
                title: VelaL10n.tr("Interactive views are disabled", locale: locale, bundle: bundle),
                detail: VelaL10n.tr("Enable interactive views to render this block inline.", locale: locale, bundle: bundle),
                badge: VelaL10n.tr("Disabled", locale: locale, bundle: bundle)
            )
        case .runtimeError, .workerCrashed, .instanceNotFound:
            return Summary(
                title: VelaL10n.tr("Interactive view could not update", locale: locale, bundle: bundle),
                detail: sanitizeInternalTerms(error.message, locale: locale, bundle: bundle),
                badge: VelaL10n.tr("Paused", locale: locale, bundle: bundle)
            )
        }
    }

    static func sanitizeInternalTerms(
        _ raw: String,
        locale: Locale = .current,
        bundle: Bundle = VelaL10n.resourceBundle
    ) -> String {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty {
            return VelaL10n.tr("The interactive block encountered an unexpected issue.", locale: locale, bundle: bundle)
        }
        let replacements: [(String, String)] = [
            ("JavaScriptCore", "isolated runtime"),
            ("QuickJS-NG", "isolated runtime"),
            ("QuickJS", "isolated runtime"),
            ("sucrase", "compiler"),
            ("Sucrase", "compiler"),
            ("Sandbox trace", "diagnostics"),
            ("__VELA_TIMEOUT__:", ""),
            ("__VELA_NODE_LIMIT__:", ""),
            ("__VELA_DEPTH_LIMIT__:", ""),
        ]
        for (needle, replacement) in replacements {
            text = text.replacingOccurrences(of: needle, with: replacement)
        }
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

// MARK: - Token-Aware Cooperative Loop & Function Budget Guard for JavaScriptCore
// Uses 100% public App Store APIs (zero private JSC SPI): instruments loop entries
// (`for`/`while`/`do`, including braceless single-statement bodies) and function block
// entries with `__velaTick();` while strictly skipping strings, template literals,
// comments, and regex literals.

public enum IntelligentUILoopGuard {
    private enum TokenKind {
        case ident
        case number
        case string
        case regex
        case punct
    }

    private struct Token {
        let kind: TokenKind
        let text: String
        let start: Int // UTF-16 / Character index in `chars`
        let end: Int
        let line: Int
    }

    private struct Edit {
        let start: Int
        let end: Int
        let replacement: String
        let priority: Int // Lower runs earlier when start == end; closing `}` (0) before opening `{` (1)
    }

    private static let regexPrefixKeywords: Set<String> = [
        "return", "case", "throw", "yield", "await", "typeof", "void",
        "in", "of", "delete", "new", "else", "do", "instanceof",
    ]

    private static let stmtHeaderKeywords: Set<String> = ["if", "while", "for", "with"]

    private static let trailingContinuationPunct: Set<String> = [
        "+", "-", "*", "/", "%", "=", "==", "===", "!=", "!==", "<", "<=", ">", ">=",
        ",", "?", ":", "&&", "||", "??", ".", "?.", "=>", "(", "[", "{",
        "+=", "-=", "*=", "/=", "%=", "&", "|", "^", "<<", ">>", ">>>",
    ]

    private static let leadingContinuationPunct: Set<String> = [
        ".", "?.", "?", ":", "&&", "||", "??", "=", "==", "===", "!=", "!==",
        "<", "<=", ">", ">=", "+", "-", "*", "/", "%", ",", ")", "]",
    ]

    /// Instruments compiled ES2023 JS with cooperative `__velaTick();` checkpoints at
    /// every loop and function block entry.
    public static func instrument(_ source: String) -> String {
        let chars = Array(source)
        let tokens = tokenize(chars)
        guard !tokens.isEmpty else { return source }

        var edits: [Edit] = []
        var doWhileIndices: Set<Int> = []
        let count = tokens.count

        // First pass: mark `while` tokens that belong to `do ... while (...)` statements
        // so they are not treated as standalone `while` loops.
        for i in 0..<count {
            let tok = tokens[i]
            guard tok.kind == .ident, tok.text == "do", !isPropertyOrKey(tokens, at: i) else { continue }
            if let whileIdx = findMatchingDoWhileIndex(tokens, doIndex: i) {
                doWhileIndices.insert(whileIdx)
            }
        }

        // Second pass: emit cooperative `__velaTick();` checkpoints.
        for i in 0..<count {
            let tok = tokens[i]

            // 1. Block-body arrow function `=> {`
            if tok.kind == .punct, tok.text == "=>", i + 1 < count,
                tokens[i + 1].kind == .punct, tokens[i + 1].text == "{"
            {
                let braceEnd = tokens[i + 1].end
                edits.append(Edit(start: braceEnd, end: braceEnd, replacement: "__velaTick();", priority: 2))
                continue
            }

            guard tok.kind == .ident, !isPropertyOrKey(tokens, at: i) else { continue }

            // 2. `function` declarations & expressions (`function* name?(...) {`)
            if tok.text == "function" {
                var idx = i + 1
                if idx < count, tokens[idx].kind == .punct, tokens[idx].text == "*" { idx += 1 }
                if idx < count, tokens[idx].kind == .ident { idx += 1 }
                if idx < count, tokens[idx].kind == .punct, tokens[idx].text == "(",
                    let closeParen = findMatchingDelimiter(tokens, openIndex: idx, open: "(", close: ")"),
                    closeParen + 1 < count,
                    tokens[closeParen + 1].kind == .punct, tokens[closeParen + 1].text == "{"
                {
                    let braceEnd = tokens[closeParen + 1].end
                    edits.append(Edit(start: braceEnd, end: braceEnd, replacement: "__velaTick();", priority: 2))
                }
                continue
            }

            // 3. `do` loops (`do { ... } while (...)` or braceless `do stmt while (...)`)
            if tok.text == "do" {
                let bodyIdx = i + 1
                guard bodyIdx < count else { continue }
                if tokens[bodyIdx].kind == .punct, tokens[bodyIdx].text == "{" {
                    let braceEnd = tokens[bodyIdx].end
                    edits.append(Edit(start: braceEnd, end: braceEnd, replacement: "__velaTick();", priority: 2))
                } else if tokens[bodyIdx].kind == .punct, tokens[bodyIdx].text == ";" {
                    edits.append(
                        Edit(
                            start: tokens[bodyIdx].start,
                            end: tokens[bodyIdx].end,
                            replacement: "{__velaTick();}",
                            priority: 1
                        )
                    )
                } else if let whileIdx = findMatchingDoWhileIndex(tokens, doIndex: i), whileIdx > bodyIdx {
                    let bodyStart = tokens[bodyIdx].start
                    let bodyEnd = tokens[whileIdx - 1].end
                    edits.append(Edit(start: bodyStart, end: bodyStart, replacement: "{__velaTick();", priority: 1))
                    edits.append(Edit(start: bodyEnd, end: bodyEnd, replacement: "}", priority: 0))
                }
                continue
            }

            // 4. `for` and standalone `while` loops (including braceless single-statement bodies)
            if tok.text == "for" || (tok.text == "while" && !doWhileIndices.contains(i)) {
                var idx = i + 1
                if tok.text == "for", idx < count, tokens[idx].kind == .ident, tokens[idx].text == "await" {
                    idx += 1
                }
                guard idx < count, tokens[idx].kind == .punct, tokens[idx].text == "(",
                    let closeParen = findMatchingDelimiter(tokens, openIndex: idx, open: "(", close: ")")
                else { continue }

                let bodyIdx = closeParen + 1
                guard bodyIdx < count else { continue }

                if tokens[bodyIdx].kind == .punct, tokens[bodyIdx].text == "{" {
                    let braceEnd = tokens[bodyIdx].end
                    edits.append(Edit(start: braceEnd, end: braceEnd, replacement: "__velaTick();", priority: 2))
                } else if tokens[bodyIdx].kind == .punct, tokens[bodyIdx].text == ";" {
                    edits.append(
                        Edit(
                            start: tokens[bodyIdx].start,
                            end: tokens[bodyIdx].end,
                            replacement: "{__velaTick();}",
                            priority: 1
                        )
                    )
                } else {
                    let stmtEndIdx = findStatementEnd(tokens, from: bodyIdx, doWhileIndices: doWhileIndices)
                    let bodyStart = tokens[bodyIdx].start
                    let bodyEnd = tokens[stmtEndIdx].end
                    edits.append(Edit(start: bodyStart, end: bodyStart, replacement: "{__velaTick();", priority: 1))
                    edits.append(Edit(start: bodyEnd, end: bodyEnd, replacement: "}", priority: 0))
                }
            }
        }

        guard !edits.isEmpty else { return source }

        // Sort edits in ascending order of position (closing `}` before opening `{` at same offset).
        edits.sort { lhs, rhs in
            if lhs.start != rhs.start { return lhs.start < rhs.start }
            if lhs.end != rhs.end { return lhs.end < rhs.end }
            return lhs.priority < rhs.priority
        }

        var result = ""
        result.reserveCapacity(source.count + edits.count * 16)
        var cursor = 0
        for edit in edits {
            guard edit.start >= cursor else { continue }
            if edit.start > cursor {
                result.append(contentsOf: chars[cursor..<edit.start])
            }
            result.append(edit.replacement)
            cursor = edit.end
        }
        if cursor < chars.count {
            result.append(contentsOf: chars[cursor..<chars.count])
        }
        return result
    }

    // MARK: - Statement & Delimiter Navigation

    private static func isPropertyOrKey(_ tokens: [Token], at index: Int) -> Bool {
        if index > 0 {
            let prev = tokens[index - 1]
            if prev.kind == .punct && (prev.text == "." || prev.text == "?.") {
                return true
            }
        }
        if index + 1 < tokens.count {
            let next = tokens[index + 1]
            if next.kind == .punct && next.text == ":" {
                // Distinguish object key (`{ while: 1 }`) from label (`while:` isn't valid JS anyway).
                return true
            }
        }
        return false
    }

    private static func findMatchingDelimiter(
        _ tokens: [Token],
        openIndex: Int,
        open: String,
        close: String
    ) -> Int? {
        var depth = 0
        for idx in openIndex..<tokens.count {
            let t = tokens[idx]
            if t.kind == .punct {
                if t.text == open {
                    depth += 1
                } else if t.text == close || (close == ")" && t.text == ")stmt") {
                    depth -= 1
                    if depth == 0 { return idx }
                }
            }
        }
        return nil
    }

    private static func findMatchingDoWhileIndex(_ tokens: [Token], doIndex: Int) -> Int? {
        let bodyStart = doIndex + 1
        guard bodyStart < tokens.count else { return nil }

        if tokens[bodyStart].kind == .punct, tokens[bodyStart].text == "{" {
            guard let closeBrace = findMatchingDelimiter(tokens, openIndex: bodyStart, open: "{", close: "}") else {
                return nil
            }
            let next = closeBrace + 1
            if next < tokens.count, tokens[next].kind == .ident, tokens[next].text == "while" {
                return next
            }
            return nil
        }

        // Braceless `do stmt while (...)`: walk at depth 0 until matching `while`.
        var depth = 0
        var nestedDo = 0
        var idx = bodyStart
        while idx < tokens.count {
            let t = tokens[idx]
            if t.kind == .punct {
                if t.text == "(" || t.text == "[" || t.text == "{" {
                    depth += 1
                } else if t.text == ")" || t.text == ")stmt" || t.text == "]" || t.text == "}" {
                    depth = max(0, depth - 1)
                }
            } else if depth == 0, t.kind == .ident, !isPropertyOrKey(tokens, at: idx) {
                if t.text == "do" {
                    nestedDo += 1
                } else if t.text == "while" {
                    if nestedDo == 0 {
                        return idx
                    }
                    nestedDo -= 1
                }
            }
            idx += 1
        }
        return nil
    }

    private static func findStatementEnd(
        _ tokens: [Token],
        from startIdx: Int,
        doWhileIndices: Set<Int>
    ) -> Int {
        let count = tokens.count
        guard startIdx < count else { return count - 1 }
        let first = tokens[startIdx]

        // Block statement `{ ... }`
        if first.kind == .punct, first.text == "{" {
            return findMatchingDelimiter(tokens, openIndex: startIdx, open: "{", close: "}") ?? (count - 1)
        }

        // Compound statements starting with control keywords
        if first.kind == .ident, !isPropertyOrKey(tokens, at: startIdx) {
            if first.text == "if" {
                if startIdx + 1 < count, tokens[startIdx + 1].text == "(",
                    let closeParen = findMatchingDelimiter(tokens, openIndex: startIdx + 1, open: "(", close: ")")
                {
                    let thenEnd = findStatementEnd(tokens, from: closeParen + 1, doWhileIndices: doWhileIndices)
                    let maybeElse = thenEnd + 1
                    if maybeElse < count, tokens[maybeElse].kind == .ident, tokens[maybeElse].text == "else" {
                        return findStatementEnd(tokens, from: maybeElse + 1, doWhileIndices: doWhileIndices)
                    }
                    return thenEnd
                }
            } else if first.text == "for" || first.text == "while" || first.text == "with" {
                var idx = startIdx + 1
                if first.text == "for", idx < count, tokens[idx].kind == .ident, tokens[idx].text == "await" {
                    idx += 1
                }
                if idx < count, tokens[idx].text == "(",
                    let closeParen = findMatchingDelimiter(tokens, openIndex: idx, open: "(", close: ")")
                {
                    return findStatementEnd(tokens, from: closeParen + 1, doWhileIndices: doWhileIndices)
                }
            } else if first.text == "do" {
                if let whileIdx = findMatchingDoWhileIndex(tokens, doIndex: startIdx),
                    whileIdx + 1 < count, tokens[whileIdx + 1].text == "(",
                    let closeParen = findMatchingDelimiter(tokens, openIndex: whileIdx + 1, open: "(", close: ")")
                {
                    if closeParen + 1 < count, tokens[closeParen + 1].kind == .punct, tokens[closeParen + 1].text == ";" {
                        return closeParen + 1
                    }
                    return closeParen
                }
            } else if first.text == "switch" {
                if startIdx + 1 < count, tokens[startIdx + 1].text == "(",
                    let closeParen = findMatchingDelimiter(tokens, openIndex: startIdx + 1, open: "(", close: ")"),
                    closeParen + 1 < count, tokens[closeParen + 1].text == "{"
                {
                    return findMatchingDelimiter(tokens, openIndex: closeParen + 1, open: "{", close: "}") ?? (count - 1)
                }
            } else if first.text == "try" {
                var end = startIdx
                if startIdx + 1 < count, tokens[startIdx + 1].text == "{",
                    let tryEnd = findMatchingDelimiter(tokens, openIndex: startIdx + 1, open: "{", close: "}")
                {
                    end = tryEnd
                    if end + 1 < count, tokens[end + 1].kind == .ident, tokens[end + 1].text == "catch" {
                        var catchIdx = end + 2
                        if catchIdx < count, tokens[catchIdx].text == "(",
                            let cp = findMatchingDelimiter(tokens, openIndex: catchIdx, open: "(", close: ")")
                        {
                            catchIdx = cp + 1
                        }
                        if catchIdx < count, tokens[catchIdx].text == "{",
                            let catchEnd = findMatchingDelimiter(tokens, openIndex: catchIdx, open: "{", close: "}")
                        {
                            end = catchEnd
                        }
                    }
                    if end + 1 < count, tokens[end + 1].kind == .ident, tokens[end + 1].text == "finally",
                        end + 2 < count, tokens[end + 2].text == "{",
                        let finEnd = findMatchingDelimiter(tokens, openIndex: end + 2, open: "{", close: "}")
                    {
                        end = finEnd
                    }
                    return end
                }
            }
        }

        // Simple statement ending at `;`, enclosing `}`, or ASI newline at depth 0.
        var depth = 0
        var idx = startIdx
        while idx < count {
            let t = tokens[idx]
            if depth == 0 {
                if t.kind == .punct, t.text == ";" {
                    return idx
                }
                if idx > startIdx, t.kind == .punct, t.text == "}" {
                    return idx - 1
                }
            }
            if t.kind == .punct {
                if t.text == "(" || t.text == "[" || t.text == "{" {
                    depth += 1
                } else if t.text == ")" || t.text == ")stmt" || t.text == "]" || t.text == "}" {
                    depth = max(0, depth - 1)
                }
            }
            if depth == 0, idx + 1 < count {
                let next = tokens[idx + 1]
                if next.line > t.line {
                    let continuesFromCurrent = t.kind == .punct && trailingContinuationPunct.contains(t.text)
                    let continuesIntoNext = next.kind == .punct && leadingContinuationPunct.contains(next.text)
                    if !continuesFromCurrent && !continuesIntoNext {
                        return idx
                    }
                }
            }
            idx += 1
        }
        return count - 1
    }

    // MARK: - JS Tokenizer (Strings, Template Literals, Comments, Regex Literals)

    private static func canStartRegexAfter(_ prev: Token?) -> Bool {
        guard let prev else { return true }
        if prev.kind == .ident {
            return regexPrefixKeywords.contains(prev.text)
        }
        if prev.kind == .punct {
            return prev.text != ")" && prev.text != "]" && prev.text != "++" && prev.text != "--"
        }
        return false
    }

    private static func isIdentStart(_ ch: Character) -> Bool {
        ch == "_" || ch == "$" || (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z")
    }

    private static func isIdentPart(_ ch: Character) -> Bool {
        isIdentStart(ch) || (ch >= "0" && ch <= "9")
    }

    private static func tokenize(_ chars: [Character]) -> [Token] {
        var tokens: [Token] = []
        let len = chars.count
        var line = 1
        var braceDepth = 0
        var templateBraceDepths: [Int] = []
        var parenIsStmtHeader: [Bool] = []

        func scanTemplateChunk(from startIdx: Int) -> Int {
            var i = startIdx
            let chunkStart = startIdx
            let startLine = line
            while i < len {
                let c = chars[i]
                if c == "\\" && i + 1 < len {
                    if chars[i + 1] == "\n" { line += 1 }
                    i += 2
                    continue
                }
                if c == "`" {
                    tokens.append(Token(kind: .string, text: "", start: chunkStart, end: i + 1, line: startLine))
                    return i + 1
                }
                if c == "$", i + 1 < len, chars[i + 1] == "{" {
                    tokens.append(Token(kind: .string, text: "", start: chunkStart, end: i, line: startLine))
                    templateBraceDepths.append(braceDepth)
                    braceDepth += 1
                    tokens.append(Token(kind: .punct, text: "${", start: i, end: i + 2, line: line))
                    return i + 2
                }
                if c == "\n" || c == "\r\n" { line += 1 }
                i += 1
            }
            tokens.append(Token(kind: .string, text: "", start: chunkStart, end: i, line: startLine))
            return i
        }

        var i = 0
        while i < len {
            let ch = chars[i]
            let next: Character? = i + 1 < len ? chars[i + 1] : nil

            if ch == "\n" || ch == "\r\n" {
                line += 1
                i += 1
                continue
            }
            if ch == " " || ch == "\t" || ch == "\r" {
                i += 1
                continue
            }

            // Line comment
            if ch == "/", next == "/" {
                i += 2
                while i < len && chars[i] != "\n" && chars[i] != "\r\n" { i += 1 }
                continue
            }
            // Block comment
            if ch == "/", next == "*" {
                i += 2
                while i + 1 < len && !(chars[i] == "*" && chars[i + 1] == "/") {
                    if chars[i] == "\n" || chars[i] == "\r\n" { line += 1 }
                    i += 1
                }
                i = min(len, i + 2)
                continue
            }

            // Regex literal in expression-start position
            if ch == "/", canStartRegexAfter(tokens.last) {
                let start = i
                let startLine = line
                var j = i + 1
                var inClass = false
                var closed = false
                while j < len {
                    let rc = chars[j]
                    if rc == "\n" || rc == "\r" || rc == "\r\n" { break }
                    if rc == "\\" && j + 1 < len {
                        j += 2
                        continue
                    }
                    if rc == "[" { inClass = true; j += 1; continue }
                    if rc == "]" && inClass { inClass = false; j += 1; continue }
                    if rc == "/" && !inClass {
                        closed = true
                        j += 1
                        while j < len, chars[j].isLetter { j += 1 }
                        break
                    }
                    j += 1
                }
                if closed {
                    tokens.append(Token(kind: .regex, text: String(chars[start..<j]), start: start, end: j, line: startLine))
                    i = j
                    continue
                }
            }

            // Numeric literal
            if ch >= "0" && ch <= "9" {
                let start = i
                i += 1
                while i < len, isIdentPart(chars[i]) || chars[i] == "." { i += 1 }
                tokens.append(Token(kind: .number, text: String(chars[start..<i]), start: start, end: i, line: line))
                continue
            }

            // Template literal
            if ch == "`" {
                i = scanTemplateChunk(from: i + 1)
                continue
            }

            // Quoted string literal
            if ch == "\"" || ch == "'" {
                let quote = ch
                let start = i
                let startLine = line
                i += 1
                while i < len && chars[i] != quote {
                    if chars[i] == "\\" && i + 1 < len {
                        if chars[i + 1] == "\n" || chars[i + 1] == "\r\n" { line += 1 }
                        i += 2
                        continue
                    }
                    if chars[i] == "\n" || chars[i] == "\r\n" { line += 1 }
                    i += 1
                }
                if i < len { i += 1 }
                tokens.append(Token(kind: .string, text: "", start: start, end: i, line: startLine))
                continue
            }

            // Braces (handling `${...}` template resume)
            if ch == "{" {
                braceDepth += 1
                tokens.append(Token(kind: .punct, text: "{", start: i, end: i + 1, line: line))
                i += 1
                continue
            }
            if ch == "}" {
                braceDepth = max(0, braceDepth - 1)
                tokens.append(Token(kind: .punct, text: "}", start: i, end: i + 1, line: line))
                i += 1
                if let expectedDepth = templateBraceDepths.last, expectedDepth == braceDepth {
                    templateBraceDepths.removeLast()
                    i = scanTemplateChunk(from: i)
                }
                continue
            }

            // Identifier / keyword
            if isIdentStart(ch) {
                let start = i
                i += 1
                while i < len && isIdentPart(chars[i]) { i += 1 }
                tokens.append(Token(kind: .ident, text: String(chars[start..<i]), start: start, end: i, line: line))
                continue
            }

            // Parentheses (tracking statement-header `if (...)` / `while (...)` for regex disambiguation)
            if ch == "(" {
                let isHeader = tokens.last.map { $0.kind == .ident && stmtHeaderKeywords.contains($0.text) } ?? false
                parenIsStmtHeader.append(isHeader)
                tokens.append(Token(kind: .punct, text: "(", start: i, end: i + 1, line: line))
                i += 1
                continue
            }
            if ch == ")" {
                let isHeader = parenIsStmtHeader.popLast() ?? false
                tokens.append(Token(kind: .punct, text: isHeader ? ")stmt" : ")", start: i, end: i + 1, line: line))
                i += 1
                continue
            }

            // Multi-char operators
            if let next {
                let two = "\(ch)\(next)"
                if i + 2 < len {
                    let three = "\(two)\(chars[i + 2])"
                    if three == "===" || three == "!==" || three == ">>>" {
                        tokens.append(Token(kind: .punct, text: three, start: i, end: i + 3, line: line))
                        i += 3
                        continue
                    }
                }
                if two == "=>" || two == "?." || two == "++" || two == "--" || two == "&&" || two == "||"
                    || two == "??" || two == "==" || two == "!=" || two == "<=" || two == ">="
                    || two == "+=" || two == "-=" || two == "*=" || two == "/=" || two == "%="
                    || two == "<<" || two == ">>"
                {
                    tokens.append(Token(kind: .punct, text: two, start: i, end: i + 2, line: line))
                    i += 2
                    continue
                }
            }

            tokens.append(Token(kind: .punct, text: String(ch), start: i, end: i + 1, line: line))
            i += 1
        }
        return tokens
    }
}
