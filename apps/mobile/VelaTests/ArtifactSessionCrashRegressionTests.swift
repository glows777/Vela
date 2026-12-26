#if os(iOS)
import os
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

    /// Measures how many sampled pixels in the body area below the navigation bar differ
    /// from the corner background color, catching any blank/unrendered ScrollView regression.
    private func countNonBackgroundBodyPixels(in window: UIWindow) -> Int {
        window.layoutIfNeeded()
        let renderer = UIGraphicsImageRenderer(bounds: window.bounds)
        let image = renderer.image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        guard let cg = image.cgImage,
            let data = cg.dataProvider?.data,
            let bytes = CFDataGetBytePtr(data)
        else { return 0 }

        let width = cg.width
        let height = cg.height
        let bpp = max(4, cg.bitsPerPixel / 8)
        let bpr = cg.bytesPerRow
        guard width > 20, height > 200 else { return 0 }

        // Sample background reference near bottom-left safe area.
        let bgY = height - 8
        let bgX = 8
        let bgOff = bgY * bpr + bgX * bpp
        let bgR = Int(bytes[bgOff])
        let bgG = Int(bytes[bgOff + 1])
        let bgB = Int(bytes[bgOff + 2])

        // Scan body viewport (y in 20%..80% of height, x in 5%..95% of width) with stride 6.
        var nonBg = 0
        for y in stride(from: height / 5, to: (height * 4) / 5, by: 6) {
            for x in stride(from: width / 20, to: (width * 19) / 20, by: 6) {
                let off = y * bpr + x * bpp
                let dr = abs(Int(bytes[off]) - bgR)
                let dg = abs(Int(bytes[off + 1]) - bgG)
                let db = abs(Int(bytes[off + 2]) - bgB)
                if dr + dg + db > 24 {
                    nonBg += 1
                }
            }
        }
        return nonBg
    }

    /// End-to-end real `ChatStageView` + loopback Bridge + `ArtifactDetailSheetView` verification
    /// across all Artifact kinds AND the 4,000-token dense inline run in both Light and OLED Dark.
    func testRealChatStageViewOpensMultiArtifactSessionWithoutCrash() async throws {
        let token = "f1-artifacts-session-token"
        let server = try Slice5LoopbackServer(expectedToken: token)
        defer { server.stop() }

        let largeHtml = makeRealisticHtmlArtifact(cardCount: 220)
        let largeSvg = makeLargeSvgArtifact(nodeCount: 180)
        let largeJsx = makeLargeJsxArtifact(itemCount: 180)
        let denseRuns = (0..<4_000).map { "`tok\($0)`" }.joined(separator: " ")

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
        Here are the vector diagram, React component, and dense inline token stress test:

        ```svg
        \(largeSvg)
        ```

        ```jsx
        \(largeJsx)
        ```

        \(denseRuns)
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
            let beforeCount = server.callCount(for: "getTranscript")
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
                .environment(\.scenePhase, .active)
                .environment(\.locale, Locale(identifier: "en"))
                .preferredColorScheme(style == .dark ? .dark : .light)
            )
            let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
            let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow()
            window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
            window.overrideUserInterfaceStyle = style
            window.rootViewController = host
            window.makeKeyAndVisible()

            let received = await server.waitForMethods(["getTranscript"], timeout: 3.0)
            XCTAssertTrue(
                received.contains("getTranscript"),
                "ChatStageView must request getTranscript when scenePhase is .active"
            )
            let waitStart = Date()
            while server.callCount(for: "getTranscript") <= beforeCount && Date().timeIntervalSince(waitStart) < 3.0 {
                try await Task.sleep(for: .milliseconds(25))
            }
            XCTAssertGreaterThan(
                server.callCount(for: "getTranscript"),
                beforeCount,
                "Expected a fresh getTranscript call for style=\(style.rawValue)"
            )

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
            let paintedPixels = countNonBackgroundBodyPixels(in: window)
            XCTAssertGreaterThan(
                paintedPixels,
                40,
                "ChatStageView viewport must render visible content (not blank) on multi-artifact + 4,000-token dense turn (style=\(style.rawValue), painted=\(paintedPixels))"
            )
            window.isHidden = true
            window.rootViewController = nil
        }

        // Also mount ArtifactDetailSheetView and streaming ArtifactCardView with explicit locale overrides.
        let card = CanonicalArtifactCard(
            artifactId: "sheet-test-html",
            kind: .html,
            title: "Vela Projects v2 Interactive Prototype",
            language: "html",
            lineCount: 1_560,
            byteLength: largeHtml.utf8.count,
            source: largeHtml,
            isStreaming: true
        )
        renderInWindow(
            VStack(spacing: 12) {
                ArtifactCardView(card: card, terminalAddress: "t-art", session: session)
                    .environment(\.locale, Locale(identifier: "en"))
                ArtifactCardView(card: card, terminalAddress: "t-art", session: session)
                    .environment(\.locale, Locale(identifier: "zh-Hans"))
            }
            .padding(16),
            style: .dark,
            pumpSeconds: 0.6
        )
        renderInWindow(
            ArtifactDetailSheetView(card: card, terminalAddress: "t-art", session: session)
                .environment(\.locale, Locale(identifier: "en")),
            style: .dark,
            pumpSeconds: 1.0
        )

        // Verify explicit locale resolution in compiled iOS Bundle.module (no mixed en/zh-Hans strings).
        let en = Locale(identifier: "en")
        let zh = Locale(identifier: "zh-Hans")
        XCTAssertEqual(VelaL10n.artifactKindLabel(.html, locale: en), "Interactive Preview")
        XCTAssertEqual(VelaL10n.artifactKindLabel(.html, locale: zh), "交互预览")
        XCTAssertTrue(VelaL10n.artifactMetricsSummary(lineCount: 958, byteLength: 127_000, locale: en).contains("958 lines"))
        XCTAssertTrue(VelaL10n.artifactMetricsSummary(lineCount: 958, byteLength: 127_000, locale: zh).contains("958 行"))

        // Verify ArtifactDetailSheetView converts in-workspace absolute paths to workspace-relative
        // before calling `readFile`, and blocks out-of-workspace absolute paths without RPC error.
        let capturedPaths = OSAllocatedUnfairLock<[String]>(initialState: [])
        let previewResponse = try JSONSerialization.data(withJSONObject: [
            "path": "demo/board.html",
            "content": "<!doctype html><h1>Loaded Board</h1>",
            "size": 36,
            "binary": false,
            "truncated": false,
        ])
        server.setHandler("readFile") { payload in
            if let path = payload["path"] as? String {
                capturedPaths.withLock { $0.append(path) }
            }
            return previewResponse
        }

        let inRootCard = CanonicalArtifactCard(
            artifactId: "ws-abs-in-root",
            kind: .html,
            title: "board.html",
            language: "html",
            lineCount: 0,
            byteLength: 0,
            workspacePath: "/tmp/repo/demo/board.html"
        )
        renderInWindow(
            ArtifactDetailSheetView(
                card: inRootCard,
                terminalAddress: "t-art",
                workspaceRoot: "/tmp/repo",
                session: session
            ),
            style: .dark,
            pumpSeconds: 0.6
        )
        XCTAssertEqual(capturedPaths.withLock { $0 }, ["demo/board.html"])

        let outOfRootCard = CanonicalArtifactCard(
            artifactId: "ws-abs-outside",
            kind: .html,
            title: "outside.html",
            language: "html",
            lineCount: 0,
            byteLength: 0,
            workspacePath: "/Users/other/outside.html"
        )
        renderInWindow(
            ArtifactDetailSheetView(
                card: outOfRootCard,
                terminalAddress: "t-art",
                workspaceRoot: "/tmp/repo",
                session: session
            ),
            style: .dark,
            pumpSeconds: 0.4
        )
        XCTAssertEqual(capturedPaths.withLock { $0 }, ["demo/board.html"], "Out-of-workspace paths must not invoke readFile")
    }
}
#endif
