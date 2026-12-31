import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("iOS 26 Artifacts Safety, Card Extraction, Safe Markdown Guard & Numeric Overflow Guards")
struct ArtifactSafetyAndExtractionTests {
    private func makeLargeHtml(cardCount: Int) -> String {
        var html = "<!doctype html>\n<html><head><title>Release Prototype</title></head><body>\n"
        for i in 0..<cardCount {
            html += "<article class=\"card\" data-id=\"\(i)\"><h2>Card \(i)</h2><button onclick=\"pick(\(i))\">Open</button></article>\n"
        }
        html += "</body></html>"
        return html
    }

    @Test("ArtifactContentSplitter extracts substantial HTML, SVG, JSX, TSX, and Mermaid fences with H1-aligned metadata")
    func extractsSubstantialInlineArtifacts() throws {
        let html = makeLargeHtml(cardCount: 150)
        let svg = """
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120">
          <title>Architecture Diagram</title>
          <rect x="8" y="8" width="224" height="104" rx="12" fill="#fff"/>
        </svg>
        """
        let jsx = """
        import { useState } from 'react'
        export default function ReleaseCounter() {
          const [n, setN] = useState(0)
          return (
            <div>
              <h1>Count: {n}</h1>
              <button onClick={() => setN(n + 1)}>Increment</button>
            </div>
          )
        }
        """
        let mermaid = """
        %% title: Sync Pipeline
        flowchart LR
          A[Host] --> B[Bridge]
          B --> C[iOS]
        """

        let md = """
        Summary intro.

        ```html
        \(html)
        ```

        ```svg
        \(svg)
        ```

        ```tsx
        \(jsx)
        ```

        ```mermaid
        \(mermaid)
        ```

        Closing note.
        """

        let parts = ArtifactContentSplitter.split(md, baseId: "t1:md:0", isStreaming: false)
        let cards = parts.compactMap { part -> CanonicalArtifactCard? in
            if case .artifactCard(let card) = part { return card }
            return nil
        }

        #expect(cards.count == 4)

        #expect(cards[0].kind == .html)
        #expect(cards[0].title == "Release Prototype")
        #expect(cards[0].language == "html")
        #expect(cards[0].lineCount > 100)
        #expect(cards[0].byteLength == html.utf8.count)
        #expect(cards[0].isStreaming == false)

        #expect(cards[1].kind == .svg)
        #expect(cards[1].title == "Architecture Diagram")
        #expect(cards[1].language == "svg")

        #expect(cards[2].kind == .tsx)
        #expect(cards[2].title == "Release Counter")
        #expect(cards[2].language == "tsx")

        #expect(cards[3].kind == .mermaid)
        #expect(cards[3].title == "Sync Pipeline")
        #expect(cards[3].language == "mermaid")

        // Surrounding markdown prose stays intact.
        let markdownChunks = parts.compactMap { part -> String? in
            if case .markdown(let text) = part { return text }
            return nil
        }
        #expect(markdownChunks.contains(where: { $0.contains("Summary intro.") }))
        #expect(markdownChunks.contains(where: { $0.contains("Closing note.") }))
    }

