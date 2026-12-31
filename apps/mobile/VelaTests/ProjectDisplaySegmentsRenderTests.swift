#if os(iOS)
import os
import SwiftUI
import UIKit
import VelaProtocol
@testable import VelaUI
import XCTest

/// iOS 26 Simulator rendering tests for Projects `displaySegments` parity:
/// - `ProjectMessageRowView` consuming host-projected `.prose`, `.code`, `.artifactCard`
///   (inline HTML + `open-artifacts:`), `.projectInline`, and `.mdx` (`IntelligentUIBlockView`)
/// - Real loopback `ui.compile` RPC round-trip from `ProjectMessageRowView`
/// - Distinct segment IDs on inter-agent relay row & legacy `displaySegments == nil` fallback
/// - Light + OLED Dark in `en` and `zh-Hans` with zero crashes.
@MainActor
final class ProjectDisplaySegmentsRenderTests: XCTestCase {
    private func connectSession(port: UInt16, token: String) async throws -> BridgeSessionModel {
        let creds = BridgeCredentials(
            baseURL: URL(string: "http://127.0.0.1:\(port)")!,
            token: token,
            name: "Loopback-ProjectSegments"
        )
        let session = BridgeSessionModel(
            credentialStore: InMemoryCredentialStore(initial: creds),
            defaults: UserDefaults(suiteName: "VelaTest.projseg.\(UUID().uuidString)")!
        )
        let deadline = Date().addingTimeInterval(5.0)
        while !session.connectionStatus.isConnected && Date() < deadline {
            try await Task.sleep(for: .milliseconds(30))
        }
        XCTAssertTrue(session.connectionStatus.isConnected)
        return session
    }

    private func renderInWindow<V: View>(
        _ view: V,
        style: UIUserInterfaceStyle,
        locale: Locale,
        minPumpSeconds: TimeInterval = 0.25,
        timeoutSeconds: TimeInterval = 3.0,
        until condition: () -> Bool = { true }
    ) async {
        let host = UIHostingController(
            rootView: view
                .environment(\.locale, locale)
                .preferredColorScheme(style == .dark ? .dark : .light)
        )
        guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else {
            XCTFail("Expected active UIWindowScene in simulator host")
            return
        }
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        window.overrideUserInterfaceStyle = style
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        let minEnd = Date().addingTimeInterval(minPumpSeconds)
        let deadline = Date().addingTimeInterval(max(minPumpSeconds, timeoutSeconds))
        while Date() < deadline {
            if Date() >= minEnd && condition() {
                break
            }
            try? await Task.sleep(for: .milliseconds(30))
        }
    }

