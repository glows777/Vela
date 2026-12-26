import Foundation

// MARK: - Smooth `ByWord` Locked-Rate Streaming Reveal Pacer & Search Highlight Spans
// Exact Swift port of Desktop's `apps/desktop/src/renderer/herdr/streaming-reveal-pacer.ts`
// (Alma MIT `ByWord` locked-rate algorithm) and `palette-agent-search.tsx` highlight spans.

/// Pure deterministic `ByWord` locked-rate reveal pacer:
/// - Inter-burst gap EMA (`gap <= 1000ms`: `gap = (gap * 2 + g) / 3`)
/// - Locked linear burst rate `rate = backlog / clamp(gap, catchUpMs, maxGapMs)`
///   with floor `>= 240` chars/sec when `over == catchUpMs`
/// - Word-snap overdraft carry deduction (`carry -= max(next - shown, n)`)
/// - `ByWord` snapping: Latin words + trailing whitespace; CJK ideographs & kana stand alone;
///   grapheme-cluster and inline `[label](url)` link-safe boundaries.
public struct StreamingRevealPacer: Sendable {
    public static let defaultCatchUpMs: Double = 220
    public static let defaultMaxGapMs: Double = 1_000
    public static let defaultMinCatchUpRateCps: Double = 240
    private static let maxFrameDtMs: Double = 100
    private static let clampedFrameDtMs: Double = 16
    private static let maxInlineLinkLookahead = 240

    private let catchUpMs: Double
    private let minCatchUpRateCps: Double
    private let maxGapMs: Double
    private let initialWordPaint: Bool

    private var targetStr: String
    private var targetScalars: [Unicode.Scalar]
    private var shown: Int
    private var carry: Double = 0
    private var clockMs: Double = 0
    private var arrivedMs: Double?
    private var gapMs: Double = 0
    private var lockedRateCps: Double = 0
    private var doneAtMs: Double?
    private var doneRateCps: Double = 0
    private var streaming = false

    public init(
        initialText: String = "",
        catchUpMs: Double = StreamingRevealPacer.defaultCatchUpMs,
        minCatchUpRateCps: Double = StreamingRevealPacer.defaultMinCatchUpRateCps,
        maxGapMs: Double = StreamingRevealPacer.defaultMaxGapMs,
        initialWordPaint: Bool = true
    ) {
        self.catchUpMs = max(1, catchUpMs)
        self.minCatchUpRateCps = max(1, minCatchUpRateCps)
        self.maxGapMs = max(self.catchUpMs, maxGapMs)
        self.initialWordPaint = initialWordPaint
        self.targetStr = initialText
        self.targetScalars = Array(initialText.unicodeScalars)
        self.shown = self.targetScalars.count
    }

    public var targetText: String { targetStr }
    public var targetLength: Int { targetScalars.count }
    public var revealedLength: Int { min(shown, targetScalars.count) }
    public var currentRateCps: Double { lockedRateCps }
    public var estimatedGapMs: Double { gapMs }
    public var isAnimating: Bool { shown < targetScalars.count }

    public var currentText: String {
        let len = revealedLength
        if len >= targetScalars.count { return targetStr }
        if len <= 0 { return "" }
        return String(String.UnicodeScalarView(targetScalars[..<len]))
    }

    public mutating func reset(
        _ initialText: String = "",
        nowMs: Double? = nil,
        streaming: Bool = false
    ) {
        if let nowMs, nowMs.isFinite {
            clockMs = max(clockMs, nowMs)
        }
        targetStr = initialText
        targetScalars = Array(initialText.unicodeScalars)
        shown = targetScalars.count
        carry = 0
        gapMs = 0
        lockedRateCps = 0
        doneAtMs = nil
        doneRateCps = 0
        self.streaming = streaming
        arrivedMs = (streaming && !targetScalars.isEmpty) ? clockMs : nil
    }

    @discardableResult
    public mutating func snap() -> String {
        shown = targetScalars.count
        carry = 0
        lockedRateCps = 0
        doneAtMs = nil
        doneRateCps = 0
        return targetStr
    }

