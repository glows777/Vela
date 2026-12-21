import Foundation

// MARK: - Word & Line Diff Engine for Intelligent UI `<Diff>` Primitive

public enum IntelligentUIDiffSegment: Sendable, Equatable {
    case equal(String)
    case delete(String)
    case insert(String)
}

public enum IntelligentUIDiffEngine {
    private static let maxDPProduct = 80_000

    /// Computes a word-preserving diff (retaining original whitespace) for prose revisions.
    public static func diffWords(before: String, after: String) -> [IntelligentUIDiffSegment] {
        if before == after {
            return before.isEmpty ? [] : [.equal(before)]
        }
        let a = tokenizeWords(before)
        let b = tokenizeWords(after)
        return coalesceWordEdits(mergeAdjacent(diffTokens(a, b)))
    }

    /// Computes a line-oriented diff for multi-line snippets.
    public static func diffLines(before: String, after: String) -> [IntelligentUIDiffSegment] {
        if before == after {
            return before.isEmpty ? [] : [.equal(before)]
        }
        let a = before.isEmpty ? [] : before.components(separatedBy: "\n")
        let b = after.isEmpty ? [] : after.components(separatedBy: "\n")
        return diffTokens(a, b)
    }

    private static func tokenizeWords(_ text: String) -> [String] {
        guard !text.isEmpty else { return [] }
        var tokens: [String] = []
        var current = ""
        var inWhitespace = text.first?.isWhitespace == true

        for ch in text {
            let ws = ch.isWhitespace
            if ws != inWhitespace {
                if !current.isEmpty {
                    tokens.append(current)
                    current = ""
                }
                inWhitespace = ws
            }
            current.append(ch)
        }
        if !current.isEmpty {
            tokens.append(current)
        }
        return tokens
    }

    private static func diffTokens(_ a: [String], _ b: [String]) -> [IntelligentUIDiffSegment] {
        var prefixLen = 0
        let minCount = min(a.count, b.count)
        while prefixLen < minCount, a[prefixLen] == b[prefixLen] {
            prefixLen += 1
        }

        var suffixLen = 0
        while suffixLen < (minCount - prefixLen),
            a[a.count - 1 - suffixLen] == b[b.count - 1 - suffixLen]
        {
            suffixLen += 1
        }

        var result: [IntelligentUIDiffSegment] = []
        for idx in 0..<prefixLen {
            result.append(.equal(a[idx]))
        }

        let midA = Array(a[prefixLen..<(a.count - suffixLen)])
        let midB = Array(b[prefixLen..<(b.count - suffixLen)])

        if midA.isEmpty {
            for item in midB { result.append(.insert(item)) }
        } else if midB.isEmpty {
            for item in midA { result.append(.delete(item)) }
        } else if midA.count * midB.count > maxDPProduct {
            for item in midA { result.append(.delete(item)) }
            for item in midB { result.append(.insert(item)) }
        } else {
            result.append(contentsOf: computeLCSDiff(midA, midB))
        }

        for idx in (a.count - suffixLen)..<a.count {
            result.append(.equal(a[idx]))
        }
        return result
    }

    private static func computeLCSDiff(_ a: [String], _ b: [String]) -> [IntelligentUIDiffSegment] {
        let m = a.count
        let n = b.count
        let rowStride = n + 1
        var dp = Array(repeating: 0, count: (m + 1) * rowStride)

        for i in stride(from: m - 1, through: 0, by: -1) {
            for j in stride(from: n - 1, through: 0, by: -1) {
                if a[i] == b[j] {
                    dp[i * rowStride + j] = dp[(i + 1) * rowStride + (j + 1)] + 1
                } else {
                    dp[i * rowStride + j] = max(dp[(i + 1) * rowStride + j], dp[i * rowStride + (j + 1)])
                }
            }
        }

        var out: [IntelligentUIDiffSegment] = []
        var i = 0
        var j = 0
        while i < m && j < n {
            if a[i] == b[j] {
                out.append(.equal(a[i]))
                i += 1
                j += 1
            } else if dp[(i + 1) * rowStride + j] >= dp[i * rowStride + (j + 1)] {
                out.append(.delete(a[i]))
                i += 1
            } else {
                out.append(.insert(b[j]))
                j += 1
            }
        }
        while i < m {
            out.append(.delete(a[i]))
            i += 1
        }
        while j < n {
            out.append(.insert(b[j]))
            j += 1
        }
        return out
    }

    private static func mergeAdjacent(_ segments: [IntelligentUIDiffSegment]) -> [IntelligentUIDiffSegment] {
        var merged: [IntelligentUIDiffSegment] = []
        for seg in segments {
            guard let last = merged.last else {
                merged.append(seg)
                continue
            }
            switch (last, seg) {
            case (.equal(let lhs), .equal(let rhs)):
                merged[merged.count - 1] = .equal(lhs + rhs)
            case (.delete(let lhs), .delete(let rhs)):
                merged[merged.count - 1] = .delete(lhs + rhs)
            case (.insert(let lhs), .insert(let rhs)):
                merged[merged.count - 1] = .insert(lhs + rhs)
            default:
                merged.append(seg)
            }
        }
        return merged
    }

    /// Bridges whitespace-only `.equal` islands sitting between edits and groups each
    /// contiguous edit run into deletes followed by inserts for readable prose diffs.
    private static func coalesceWordEdits(_ segments: [IntelligentUIDiffSegment]) -> [IntelligentUIDiffSegment] {
        var expanded: [IntelligentUIDiffSegment] = []
        for idx in segments.indices {
            let seg = segments[idx]
            if case .equal(let str) = seg,
                str.allSatisfy(\.isWhitespace),
                idx > 0,
                idx + 1 < segments.count
            {
                let prevIsEdit: Bool = if case .equal = segments[idx - 1] { false } else { true }
                let nextIsEdit: Bool = if case .equal = segments[idx + 1] { false } else { true }
                if prevIsEdit && nextIsEdit {
                    expanded.append(.delete(str))
                    expanded.append(.insert(str))
                    continue
                }
            }
            expanded.append(seg)
        }

        var grouped: [IntelligentUIDiffSegment] = []
        var pendingDeletes = ""
        var pendingInserts = ""
        func flushEdits() {
            if !pendingDeletes.isEmpty {
                grouped.append(.delete(pendingDeletes))
                pendingDeletes = ""
            }
            if !pendingInserts.isEmpty {
                grouped.append(.insert(pendingInserts))
                pendingInserts = ""
            }
        }

        for seg in expanded {
            switch seg {
            case .equal(let str):
                flushEdits()
                grouped.append(.equal(str))
            case .delete(let str):
                pendingDeletes.append(str)
            case .insert(let str):
                pendingInserts.append(str)
            }
        }
        flushEdits()
        return mergeAdjacent(grouped)
    }
}
