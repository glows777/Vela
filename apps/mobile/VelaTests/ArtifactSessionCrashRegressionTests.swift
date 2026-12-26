#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol
@testable import VelaUI
import XCTest

/// Real iOS 26 Simulator regression suite for Epic 2 Slice F1 (`Part of #1240`).
/// Covers every crash vector reproduced before the fix:
/// 1. `Textual` `TextBuilder` linear `ConcatenatedTextStorage.resolve` stack overflow (`EXC_BAD_ACCESS / SIGSEGV`)
///    when rendering large fenced `html`/`svg`/`jsx`/`tsx`/`mermaid` artifacts or oversized code blocks.
/// 2. `Textual` `TextBuilder` stack overflow (`SIGSEGV`) on dense single-paragraph inline Markdown runs.
/// 3. `VelaUiSliderView.formattedNumber` `Fatal error: Double -> Int64` trap on extreme bounds.
/// 4. `SVGPathBuilder` non-finite arc overflow (`1e500`) emitting CoreGraphics `NaN` / risking `Int(ceil(NaN))` trap.
/// 5. Real `ChatStageView` + loopback Host Bridge opening a multi-turn session containing inline HTML/SVG/JSX/Mermaid,
///    Open Artifacts links, workspace deliverables, SEP-1865 `mcpApp` metadata, and streaming partial artifact fences
///    in both Light and OLED Dark appearances with 0 crashes.
@MainActor
final class ArtifactSessionCrashRegressionTests: XCTestCase {
    private func makeRealisticHtmlArtifact(cardCount: Int) -> String {
        var html = """
        <!doctype html>
        <html lang="en">
        <head>
          <meta charset="utf-8" />
          <title>Vela Projects v2 Interactive Prototype</title>
          <style>
            :root { --bg: #ffffff; --ink: #0a0a0c; --muted: #52525b; --border: rgba(0,0,0,0.08); }
            body { margin: 0; font-family: -apple-system, sans-serif; background: var(--bg); color: var(--ink); }
            .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; padding: 24px; }
            .card { border: 1px solid var(--border); border-radius: 14px; padding: 16px; }
          </style>
        </head>
        <body>
          <main class="grid">
        """
        for i in 0..<cardCount {
            html += """
                <article class="card" data-id="card-\(i)" data-status="active">
                  <header class="card-header">
                    <span class="badge badge-live">Slice \(i)</span>
                    <h2 class="card-title">Artifact Module \(i) — Renderer Pipeline</h2>
                  </header>
                  <p class="card-body">Status check for module \(i) with latency <code>\(12 + i)ms</code> and <strong>0 leaks</strong>.</p>
                  <button type="button" class="btn-primary" onclick="selectCard(\(i), 'module-\(i)')">Inspect #\(i)</button>
                </article>
            """
        }
        html += """
          </main>
          <script>
            function selectCard(id, slug) { console.log('Selected', slug, id); }
          </script>
        </body>
        </html>
        """
        return html
    }

    private func makeLargeSvgArtifact(nodeCount: Int) -> String {
        var svg = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 800 600\">\n  <title>Topology Graph</title>\n"
        for i in 0..<nodeCount {
            svg += "  <rect x=\"\(i * 12)\" y=\"\((i % 10) * 40)\" width=\"80\" height=\"32\" rx=\"8\" fill=\"#f4f4f6\" stroke=\"#111\"/>\n"
            svg += "  <text x=\"\(i * 12 + 8)\" y=\"\((i % 10) * 40 + 20)\">Node \(i)</text>\n"
        }
        svg += "</svg>"
        return svg
    }

    private func makeLargeJsxArtifact(itemCount: Int) -> String {
        var jsx = "import { useState } from 'react'\nexport default function ReleaseMatrix() {\n  const [active, setActive] = useState(0)\n  const items = [\n"
        for i in 0..<itemCount {
            jsx += "    { id: \(i), title: 'Check \(i)', status: '\(i.isMultiple(of: 2) ? "pass" : "pending")', ms: \(15 + i) },\n"
        }
        jsx += """
          ]
          return (
            <section className="matrix">
              <h1>Release Matrix ({items.length})</h1>
              {items.map((item) => (
                <button key={item.id} onClick={() => setActive(item.id)}>{item.title}: {item.status}</button>
              ))}
            </section>
          )
        }
        """
        return jsx
    }

    private func renderInWindow<V: View>(
        _ view: V,
        style: UIUserInterfaceStyle = .dark,
        pumpSeconds: TimeInterval = 1.5
    ) {
        let host = UIHostingController(rootView: view)
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow()
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        window.overrideUserInterfaceStyle = style
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        let end = Date().addingTimeInterval(pumpSeconds)
        while Date() < end {
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }
    }

