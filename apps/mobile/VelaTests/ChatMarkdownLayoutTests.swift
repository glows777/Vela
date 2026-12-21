#if os(iOS)
import SwiftUI
import UIKit
import VelaProtocol
@testable import VelaUI
import XCTest

/// Regression suite for issue #1134:
/// Verifies that long nested-list `VelaMarkdownView` turns inside `LazyVStack` size synchronously
/// on their first layout pass with 0 SwiftUI row overlaps, 0 visible `UITextInteractionView`
/// overlaps, responsive `ChatTextSize`/`ColorScheme` invalidation, and accurate bottom landing
/// when a multi-turn transcript arrives asynchronously.
@MainActor
final class ChatMarkdownLayoutTests: XCTestCase {
    private static let nestedReportMarkdownA = """
    1. **Slice 1: Strict `(ownerHarness, session)` isolation and 5-engine Broker — PR [#1117](https://github.com/glows777/Vela/pull/1117)**
       - Strict isolation: isolates active views by `(ownerHarness, session)` so concurrent sessions never steal the canvas; enforces ownership checks inside `ArtifactsService`.
       - Five-engine wakeups: routes live updates across `claude`, `codex`, `agy`, `pi`, and `vela` without hijacking external terminals.
       - Verification: `desktop:check` green (`leaks=0`), GitHub CI 18/18 green.

    2. **Slice 2: Optional Agent integrations installer — PR [#1121](https://github.com/glows777/Vela/pull/1121)**
       - Strict opt-in install: adds `Agent integrations (optional)` under `Settings > Artifacts`, running only when explicitly requested via `Install`/`Update`/`Remove`.
       - Scoped paths: expands `~` safely under `<VELA_DIR>/skills/open-artifacts`, preserves hand-maintained skills, and handles `AbortController` cleanup.
       - Verification evidence:
         - Two rounds of independent adversarial review passed with 0 blockers.
         - `check:static`, `typecheck`, `lint`, and `quality` all green; real Electron E2E passed.

    3. **Next release checklist**
       - Cut a batched tag once `CI Full Offline` is green on `main` and 5-minute device smoke passes.
       - Sync `vela-website` documentation via `docs:sync`.
    """

    private static let nestedReportMarkdownB = """
    1. **Resolve local Artifact MCP conflict first:**
       - **1A (Recommended)**: Install the `open-artifacts` plugin for Antigravity and disable duplicate `magpie-artifacts` in `~/.gemini/config/mcp_config.json`.
       - **1B**: Keep `magpie-artifacts` for external terminals and add an explicit host preference rule.

    2. **Should we also address terminal-only detection?**
       - **2A (Recommended)**: Verify 1A/1B first before adding new host hints.
       - **2B**: Pass explicit host UI capability metadata without mutating the static prompt prefix.

    ---

    ### Summary

    The app update is already installed (`0.14.18` includes `#1117` and `#1121`), and three runtime conditions combined:

    1. Global config had `magpie-artifacts` enabled while `open-artifacts` remained opt-in.
    2. Default CLI overrides advertised a terminal-only host environment.
    3. The active conversation predated the installation and retained prior tool selection context.
    4. Fourth ordered item exercising list alignment and inline code `StructuredText`.
    5. Fifth item with `BlockVStack`, `Memo`, and wrapped CJK/Latin mixed text 混合长行折行验证。
    6. Sixth item with nested bullets:
       - Sub-item A validating first-pass `ContainerValues` block spacing propagation.
       - Sub-item B validating monotonic content-space frames with zero overlaps.
    7. Seventh item verifying spacing around paragraphs and lists.
    8. Eighth item verifying Light/Dark theme invalidation via `TextEnvironmentValues`.
    9. Ninth item verifying `ChatTextSize` scaling without row overlap.
    10. Tenth item crossing to two-digit markers (`10.`) to stress `OrderedList` marker width alignment.
    11. Eleventh item confirming two-digit marker layout adjustment remains overlap-free inside `LazyVStack`.
    12. Twelfth item completing the multi-digit list stress case.
    """