    func testProjectMessageRowRendersHostDisplaySegmentsCompilesIntelligentUiAndFallsBackInLightAndDark() async throws {
        let token = "proj-display-segments-token"
        let server = try Slice5LoopbackServer(expectedToken: token)
        defer { server.stop() }

        let compileCalls = OSAllocatedUnfairLock<Int>(initialState: 0)
        server.setHandler("compile") { payload in
            compileCalls.withLock { $0 += 1 }
            let requestedRuntime = (payload["includeRuntime"] as? Bool) == true
            var body: [String: Any] = [
                "status": "ok",
                "code": "function __VelaUI() { return __h(Text, null, 'Rollout'); } return __VelaUI;",
                "autoClosedCount": 0,
                "compileMs": 0.4,
                "cached": !requestedRuntime,
                "hash": "proj-s3-compile",
            ]
            if requestedRuntime {
                body["runtimeSource"] = "(function(){})"
            }
            return try! JSONSerialization.data(withJSONObject: body)
        }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let thread = ProjectThreadRef(
            id: "thr_ui",
            title: "UI Worker",
            terminalAddress: "t-ui",
            engine: .codex,
            worktreePath: "/tmp/wt/ui",
            status: .working,
            pinned: false,
            createdAt: 1_798_000_000_000,
            updatedAt: 1_798_004_000_000
        )
        let projectedMsg = ProjectMessage(
            id: "msg_proj_1",
            projectSlug: "vela-ios",
            target: "channel",
            author: .coordinator(threadId: "main_1"),
            content: "Fallback text",
            timestamp: 1_798_004_000_000,
            attachedOutputs: [
                ProjectAttachedOutput(kind: .artifact, label: "Summary", pathOrUrl: "library/Artifacts/summary.md"),
            ],
            displaySegments: [
                .prose(id: "proj-msg:msg_proj_1:prose:0", markdown: "Rollout ready for review.", hasMath: false),
                .code(id: "proj-msg:msg_proj_1:code:0", lang: "swift", code: "let ok = true", isClosed: true),
                .artifactCard(
                    id: "proj-msg:msg_proj_1:art:0",
                    card: CanonicalDisplayArtifactCard(
                        artifactId: "proj-msg:msg_proj_1:art:0",
                        kind: .html,
                        title: "Launch Metrics",
                        language: "html",
                        lineCount: 4,
                        byteLength: 88,
                        inlineSource: "<!doctype html><html><title>Launch Metrics</title></html>"
                    )
                ),
                .artifactCard(
                    id: "oa:proj-msg:msg_proj_1:art_1",
                    card: CanonicalDisplayArtifactCard(
                        artifactId: "oa:proj-msg:msg_proj_1:art_1",
                        kind: .openArtifacts,
                        title: "Prototype Deck",
                        language: "artifact",
                        lineCount: 0,
                        byteLength: 0,
                        previewRef: "open-artifacts:art_1",
                        url: "open-artifacts://artifact/art_1"
                    )
                ),
                .projectInline(
                    id: "proj-msg:msg_proj_1:proj:0",
                    inline: .threadPill(threadId: "thr_ui", label: nil, status: "working", raw: "[[thread:thr_ui]]")
                ),
                .mdx(
                    id: "proj-msg:msg_proj_1:mdx:0",
                    source: "<Card title=\"Rollout\" />",
                    mode: .fenced,
                    isClosed: true
                ),
            ]
        )
        let relayMsg = ProjectMessage(
            id: "msg_relay_1",
            projectSlug: "vela-ios",
            target: "channel",
            author: .thread(threadId: "thr_ui", threadTitle: "UI Worker"),
            content: "Built interactive dashboard.",
            timestamp: 1_798_004_050_000,
            displaySegments: [
                .prose(id: "proj-msg:msg_relay_1:prose:0", markdown: "Built interactive dashboard.", hasMath: false),
                .artifactCard(
                    id: "proj-msg:msg_relay_1:art:0",
                    card: CanonicalDisplayArtifactCard(
                        artifactId: "proj-msg:msg_relay_1:art:0",
                        kind: .mermaid,
                        title: "Delivery Flow",
                        language: "mermaid",
                        lineCount: 3,
                        byteLength: 44,
                        inlineSource: "flowchart LR\n  Thread --> Main"
                    )
                ),
            ]
        )
        let legacyMsg = ProjectMessage(
            id: "msg_legacy_1",
            projectSlug: "vela-ios",
            target: "channel",
            author: .coordinator(threadId: "main_1"),
            content: "Legacy update [[thread:thr_ui]]",
            timestamp: 1_798_004_100_000
        )

        for style in [UIUserInterfaceStyle.light, .dark] {
            let expectedMinCompiles = compileCalls.withLock { $0 } + 1
            await renderInWindow(
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        ProjectMessageRowView(
                            message: projectedMsg,
                            threads: [thread],
                            snapshot: nil,
                            textSize: .default,
                            session: session,
                            terminalAddress: "t-main",
                            workspaceRoot: "/tmp/wt/ui",
                            onSendToAgent: { _ in },
                            onOpenThread: { _ in },
                            onOpenLibraryNode: { _ in }
                        )
                        ProjectMessageRowView(
                            message: relayMsg,
                            threads: [thread],
                            snapshot: nil,
                            textSize: .default,
                            session: session,
                            terminalAddress: "t-ui",
                            workspaceRoot: "/tmp/wt/ui",
                            onSendToAgent: { _ in },
                            onOpenThread: { _ in },
                            onOpenLibraryNode: { _ in }
                        )
                        ProjectMessageRowView(
                            message: legacyMsg,
                            threads: [thread],
                            snapshot: nil,
                            textSize: .default,
                            session: session,
                            onOpenThread: { _ in },
                            onOpenLibraryNode: { _ in }
                        )
                    }
                    .padding(16)
                },
                style: style,
                locale: Locale(identifier: style == .light ? "en" : "zh-Hans"),
                until: { compileCalls.withLock { $0 } >= expectedMinCompiles }
            )
        }

        XCTAssertGreaterThanOrEqual(
            compileCalls.withLock { $0 },
            2,
            "Expected ProjectMessageRowView to trigger a real Host Bridge ui.compile RPC in both Light and Dark renders"
        )
    }

    func testProjectListRowRendersUnifiedPackAStatusMarksInLightAndDark() async {
        func makeRecord(_ slug: String, _ name: String) -> ProjectRecord {
            ProjectRecord(
                schemaVersion: 1,
                id: "proj_\(slug)",
                slug: slug,
                name: name,
                goal: "Parity test",
                repos: [],
                engineDefaults: ProjectEngineDefaults(
                    coordinator: ProjectEngineTarget(engine: .claude),
                    defaultThread: ProjectEngineTarget(engine: .codex)
                ),
                useAccountMemory: true,
                p2pEnabled: false,
                autoSleepIdleThreads: true,
                worktreeSetupScript: "",
                pinned: slug == "p-blocked",
                archived: false,
                mainTerminalAddress: nil,
                createdAt: 1_798_000_000_000,
                updatedAt: 1_798_000_000_000
            )
        }

        let rows: [(ProjectRecord, ProjectRowIndicator)] = [
            (makeRecord("p-blocked", "Blocked Project"), .blocked(waitingCount: 2)),
            (makeRecord("p-working", "Working Project"), .working),
            (makeRecord("p-thinking", "Thinking Project"), .thinking),
            (makeRecord("p-idle", "Idle Project"), .idle),
        ]

        for style in [UIUserInterfaceStyle.light, .dark] {
            await renderInWindow(
                VStack(spacing: 0) {
                    ForEach(rows, id: \.0.slug) { record, indicator in
                        ProjectListRow(project: record, indicator: indicator)
                    }
                }
                .padding(16),
                style: style,
                locale: Locale(identifier: style == .light ? "en" : "zh-Hans"),
                minPumpSeconds: 0.2
            )
        }

        XCTAssertEqual(ProjectRowIndicator.blocked(waitingCount: 2).statusMarkState, .blocked)
        XCTAssertEqual(ProjectRowIndicator.working.statusMarkState, .working)
        XCTAssertEqual(ProjectRowIndicator.thinking.statusMarkState, .thinking)
        XCTAssertNil(ProjectRowIndicator.idle.statusMarkState)
    }

    func testProjectMessageRow1A2A3AParityAndImagePreviewRPCInLightAndDark() async throws {
        let token = "proj-1a2a3a-parity-token"
        let server = try Slice5LoopbackServer(expectedToken: token)
        defer { server.stop() }

        // Genuine 24x16 PNG rendered via UIKit so ImageIO decodes the thumbnail cleanly with zero CRC warnings
        let pngBytes = UIGraphicsImageRenderer(size: CGSize(width: 24, height: 16)).pngData { ctx in
            UIColor(red: 0.12, green: 0.48, blue: 0.33, alpha: 1).setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 24, height: 16))
        }
        let pngDataUrl = "data:image/png;base64,\(pngBytes.base64EncodedString())"
        let imageCalls = OSAllocatedUnfairLock<Int>(initialState: 0)
        server.setHandler("readAttachmentImage") { _ in
            imageCalls.withLock { $0 += 1 }
            return try! JSONEncoder().encode(pngDataUrl)
        }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let thread = ProjectThreadRef(
            id: "thr_effort",
            title: "Fix Effort Popover",
            terminalAddress: "t-effort",
            engine: .codex,
            worktreePath: "/tmp/wt/effort",
            status: .working,
            pinned: false,
            createdAt: 1_798_000_000_000,
            updatedAt: 1_798_004_000_000
        )

        let coord1 = ProjectMessage(
            id: "msg_1a_1",
            projectSlug: "vela-ios",
            target: "channel",
            author: .coordinator(threadId: "main_1"),
            content: "- **已立刻建单**：#1433 → **[[thread:thr_effort|Fix Effort Popover]]**（与手上 3 条线程零文件冲突）",
            timestamp: 1_798_004_000_000,
            attachedOutputs: [
                ProjectAttachedOutput(
                    kind: .url,
                    label: "PR #1437 · Effort Popover",
                    pathOrUrl: "https://github.com/glows777/Vela/pull/1437",
                    description: "Adapts effort quick-popover width"
                ),
                ProjectAttachedOutput(
                    kind: .file,
                    label: "project-message-stream.tsx",
                    pathOrUrl: "/tmp/wt/effort/project-message-stream.tsx"
                ),
            ],
            displaySegments: [
                .prose(id: "s1", markdown: "- **已立刻建单**：#1433 → **", hasMath: false),
                .projectInline(
                    id: "s2",
                    inline: .threadPill(
                        threadId: "thr_effort",
                        label: "Fix Effort Popover",
                        status: "working",
                        raw: "[[thread:thr_effort|Fix Effort Popover]]"
                    )
                ),
                .prose(id: "s3", markdown: "**（与手上 3 条线程零文件冲突）", hasMath: false),
            ]
        )

        let humanWithImage = ProjectMessage(
            id: "msg_1a_human",
            projectSlug: "vela-ios",
            target: "channel",
            author: .human,
            content: "看看这张截图的对齐效果",
            timestamp: 1_798_004_020_000,
            attachedOutputs: [
                ProjectAttachedOutput(
                    kind: .file,
                    label: "image-6.png",
                    pathOrUrl: "/Users/dev/.local/state/herdr-core/default/files/t1nv/image-6.png"
                ),
            ]
        )

        let coordSilent = ProjectMessage(
            id: "msg_1a_2",
            projectSlug: "vela-ios",
            target: "channel",
            author: .coordinator(threadId: "main_1"),
            content: "PR #1432 已合入。",
            timestamp: 1_798_004_040_000,
            notify: false
        )

        let coordConsecutive = ProjectMessage(
            id: "msg_1a_3",
            projectSlug: "vela-ios",
            target: "channel",
            author: .coordinator(threadId: "main_1"),
            content: "连续 Coordinator 消息通过细线清晰分隔。",
            timestamp: 1_798_004_060_000
        )

        for style in [UIUserInterfaceStyle.light, .dark] {
            await renderInWindow(
                ScrollView {
                    VStack(alignment: .leading, spacing: 22) {
                        ProjectMessageRowView(
                            message: coord1,
                            threads: [thread],
                            snapshot: nil,
                            textSize: .default,
                            session: session,
                            terminalAddress: "t-main",
                            isConsecutiveAgent: false,
                            onOpenThread: { _ in },
                            onOpenLibraryNode: { _ in }
                        )
                        ProjectMessageRowView(
                            message: humanWithImage,
                            threads: [thread],
                            snapshot: nil,
                            textSize: .default,
                            session: session,
                            terminalAddress: "t-main",
                            isConsecutiveAgent: false,
                            onOpenThread: { _ in },
                            onOpenLibraryNode: { _ in }
                        )
                        ProjectMessageRowView(
                            message: coordSilent,
                            threads: [thread],
                            snapshot: nil,
                            textSize: .default,
                            session: session,
                            terminalAddress: "t-main",
                            isConsecutiveAgent: false,
                            onOpenThread: { _ in },
                            onOpenLibraryNode: { _ in }
                        )
                        ProjectMessageRowView(
                            message: coordConsecutive,
                            threads: [thread],
                            snapshot: nil,
                            textSize: .default,
                            session: session,
                            terminalAddress: "t-main",
                            isConsecutiveAgent: true,
                            onOpenThread: { _ in },
                            onOpenLibraryNode: { _ in }
                        )
                    }
                    .padding(16)
                },
                style: style,
                locale: Locale(identifier: style == .light ? "en" : "zh-Hans"),
                minPumpSeconds: 0.3,
                until: { imageCalls.withLock { $0 } >= 1 }
            )
        }

        XCTAssertGreaterThanOrEqual(
            imageCalls.withLock { $0 },
            1,
            "Expected human raster image output to request thumbnail via Bridge readAttachmentImage RPC"
        )
    }

    func testProjectMessageStreamEmptyStatesRenderWithoutLegacyHintInLightAndDark() async throws {
        let token = "proj-empty-stream-1445-token"
        let server = try Slice5LoopbackServer(expectedToken: token)
        defer { server.stop() }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let projectWithMain = ProjectRecord(
            schemaVersion: 1,
            id: "proj_vela_ios",
            slug: "vela-ios",
            name: "Vela iOS",
            goal: "Keep empty streams clean",
            repos: [ProjectRepo(id: "r1", path: "/Users/dev/Vela", machine: nil, defaultBranch: "main")],
            engineDefaults: ProjectEngineDefaults(
                coordinator: ProjectEngineTarget(engine: .claude),
                defaultThread: ProjectEngineTarget(engine: .codex)
            ),
            useAccountMemory: true,
            p2pEnabled: false,
            autoSleepIdleThreads: true,
            worktreeSetupScript: "",
            pinned: false,
            archived: false,
            mainTerminalAddress: "t-main",
            createdAt: 1_798_000_000_000,
            updatedAt: 1_798_004_000_000
        )
        let workingThread = ProjectThreadRef(
            id: "thr_work_empty",
            title: "Active Empty Thread",
            terminalAddress: "t-work-empty",
            engine: .codex,
            worktreePath: "/tmp/wt/work",
            status: .working,
            pinned: false,
            createdAt: 1_798_000_000_000,
            updatedAt: 1_798_004_000_000
        )
        let idleThread = ProjectThreadRef(
            id: "thr_idle_empty",
            title: "Idle Empty Thread",
            terminalAddress: "t-idle-empty",
            engine: .claude,
            worktreePath: "/tmp/wt/idle",
            status: .readyForReview,
            pinned: false,
            createdAt: 1_798_000_000_000,
            updatedAt: 1_798_004_000_000
        )

        session.projects.liveState.setInfo(
            ProjectInfoResult(
                project: projectWithMain,
                instructions: "",
                threads: [workingThread, idleThread],
                pendingProposals: [],
                pendingP2PApprovals: [],
                p2pGrants: []
            )
        )
        session.projects.liveState.setTurnStatus(
            ProjectTurnStatus(
                projectSlug: "vela-ios",
                target: "thr_work_empty",
                phase: .working,
                startedAt: 1_798_004_000_000,
                updatedAt: 1_798_004_001_000
            ),
            projectSlug: "vela-ios",
            target: "thr_work_empty"
        )

        for style in [UIUserInterfaceStyle.light, .dark] {
            let locale = Locale(identifier: style == .light ? "en" : "zh-Hans")
            await renderInWindow(
                ProjectMessageStreamView(
                    session: session,
                    projectSlug: "vela-ios",
                    target: "thr_work_empty",
                    terminalAddress: "t-work-empty",
                    onOpenThread: { _ in },
                    onSwitchToSession: {},
                    onOpenLibraryNode: { _ in }
                ),
                style: style,
                locale: locale,
                minPumpSeconds: 0.2
            )
            await renderInWindow(
                ProjectMessageStreamView(
                    session: session,
                    projectSlug: "vela-ios",
                    target: "thr_idle_empty",
                    terminalAddress: "t-idle-empty",
                    onOpenThread: { _ in },
                    onSwitchToSession: {},
                    onOpenLibraryNode: { _ in }
                ),
                style: style,
                locale: locale,
                minPumpSeconds: 0.2
            )
            await renderInWindow(
                ProjectMessageStreamView(
                    session: session,
                    projectSlug: "vela-ios",
                    target: ProjectsMessagesHelpers.channelTarget,
                    terminalAddress: "t-main",
                    onOpenThread: { _ in },
                    onSwitchToSession: {},
                    onOpenLibraryNode: { _ in }
                ),
                style: style,
                locale: locale,
                minPumpSeconds: 0.2
            )
        }

        XCTAssertEqual(
            ProjectsMessagesHelpers.emptyStreamPresentation(
                isLoading: false,
                isChannel: false,
                hasMainSession: false,
                turnStatus: session.projects.turnStatus(for: "vela-ios", target: "thr_work_empty"),
                terminal: nil,
                thread: workingThread
            ),
            .workingBlank
        )
        XCTAssertEqual(
            ProjectsMessagesHelpers.emptyStreamPresentation(
                isLoading: false,
                isChannel: false,
                hasMainSession: false,
                turnStatus: nil,
                terminal: nil,
                thread: idleThread
            ),
            .quietEmptyThread
        )
        XCTAssertEqual(
            ProjectsMessagesHelpers.emptyStreamPresentation(
                isLoading: false,
                isChannel: true,
                hasMainSession: true,
                turnStatus: nil,
                terminal: nil
            ),
            .quietEmptyChannel
        )
    }
}
#endif
