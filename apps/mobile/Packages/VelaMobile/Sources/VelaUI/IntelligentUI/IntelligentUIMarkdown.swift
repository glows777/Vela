import Foundation

// MARK: - `<Markdown>` Link Sanitizer (platform-neutral, unit-tested on macOS)

/// Collapses non-allowlisted links in sandbox-produced Markdown to their plain label so
/// `<Markdown>` matches Desktop, where only `http:` / `https:` links are interactive and every
/// other scheme or relative path renders as inert text. iOS additionally keeps `mailto:`.
///
/// This is a display-level pass: the security guarantees live in `VelaUiMarkdownView`
/// (an `openURL` allowlist guard and an image loader that never fetches). Raw HTML is left
/// alone because the Markdown parser already shows it as literal text. Fenced code blocks and
/// inline code spans pass through byte-for-byte.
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

    // MARK: - Links

    private static let maskOpen: Character = "\u{E000}"
    private static let maskClose: Character = "\u{E001}"

    // Code spans never cross a blank line (CommonMark ends them at the paragraph).
    private static let codeSpanRegex = try! NSRegularExpression(
        pattern: #"(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\1(?!`)"#
    )
    // `[label](destination "title")` with up to two levels of balanced parentheses.
    // A leading `!` (image) is left to the image loader in `VelaUiMarkdownView`.
    private static let inlineLinkRegex = try! NSRegularExpression(
        pattern: #"(?<!!)\[((?:[^\[\]]|\[[^\[\]]*\])*)\]\(\s*(<[^<>\n]*>|(?:[^()\s]|\((?:[^()\s]|\([^()\s]*\))*\))*)(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)"#
    )
    private static let referenceDefinitionRegex = try! NSRegularExpression(
        pattern: #"(?m)^ {0,3}\[[^\[\]\n]+\]:\s*(<[^<>\n]*>|\S+)[^\n]*"#
    )
    private static let schemeAutolinkRegex = try! NSRegularExpression(
        pattern: #"<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\s]*)>"#
    )

    private static func sanitizeProse(_ chunk: String) -> String {
        // Drop any pre-existing mask characters so masks cannot be forged.
        let input = chunk.filter { $0 != maskOpen && $0 != maskClose }
        var spans: [String] = []
        var text = replace(codeSpanRegex, in: input) { match, ns in
            spans.append(ns.substring(with: match.range))
            return "\(maskOpen)\(spans.count - 1)\(maskClose)"
        }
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
import Textual
import VelaProtocol

// MARK: - `<Markdown>` Native View

/// Image loader for sandboxed `<Markdown>`: refuses every URL before any I/O, so whatever the
/// parser recognizes as an image never reaches the network and stays as its alt text.
struct VelaUiBlockedImageLoader: AttachmentLoader {
    struct Blocked: Error {}

    /// Never constructed; only satisfies `AttachmentLoader.Attachment`.
    struct NoAttachment: Textual.Attachment {
        var description: String { "" }
        var body: some View { EmptyView() }
        func sizeThatFits(_: ProposedViewSize, in _: TextEnvironmentValues) -> CGSize { .zero }
    }

    func attachment(
        for url: URL,
        text: String,
        environment: ColorEnvironmentValues
    ) async throws -> NoAttachment {
        throw Blocked()
    }
}

/// Reactive prose primitive: Markdown rendered through the chat `VelaMarkdownView` (Textual)
/// with semantic tone tinting and `size="sm"`, zero image loads, and an `openURL` allowlist.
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
            .textual.imageAttachmentLoader(VelaUiBlockedImageLoader())
            .environment(\.openURL, OpenURLAction { url in
                VelaUiMarkdownSanitizer.isAllowedLink(url.absoluteString) ? .systemAction : .discarded
            })
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
#endif