    @Test("ArtifactContentSplitter extracts unclosed streaming and truncated HTML fences and oversized generic code blocks")
    func extractsStreamingUnclosedAndOversizedCodeBlocks() {
        // 1. Streaming unclosed HTML artifact fence
        let streamingMd = """
        Building preview…

        ```html
        <!doctype html>
        <html>
        <body>
          <h1>Streaming Dashboard</h1>
          <div class="row">partial
        """
        let streamParts = ArtifactContentSplitter.split(streamingMd, baseId: "live:0", isStreaming: true)
        let streamCards = streamParts.compactMap { part -> CanonicalArtifactCard? in
            if case .artifactCard(let card) = part { return card }
            return nil
        }
        #expect(streamCards.count == 1)
        #expect(streamCards[0].kind == .html)
        #expect(streamCards[0].title == "Streaming Dashboard")
        #expect(streamCards[0].isStreaming == true)

        // 2. Settled truncated unclosed HTML artifact fence (still extracted, never dumped to Textual)
        let settledParts = ArtifactContentSplitter.split(streamingMd, baseId: "settled:0", isStreaming: false)
        let settledCards = settledParts.compactMap { part -> CanonicalArtifactCard? in
            if case .artifactCard(let card) = part { return card }
            return nil
        }
        #expect(settledCards.count == 1)
        #expect(settledCards[0].isStreaming == false)

        // 3. Oversized generic JSON code block (> safeInlineCodeMaxLines)
        let bigJsonLines = (0..<80).map { "  \"item_\($0)\": { \"ok\": true, \"ms\": \($0) }," }.joined(separator: "\n")
        let bigJsonMd = "Payload:\n\n```json\n{\n\(bigJsonLines)\n}\n```"
        let jsonParts = ArtifactContentSplitter.split(bigJsonMd, baseId: "json:0", isStreaming: false)
        let jsonCards = jsonParts.compactMap { part -> CanonicalArtifactCard? in
            if case .artifactCard(let card) = part { return card }
            return nil
        }
        #expect(jsonCards.count == 1)
        #expect(jsonCards[0].kind == .code)
        #expect(jsonCards[0].language == "json")
        #expect(jsonCards[0].title == "JSON Code")

        // 4. Small regular Swift snippet stays inline as Markdown
        let smallSwift = "Example:\n\n```swift\nlet x = 1\nprint(x)\n```"
        let swiftParts = ArtifactContentSplitter.split(smallSwift, baseId: "swift:0", isStreaming: false)
        #expect(swiftParts == [.markdown(smallSwift)])
    }

    @Test("ArtifactContentSplitter extracts raw un-fenced HTML and SVG documents")
    func extractsRawUnfencedHtmlAndSvg() {
        let rawHtml = makeLargeHtml(cardCount: 20)
        let md = "Generated output:\n\n\(rawHtml)\n\nFinished."
        let parts = ArtifactContentSplitter.split(md, baseId: "raw:0", isStreaming: false)
        let cards = parts.compactMap { part -> CanonicalArtifactCard? in
            if case .artifactCard(let card) = part { return card }
            return nil
        }
        #expect(cards.count == 1)
        #expect(cards[0].kind == .html)
        #expect(cards[0].title == "Release Prototype")
    }