    func testLazyVStackMarkdownTurnsZeroOverlapsAndMatchesEagerHeight() throws {
        let eager = runLayoutPass(useLazy: false)
        let lazy = runLayoutPass(useLazy: true)

        XCTAssertEqual(eager.rowOverlaps, 0, "Eager VStack baseline must have 0 row overlaps")
        XCTAssertEqual(lazy.rowOverlaps, 0, "LazyVStack + VelaMarkdownView must have 0 SwiftUI row overlaps")
        XCTAssertEqual(lazy.visibleTextInteractionOverlaps, 0, "LazyVStack must have 0 visible UITextInteractionView overlaps")

        let heightDelta = abs(lazy.contentHeight - eager.contentHeight)
        XCTAssertLessThan(
            heightDelta,
            40,
            "LazyVStack contentHeight (\(lazy.contentHeight)) should match eager VStack (\(eager.contentHeight)) within 40 pt"
        )
    }

    func testMarkdownTextSizeAndColorSchemeChangeWithoutOverlaps() throws {
        let model = LayoutFixtureModel()
        for i in 0..<6 {
            model.turns.append(LayoutFixtureTurn(id: "u-\(i)", isUser: true, text: "Turn \(i): resize check"))
            model.turns.append(
                LayoutFixtureTurn(
                    id: "a-\(i)",
                    isUser: false,
                    text: i.isMultiple(of: 2) ? Self.nestedReportMarkdownA : Self.nestedReportMarkdownB
                )
            )
        }

        let tracker = ContentRowFrameTracker()
        let host = UIHostingController(rootView: DynamicEnvFixtureView(model: model, tracker: tracker))
        let window = makeTestWindow(rootViewController: host, style: .dark)
        defer { teardownWindow(window) }

        pumpCycles(15, step: 0.05)
        let scrollView = try XCTUnwrap(findVerticalScrollView(in: window))
        let smallHeight = scrollView.contentSize.height
        XCTAssertEqual(tracker.overlapCount(), 0, "Initial .small/.dark pass must have 0 row overlaps")

        model.textSize = .xl
        pumpCycles(12, step: 0.05)
        let xlHeight = scrollView.contentSize.height
        XCTAssertGreaterThan(xlHeight, smallHeight + 200, "Switching .small -> .xl must grow contentSize.height")
        XCTAssertEqual(tracker.overlapCount(), 0, "After .xl resize must have 0 row overlaps")

        model.isDark = false
        window.overrideUserInterfaceStyle = .light
        pumpCycles(10, step: 0.05)
        XCTAssertEqual(tracker.overlapCount(), 0, "After .dark -> .light switch must have 0 row overlaps")
    }

    func testDelayedTranscriptInitialBottomLandingAndReverseScroll() throws {
        let model = LayoutFixtureModel()
        let tracker = ContentRowFrameTracker()
        let host = UIHostingController(rootView: DelayedTranscriptFixtureView(model: model, tracker: tracker))
        let window = makeTestWindow(rootViewController: host, style: .dark)
        defer { teardownWindow(window) }

        // Start in loading state (turns empty), matching ChatStageView before snapshot arrival.
        pumpCycles(6, step: 0.05)

        var loaded: [LayoutFixtureTurn] = []
        for i in 0..<10 {
            loaded.append(LayoutFixtureTurn(id: "u-\(i)", isUser: true, text: "Prompt \(i)"))
            loaded.append(
                LayoutFixtureTurn(
                    id: "a-\(i)",
                    isUser: false,
                    text: i.isMultiple(of: 2) ? Self.nestedReportMarkdownA : Self.nestedReportMarkdownB
                )
            )
        }
        model.turns = loaded

        pumpCycles(20, step: 0.05)
        let scrollView = try XCTUnwrap(findVerticalScrollView(in: window))

        let maxOffset = max(0, scrollView.contentSize.height - scrollView.bounds.height + scrollView.adjustedContentInset.bottom)
        let distFromBottom = abs(scrollView.contentOffset.y - maxOffset)
        XCTAssertNotNil(tracker.frames["a-9"], "Final assistant turn must materialize immediately at initial bottom")
        XCTAssertEqual(tracker.overlapCount(), 0, "Initial bottom landing must have 0 row overlaps")
        XCTAssertLessThan(distFromBottom, 40, "Must land within 40 pt of real bottom, got \(distFromBottom)")

        // Scroll upward from bottom across all 20 turns (reverse LazyVStack materialization).
        var maxUpOverlaps = 0
        for step in 0..<60 {
            let minY = -scrollView.adjustedContentInset.top
            let nextY = max(minY, scrollView.contentOffset.y - 220)
            scrollView.setContentOffset(CGPoint(x: 0, y: nextY), animated: false)
            pump(0.025)
            maxUpOverlaps = max(maxUpOverlaps, tracker.overlapCount())
            if nextY <= minY + 1 && step > 10 { break }
        }
        XCTAssertEqual(maxUpOverlaps, 0, "Reverse upward scroll from bottom must maintain 0 row overlaps")

        // Append a new live turn at the bottom and verify layout remains overlap-free.
        let bottomOffset = max(0, scrollView.contentSize.height - scrollView.bounds.height + scrollView.adjustedContentInset.bottom)
        scrollView.setContentOffset(CGPoint(x: 0, y: bottomOffset), animated: false)
        pumpCycles(6, step: 0.05)
        model.turns.append(LayoutFixtureTurn(id: "a-10", isUser: false, text: Self.nestedReportMarkdownA))
        pumpCycles(12, step: 0.05)
        XCTAssertEqual(tracker.overlapCount(), 0, "Live turn append must maintain 0 row overlaps")
    }