    public mutating func setTarget(
        _ text: String,
        snap: Bool = false,
        streaming: Bool = false,
        nowMs: Double? = nil
    ) {
        if let nowMs, nowMs.isFinite {
            clockMs = max(clockMs, nowMs)
        }
        if snap {
            reset(text, nowMs: nowMs, streaming: false)
            return
        }
        if text == targetStr {
            if self.streaming && !streaming {
                self.streaming = false
                lockedRateCps = 0
                carry = min(carry, 0)
            } else {
                self.streaming = streaming
            }
            return
        }

        let prevLen = targetScalars.count
        let wasIdle = shown >= prevLen
        let nextScalars = Array(text.unicodeScalars)
        var base = shown
        var edited = false

        // Keep revealed prefix intact if the new target extends it; otherwise align to common prefix.
        let maxPrefix = min(base, nextScalars.count)
        var common = 0
        while common < maxPrefix && targetScalars[common] == nextScalars[common] {
            common += 1
        }
        if common < base {
            base = Self.safeRevealBoundary(scalars: nextScalars, targetIndex: common)
            edited = true
        }

        if base == 0 && initialWordPaint {
            if let firstNonWs = nextScalars.firstIndex(where: { !Self.isWordGap($0) }) {
                base = Self.snapWordRevealBoundary(
                    scalars: nextScalars,
                    targetIndex: firstNonWs + 1,
                    limit: nextScalars.count
                )
            }
        }

        let isBurst = streaming && !edited && nextScalars.count > prevLen
        if isBurst {
            if let arrived = arrivedMs {
                let g = max(0, clockMs - arrived)
                if g <= maxGapMs {
                    gapMs = gapMs == 0 ? g : (gapMs * 2 + g) / 3
                }
            }
            arrivedMs = clockMs
            lockedRateCps = 0
        } else if !streaming {
            arrivedMs = nil
            gapMs = 0
            lockedRateCps = 0
        } else if edited {
            arrivedMs = clockMs
            gapMs = 0
            lockedRateCps = 0
        }

        if edited {
            carry = 0
        } else if wasIdle && carry < 0, let doneAt = doneAtMs {
            let idleSec = max(0, clockMs - doneAt) / 1_000
            carry = min(0, carry + doneRateCps * idleSec)
        }

        doneAtMs = nil
        doneRateCps = 0
        self.streaming = streaming
        targetStr = text
        targetScalars = nextScalars
        shown = min(base, nextScalars.count)
    }

    @discardableResult
    public mutating func step(dtMs: Double) -> (text: String, revealedLen: Int, done: Bool) {
        let rawDtMs = max(0, dtMs)
        clockMs += rawDtMs
        let target = targetScalars.count
        if shown >= target {
            carry = min(carry, 0)
            lockedRateCps = 0
            return (targetStr, target, true)
        }
        if rawDtMs == 0 {
            return (currentText, shown, false)
        }

        let effectiveDtMs = rawDtMs > Self.maxFrameDtMs ? Self.clampedFrameDtMs : rawDtMs
        let backlog = Double(target - shown)
        var rate = lockedRateCps
        if rate <= 0 {
            var overMs = catchUpMs
            if streaming && gapMs > catchUpMs {
                overMs = min(gapMs, maxGapMs)
            }
            rate = backlog / (overMs / 1_000)
            if overMs == catchUpMs {
                rate = max(rate, minCatchUpRateCps)
            }
            lockedRateCps = rate
        }

        carry += rate * (effectiveDtMs / 1_000)
        let n = Int(floor(carry))
        if n <= 0 {
            return (currentText, shown, false)
        }

        let candidate = min(shown + n, target)
        let next = Self.snapWordRevealBoundary(scalars: targetScalars, targetIndex: candidate, limit: target)
        carry -= Double(max(next - shown, n))
        if next > shown {
            shown = next
        }
        let done = shown >= target
        if done {
            shown = target
            carry = min(carry, 0)
            doneAtMs = clockMs
            doneRateCps = rate
            lockedRateCps = 0
        }
        return (currentText, shown, done)
    }

    // MARK: - Word & Safe Reveal Boundaries

