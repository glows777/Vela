import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Intelligent UI <Markdown> primitive: validation budget, sanitizer, and JavaScriptCore reactivity")
struct IntelligentUIMarkdownTests {
    private static func markdownTree(content: String? = nil, children: [String] = []) -> VelaUiTree {
        var props: [String: VelaUiPropValue] = [:]
        if let content { props["content"] = .string(content) }
        let node = VelaUiNode(
            key: "Markdown[0]",
            nodeType: .markdown,
            props: props,
            children: children.map { .text($0) }
        )
        return VelaUiTree(version: 1, root: node, nodeCount: 1, maxDepth: 1)
    }

    // MARK: - Contract & Budget

    @Test("Markdown is a wire node type with an 8 KiB UTF-8 budget across content and children")
    func markdownNodeTypeAndBudget() throws {
        #expect(VelaUiNodeType(rawValue: "Markdown") == .markdown)
        #expect(VelaUiNodeType.markdown.isSvgElement == false)
        #expect(VelaUiLimits.maxMarkdownBytes == 8 * 1024)

        let exact = String(repeating: "a", count: VelaUiLimits.maxMarkdownBytes)
        #expect(try validateVelaUiTree(Self.markdownTree(children: [exact])).nodeCount == 1)
        #expect(try validateVelaUiTree(Self.markdownTree(content: exact)).nodeCount == 1)

        // 2800 x "中" = 8400 UTF-8 bytes even though it is only 2800 characters.
        let cjk = String(repeating: "中", count: 2800)
        let half = String(repeating: "b", count: VelaUiLimits.maxMarkdownBytes / 2 + 1)
        let oversized = [
            Self.markdownTree(content: cjk),
            Self.markdownTree(children: [cjk]),
            Self.markdownTree(children: [half, half]),
            Self.markdownTree(content: half, children: [half]),
        ]
        for tree in oversized {
            do {
                _ = try validateVelaUiTree(tree)
                Issue.record("Expected > 8 KiB <Markdown> to be rejected")
            } catch let err as VelaUiValidationError {
                #expect(err.code == .nodeLimit)
                #expect(err.message.contains("8192 UTF-8 bytes"))
            }
        }

        // Other text primitives keep their existing budget.
        let longText = VelaUiTree(
            version: 1,
            root: VelaUiNode(
                key: "Text[0]",
                nodeType: .text,
                props: [:],
                children: [.text(String(repeating: "c", count: VelaUiLimits.maxMarkdownBytes + 10))]
            ),
            nodeCount: 1,
            maxDepth: 1
        )
        #expect(try validateVelaUiTree(longText).nodeCount == 1)
    }

    // MARK: - Sanitizer

    @Test("Sanitizer keeps only http, https, and mailto links active")
    func sanitizerNeutralizesUnsafeLinks() {
        let input = """
        [docs](https://example.com/docs) [plain](http://example.org) [mail](mailto:liam@example.com)
        [xss](javascript:alert(1)) [caps](JaVaScRiPt:alert(1)) [passwd](file:///etc/passwd)
        [blob](data:text/html,boom) [deep](vela://session/1) [call](tel:+100) [text](sms:+100)
        [rel](./notes.md) [nested](javascript:a((1))) [angle](<javascript:alert(2)>)
        <javascript:alert(3)> <file:///etc/hosts> <https://safe.example/a>
        [ref-bad]: javascript:alert(4)
        [ref-ok]: https://ok.example/ref
        """
        let out = VelaUiMarkdownSanitizer.sanitize(input)
        #expect(out.contains("[docs](https://example.com/docs)"))
        #expect(out.contains("[plain](http://example.org)"))
        #expect(out.contains("[mail](mailto:liam@example.com)"))
        #expect(out.contains("<https://safe.example/a>"))
        #expect(out.contains("[ref-ok]: https://ok.example/ref"))
        for label in ["xss", "caps", "passwd", "blob", "deep", "call", "text", "rel", "nested", "angle"] {
            #expect(out.contains(label))
            #expect(!out.contains("[\(label)]("))
        }
        for scheme in ["](javascript:", "](JaVaScRiPt:", "](file:", "](data:", "](vela:", "](tel:", "](sms:", "<javascript:", "<file:", "[ref-bad]:"] {
            #expect(!out.contains(scheme), "unexpected \(scheme) in \(out)")
        }

        #expect(VelaUiMarkdownSanitizer.isAllowedLink("https://example.com"))
        #expect(VelaUiMarkdownSanitizer.isAllowedLink("MAILTO:a@b.c"))
        #expect(!VelaUiMarkdownSanitizer.isAllowedLink("javascript:alert(1)"))
        #expect(!VelaUiMarkdownSanitizer.isAllowedLink("java\tscript:alert(1)"))
        #expect(!VelaUiMarkdownSanitizer.isAllowedLink("vela-artifact://x"))
        #expect(!VelaUiMarkdownSanitizer.isAllowedLink("/relative/path"))
    }