    func testRealChatStageViewLivePreviewFirstAndStreamingStayPinned() async throws {
        let token = "issue-1134-real-chatstage"
        let server = try Slice5LoopbackServer(expectedToken: token)
        defer { server.stop() }

        func makeTranscript(turnPairs: Int, extraTail: String = "", hasEarlier: Bool = true) -> [String: Any] {
            var msgs: [[String: Any]] = []
            var canonical: [[String: Any]] = []
            for idx in 0..<turnPairs {
                let u: [String: Any] = [
                    "id": "u-\(idx)",
                    "sessionId": "t-agy",
                    "role": "user",
                    "text": "User prompt \(idx)",
                    "createdAt": "2026-12-20T06:00:0\(idx % 10).000Z",
                ]
                let body = """
                1. **Point A for turn \(idx)**
                   - Nested detail with `StructuredText` and `BlockVStack`.
                   - Verifying synchronous layout pass on `LazyVStack`.
                2. **Point B for turn \(idx)**
                   - Additional wrapped prose so each turn spans multiple lines.\(idx == turnPairs - 1 ? extraTail : "")
                """
                let a: [String: Any] = [
                    "id": "a-\(idx)",
                    "sessionId": "t-agy",
                    "role": "assistant",
                    "text": body,
                    "createdAt": "2026-12-20T06:00:0\(idx % 10).500Z",
                ]
                msgs.append(u)
                msgs.append(a)
                canonical.append(["id": "u-\(idx)", "message": u, "mergedMessageIds": ["u-\(idx)"], "segments": []])
                canonical.append([
                    "id": "a-\(idx)",
                    "message": a,
                    "mergedMessageIds": ["a-\(idx)"],
                    "segments": [["kind": "markdown", "id": "a-\(idx):md:0", "text": body]],
                ])
            }
            return [
                "terminal": "t-agy",
                "binding": ["kind": "file", "engine": "agy", "sessionId": "s-agy", "source": "/tmp/agy.jsonl"],
                "messages": msgs,
                "canonicalTurns": canonical,
                "hasEarlier": hasEarlier,
                "totalLines": turnPairs * 2 + 20,
            ]
        }

        let initialTranscriptData = try JSONSerialization.data(
            withJSONObject: makeTranscript(turnPairs: 8, hasEarlier: true)
        )
        server.setDelay(method: "getTranscript", seconds: 0.25)
        server.setHandler("getTranscript") { _ in
            initialTranscriptData
        }

        let creds = BridgeCredentials(
            baseURL: URL(string: "http://127.0.0.1:\(server.port)")!,
            token: token,
            name: "Loopback"
        )
        let session = BridgeSessionModel(
            credentialStore: InMemoryCredentialStore(initial: creds),
            defaults: UserDefaults(suiteName: "VelaTest.1134.\(UUID().uuidString)")!
        )
        defer { try? session.unpair() }
        let deadline = Date().addingTimeInterval(5.0)
        while !session.connectionStatus.isConnected && Date() < deadline {
            try await Task.sleep(for: .milliseconds(30))
        }
        XCTAssertTrue(session.connectionStatus.isConnected)

        let term = HerdrTerminal(
            address: "t-agy",
            machine: "local",
            engine: "agy",
            name: "agy-live",
            title: "Live Stream",
            argv: ["agy"],
            cwd: "/tmp/repo",
            state: "live",
            status: HerdrStatus(state: "working", app: "agy")
        )

        let host = UIHostingController(
            rootView: ChatStageView(
                session: session,
                terminal: term,
                showFindBar: .constant(false),
                showBindSheet: .constant(false),
                onSwitchToTerminal: {},
                onJumpToTerminal: { _ in },
                onNewAgentHere: { _ in },
                onRemovedFinished: {}
            )
            .preferredColorScheme(.dark)
        )
        let window = makeTestWindow(rootViewController: host, style: .dark)
        defer { teardownWindow(window) }

        // Push livePreview BEFORE getTranscript returns to exercise livePreview-first landing.
        _ = await server.waitForMethods(["getTranscript"], timeout: 3.0)
        server.pushEvent([
            "type": "event",
            "event": "livePreview",
            "data": ["terminal": "t-agy", "text": "Streaming chunk before snapshot resolves…"],
        ])

        try await Task.sleep(for: .milliseconds(650))
        XCTAssertEqual(
            server.callCount(for: "loadEarlierTranscript"),
            0,
            "livePreview-first with hasEarlier=true must never trigger unsolicited loadEarlierTranscript"
        )

        let scrollView = try XCTUnwrap(findVerticalScrollView(in: window))
        let maxOffset1 = max(0, scrollView.contentSize.height - scrollView.bounds.height + scrollView.adjustedContentInset.bottom)
        let dist1 = abs(scrollView.contentOffset.y - maxOffset1)
        XCTAssertLessThan(dist1, 64, "livePreview-first transcript load must land at real bottom, got dist=\(dist1)")

        // Push 3 rapid streaming bursts (>120pt each) 45ms apart while animating; must stay pinned.
        var tail = ""
        for burst in 1...3 {
            tail += "\n\n### Streaming burst \(burst)\n- Line 1 of burst \(burst)\n- Line 2 of burst \(burst)\n- Line 3 of burst \(burst)\n- Line 4 of burst \(burst)"
            server.pushEvent([
                "type": "event",
                "event": "transcript",
                "data": makeTranscript(turnPairs: 8, extraTail: tail, hasEarlier: true),
            ])
            try await Task.sleep(for: .milliseconds(45))
        }
        try await Task.sleep(for: .milliseconds(450))

        let maxOffset2 = max(0, scrollView.contentSize.height - scrollView.bounds.height + scrollView.adjustedContentInset.bottom)
        let dist2 = abs(scrollView.contentOffset.y - maxOffset2)
        XCTAssertLessThan(dist2, 64, "Rapid streaming bursts mid-animation must keep bottom pin attached, got dist=\(dist2)")
        XCTAssertEqual(server.callCount(for: "loadEarlierTranscript"), 0)
    }