    /// Returns whether `scalar` stands alone as a `ByWord` reveal unit (Han ideographs, Hiragana, Katakana).
    public static func isStandaloneWordScalar(_ scalar: Unicode.Scalar) -> Bool {
        let v = scalar.value
        if v < 0x2E80 { return false }
        if v == 0x30FC || v == 0xFF70 { return true }
        return (0x3040...0x309F).contains(v) // Hiragana
            || (0x30A0...0x30FF).contains(v) // Katakana
            || (0x3400...0x4DBF).contains(v) // CJK Ext A
            || (0x4E00...0x9FFF).contains(v) // CJK Unified Ideographs
            || (0xF900...0xFAFF).contains(v) // CJK Compatibility
            || (0x20000...0x2FA1F).contains(v) // CJK Ext B..F
    }

    /// Snaps a scalar index forward to a `ByWord` boundary (Latin words + spaces, standalone CJK,
    /// grapheme/ZWJ safe, never flashing partial inline `[label](url)` links).
    public static func snapWordRevealBoundary(in text: String, targetIndex: Int) -> Int {
        let scalars = Array(text.unicodeScalars)
        return snapWordRevealBoundary(scalars: scalars, targetIndex: targetIndex, limit: scalars.count)
    }

    private static func snapWordRevealBoundary(
        scalars: [Unicode.Scalar],
        targetIndex: Int,
        limit: Int
    ) -> Int {
        let target = max(0, min(scalars.count, limit))
        var idx = max(0, min(target, targetIndex))
        if idx == 0 || idx >= target { return idx }

        let prev = scalars[idx - 1]
        if isWordGap(prev) || isStandaloneWordScalar(prev) {
            while idx < target && isWordGap(scalars[idx]) { idx += 1 }
        } else {
            while idx < target && !isWordGap(scalars[idx]) {
                if isStandaloneWordScalar(scalars[idx]) { break }
                idx += 1
            }
            while idx < target && isWordGap(scalars[idx]) { idx += 1 }
        }

        let safe = min(target, safeRevealBoundary(scalars: scalars, targetIndex: idx))
        var finalIdx = safe
        if finalIdx > idx {
            while finalIdx < target && isWordGap(scalars[finalIdx]) {
                finalIdx += 1
            }
        }
        return finalIdx
    }

    private static func safeRevealBoundary(scalars: [Unicode.Scalar], targetIndex: Int) -> Int {
        var idx = max(0, min(scalars.count, targetIndex))
        if idx == 0 || idx >= scalars.count { return idx }

        // Keep Regional Indicator flag pairs intact.
        if isRegionalIndicator(scalars[idx]) {
            var count = 0
            var pos = idx - 1
            while pos >= 0 && isRegionalIndicator(scalars[pos]) {
                count += 1
                pos -= 1
            }
            if count % 2 == 1 {
                idx = min(scalars.count, idx + 1)
            }
        }

        // Keep combining marks, variation selectors, skin-tone modifiers, and ZWJ chains intact.
        while idx < scalars.count {
            let v = scalars[idx].value
            if (0x0300...0x036F).contains(v)
                || (0xFE00...0xFE0F).contains(v)
                || (0x1F3FB...0x1F3FF).contains(v)
            {
                idx += 1
                continue
            }
            if v == 0x200D {
                idx += 1
                if idx < scalars.count { idx += 1 }
                continue
            }
            break
        }

        // Never flash half-open `](https://...` while revealing a complete inline `[label](url)`.
        var lineStart = idx
        while lineStart > 0 && scalars[lineStart - 1] != "\n" {
            lineStart -= 1
        }
        if let openUrl = findLastBracketParen(in: scalars, from: lineStart, upTo: idx),
            findLastChar("[", in: scalars, from: lineStart, upTo: openUrl) != nil
        {
            let maxClose = min(scalars.count, openUrl + 2 + maxInlineLinkLookahead)
            var scan = openUrl + 2
            var foundClose: Int?
            while scan < maxClose {
                let s = scalars[scan]
                if s == ")" {
                    foundClose = scan
                    break
                }
                if isWordGap(s) { break }
                scan += 1
            }
            if let close = foundClose, close >= idx {
                idx = close + 1
            }
        }

        return idx
    }

