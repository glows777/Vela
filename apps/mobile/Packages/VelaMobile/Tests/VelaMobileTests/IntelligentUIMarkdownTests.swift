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

    @Test("Sanitizer collapses images to alt text (zero remote loads)")
    func sanitizerStripsImages() {
        let out = VelaUiMarkdownSanitizer.sanitize(
            "Trend: ![p95 trend](https://tracker.example/pixel.gif \"t\") and ![logo][ref] and [![badge](https://x.example/b.svg)](https://ok.example)\n\n[ref]: https://cdn.example/logo.png"
        )
        #expect(!out.contains("!["))
        #expect(!out.contains("tracker.example"))
        #expect(!out.contains("x.example"))
        #expect(out.contains("Trend: p95 trend and logo and [badge](https://ok.example)"))
    }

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

    @Test("Sanitizer removes raw HTML but leaves standard Markdown, code, and math intact")
    func sanitizerStripsHtmlAndPreservesMarkdown() {
        let markdown = """
        ### Plan
        Pick **8 cores** for *steady* load, run `bun test`, see [docs](https://example.com).
        - first
        1. one
        > calm quote
        | Tier | Pods |
        | --- | --- |
        | lean | 2 |
        Math: $E = mc^2$ and `<b>kept</b>` and `[x](javascript:kept)`.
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

        let html = VelaUiMarkdownSanitizer.sanitize(
            "Safe <script>alert(1)</script> text <img src=x onerror=\"alert(2)\"> <!-- hidden --> <iframe src=\"https://evil.example\"></iframe> end a < b && c > d"
        )
        #expect(!html.contains("<script"))
        #expect(!html.contains("<img"))
        #expect(!html.contains("<iframe"))
        #expect(!html.contains("onerror"))
        #expect(!html.contains("hidden"))
        #expect(html.contains("Safe"))
        #expect(html.contains("a < b && c > d"))

        // Code spans in a link label cannot smuggle an unsafe destination past the mask.
        let smuggled = VelaUiMarkdownSanitizer.sanitize("[`run`](javascript:alert(1)) and \u{E000}0\u{E001}")
        #expect(smuggled == "`run` and 0")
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
