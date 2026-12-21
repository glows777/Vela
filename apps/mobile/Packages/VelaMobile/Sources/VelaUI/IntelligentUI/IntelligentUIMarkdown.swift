import Foundation

// MARK: - `<Markdown>` Primitive Sanitizer (platform-neutral, unit-tested on macOS)

/// Neutralizes the parts of sandbox-produced Markdown that could reach outside the
/// Intelligent UI sandbox before it is handed to the native Markdown renderer:
///
/// - images (`![alt](url)`, `![alt][ref]`) collapse to their alt text (zero remote loads);
/// - inline links, autolinks, and reference definitions keep only `http:`, `https:`,
///   and `mailto:` destinations; every other scheme or relative path becomes plain text;
/// - raw HTML tags and comments are removed.
///
/// Fenced code blocks and inline code spans pass through byte-for-byte, so code samples,
/// nested `vela-ui` fences, and math stay intact (and are never executed or recursed into).
public enum VelaUiMarkdownSanitizer {
    static let allowedLinkSchemes: Set<String> = ["http", "https", "mailto"]

    public static func sanitize(_ raw: String) -> String {
        var output: [String] = []
        var prose: [Substring] = []
        var fence: (marker: Character, length: Int)?

        func flushProse() {
            guard !prose.isEmpty else { return }
            output.append(sanitizeProse(prose.joined(separator: "\n")))
            prose.removeAll()
        }

        for line in raw.split(separator: "\n", omittingEmptySubsequences: false) {
            if let active = fence {
                output.append(String(line))
                if isFenceClose(line, marker: active.marker, length: active.length) {
                    fence = nil
                }
            } else if let opened = fenceOpen(line) {
                flushProse()
                fence = opened
                output.append(String(line))
            } else {
                prose.append(line)
            }
        }
        flushProse()
        return output.joined(separator: "\n")
    }

    /// True when `destination` is an absolute `http:`, `https:`, or `mailto:` URL.
    public static func isAllowedLink(_ destination: String) -> Bool {
        var dest = destination.trimmingCharacters(in: .whitespacesAndNewlines)
        if dest.hasPrefix("<"), dest.hasSuffix(">") {
            dest = String(dest.dropFirst().dropLast())
        }
        guard let colon = dest.firstIndex(of: ":") else { return false }
        let scheme = dest[..<colon]
        guard scheme.range(of: "^[A-Za-z][A-Za-z0-9+.-]*$", options: .regularExpression) != nil else {
            return false
        }
        return allowedLinkSchemes.contains(scheme.lowercased())
    }

    // MARK: - Fences

    private static func fenceOpen(_ line: Substring) -> (marker: Character, length: Int)? {
        let trimmed = line.drop { $0 == " " }
        guard line.count - trimmed.count <= 3, let marker = trimmed.first, marker == "`" || marker == "~" else {
            return nil
        }
        let length = trimmed.prefix { $0 == marker }.count
        guard length >= 3 else { return nil }
        if marker == "`", trimmed.dropFirst(length).contains("`") { return nil }
        return (marker, length)
    }

    private static func isFenceClose(_ line: Substring, marker: Character, length: Int) -> Bool {
        let trimmed = line.drop { $0 == " " }
        guard line.count - trimmed.count <= 3 else { return false }
        let run = trimmed.prefix { $0 == marker }.count
        guard run >= length else { return false }
        return trimmed.dropFirst(run).allSatisfy { $0 == " " || $0 == "\t" || $0 == "\r" }
    }

    // MARK: - Prose

    private static let maskOpen: Character = "\u{E000}"
    private static let maskClose: Character = "\u{E001}"

    // One or two levels of balanced parentheses inside a link destination.
    private static let destination = #"\s*(<[^<>\n]*>|(?:[^()\s]|\((?:[^()\s]|\([^()\s]*\))*\))*)(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*"#
    private static let label = #"((?:[^\[\]]|\[[^\[\]]*\])*)"#