    private static func findLastBracketParen(in scalars: [Unicode.Scalar], from start: Int, upTo end: Int) -> Int? {
        guard end - start >= 2 else { return nil }
        var i = end - 2
        while i >= start {
            if scalars[i] == "]" && scalars[i + 1] == "(" {
                return i
            }
            if i == start { break }
            i -= 1
        }
        return nil
    }

    private static func findLastChar(_ ch: Unicode.Scalar, in scalars: [Unicode.Scalar], from start: Int, upTo end: Int) -> Int? {
        guard end > start else { return nil }
        var i = end - 1
        while i >= start {
            if scalars[i] == ch { return i }
            if i == start { break }
            i -= 1
        }
        return nil
    }

    private static func isWordGap(_ s: Unicode.Scalar) -> Bool {
        s == " " || s == "\n" || s == "\r" || s == "\t"
    }

    private static func isRegionalIndicator(_ s: Unicode.Scalar) -> Bool {
        (0x1F1E6...0x1F1FF).contains(s.value)
    }
}

// MARK: - Cross-Machine Transcript Search Helpers

public struct HerdrSearchHighlightSpan: Sendable, Equatable, Identifiable {
    public var id: Int
    public var text: String
    public var isMatch: Bool

    public init(id: Int, text: String, isMatch: Bool) {
        self.id = id
        self.text = text
        self.isMatch = isMatch
    }
}

public enum HerdrTranscriptSearchHelpers {
    /// Returns true when the query is ready to trigger a remote `searchTranscripts` RPC
    /// (>= 2 characters, or >= 1 CJK character, matching Desktop `shouldSearchAgentChats`).
    public static func shouldSearch(_ rawQuery: String) -> Bool {
        let trimmed = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if trimmed.count >= 2 { return true }
        return trimmed.unicodeScalars.contains { scalar in
            let v = scalar.value
            return (0x3400...0x9FFF).contains(v)
                || (0x3040...0x30FF).contains(v)
                || (0xAC00...0xD7AF).contains(v)
        }
    }

    /// Splits a search snippet into plain and matched spans (case- and diacritic-insensitive).
    public static func splitHighlightSpans(text: String, query: String) -> [HerdrSearchHighlightSpan] {
        guard !text.isEmpty else { return [] }
        let terms = query
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(whereSeparator: \.isWhitespace)
            .map(String.init)
            .filter { !$0.isEmpty }
        guard !terms.isEmpty else {
            return [HerdrSearchHighlightSpan(id: 0, text: text, isMatch: false)]
        }

        var ranges: [Range<String.Index>] = []
        for term in terms {
            var searchStart = text.startIndex
            while searchStart < text.endIndex,
                let found = text.range(
                    of: term,
                    options: [.caseInsensitive, .diacriticInsensitive],
                    range: searchStart..<text.endIndex
                )
            {
                ranges.append(found)
                searchStart = found.upperBound
            }
        }
        guard !ranges.isEmpty else {
            return [HerdrSearchHighlightSpan(id: 0, text: text, isMatch: false)]
        }

        ranges.sort { a, b in
            a.lowerBound != b.lowerBound ? a.lowerBound < b.lowerBound : a.upperBound > b.upperBound
        }
        var merged: [Range<String.Index>] = []
        for range in ranges {
            if let last = merged.last, range.lowerBound <= last.upperBound {
                merged[merged.count - 1] = last.lowerBound..<max(last.upperBound, range.upperBound)
            } else {
                merged.append(range)
            }
        }

        var out: [HerdrSearchHighlightSpan] = []
        var cursor = text.startIndex
        var nextId = 0
        for range in merged {
            if range.lowerBound > cursor {
                out.append(HerdrSearchHighlightSpan(id: nextId, text: String(text[cursor..<range.lowerBound]), isMatch: false))
                nextId += 1
            }
            out.append(HerdrSearchHighlightSpan(id: nextId, text: String(text[range]), isMatch: true))
            nextId += 1
            cursor = range.upperBound
        }
        if cursor < text.endIndex {
            out.append(HerdrSearchHighlightSpan(id: nextId, text: String(text[cursor..<text.endIndex]), isMatch: false))
        }
        return out
    }
}