    // MARK: - Helpers

    private func runLayoutPass(useLazy: Bool) -> (rowOverlaps: Int, visibleTextInteractionOverlaps: Int, contentHeight: CGFloat) {
        let model = LayoutFixtureModel()
        for i in 0..<6 {
            model.turns.append(LayoutFixtureTurn(id: "u-\(i)", isUser: true, text: "Turn \(i): check rendering"))
            model.turns.append(
                LayoutFixtureTurn(
                    id: "a-\(i)",
                    isUser: false,
                    text: i.isMultiple(of: 2) ? Self.nestedReportMarkdownA : Self.nestedReportMarkdownB
                )
            )
        }

        let tracker = ContentRowFrameTracker()
        let host = UIHostingController(
            rootView: MarkdownMatrixFixtureView(model: model, useLazy: useLazy, tracker: tracker)
                .preferredColorScheme(.dark)
        )
        let window = makeTestWindow(rootViewController: host, style: .dark)
        defer { teardownWindow(window) }

        pumpCycles(20, step: 0.05)
        guard let scrollView = findVerticalScrollView(in: window) else {
            XCTFail("Expected vertical UIScrollView")
            return (999, 999, 0)
        }

        var maxRowOverlaps = tracker.overlapCount()
        var maxVisibleOverlaps = countVisibleTextInteractionOverlaps(in: scrollView)

        for step in 0..<70 {
            let maxY = max(0, scrollView.contentSize.height - scrollView.bounds.height)
            let nextY = min(maxY, scrollView.contentOffset.y + 220)
            scrollView.setContentOffset(CGPoint(x: 0, y: nextY), animated: false)
            pump(0.02)
            maxRowOverlaps = max(maxRowOverlaps, tracker.overlapCount())
            maxVisibleOverlaps = max(maxVisibleOverlaps, countVisibleTextInteractionOverlaps(in: scrollView))
            if nextY >= maxY - 1 && step > 10 { break }
        }

        for step in 0..<70 {
            let minY = -scrollView.adjustedContentInset.top
            let nextY = max(minY, scrollView.contentOffset.y - 220)
            scrollView.setContentOffset(CGPoint(x: 0, y: nextY), animated: false)
            pump(0.02)
            maxRowOverlaps = max(maxRowOverlaps, tracker.overlapCount())
            maxVisibleOverlaps = max(maxVisibleOverlaps, countVisibleTextInteractionOverlaps(in: scrollView))
            if nextY <= minY + 1 && step > 10 { break }
        }

        for step in 0..<70 {
            let maxY = max(0, scrollView.contentSize.height - scrollView.bounds.height)
            let nextY = min(maxY, scrollView.contentOffset.y + 260)
            scrollView.setContentOffset(CGPoint(x: 0, y: nextY), animated: false)
            pump(0.02)
            if nextY >= maxY - 1 && step > 5 { break }
        }
        pump(0.1)

        maxRowOverlaps = max(maxRowOverlaps, tracker.overlapCount())
        maxVisibleOverlaps = max(maxVisibleOverlaps, countVisibleTextInteractionOverlaps(in: scrollView))
        return (maxRowOverlaps, maxVisibleOverlaps, scrollView.contentSize.height)
    }