    @Test("Sanitizer leaves standard Markdown, raw HTML, images, code, and math byte-for-byte intact")
    func sanitizerPreservesNonLinkMarkdown() {
        let markdown = """
        ### Plan
        Pick **8 cores** for *steady* load, run `bun test`, see [docs](https://example.com).
        - first
        1. one
        > calm quote
        | Tier | Pods |
        | --- | --- |
        | lean | 2 |
        Math: $E = mc^2$ and `<b>kept</b>` and `[x](javascript:kept)` and Array<String>.
        Raw <b>html</b> stays literal; ![chart](https://x.example/c.png) is left to the image loader.
        """
        #expect(VelaUiMarkdownSanitizer.sanitize(markdown) == markdown)

        let fenced = """
        ```vela-ui
        return (<Stack><Text>nested</Text></Stack>)
        ```
        ~~~html
        <img src="https://x.example/a.png"> [x](javascript:1)
        ~~~
        """
        #expect(VelaUiMarkdownSanitizer.sanitize(fenced) == fenced)

        // Code spans in a link label cannot smuggle an unsafe destination past the mask,
        // and a code span never swallows the next paragraph.
        let smuggled = VelaUiMarkdownSanitizer.sanitize("[`run`](javascript:alert(1)) and \u{E000}0\u{E001}")
        #expect(smuggled == "`run` and 0")
        let crossParagraph = VelaUiMarkdownSanitizer.sanitize("a ` b\n\n[x](javascript:alert(1))\n\nc ` d")
        #expect(crossParagraph == "a ` b\n\nx\n\nc ` d")
    }

    // MARK: - JavaScriptCore Reactivity

    @Test("JavaScriptCore renders <Markdown> children and content prop reactively from useState")
    func javascriptCoreMarkdownReactivity() async throws {
        let runtime = try IntelligentUITests.loadCanonicalRuntimeSource()
        let sandbox = IntelligentUISandbox(instanceId: "test-markdown", runtimeSource: runtime)
        defer { sandbox.disposeInBackground() }

        let code = #"""
        function __VelaUI() {
          const [n, setN] = useState(4);
          return __h(Stack, { gap: "md" },
            __h(Slider, { label: "Cores", value: n, min: 2, max: 16, onChange: setN }),
            __h(Markdown, null, "With **" + n + " cores** the job takes `" + Math.ceil(64 / n) + "s`."),
            __h(Markdown, { tone: "muted", size: "sm", content: n > 8 ? "- past the **8-core** cliff" : "- inside the sweet spot" })
          );
        }
        return __VelaUI;
        """#
        let first = await sandbox.render(compiledCode: code, streaming: false)
        #expect(first.status == .ready)
        let root = try #require(first.tree?.root)
        #expect(root.childNodes.map(\.type) == ["Slider", "Markdown", "Markdown"])
        #expect(root.childNodes[1].textContent == "With **4 cores** the job takes `16s`.")
        #expect(root.childNodes[2].props["content"]?.stringValue == "- inside the sweet spot")

        let handler = try #require(root.childNodes[0].props["onChange"]?.handlerId)
        let moved = await sandbox.dispatch(handlerId: handler, args: [.number(12)])
        #expect(moved.status == .ready)
        let movedRoot = try #require(moved.tree?.root)
        #expect(movedRoot.childNodes[1].textContent == "With **12 cores** the job takes `6s`.")
        #expect(movedRoot.childNodes[2].props["content"]?.stringValue == "- past the **8-core** cliff")
        #expect(movedRoot.childNodes[2].props["tone"]?.stringValue == "muted")

        let oversized = await sandbox.render(
            compiledCode: #"function __VelaUI() { return __h(Markdown, null, "中".repeat(3000)); } return __VelaUI;"#,
            streaming: false
        )
        #expect(oversized.status == .error)
        #expect(oversized.error?.code == .nodeLimit)
        await sandbox.dispose()
    }
}

#if os(iOS)
import os
import SwiftUI
import Textual
import UIKit

/// Records every image URL an outer loader is asked for, and never fetches.
private struct RecordingImageLoader: AttachmentLoader {
    let seen: OSAllocatedUnfairLock<Set<String>>

    func attachment(
        for url: URL,
        text: String,
        environment: ColorEnvironmentValues
    ) async throws -> VelaUiBlockedImageLoader.NoAttachment {
        seen.withLock { _ = $0.insert(url.absoluteString) }
        throw VelaUiBlockedImageLoader.Blocked()
    }
}

@Suite("Intelligent UI <Markdown> image loading (iOS)")
@MainActor
struct IntelligentUIMarkdownImageTests {
    @Test("<Markdown> overrides any outer image loader, so its images are never requested")
    func markdownViewNeverUsesOuterImageLoader() async throws {
        let seen = OSAllocatedUnfairLock<Set<String>>(initialState: [])
        let control = "https://control.example/c.png"
        let evil = "https://evil.example/px.png"
        let node = VelaUiNode(
            key: "Markdown[0]",
            nodeType: .markdown,
            props: [:],
            children: [.text("Pixel ![px](\(evil)) and nested ![[[x]]](\(evil)) here")]
        )
        let root = VStack {
            // Control: plain chat Markdown inherits the outer loader, proving the probe works.
            VelaMarkdownView(markdown: "Control ![c](\(control))")
            VelaUiMarkdownView(node: node, palette: .forScheme(.light), textSize: .default)
        }
        .textual.imageAttachmentLoader(RecordingImageLoader(seen: seen))

        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        window.rootViewController = UIHostingController(rootView: root)
        window.makeKeyAndVisible()
        defer { window.isHidden = true }

        let deadline = ContinuousClock.now + .seconds(10)
        while !seen.withLock({ $0.contains(control) }), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        // Both views resolve attachments in the same render pass; give stragglers a beat.
        try await Task.sleep(for: .milliseconds(200))
        let requested = seen.withLock { $0 }
        #expect(requested.contains(control), "control image never resolved; probe is not exercising Textual")
        #expect(!requested.contains(evil))
    }
}
#endif