    private static let codeSpanRegex = try! NSRegularExpression(
        pattern: #"(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)"#
    )
    private static let inlineImageRegex = try! NSRegularExpression(
        pattern: #"!\["# + label + #"\]\("# + destination + #"\)"#
    )
    private static let otherImageRegex = try! NSRegularExpression(
        pattern: #"!\["# + label + #"\](?:\[[^\[\]]*\])?"#
    )
    private static let inlineLinkRegex = try! NSRegularExpression(
        pattern: #"\["# + label + #"\]\("# + destination + #"\)"#
    )
    private static let referenceDefinitionRegex = try! NSRegularExpression(
        pattern: #"(?m)^ {0,3}\[[^\[\]\n]+\]:\s*(<[^<>\n]*>|\S+)[^\n]*"#
    )
    private static let schemeAutolinkRegex = try! NSRegularExpression(
        pattern: #"<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\s]*)>"#
    )
    private static let htmlRegex = try! NSRegularExpression(
        pattern: #"<!--[\s\S]*?-->|</?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?/?>"#
    )

    private static func sanitizeProse(_ chunk: String) -> String {
        // Drop any pre-existing mask characters so masks cannot be forged.
        let input = chunk.filter { $0 != maskOpen && $0 != maskClose }
        var spans: [String] = []
        var text = replace(codeSpanRegex, in: input) { match, ns in
            spans.append(ns.substring(with: match.range))
            return "\(maskOpen)\(spans.count - 1)\(maskClose)"
        }

        text = replace(inlineImageRegex, in: text) { match, ns in ns.substring(with: match.range(at: 1)) }
        text = replace(otherImageRegex, in: text) { match, ns in ns.substring(with: match.range(at: 1)) }
        text = replace(inlineLinkRegex, in: text) { match, ns in
            isAllowedLink(ns.substring(with: match.range(at: 2)))
                ? ns.substring(with: match.range)
                : ns.substring(with: match.range(at: 1))
        }
        text = replace(referenceDefinitionRegex, in: text) { match, ns in
            isAllowedLink(ns.substring(with: match.range(at: 1))) ? ns.substring(with: match.range) : ""
        }
        text = replace(schemeAutolinkRegex, in: text) { match, ns in
            let target = ns.substring(with: match.range(at: 1))
            return isAllowedLink(target) ? ns.substring(with: match.range) : target
        }
        text = replace(htmlRegex, in: text) { _, _ in "" }

        return restoreMasks(text, spans: spans)
    }

    private static func restoreMasks(_ text: String, spans: [String]) -> String {
        guard !spans.isEmpty else { return text }
        var result = ""
        var index = text.startIndex
        while index < text.endIndex {
            let ch = text[index]
            if ch == maskOpen, let close = text[index...].firstIndex(of: maskClose),
               let slot = Int(text[text.index(after: index)..<close]), spans.indices.contains(slot) {
                result += spans[slot]
                index = text.index(after: close)
            } else {
                result.append(ch)
                index = text.index(after: index)
            }
        }
        return result
    }

    private static func replace(
        _ regex: NSRegularExpression,
        in text: String,
        _ transform: (NSTextCheckingResult, NSString) -> String
    ) -> String {
        let ns = text as NSString
        var result = ""
        var cursor = 0
        for match in regex.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            result += ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
            result += transform(match, ns)
            cursor = match.range.location + match.range.length
        }
        result += ns.substring(from: cursor)
        return result
    }
}

#if os(iOS)
import SwiftUI
import VelaProtocol

// MARK: - `<Markdown>` Native View

/// Reactive prose primitive: sanitized Markdown rendered through the chat `VelaMarkdownView`
/// (Textual) with semantic tone tinting, `size="sm"`, and an `openURL` allowlist guard.
struct VelaUiMarkdownView: View {
    let node: VelaUiNode
    let palette: VelaUiPalette
    let textSize: ChatTextSize

    var body: some View {
        let source = node.textContent.isEmpty ? (node.props["content"]?.stringValue ?? "") : node.textContent
        if !source.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let tone = velaUiTone(node.props["tone"]?.stringValue)
            let small = node.props["size"]?.stringValue == "sm"
            VelaMarkdownView(
                markdown: VelaUiMarkdownSanitizer.sanitize(source),
                textSize: textSize,
                foreground: palette.foreground(for: tone),
                pointSize: small ? max(11, textSize.pointSize - 2) : nil
            )
            .environment(\.openURL, OpenURLAction { url in
                VelaUiMarkdownSanitizer.isAllowedLink(url.absoluteString) ? .systemAction : .discarded
            })
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
#endif