    /// Regression for Crash #1 (`Vela-2026-12-26-192631.ips`):
    /// Previously crashed immediately with `EXC_BAD_ACCESS (SIGSEGV)` in `ConcatenatedTextStorage.resolve`.
    func testLargeFencedHtmlArtifactsDoNotCrashVelaMarkdownView() {
        let html200 = makeRealisticHtmlArtifact(cardCount: 200)
        let html400 = makeRealisticHtmlArtifact(cardCount: 400)
        let md = """
        Here is the full interactive prototype:

        ```html
        \(html200)
        ```

        And a second even larger revision:

        ```html
        \(html400)
        ```
        """
        renderInWindow(
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) {
                    VelaMarkdownView(markdown: md, textSize: .default)
                }
                .padding(16)
            },
            style: .dark,
            pumpSeconds: 2.0
        )
    }

    /// Regression for large fenced SVG, JSX/TSX, Mermaid, oversized JSON, unclosed fences, and raw HTML.
    func testMultiKindHeavyArtifactsAndMalformedFencesRenderSafely() {
        let svg = makeLargeSvgArtifact(nodeCount: 250)
        let jsx = makeLargeJsxArtifact(itemCount: 300)
        let mermaid = "%% title: Deployment Flow\nflowchart TD\n" + (0..<120).map { "  N\($0)[Stage \($0)] --> N\($0 + 1)[Stage \($0 + 1)]" }.joined(separator: "\n")
        let hugeJson = "{\n" + (0..<250).map { "  \"field_\($0)\": \"value_\($0)\"," }.joined(separator: "\n") + "\n}"
        let unclosedHtml = "```html\n<!doctype html><html><body><h1>Truncated Artifact</h1>\n" + String(repeating: "<p>partial row</p>\n", count: 120)

        let md = """
        Multiple artifact types in one turn:

        ```svg
        \(svg)
        ```

        ```tsx
        \(jsx)
        ```

        ```mermaid
        \(mermaid)
        ```

        ```json
        \(hugeJson)
        ```

        \(unclosedHtml)
        """
        renderInWindow(
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) {
                    VelaMarkdownView(markdown: md, textSize: .default)
                }
                .padding(16)
            },
            style: .light,
            pumpSeconds: 2.0
        )
    }

    /// Regression for Crash #2 (`Vela-2026-12-26-192909.ips`):
    /// Previously crashed with `SIGSEGV` stack overflow on 4,000 inline code runs in one paragraph.
    func testDenseInlineMarkdownRunsDoesNotOverflowStack() {
        let runs = (0..<4_000).map { "`t\($0)`" }.joined(separator: " ")
        renderInWindow(
            ScrollView {
                VelaMarkdownView(markdown: runs, textSize: .default)
                    .padding(16)
            },
            style: .dark,
            pumpSeconds: 1.5
        )
    }

    /// Regression for Crash #3 (`Vela-2026-12-26-192913.ips`) & Bug #4 (`SVGPathBuilder` infinity arc).
    func testSliderExtremeBoundsAndSvgPathOverflowDoNotCrash() {
        let sliderNode = VelaUiNode(
            key: "slider-extreme",
            nodeType: .slider,
            props: [
                "label": .string("Extreme"),
                "min": .number(1e20),
                "max": .number(1e20),
                "step": .number(1),
                "value": .number(1e20),
                "onChange": .handler("h1"),
            ]
        )
        renderInWindow(
            VelaUiNodeView(
                node: sliderNode,
                palette: VelaUiPalette.forScheme(.light),
                textSize: .default,
                onDispatch: { _, _ in }
            )
            .padding(16),
            style: .light,
            pumpSeconds: 0.6
        )

        let path = SVGPathBuilder.build(pathData: "M0 0 A1e500 1e500 0 0 1 10 10 L1e500 1e500 Z")
        XCTAssertTrue(path.boundingRect.origin.x.isFinite)
        XCTAssertTrue(path.boundingRect.origin.y.isFinite)
    }

    /// End-to-end real `ChatStageView` + loopback Bridge + `ArtifactDetailSheetView` verification
    /// across all Artifact kinds in both Light and OLED Dark appearances.
    func testRealChatStageViewOpensMultiArtifactSessionWithoutCrash() async throws {
        let token = "f1-artifacts-session-token"
        let server = try Slice5LoopbackServer(expectedToken: token)
        defer { server.stop() }

        let largeHtml = makeRealisticHtmlArtifact(cardCount: 220)
        let largeSvg = makeLargeSvgArtifact(nodeCount: 180)
        let largeJsx = makeLargeJsxArtifact(itemCount: 180)

        let turn1Text = """
        Here is the interactive dashboard prototype and Open Artifacts link [Q4 Launch Deck](open-artifacts://artifact/art_q4deck01):

        ```html
        \(largeHtml)
        ```

        ```mermaid
        %% title: Artifact Delivery Flow
        flowchart LR
          A[Agent] --> B[Bridge]
          B --> C[iOS Mono Card]
        ```
        """

        let turn2Text = """
        Here are the vector diagram and React component:

        ```svg
        \(largeSvg)
        ```

        ```jsx
        \(largeJsx)
        ```
        """

        let msg1: [String: Any] = [
            "id": "a-1",
            "sessionId": "t-art",
            "role": "assistant",
            "text": turn1Text,
            "createdAt": "2026-12-26T10:00:00Z",
        ]
        let msg2: [String: Any] = [
            "id": "a-2",
            "sessionId": "t-art",
            "role": "assistant",
            "text": turn2Text,
            "createdAt": "2026-12-26T10:01:00Z",
            "tools": [
                [
                    "id": "call-mcp-1",
                    "name": "inspect_metrics",
                    "input": ["scope": "prod"],
                    "output": "p95 latency steady at 42ms",
                    "status": "done",
                    "mcpApp": [
                        "server": "telemetry",
                        "tool": "inspect_metrics",
                        "resourceUri": "ui://telemetry/live.html",
                        "prefersBorder": false,
                    ],
                ],
                [
                    "id": "call-write-1",
                    "name": "write_file",
                    "input": ["path": "reports/summary.pdf"],
                    "status": "done",
                ],
            ],
        ]

        let transcriptPayload: [String: Any] = [
            "terminal": "t-art",
            "binding": ["kind": "file", "engine": "claude", "sessionId": "s-art", "source": "/tmp/art.jsonl"],
            "messages": [msg1, msg2],
            "canonicalTurns": [
                [
                    "id": "a-1",
                    "message": msg1,
                    "mergedMessageIds": ["a-1"],
                    "segments": [["kind": "markdown", "id": "a-1:md:0", "text": turn1Text]],
                ],
                [
                    "id": "a-2",
                    "message": msg2,
                    "mergedMessageIds": ["a-2"],
                    "segments": [["kind": "markdown", "id": "a-2:md:0", "text": turn2Text]],
                ],
            ],
            "hasEarlier": false,
            "totalLines": 2,
        ]
        let transcriptData = try JSONSerialization.data(withJSONObject: transcriptPayload)
        server.setHandler("getTranscript") { _ in transcriptData }

        let creds = BridgeCredentials(
            baseURL: URL(string: "http://127.0.0.1:\(server.port)")!,
            token: token,
            name: "Loopback"
        )
        let session = BridgeSessionModel(
            credentialStore: InMemoryCredentialStore(initial: creds),
            defaults: UserDefaults(suiteName: "VelaTest.f1.\(UUID().uuidString)")!
        )
        defer { try? session.unpair() }

        let deadline = Date().addingTimeInterval(5.0)
        while !session.connectionStatus.isConnected && Date() < deadline {
            try await Task.sleep(for: .milliseconds(30))
        }
        XCTAssertTrue(session.connectionStatus.isConnected)

        let terminal = HerdrTerminal(
            address: "t-art",
            machine: "local",
            engine: "claude",
            name: "claude-artifacts",
            title: "Artifacts Session",
            argv: ["claude"],
            cwd: "/tmp/repo",
            state: "live",
            status: HerdrStatus(state: "working", app: "claude")
        )

        for style in [UIUserInterfaceStyle.dark, UIUserInterfaceStyle.light] {
            let host = UIHostingController(
                rootView: ChatStageView(
                    session: session,
                    terminal: terminal,
                    showFindBar: .constant(false),
                    showBindSheet: .constant(false),
                    onSwitchToTerminal: {},
                    onJumpToTerminal: { _ in },
                    onNewAgentHere: { _ in },
                    onRemovedFinished: {}
                )
                .preferredColorScheme(style == .dark ? .dark : .light)
            )
            let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
            let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow()
            window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
            window.overrideUserInterfaceStyle = style
            window.rootViewController = host
            window.makeKeyAndVisible()

            _ = await server.waitForMethods(["getTranscript"], timeout: 3.0)

            // Push a live streaming partial HTML artifact fence while viewing the session.
            server.pushEvent([
                "type": "event",
                "event": "livePreview",
                "data": [
                    "terminal": "t-art",
                    "phase": "streaming",
                    "text": "Generating live preview:\n\n```html\n<!doctype html>\n<html>\n<body>\n<h1>Live Streaming Artifact</h1>\n<div class=\"card\">streaming...",
                ],
            ])

            try await Task.sleep(for: .milliseconds(900))
            window.isHidden = true
            window.rootViewController = nil
        }

        // Also mount ArtifactDetailSheetView directly on the 100KB+ HTML card to verify safe inspection sheet.
        let card = CanonicalArtifactCard(
            artifactId: "sheet-test-html",
            kind: .html,
            title: "Vela Projects v2 Interactive Prototype",
            language: "html",
            lineCount: 1_560,
            byteLength: largeHtml.utf8.count,
            source: largeHtml
        )
        renderInWindow(
            ArtifactDetailSheetView(card: card, terminalAddress: "t-art", session: session),
            style: .dark,
            pumpSeconds: 1.0
        )
    }
}
#endif