    private func makeTestWindow(rootViewController: UIViewController, style: UIUserInterfaceStyle) -> UIWindow {
        let scene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first
        let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow()
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        window.overrideUserInterfaceStyle = style
        window.rootViewController = rootViewController
        window.makeKeyAndVisible()
        return window
    }

    private func teardownWindow(_ window: UIWindow) {
        window.isHidden = true
        window.rootViewController = nil
    }

    private func pump(_ seconds: TimeInterval) {
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
    }

    private func pumpCycles(_ count: Int, step: TimeInterval) {
        for _ in 0..<count {
            pump(step)
        }
    }

    private func findVerticalScrollView(in view: UIView) -> UIScrollView? {
        if let scrollView = view as? UIScrollView, scrollView.bounds.height > 300 {
            return scrollView
        }
        for subview in view.subviews {
            if let found = findVerticalScrollView(in: subview) {
                return found
            }
        }
        return nil
    }

    private func countVisibleTextInteractionOverlaps(in scrollView: UIScrollView) -> Int {
        var visibleRects: [CGRect] = []
        func walk(_ view: UIView, ancestorVisible: Bool) {
            let visible = ancestorVisible && !view.isHidden && view.alpha > 0.01
            if String(describing: type(of: view)).contains("UITextInteractionView") {
                let rect = view.convert(view.bounds, to: scrollView)
                if visible && rect.height > 10 && rect.width > 10 {
                    visibleRects.append(rect)
                }
            }
            for subview in view.subviews {
                walk(subview, ancestorVisible: visible)
            }
        }
        walk(scrollView, ancestorVisible: true)

        var overlaps = 0
        for i in 0..<visibleRects.count {
            for j in (i + 1)..<visibleRects.count {
                let intersection = visibleRects[i].intersection(visibleRects[j])
                if !intersection.isNull && intersection.height > 4 {
                    overlaps += 1
                }
            }
        }
        return overlaps
    }
}

private struct LayoutFixtureTurn: Identifiable {
    let id: String
    let isUser: Bool
    let text: String
}