    @Test("CanonicalTurn.renderSegments consumes host-projected artifact cards and degrades gracefully to plain markdown when displaySegments is nil")
    func hostProjectedArtifactsAndNilDisplaySegmentsFallback() throws {
        let projectedJson = """
        {
          "terminal": "t-artifacts",
          "binding": { "kind": "file", "engine": "claude", "sessionId": "s-1", "source": "/tmp/s.jsonl" },
          "messages": [
            {
              "id": "m-1",
              "sessionId": "t-artifacts",
              "role": "assistant",
              "text": "Created [Q4 Launch Deck](open-artifacts://artifact/art_deck01) and board.",
              "createdAt": "2026-12-26T10:00:00Z"
            }
          ],
          "canonicalTurns": [
            {
              "id": "turn-1",
              "message": {
                "id": "m-1",
                "sessionId": "t-artifacts",
                "role": "assistant",
                "text": "Created [Q4 Launch Deck](open-artifacts://artifact/art_deck01) and board.",
                "createdAt": "2026-12-26T10:00:00Z"
              },
              "mergedMessageIds": ["m-1"],
              "segments": [
                { "kind": "markdown", "id": "m-1:md:0", "text": "Created [Q4 Launch Deck](open-artifacts://artifact/art_deck01) and board." }
              ],
              "displaySegments": [
                { "kind": "prose", "id": "m-1:md:0:prose:0", "markdown": "Created launch deliverables." },
                {
                  "kind": "artifact_card",
                  "id": "mcp:turn-1:tool-mcp",
                  "card": {
                    "artifactId": "mcp:turn-1:tool-mcp",
                    "kind": "mcp-app",
                    "title": "Inspect Metrics",
                    "language": "mcp-app",
                    "lineCount": 1,
                    "byteLength": 17,
                    "mcpServer": "analytics",
                    "mcpTool": "inspect_metrics",
                    "resourceUri": "ui://analytics/dashboard.html"
                  }
                },
                {
                  "kind": "artifact_card",
                  "id": "oa:turn-1:art_deck01",
                  "card": {
                    "artifactId": "oa:turn-1:art_deck01",
                    "kind": "open-artifacts",
                    "title": "Q4 Launch Deck",
                    "language": "artifact",
                    "lineCount": 0,
                    "byteLength": 0,
                    "url": "open-artifacts://artifact/art_deck01"
                  }
                },
                {
                  "kind": "artifact_card",
                  "id": "ws:turn-1:demo/board.html",
                  "card": {
                    "artifactId": "ws:turn-1:demo/board.html",
                    "kind": "html",
                    "title": "board.html",
                    "language": "html",
                    "lineCount": 1,
                    "byteLength": 28,
                    "sourcePath": "demo/board.html"
                  }
                }
              ]
            }
          ],
          "hasEarlier": false,
          "totalLines": 1
        }
        """

        let projectedState = try JSONDecoder().decode(HerdrTranscriptState<ChatMessage>.self, from: Data(projectedJson.utf8))
        let projectedTurn = try #require(projectedState.canonicalTurns?.first)
        let projectedCards = projectedTurn.renderSegments.compactMap { seg -> CanonicalArtifactCard? in
            if case .artifactCard(_, let card) = seg { return card }
            return nil
        }
        #expect(projectedCards.count == 3)
        #expect(projectedCards.first(where: { $0.kind == .mcpApp })?.mcpServer == "analytics")
        #expect(projectedCards.first(where: { $0.kind == .openArtifacts })?.referenceUrl == "open-artifacts://artifact/art_deck01")
        #expect(projectedCards.first(where: { $0.kind == .html })?.workspacePath == "demo/board.html")

        // When `displaySegments == nil`, turns degrade safely to plain prose/steps/images
        // without crashing or invoking the removed offline regex extractor.
        let legacyJson = """
        {
          "terminal": "t-legacy",
          "binding": { "kind": "file", "engine": "claude", "sessionId": "s-2", "source": "/tmp/s2.jsonl" },
          "messages": [
            {
              "id": "m-legacy",
              "sessionId": "t-legacy",
              "role": "assistant",
              "text": "Fallback markdown with [Link](open-artifacts://artifact/art_legacy01).",
              "createdAt": "2026-12-26T10:00:00Z",
              "tools": [
                {
                  "id": "tool-write-html",
                  "name": "write_file",
                  "input": { "path": "demo/board.html", "content": "<!doctype html><h1>Board</h1>" },
                  "status": "done"
                }
              ]
            }
          ],
          "canonicalTurns": [
            {
              "id": "turn-legacy",
              "message": {
                "id": "m-legacy",
                "sessionId": "t-legacy",
                "role": "assistant",
                "text": "Fallback markdown with [Link](open-artifacts://artifact/art_legacy01).",
                "createdAt": "2026-12-26T10:00:00Z",
                "tools": [
                  {
                    "id": "tool-write-html",
                    "name": "write_file",
                    "input": { "path": "demo/board.html", "content": "<!doctype html><h1>Board</h1>" },
                    "status": "done"
                  }
                ]
              },
              "mergedMessageIds": ["m-legacy"],
              "segments": [
                { "kind": "markdown", "id": "m-legacy:md:0", "text": "Fallback markdown with [Link](open-artifacts://artifact/art_legacy01)." }
              ]
            }
          ],
          "hasEarlier": false,
          "totalLines": 1
        }
        """

        let legacyState = try JSONDecoder().decode(HerdrTranscriptState<ChatMessage>.self, from: Data(legacyJson.utf8))
        let legacyTurn = try #require(legacyState.canonicalTurns?.first)
        #expect(legacyTurn.displaySegments == nil)
        let legacyRendered = legacyTurn.renderSegments
        #expect(legacyRendered == [
            .prose(
                id: "m-legacy:md:0",
                markdown: "Fallback markdown with [Link](open-artifacts://artifact/art_legacy01).",
                hasMath: nil
            ),
        ])
    }

    @Test("SafeMarkdownGuard offloads huge high-run prose to compact ArtifactCard, keeps small high-run prose inline, and neutralizes unsafe image/link schemes")
    func safeMarkdownGuardProtectsTextualFromStackOverflowAndUnsafeSchemes() {
        // 1a. Dense 4,000 inline-code runs (~35 KB) -> MUST offload to compact .artifactCard (0 .rich, 0 huge inline stack)
        let denseRuns = (0..<4_000).map { "`t\($0)`" }.joined(separator: " ")
        let denseSegs = SafeMarkdownGuard.prepare(denseRuns, baseId: "dense-turn")
        #expect(denseSegs.count == 1)
        if case .artifactCard(let card)? = denseSegs.first {
            #expect(card.kind == .code)
            #expect(card.language == "text")
            #expect(card.source == denseRuns)
            #expect(card.byteLength == denseRuns.utf8.count)
        } else {
            Issue.record("Expected 4,000-run single line to offload into a compact .artifactCard")
        }

        // 1b. Small dense-run line (<= 1,600 chars, > 120 runs) -> safe inline .plainText (0 .rich)
        let smallDense = (0..<150).map { "`a\($0)`" }.joined(separator: " ")
        let smallDenseSegs = SafeMarkdownGuard.prepare(smallDense)
        #expect(smallDenseSegs.count == 1)
        if case .plainText(let chunk)? = smallDenseSegs.first {
            #expect(chunk.count <= SafeMarkdownGuard.maxInlinePlainTextChars)
        } else {
            Issue.record("Expected compact high-run line to render as bounded .plainText")
        }

        // 2. Unsafe image schemes neutralized; https preserved
        let imgMd = """
        Safe ![ok](https://example.com/ok.png)
        Unsafe1 ![local](file:///etc/passwd)
        Unsafe2 ![art](vela-artifact://deadbeef/index.html)
        Unsafe3 ![oa](open-artifacts://artifact/art_1)
        Unsafe4 ![blob](data:image/svg+xml;base64,PHN2Zz4=)
        Unsafe5 ![streaming](data:image/png;base64,\(String(repeating: "A", count: 40_000))
        """
        let sanitized = SafeMarkdownGuard.sanitizeUnsafeImageSchemes(imgMd)
        #expect(sanitized.contains("![ok](https://example.com/ok.png)"))
        #expect(!sanitized.contains("file:///etc/passwd"))
        #expect(!sanitized.contains("vela-artifact://"))
        #expect(!sanitized.contains("open-artifacts://"))
        #expect(!sanitized.contains("data:image/svg+xml"))
        #expect(!sanitized.contains("data:image/png"))
        #expect(sanitized.contains("local"))
        #expect(sanitized.contains("art"))
        #expect(sanitized.contains("streaming"))

        // 2b. Unclosed raw HTML document while streaming preserves isStreaming == true
        let streamingRawHtml = "<!doctype html>\n<html>\n<body>\n" + String(repeating: "<p>row</p>\n", count: 20)
        let streamingParts = ArtifactContentSplitter.split(streamingRawHtml, baseId: "raw-stream", isStreaming: true)
        if case .artifactCard(let rawCard)? = streamingParts.first {
            #expect(rawCard.kind == .html)
            #expect(rawCard.isStreaming == true)
        } else {
            Issue.record("Expected streaming raw HTML document to produce .artifactCard with isStreaming == true")
        }

        // 3. External URL allowlist
        #expect(SafeMarkdownGuard.isAllowedExternalURL(URL(string: "https://vela.example")!))
        #expect(SafeMarkdownGuard.isAllowedExternalURL(URL(string: "http://example.com")!))
        #expect(SafeMarkdownGuard.isAllowedExternalURL(URL(string: "mailto:hi@example.com")!))
        #expect(!SafeMarkdownGuard.isAllowedExternalURL(URL(string: "open-artifacts://artifact/art_1")!))
        #expect(!SafeMarkdownGuard.isAllowedExternalURL(URL(string: "vela-artifact://token/index.html")!))
        #expect(!SafeMarkdownGuard.isAllowedExternalURL(URL(string: "javascript:alert(1)")!))
        #expect(!SafeMarkdownGuard.isAllowedExternalURL(URL(string: "file:///tmp/a.html")!))

        // 4. Math detection gate
        #expect(SafeMarkdownGuard.shouldEnableMath(for: "Area is $A = \\pi r^2$.") == true)
        #expect(SafeMarkdownGuard.shouldEnableMath(for: "Plain prose with no math.") == false)
        #expect(SafeMarkdownGuard.shouldEnableMath(for: "Single price $42 only.") == false)
        let spamMath = String(repeating: "$x$ ", count: 30)
        #expect(SafeMarkdownGuard.shouldEnableMath(for: spamMath) == false)
    }

    @Test("ArtifactSourcePreviewSlice enforces line, per-line char, and byte ceilings cleanly")
    func sourcePreviewSliceBoundsHugePayloads() {
        let hugeLines = (0..<3_500).map { "line-\($0): <div>value</div>" }.joined(separator: "\n")
        let sliced = ArtifactSourcePreviewSlice.slice(hugeLines, maxDisplayLines: 200, maxLineChars: 120, maxDisplayBytes: 64 * 1024)
        #expect(sliced.lines.count == 200)
        #expect(sliced.totalLines == 3_500)
        #expect(sliced.wasTruncated == true)

        let minifiedLine = String(repeating: "<div>hello</div>", count: 500)
        let slicedMinified = ArtifactSourcePreviewSlice.slice(minifiedLine, maxDisplayLines: 200, maxLineChars: 100, maxDisplayBytes: 64 * 1024)
        #expect(slicedMinified.lines.count == 1)
        #expect(slicedMinified.lines[0].count == 101) // 100 chars + "…"
        #expect(slicedMinified.lines[0].hasSuffix("…"))
        #expect(slicedMinified.wasTruncated == true)
    }

    @Test("Numeric prop & duration guards reject out-of-range doubles without fatal traps")
    func numericOverflowGuardsNeverTrap() {
        #expect(VelaUiPropValue.number(1e20).intValue == nil)
        #expect(VelaUiPropValue.number(-1e20).intValue == nil)
        #expect(VelaUiPropValue.number(42.9).intValue == 42)
        #expect(VelaUiPropValue.number(.infinity).intValue == nil)
        #expect(VelaUiPropValue.number(.nan).intValue == nil)
        #expect(VelaL10n.formatDuration(ms: 1e25) == nil)
        #expect(VelaL10n.formatDuration(ms: .nan) == nil)
        #expect(VelaL10n.formatDuration(ms: 2_500) != nil)
    }

    @Test("SafeMarkdownGuard scans 8,000 repeated unclosed ![ markers in linear O(N) time")
    func unclosedImageMarkersStayStrictlyLinear() {
        let repeated = String(repeating: "![", count: 8_000)
        let start = ContinuousClock.now
        let out = SafeMarkdownGuard.sanitizeUnsafeImageSchemes(repeated)
        let elapsed = ContinuousClock.now - start
        #expect(out == repeated)
        #expect(elapsed < .milliseconds(500), "Expected O(N) scan <500ms, got \(elapsed)")

        // Mixed unclosed prefix before a real unsafe image still neutralizes the real image.
        let mixed = String(repeating: "![ ", count: 2_000) + "![secret](file:///etc/passwd)"
        let sanitizedMixed = SafeMarkdownGuard.sanitizeUnsafeImageSchemes(mixed)
        #expect(!sanitizedMixed.contains("file:///etc/passwd"))
        #expect(sanitizedMixed.hasSuffix("secret"))

        // Repeated unclosed `![a](<x` and `![a](https://x` stay O(N) as well.
        let repeatedAngle = String(repeating: "![a](<x", count: 4_000)
        let start2 = ContinuousClock.now
        _ = SafeMarkdownGuard.sanitizeUnsafeImageSchemes(repeatedAngle)
        #expect((ContinuousClock.now - start2) < .milliseconds(500))
    }

    @Test("SafeMarkdownGuard preserves reference-link definitions across split rich-text chunks")
    func referenceLinkDefinitionsSurviveRichChunkSplitting() {
        let filler = String(repeating: "This is a detailed paragraph explaining architecture tradeoffs and rollout steps. ", count: 22)
        let md = """
        Intro section referencing [the documentation][docs] and [shortcut] plus [Case Ref][API-Spec].

        \(filler)

        \(filler)

        \(filler)

        Closing section referencing [only docs][docs].

        [docs]: https://example.com/docs "Documentation"
        [shortcut]: https://example.com/shortcut
        [api-spec]: https://example.com/api
        """

        let segments = SafeMarkdownGuard.prepare(md, baseId: "ref-test")
        let richChunks = segments.compactMap { seg -> String? in
            if case .rich(let text, _) = seg { return text }
            return nil
        }
        #expect(richChunks.count >= 2, "Expected long report to split across multiple .rich chunks")

        // First chunk must carry all 3 definitions it references.
        let first = richChunks[0]
        #expect(first.contains("[the documentation][docs]"))
        #expect(first.contains("[docs]: https://example.com/docs"))
        #expect(first.contains("[shortcut]: https://example.com/shortcut"))
        #expect(first.contains("[api-spec]: https://example.com/api"))

        // Last prose chunk must carry [docs] without pulling unrelated [shortcut] or [api-spec].
        let last = richChunks[richChunks.count - 1]
        #expect(last.contains("[only docs][docs]"))
        #expect(last.contains("[docs]: https://example.com/docs"))
        #expect(!last.contains("[shortcut]: https://example.com/shortcut"))
        #expect(!last.contains("[api-spec]: https://example.com/api"))
    }

    @Test("ArtifactContentSplitter keeps retained small code fences intact when scanning for raw HTML/SVG")
    func retainedCodeFenceContainingHtmlIsNotSplitMidFence() {
        let md = """
        Example snippet:

        ```text
        <html>
        <body>
          <p>tiny demo</p>
        </body>
        </html>
        ```

        Normal follow-up prose after the code block.
        """

        let parts = ArtifactContentSplitter.split(md, baseId: "fence-safe")
        #expect(parts.count == 1)
        if case .markdown(let intact)? = parts.first {
            #expect(intact.contains("```text"))
            #expect(intact.contains("</html>"))
            #expect(intact.contains("Normal follow-up prose after the code block."))
        } else {
            Issue.record("Expected retained small text fence with HTML inside to remain a single .markdown part")
        }
    }

    @Test("ArtifactWorkspacePathResolver converts in-root absolute paths to relative and rejects escapes")
    func workspaceRelativePathResolutionMatchesHostRules() {
        #expect(
            ArtifactWorkspacePathResolver.resolveRelativePath("/workspace/demo/board.html", workspaceRoot: "/workspace")
                == "demo/board.html"
        )
        #expect(
            ArtifactWorkspacePathResolver.resolveRelativePath("/workspace/demo/board.html", workspaceRoot: "/workspace/")
                == "demo/board.html"
        )
        #expect(
            ArtifactWorkspacePathResolver.resolveRelativePath("/private/tmp/repo/docs/guide.md", workspaceRoot: "/tmp/repo")
                == "docs/guide.md"
        )
        #expect(
            ArtifactWorkspacePathResolver.resolveRelativePath("./demo/board.html", workspaceRoot: "/workspace")
                == "demo/board.html"
        )
        #expect(
            ArtifactWorkspacePathResolver.resolveRelativePath("demo/board.html", workspaceRoot: nil)
                == "demo/board.html"
        )
        // Sibling prefix, traversal, out-of-root, root-itself, and missing root for absolute path must all return nil.
        #expect(ArtifactWorkspacePathResolver.resolveRelativePath("/workspace-other/demo/board.html", workspaceRoot: "/workspace") == nil)
        #expect(ArtifactWorkspacePathResolver.resolveRelativePath("/workspace/../etc/passwd", workspaceRoot: "/workspace") == nil)
        #expect(ArtifactWorkspacePathResolver.resolveRelativePath("/Users/me/.gemini/brain/1/plan.md", workspaceRoot: "/workspace") == nil)
        #expect(ArtifactWorkspacePathResolver.resolveRelativePath("/workspace", workspaceRoot: "/workspace") == nil)
        #expect(ArtifactWorkspacePathResolver.resolveRelativePath("/workspace/demo/board.html", workspaceRoot: nil) == nil)
        #expect(ArtifactWorkspacePathResolver.resolveRelativePath("../escape.html", workspaceRoot: "/workspace") == nil)
    }
}
