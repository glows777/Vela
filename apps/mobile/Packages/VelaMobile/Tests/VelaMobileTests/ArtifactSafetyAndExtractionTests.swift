import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("iOS 26 Artifacts Safety, Host-Projected Cards, Safe Markdown Guard & Numeric Overflow Guards")
struct ArtifactSafetyAndExtractionTests {
    private func makeLargeHtml(cardCount: Int) -> String {
        var html = "<!doctype html>\n<html><head><title>Release Prototype</title></head><body>\n"
        for i in 0..<cardCount {
            html += "<article class=\"card\" data-id=\"\(i)\"><h2>Card \(i)</h2><button onclick=\"pick(\(i))\">Open</button></article>\n"
        }
        html += "</body></html>"
        return html
    }

    @Test("SafeMarkdownGuard.prepare offloads heavy HTML, SVG, TSX, Mermaid, and oversized JSON fences while keeping small code blocks inline")
    func safeMarkdownGuardOffloadsHeavyAndUnclosedFences() {
        let html = makeLargeHtml(cardCount: 150)
        let bigJsonLines = (0..<80).map { "  \"item_\($0)\": { \"ok\": true, \"ms\": \($0) }," }.joined(separator: "\n")
        let md = """
        Summary intro.

        ```html
        \(html)
        ```

        ```mermaid
        flowchart LR
          A[Host] --> B[Bridge]
          B --> C[iOS]
        ```

        ```json
        {
        \(bigJsonLines)
        }
        ```

        Closing note.
        """

        let segs = SafeMarkdownGuard.prepare(md, baseId: "t1:md:0")
        let cards = segs.compactMap { seg -> CanonicalArtifactCard? in
            if case .artifactCard(let card) = seg { return card }
            return nil
        }
        #expect(cards.count == 3)
        #expect(cards[0].kind == .html)
        #expect(cards[0].byteLength == html.utf8.count)
        #expect(cards[1].kind == .mermaid)
        #expect(cards[2].kind == .code)
        #expect(cards[2].language == "json")

        let rich = segs.compactMap { seg -> String? in
            if case .rich(let text, _) = seg { return text }
            return nil
        }
        #expect(rich.contains(where: { $0.contains("Summary intro.") }))
        #expect(rich.contains(where: { $0.contains("Closing note.") }))

        // Unclosed HTML fence is still offloaded rather than dumped to Textual.
        let unclosed = "Building:\n\n```html\n<!doctype html>\n<html>\n<body>\n<h1>Partial</h1>"
        let unclosedCards = SafeMarkdownGuard.prepare(unclosed, baseId: "live").compactMap { seg -> CanonicalArtifactCard? in
            if case .artifactCard(let card) = seg { return card }
            return nil
        }
        #expect(unclosedCards.count == 1)
        #expect(unclosedCards[0].kind == .html)

        // Small Swift snippet stays inline as .rich.
        let smallSwift = "Example:\n\n```swift\nlet x = 1\nprint(x)\n```"
        let swiftSegs = SafeMarkdownGuard.prepare(smallSwift, baseId: "swift:0")
        #expect(swiftSegs == [.rich(smallSwift, enableMath: false)])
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

        let legacyJson = """
        {
          "terminal": "t-legacy",
          "binding": { "kind": "file", "engine": "claude", "sessionId": "s-2", "source": "/tmp/s2.jsonl" },
          "messages": [
            {
              "id": "m-legacy",
              "sessionId": "t-legacy",
              "role": "assistant",
              "text": "Fallback markdown.",
              "createdAt": "2026-12-26T10:00:00Z"
            }
          ],
          "canonicalTurns": [
            {
              "id": "turn-legacy",
              "message": {
                "id": "m-legacy",
                "sessionId": "t-legacy",
                "role": "assistant",
                "text": "Fallback markdown.",
                "createdAt": "2026-12-26T10:00:00Z"
              },
              "mergedMessageIds": ["m-legacy"],
              "segments": [
                { "kind": "markdown", "id": "m-legacy:md:0", "text": "Fallback markdown." }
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
        #expect(legacyTurn.renderSegments == [.prose(id: "m-legacy:md:0", markdown: "Fallback markdown.", hasMath: nil)])
    }

    @Test("SafeMarkdownGuard offloads huge high-run prose to compact ArtifactCard, keeps small high-run prose inline, and neutralizes unsafe image/link schemes")
    func safeMarkdownGuardProtectsTextualFromStackOverflowAndUnsafeSchemes() {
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

        let smallDense = (0..<150).map { "`a\($0)`" }.joined(separator: " ")
        let smallDenseSegs = SafeMarkdownGuard.prepare(smallDense)
        #expect(smallDenseSegs.count == 1)
        if case .plainText(let chunk)? = smallDenseSegs.first {
            #expect(chunk.count <= SafeMarkdownGuard.maxInlinePlainTextChars)
        } else {
            Issue.record("Expected compact high-run line to render as bounded .plainText")
        }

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

        #expect(SafeMarkdownGuard.isAllowedExternalURL(URL(string: "https://vela.example")!))
        #expect(SafeMarkdownGuard.isAllowedExternalURL(URL(string: "http://example.com")!))
        #expect(SafeMarkdownGuard.isAllowedExternalURL(URL(string: "mailto:hi@example.com")!))
        #expect(!SafeMarkdownGuard.isAllowedExternalURL(URL(string: "open-artifacts://artifact/art_1")!))
        #expect(!SafeMarkdownGuard.isAllowedExternalURL(URL(string: "vela-artifact://token/index.html")!))
        #expect(!SafeMarkdownGuard.isAllowedExternalURL(URL(string: "javascript:alert(1)")!))
        #expect(!SafeMarkdownGuard.isAllowedExternalURL(URL(string: "file:///tmp/a.html")!))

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
        #expect(slicedMinified.lines[0].count == 101)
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

        let mixed = String(repeating: "![ ", count: 2_000) + "![secret](file:///etc/passwd)"
        let sanitizedMixed = SafeMarkdownGuard.sanitizeUnsafeImageSchemes(mixed)
        #expect(!sanitizedMixed.contains("file:///etc/passwd"))
        #expect(sanitizedMixed.hasSuffix("secret"))

        let repeatedAngle = String(repeating: "![a](<x", count: 4_000)
        let start2 = ContinuousClock.now
        _ = SafeMarkdownGuard.sanitizeUnsafeImageSchemes(repeatedAngle)
        #expect((ContinuousClock.now - start2) < .milliseconds(500))
    }

    @Test("SafeMarkdownGuard keeps retained small code fences intact")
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

        let segs = SafeMarkdownGuard.prepare(md, baseId: "fence-safe")
        #expect(segs.count == 1)
        if case .rich(let intact, _)? = segs.first {
            #expect(intact.contains("```text"))
            #expect(intact.contains("</html>"))
            #expect(intact.contains("Normal follow-up prose after the code block."))
        } else {
            Issue.record("Expected retained small text fence with HTML inside to remain a single .rich chunk")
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
        #expect(ArtifactWorkspacePathResolver.resolveRelativePath("/workspace-other/demo/board.html", workspaceRoot: "/workspace") == nil)
        #expect(ArtifactWorkspacePathResolver.resolveRelativePath("/workspace/../etc/passwd", workspaceRoot: "/workspace") == nil)
        #expect(ArtifactWorkspacePathResolver.resolveRelativePath("/Users/me/.gemini/brain/1/plan.md", workspaceRoot: "/workspace") == nil)
        #expect(ArtifactWorkspacePathResolver.resolveRelativePath("/workspace", workspaceRoot: "/workspace") == nil)
        #expect(ArtifactWorkspacePathResolver.resolveRelativePath("/workspace/demo/board.html", workspaceRoot: nil) == nil)
        #expect(ArtifactWorkspacePathResolver.resolveRelativePath("../escape.html", workspaceRoot: "/workspace") == nil)
    }

    @Test("SafeMarkdownGuard preserves reference-link definitions when splitting long or fenced unprojected Markdown")
    func preservesReferenceDefinitionsAcrossUnprojectedSplits() {
        let filler = (0..<35).map { "Paragraph \($0): " + String(repeating: "details ", count: 16) }.joined(separator: "\n\n")
        let longDoc = """
        Read the [documentation][docs], ignore `[fenced-only]` and [fake].

        \(filler)

        ```txt
        [fake]: https://evil.example/fake
        ```

        [docs]: https://example.com/docs
        [unused]: https://example.com/unused
        """

        let segs = SafeMarkdownGuard.prepare(longDoc, baseId: "ref-long")
        let richChunks = segs.compactMap { seg -> String? in
            if case .rich(let md, _) = seg { return md }
            return nil
        }
        #expect(richChunks.count >= 2)
        #expect(richChunks[0].contains("[documentation][docs]"))
        #expect(richChunks[0].contains("[docs]: https://example.com/docs"))
        #expect(!richChunks[0].contains("[unused]: https://example.com/unused"))
        #expect(!richChunks[0].contains("evil.example"))

        // Also propagates definitions across offloaded artifact fence boundaries.
        let htmlArtifact = (0..<12).map { "<p>Row \($0)</p>" }.joined(separator: "\n")
        let fencedDoc = """
        See [Specification][spec-ref] before the interactive preview.

        ```html
        \(htmlArtifact)
        ```

        [spec-ref]: https://example.com/spec
        """
        let fencedSegs = SafeMarkdownGuard.prepare(fencedDoc, baseId: "ref-fence")
        let firstRich = fencedSegs.compactMap { seg -> String? in
            if case .rich(let md, _) = seg { return md }
            return nil
        }.first
        #expect(firstRich?.contains("[Specification][spec-ref]") == true)
        #expect(firstRich?.contains("[spec-ref]: https://example.com/spec") == true)
    }
}