@MainActor
@Observable
private final class LayoutFixtureModel {
    var turns: [LayoutFixtureTurn] = []
    var textSize: ChatTextSize = .small
    var isDark = true
}

@MainActor
private final class ContentRowFrameTracker {
    var frames: [String: CGRect] = [:]

    func record(id: String, frame: CGRect) {
        if frame.height > 0 {
            frames[id] = frame
        }
    }

    func remove(id: String) {
        frames.removeValue(forKey: id)
    }

    func overlapCount() -> Int {
        let sorted = frames.values.sorted { $0.minY < $1.minY }
        var count = 0
        for i in 0..<sorted.count {
            for j in (i + 1)..<sorted.count {
                let intersection = sorted[i].intersection(sorted[j])
                if !intersection.isNull && intersection.height > 2 {
                    count += 1
                }
            }
        }
        return count
    }
}

private struct MarkdownMatrixFixtureView: View {
    @Bindable var model: LayoutFixtureModel
    let useLazy: Bool
    let tracker: ContentRowFrameTracker

    var body: some View {
        ScrollView {
            Group {
                if useLazy {
                    LazyVStack(alignment: .leading, spacing: 18) {
                        rows
                    }
                } else {
                    VStack(alignment: .leading, spacing: 18) {
                        rows
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .coordinateSpace(name: "chatFixtureContent")
        }
        .background(Color.black.ignoresSafeArea())
    }

    @ViewBuilder
    private var rows: some View {
        ForEach(model.turns) { turn in
            Group {
                if turn.isUser {
                    Text(turn.text)
                        .font(.system(size: model.textSize.pointSize))
                        .foregroundStyle(.white)
                        .padding(12)
                        .background(Color(white: 0.14), in: RoundedRectangle(cornerRadius: 20))
                        .frame(maxWidth: .infinity, alignment: .trailing)
                } else {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("Antigravity · \(turn.id)")
                            .font(.caption.bold())
                            .foregroundStyle(.white)
                        VelaMarkdownView(markdown: turn.text, textSize: model.textSize)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .onGeometryChange(for: CGRect.self) { proxy in
                proxy.frame(in: .named("chatFixtureContent"))
            } action: { rect in
                tracker.record(id: turn.id, frame: rect)
            }
            .onDisappear {
                tracker.remove(id: turn.id)
            }
            .id(turn.id)
        }
    }
}

private struct DynamicEnvFixtureView: View {
    @Bindable var model: LayoutFixtureModel
    let tracker: ContentRowFrameTracker

    var body: some View {
        MarkdownMatrixFixtureView(model: model, useLazy: true, tracker: tracker)
            .preferredColorScheme(model.isDark ? .dark : .light)
    }
}

private struct DelayedTranscriptFixtureView: View {
    @Bindable var model: LayoutFixtureModel
    let tracker: ContentRowFrameTracker

    var body: some View {
        Group {
            if model.turns.isEmpty {
                ProgressView("Loading transcript…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 18) {
                        ForEach(model.turns) { turn in
                            Group {
                                if turn.isUser {
                                    Text(turn.text)
                                        .font(.system(size: model.textSize.pointSize))
                                        .foregroundStyle(.white)
                                        .padding(12)
                                        .background(Color(white: 0.14), in: RoundedRectangle(cornerRadius: 20))
                                        .frame(maxWidth: .infinity, alignment: .trailing)
                                } else {
                                    VStack(alignment: .leading, spacing: 10) {
                                        Text("Antigravity · \(turn.id)")
                                            .font(.caption.bold())
                                            .foregroundStyle(.white)
                                        VelaMarkdownView(markdown: turn.text, textSize: model.textSize)
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                            .onGeometryChange(for: CGRect.self) { proxy in
                                proxy.frame(in: .named("delayedFixtureContent"))
                            } action: { rect in
                                tracker.record(id: turn.id, frame: rect)
                            }
                            .onDisappear {
                                tracker.remove(id: turn.id)
                            }
                            .id(turn.id)
                        }
                        Color.clear.frame(height: 1).id("chat-bottom-anchor")
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .coordinateSpace(name: "delayedFixtureContent")
                }
                .defaultScrollAnchor(.bottom, for: .initialOffset)
            }
        }
        .background(Color.black.ignoresSafeArea())
    }
}
#endif
