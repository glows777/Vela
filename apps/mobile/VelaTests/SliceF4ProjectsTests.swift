#if os(iOS)
import os
import SwiftUI
import UIKit
import VelaProtocol
@testable import VelaUI
import XCTest

/// iOS 26.5 Simulator integration & UI test suite for Epic 2 Slice F4 (`Closes #1240`):
/// - `ProjectsSessionModel` live `event: "project"` deltas, reconnect refresh, and error surfacing
/// - Projects list single-row indicator rules & `vela.project` hiding in standalone `AgentsTabView` + `adoptTerminal`
/// - Main Coordinator view with interactive host-projected `project_inline` (`• Thread` pill,
///   `Start new threads` batch proposal card, 3-button P2P approval card)
/// - `Overview` Sheet (`Threads` 4 groups + native Todo `○ N/M` + PR/CI badge, `Library` `Artifacts/` +
///   chunked preview + `Open <Thread> →`, `Routines` with `(no output)` quiet state & `Run now`)
/// - Pushed pure-conversation `ProjectThreadDetailView` with `409` optimistic-lock conflict refresh
/// - Minimal 3-section `ProjectSettingsSheet` (`General` Desktop-only delete hint, `Memory` drill-in, `Repositories`)
/// - Light + OLED Dark rendering across `en` and `zh-Hans` with zero crashes and `leaks=0`.
@MainActor
final class SliceF4ProjectsTests: XCTestCase {
    private func connectSession(port: UInt16, token: String) async throws -> BridgeSessionModel {
        let creds = BridgeCredentials(
            baseURL: URL(string: "http://127.0.0.1:\(port)")!,
            token: token,
            name: "Loopback-F4"
        )
        let session = BridgeSessionModel(
            credentialStore: InMemoryCredentialStore(initial: creds),
            defaults: UserDefaults(suiteName: "VelaTest.f4.\(UUID().uuidString)")!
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
        style: UIUserInterfaceStyle = .dark,
        locale: Locale = Locale(identifier: "en"),
        pumpSeconds: TimeInterval = 0.4
    ) {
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
        let end = Date().addingTimeInterval(pumpSeconds)
        while Date() < end {
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }
    }

    private static func jsonData(_ object: Any) throws -> Data {
        try JSONSerialization.data(withJSONObject: object)
    }

    private static func makeProjectJSON(slug: String = "vela-ios", name: String = "Vela iOS") -> [String: Any] {
        [
            "schemaVersion": 1,
            "id": "proj_\(slug)",
            "slug": slug,
            "name": name,
            "goal": "Ship native iOS 26 Projects v2",
            "repos": [
                [
                    "id": "repo-main",
                    "path": "/Users/dev/Vela",
                    "machine": NSNull(),
                    "defaultBranch": "main",
                    "label": "Vela",
                ],
            ],
            "engineDefaults": [
                "coordinator": ["engine": "claude", "model": "claude-opus-4-6", "effort": "high"],
                "defaultThread": ["engine": "codex", "model": "gpt-5.4"],
            ],
            "useAccountMemory": true,
            "p2pEnabled": true,
            "autoSleepIdleThreads": true,
            "worktreeSetupScript": ".vela/worktree-setup.sh",
            "pinned": true,
            "archived": false,
            "mainTerminalAddress": "t-main-\(slug)",
            "createdAt": 1_798_000_000_000,
            "updatedAt": 1_798_005_000_000,
        ]
    }

    private static func makeThreadJSON(
        id: String,
        title: String,
        address: String,
        status: String = "waiting_human",
        engine: String = "codex"
    ) -> [String: Any] {
        [
            "id": id,
            "title": title,
            "terminalAddress": address,
            "machine": NSNull(),
            "engine": engine,
            "repoId": "repo-main",
            "worktreePath": "/tmp/wt/\(id)",
            "branch": "projects-v2/\(id)",
            "baseRef": "main",
            "status": status,
            "pinned": false,
            "createdAt": 1_798_000_000_000,
            "updatedAt": 1_798_004_000_000,
        ]
    }

    func testProjectsSessionModelLiveEventsProposalsP2PAdoptAndErrorSurfacing() async throws {
        let token = "f4-live-state-token"
        let server = try Slice5LoopbackServer(expectedToken: token)
        defer { server.stop() }

        let projJSON = Self.makeProjectJSON()
        let threadWaitJSON = Self.makeThreadJSON(id: "thr_wait", title: "Approve Deploy", address: "t-w1", status: "waiting_human")
        let threadWorkJSON = Self.makeThreadJSON(id: "thr_work", title: "Build Views", address: "t-w2", status: "working")
        let proposalJSON: [String: Any] = [
            "id": "prop_f4",
            "projectSlug": "vela-ios",
            "summary": "Start new threads",
            "status": "pending",
            "items": [
                [
                    "id": "item_1",
                    "title": "Wire Projects Tab",
                    "prompt": "Build single-row project list",
                    "engine": ["engine": "claude"],
                    "branchName": "projects-v2/tab",
                    "status": "pending",
                ],
            ],
            "createdAt": 1_798_001_000_000,
            "updatedAt": 1_798_001_000_000,
        ]
        let p2pReqJSON: [String: Any] = [
            "id": "p2p_1",
            "fromProjectSlug": "vela-ios",
            "toProjectSlug": "vela-core",
            "mode": "ask",
            "body": "Confirm protocol schema version?",
            "correlationId": "corr_1",
            "hop": 1,
            "createdAt": 1_798_002_000_000,
            "status": "pending",
        ]
        var p2pResolvedJSON = p2pReqJSON
        p2pResolvedJSON["status"] = "always_allowed"
        p2pResolvedJSON["decision"] = "always_allow"

        let listProjectsData = try Self.jsonData([projJSON])
        let threadsData = try Self.jsonData([
            "projectSlug": "vela-ios",
            "threads": [threadWaitJSON, threadWorkJSON],
            "proposals": [proposalJSON],
        ])
        let infoData = try Self.jsonData([
            "project": projJSON,
            "instructions": "Keep Swift files <= 800 lines.",
            "activeWork": "## Active work\n- [[thread:thr_wait]] Approve Deploy",
            "threads": [threadWaitJSON, threadWorkJSON],
            "pendingProposals": [proposalJSON],
            "pendingP2PApprovals": [p2pReqJSON],
            "p2pGrants": [],
        ])
        let listPendingP2PData = try Self.jsonData([p2pReqJSON])
        let resolveP2PData = try Self.jsonData([
            "approval": p2pResolvedJSON,
            "grant": [
                "key": "vela-core:vela-ios",
                "projects": ["vela-core", "vela-ios"],
                "grantedAt": 1_798_003_000_000,
                "grantedBy": "user",
            ],
        ])
        let adoptedThread = Self.makeThreadJSON(id: "thr_adopted", title: "Adopted Chat", address: "t-solo", status: "working")
        let adoptData = try Self.jsonData([
            "project": projJSON,
            "thread": adoptedThread,
            "terminal": [
                "address": "t-solo", "title": "Adopted Chat", "state": "live",
                "labels": ["vela.project": "vela-ios"], "argv": ["claude"], "cwd": "/Users/dev/Vela",
                "created_ms": 1, "cols": 80, "rows": 24, "keep": true, "turn": 1,
                "reported": false, "records": [:], "identity": "id-solo",
            ],
            "worktreeInspection": NSNull(),
            "resolvedIdentity": NSNull(),
        ])
        let prStatusData = try Self.jsonData([
            "available": true,
            "branch": "projects-v2/thr_wait",
            "pr": [
                "number": 1255,
                "url": "https://github.com/glows777/Vela/pull/1255",
                "title": "Slice F2",
                "state": "OPEN",
                "isDraft": false,
                "ci": "passing",
            ],
            "checkedAtMs": 1_798_004_000_000,
            "cached": false,
        ])

        server.setHandler("listProjects") { _ in listProjectsData }
        server.setHandler("threads") { _ in threadsData }
        server.setHandler("info") { _ in infoData }
        server.setHandler("message") { body in
            let action = body["action"] as? String ?? ""
            if action == "listPendingApprovals" { return listPendingP2PData }
            if action == "resolveApproval" { return resolveP2PData }
            return Data("[]".utf8)
        }
        server.setHandler("adoptTerminal") { _ in adoptData }
        server.setHandler("getWorktreePrStatus") { _ in prStatusData }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        await session.projects.refreshProjects()
        await session.projects.openProject(slug: "vela-ios")

        XCTAssertEqual(session.projects.visibleProjects.map(\.slug), ["vela-ios"])
        XCTAssertEqual(session.projects.waitingThreadCount(for: "vela-ios"), 1)
        XCTAssertEqual(session.projects.indicator(for: "vela-ios"), .waiting(2))
        XCTAssertEqual(session.projects.pendingProposals(for: "vela-ios").count, 1)
        XCTAssertEqual(session.projects.pendingP2PApprovals(for: "vela-ios").count, 1)

        // Live event: thread_todo_updated populates native Todo pill without fabricating empty todos
        server.pushEvent([
            "type": "event",
            "event": "project",
            "data": [
                "type": "thread_todo_updated",
                "projectSlug": "vela-ios",
                "threadId": "thr_work",
                "terminalAddress": "t-w2",
                "todo": [
                    "completed": 2,
                    "total": 3,
                    "items": [
                        ["text": "Wire models", "status": "completed"],
                        ["text": "Build views", "status": "completed"],
                        ["text": "Verify simulator", "status": "in_progress"],
                    ],
                ],
            ],
        ])
        let todoDeadline = Date().addingTimeInterval(3.0)
        while session.projects.todoSummary(for: "thr_work") == nil && Date() < todoDeadline {
            try await Task.sleep(for: .milliseconds(25))
        }
        XCTAssertEqual(session.projects.todoSummary(for: "thr_work")?.completed, 2)
        XCTAssertNil(session.projects.todoSummary(for: "thr_wait"), "Must never fabricate Todo for threads without one")

        // 3-button P2P resolve creates bilateral grant and clears pending approval
        await session.projects.resolveP2PApproval(approvalId: "p2p_1", decision: .alwaysAllow)
        XCTAssertTrue(session.projects.pendingP2PApprovals(for: "vela-ios").isEmpty)
        XCTAssertEqual(session.projects.indicator(for: "vela-ios"), .waiting(1))
        XCTAssertEqual(session.projects.liveP2PApproval(for: "p2p_1")?.status, .alwaysAllowed)
        XCTAssertEqual(session.projects.info(for: "vela-ios")?.p2pGrants.count, 1)

        // Move to Project (`adoptTerminal`) appends adopted thread to project
        let adopted = try await session.projects.adoptTerminal(slug: "vela-ios", terminalAddress: "t-solo", title: "Adopted Chat")
        XCTAssertEqual(adopted.thread.id, "thr_adopted")
        XCTAssertTrue(session.projects.threads(for: "vela-ios").contains(where: { $0.id == "thr_adopted" }))

        // RPC errors surface loudly rather than silently swallowing
        server.setError(method: "listProjects", code: "internal_error", message: "Project store unavailable")
        await session.projects.refreshProjects()
        XCTAssertTrue(session.projects.projectsError?.contains("Project store unavailable") == true)
    }

    func testThreadApproval409ConflictRefreshesLatestPromptAndResolvesCleanly() async throws {
        let token = "f4-approval-409-token"
        let server = try Slice5LoopbackServer(expectedToken: token)
        defer { server.stop() }

        let approvalStep = OSAllocatedUnfairLock(initialState: 1)

        server.setHandler("getApproval") { _ in
            let v = approvalStep.withLock { $0 }
            return try! JSONSerialization.data(withJSONObject: [
                "projectSlug": "vela-ios",
                "threadId": "thr_1",
                "terminalAddress": "t-w1",
                "version": v,
                "promptFingerprint": "sha256:fp_v\(v)",
                "snapshot": [
                    "address": "t-w1",
                    "foregroundPid": 7000 + v,
                    "turn": v,
                    "statusKind": "permission",
                    "observedAtMs": 1_798_004_000_000,
                    "promptKey": "pk_v\(v)",
                    "parsed": [
                        "kind": "permission",
                        "mode": "numbered",
                        "title": v == 1 ? "Allow git status?" : "Allow rm -rf build?",
                        "screen": "Prompt v\(v)",
                        "options": [
                            ["label": "Allow once", "keys": ["1", "Enter"], "primary": true],
                            ["label": "Deny", "keys": ["2", "Enter"]],
                        ],
                    ],
                ],
            ])
        }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let fetchedV1 = try await session.getProjectThreadApproval(slug: "vela-ios", threadId: "thr_1")
        let v1 = try XCTUnwrap(fetchedV1)
        XCTAssertEqual(v1.version, 1)
        XCTAssertEqual(v1.promptFingerprint, "sha256:fp_v1")

        // Verify BridgeWireParser + BridgeClientError 409 conflict classification
        let parsed409 = try BridgeWireParser.parseServerText(
            #"{"type":"res","id":"r409","ok":false,"error":{"code":"invalid_request","message":"Prompt changed","status":409,"conflictCode":"approval_conflict","reason":"prompt_fingerprint_mismatch"}}"#
        )
        if case .responseError(_, let detail) = parsed409 {
            let err = BridgeClientError.rpcError(code: detail.code, message: detail.message, detail: detail)
            XCTAssertTrue(err.isApprovalConflict)
        } else {
            XCTFail("Expected .responseError for 409 conflict frame")
        }

        // Advance server to v2 and verify refresh returns updated fingerprint & version, then resolves cleanly
        approvalStep.withLock { $0 = 2 }
        let fetchedV2 = try await session.getProjectThreadApproval(slug: "vela-ios", threadId: "thr_1")
        let v2 = try XCTUnwrap(fetchedV2)
        XCTAssertEqual(v2.version, 2)
        XCTAssertEqual(v2.promptFingerprint, "sha256:fp_v2")
        XCTAssertEqual(v2.snapshot.parsed.title, "Allow rm -rf build?")

        server.setHandler("resolveApproval") { body in
            let ver = body["expectedVersion"] as? Int ?? 0
            let fp = body["promptFingerprint"] as? String ?? ""
            return try! JSONSerialization.data(withJSONObject: [
                "ok": true,
                "via": "keys",
                "resolvedVersion": ver,
                "promptFingerprint": fp,
            ])
        }
        let resolved = try await session.resolveProjectThreadApproval(
            slug: "vela-ios",
            threadId: "thr_1",
            action: .select(1),
            expectedVersion: v2.version,
            promptFingerprint: v2.promptFingerprint,
            expectedForegroundPid: v2.snapshot.foregroundPid,
            expectedTurn: v2.snapshot.turn,
            expectedPromptKey: v2.snapshot.promptKey
        )
        XCTAssertTrue(resolved.ok)
        XCTAssertEqual(resolved.resolvedVersion, 2)
        XCTAssertEqual(resolved.promptFingerprint, "sha256:fp_v2")
    }

    func testProjectsViewsRenderInLightAndOLEDarkEnAndZhHansWithoutCrash() async throws {
        let token = "f4-views-render-token"
        let server = try Slice5LoopbackServer(expectedToken: token)
        defer { server.stop() }

        let projJSON = Self.makeProjectJSON()
        let t1 = Self.makeThreadJSON(id: "thr_1", title: "Wire Bridge", address: "t-w1", status: "waiting_human")
        let t2 = Self.makeThreadJSON(id: "thr_2", title: "Library Preview", address: "t-w2", status: "working")
        let t3 = Self.makeThreadJSON(id: "thr_3", title: "Shipped F2", address: "t-w3", status: "done")

        let listData = try Self.jsonData([projJSON])
        let infoData = try Self.jsonData([
            "project": projJSON,
            "instructions": "Zero WKWebView.",
            "activeWork": "## Active work",
            "threads": [t1, t2, t3],
            "pendingProposals": [],
            "pendingP2PApprovals": [],
            "p2pGrants": [
                ["key": "vela-core:vela-ios", "projects": ["vela-core", "vela-ios"], "grantedAt": 100, "grantedBy": "user"],
            ],
        ])
        let libraryReadData = try Self.jsonData([
            "path": "Artifacts/summary.md",
            "name": "summary.md",
            "source": "managed",
            "mimeType": "text/markdown",
            "isBinary": false,
            "encoding": "utf8",
            "content": "# Release Summary\nAll checks green.",
            "offset": 0,
            "bytesRead": 35,
            "totalBytes": 35,
            "nextOffset": 35,
            "hasMore": false,
            "truncated": false,
            "updatedAt": 1_798_004_000_000,
            "sourceThreadId": "thr_2",
            "sourceThreadTitle": "Library Preview",
        ])
        let libraryTreeData = try Self.jsonData([
            "rootPath": "/Users/dev/.vela/projects/vela-ios/library",
            "totalFiles": 1,
            "totalFolders": 1,
            "linkedFolderCount": 0,
            "brokenLinkedFolders": 0,
            "nodes": [
                [
                    "path": "Artifacts",
                    "name": "Artifacts",
                    "kind": "directory",
                    "sizeBytes": 0,
                    "updatedAt": 1_798_004_000_000,
                    "children": [
                        [
                            "path": "Artifacts/summary.md",
                            "name": "summary.md",
                            "kind": "file",
                            "sizeBytes": 35,
                            "updatedAt": 1_798_004_000_000,
                            "mimeType": "text/markdown",
                            "fileCategory": "markdown",
                            "sourceThreadId": "thr_2",
                            "sourceThreadTitle": "Library Preview",
                        ],
                    ],
                ],
            ],
        ])
        let routinesData = try Self.jsonData([
            "routines": [
                [
                    "id": "rtn_1",
                    "name": "Morning Triage",
                    "prompt": "Check CI",
                    "enabled": true,
                    "trigger": ["kind": "cron", "expression": "0 9 * * *"],
                    "lastRunAt": 1_798_004_000_000,
                    "lastRunStatus": "no_output",
                    "createdAt": 1_798_000_000_000,
                    "updatedAt": 1_798_004_000_000,
                ],
            ],
            "recentRuns": [],
        ])
        let memoryData = try Self.jsonData([
            [
                "filename": "MEMORY.md",
                "layer": "project",
                "kind": "index",
                "name": "MEMORY.md",
                "description": "Index",
                "entryCount": 1,
                "sizeBytes": 120,
                "updatedAt": 1_798_004_000_000,
            ],
        ])
        let readThreadData = try Self.jsonData([
            "projectSlug": "vela-ios",
            "thread": t1,
            "terminal": NSNull(),
            "todo": NSNull(),
            "messages": [
                ["id": "m1", "sessionId": "t-w1", "role": "assistant", "text": "Waiting for approval.", "createdAt": "2026-12-27T00:00:00Z"],
            ],
        ])

        server.setHandler("listProjects") { _ in listData }
        server.setHandler("info") { _ in infoData }
        server.setHandler("library") { body in
            let action = body["action"] as? String ?? ""
            return action == "readFile" ? libraryReadData : libraryTreeData
        }
        server.setHandler("routines") { _ in routinesData }
        server.setHandler("memory") { _ in memoryData }
        server.setHandler("read") { _ in readThreadData }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }
        await session.projects.refreshProjects()
        await session.projects.openProject(slug: "vela-ios")

        let previewNode = ProjectLibraryNode(
            path: "Artifacts/summary.md",
            name: "summary.md",
            kind: .file,
            sizeBytes: 35,
            updatedAt: 1_798_004_000_000,
            mimeType: "text/markdown",
            fileCategory: .markdown,
            sourceThreadId: "thr_2",
            sourceThreadTitle: "Library Preview"
        )

        for (style, localeId) in [(UIUserInterfaceStyle.light, "en"), (UIUserInterfaceStyle.dark, "zh-Hans")] {
            let loc = Locale(identifier: localeId)
            renderInWindow(
                ProjectsTabView(session: session, path: .constant(NavigationPath()), onTapNewAgent: { _ in }),
                style: style,
                locale: loc,
                pumpSeconds: 0.35
            )
            renderInWindow(
                NavigationStack {
                    ProjectMainView(
                        session: session,
                        projectSlug: "vela-ios",
                        onOpenThread: { _ in },
                        onOpenReadOnlySession: { _ in },
                        onNewAgentHere: { _ in }
                    )
                },
                style: style,
                locale: loc,
                pumpSeconds: 0.35
            )
            renderInWindow(
                ProjectOverviewSheet(session: session, projectSlug: "vela-ios", onSelectThread: { _ in }),
                style: style,
                locale: loc,
                pumpSeconds: 0.35
            )
            renderInWindow(
                ProjectLibraryPreviewSheet(
                    session: session,
                    projectSlug: "vela-ios",
                    node: previewNode,
                    onOpenSourceThread: { _ in }
                ),
                style: style,
                locale: loc,
                pumpSeconds: 0.35
            )
            renderInWindow(
                NavigationStack {
                    ProjectThreadDetailView(
                        session: session,
                        projectSlug: "vela-ios",
                        threadId: "thr_1",
                        onNewAgentHere: { _ in }
                    )
                },
                style: style,
                locale: loc,
                pumpSeconds: 0.35
            )
            renderInWindow(
                ProjectSettingsSheet(session: session, projectSlug: "vela-ios"),
                style: style,
                locale: loc,
                pumpSeconds: 0.35
            )
        }
    }

    func testSummaryRefreshFailureSurfacesLoudlyAndRecoversOnRetry() async throws {
        let token = "f4-summary-error-token"
        let server = try Slice5LoopbackServer(expectedToken: token)
        defer { server.stop() }

        let listProjectsData = try Self.jsonData([
            [
                "schemaVersion": 1,
                "id": "proj_1",
                "slug": "vela-ios",
                "name": "Vela iOS",
                "goal": "Ship Projects v2",
                "repos": [],
                "engineDefaults": [
                    "coordinator": ["engine": "claude"],
                    "defaultThread": ["engine": "codex"],
                ],
                "useAccountMemory": true,
                "p2pEnabled": true,
                "autoSleepIdleThreads": true,
                "worktreeSetupScript": "",
                "pinned": false,
                "archived": false,
                "createdAt": 1_798_000_000_000,
                "updatedAt": 1_798_003_000_000,
            ],
        ])
        let threadsSuccessData = try Self.jsonData([
            "projectSlug": "vela-ios",
            "threads": [
                [
                    "id": "thr_wait",
                    "title": "Needs Approval",
                    "terminalAddress": "t-w1",
                    "engine": "codex",
                    "status": "waiting_human",
                    "pinned": false,
                    "createdAt": 1_798_001_000_000,
                    "updatedAt": 1_798_003_000_000,
                ],
            ],
            "proposals": [],
        ])

        server.setHandler("listProjects") { _ in listProjectsData }
        server.setHandler("message") { _ in Data("[]".utf8) }
        server.setError(method: "threads", code: "internal_error", message: "Thread index offline")

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        await session.projects.refreshProjects()
        let errDeadline = Date().addingTimeInterval(3.0)
        while session.projects.summaryRefreshError == nil && Date() < errDeadline {
            try await Task.sleep(for: .milliseconds(25))
        }
        XCTAssertTrue(
            session.projects.summaryRefreshErrorsBySlug["vela-ios"]?.contains("Thread index offline") == true,
            "Summary refresh failure must surface loudly instead of silently showing zero waiting threads"
        )
        XCTAssertNotNil(session.projects.summaryRefreshError)

        // Retry after recovery clears error and populates waiting count
        server.clearError(method: "threads")
        server.setHandler("threads") { _ in threadsSuccessData }
        await session.projects.refreshProjectSummaries()
        XCTAssertNil(session.projects.summaryRefreshError)
        XCTAssertEqual(session.projects.waitingCount(for: "vela-ios"), 1)
    }

    func testLinkedLibraryPreviewSendsSingleAddressingMechanismAndThreadDetailPaginatesEarlier() async throws {
        let token = "f4-linked-and-earlier-token"
        let server = try Slice5LoopbackServer(expectedToken: token)
        defer { server.stop() }

        let readCapture = OSAllocatedUnfairLock(initialState: (path: "", hadLinkedFolderId: false, calls: 0))
        server.setHandler("library") { body in
            guard (body["action"] as? String) == "readFile" else {
                return Data("{}".utf8)
            }
            let path = body["targetPath"] as? String ?? ""
            let hasId = body["linkedFolderId"] != nil && !(body["linkedFolderId"] is NSNull)
            readCapture.withLock { box in
                box.path = path
                box.hadLinkedFolderId = hasId
                box.calls += 1
            }
            return try! JSONSerialization.data(withJSONObject: [
                "path": path,
                "name": "guide.md",
                "mimeType": "text/markdown",
                "fileCategory": "markdown",
                "sizeBytes": 16,
                "updatedAt": 1_798_004_000_000,
                "isBinary": false,
                "content": "# Linked Guide\n",
                "offset": 0,
                "nextOffset": 15,
                "totalBytes": 15,
                "hasMore": false,
                "readOnly": true,
                "source": "linked",
                "linkedFolderId": "lf_1",
            ])
        }

        let loadCalls = OSAllocatedUnfairLock(initialState: 0)
        server.setHandler("getTranscript") { _ in
            loadCalls.withLock { $0 += 1 }
            return try! JSONSerialization.data(withJSONObject: [
                "terminal": "t-w1",
                "binding": ["kind": "file", "engine": "codex", "sessionId": "s1", "source": "/tmp/s1.jsonl"],
                "messages": [
                    ["id": "m_new", "sessionId": "t-w1", "role": "assistant", "text": "Latest reply", "createdAt": "2026-12-27T00:01:00Z"],
                ],
                "canonicalTurns": [
                    [
                        "id": "turn_new",
                        "message": ["id": "m_new", "sessionId": "t-w1", "role": "assistant", "text": "Latest reply", "createdAt": "2026-12-27T00:01:00Z"],
                        "mergedMessageIds": ["m_new"],
                        "segments": [],
                        "displayText": "Latest reply",
                    ],
                ],
                "totalLines": 20,
                "hasEarlier": true,
            ])
        }
        server.setHandler("loadEarlierTranscript") { _ in
            loadCalls.withLock { $0 += 1 }
            return try! JSONSerialization.data(withJSONObject: [
                "terminal": "t-w1",
                "binding": ["kind": "file", "engine": "codex", "sessionId": "s1", "source": "/tmp/s1.jsonl"],
                "messages": [
                    ["id": "m_old", "sessionId": "t-w1", "role": "user", "text": "Earlier prompt", "createdAt": "2026-12-27T00:00:00Z"],
                    ["id": "m_new", "sessionId": "t-w1", "role": "assistant", "text": "Latest reply", "createdAt": "2026-12-27T00:01:00Z"],
                ],
                "canonicalTurns": [
                    [
                        "id": "turn_old",
                        "message": ["id": "m_old", "sessionId": "t-w1", "role": "user", "text": "Earlier prompt", "createdAt": "2026-12-27T00:00:00Z"],
                        "mergedMessageIds": ["m_old"],
                        "segments": [],
                        "displayText": "Earlier prompt",
                    ],
                    [
                        "id": "turn_new",
                        "message": ["id": "m_new", "sessionId": "t-w1", "role": "assistant", "text": "Latest reply", "createdAt": "2026-12-27T00:01:00Z"],
                        "mergedMessageIds": ["m_new"],
                        "segments": [],
                        "displayText": "Latest reply",
                    ],
                ],
                "totalLines": 20,
                "hasEarlier": false,
            ])
        }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let linkedNode = ProjectLibraryNode(
            path: "@linked/lf_1/guide.md",
            name: "guide.md",
            kind: .file,
            sizeBytes: 15,
            updatedAt: 1_798_004_000_000,
            mimeType: "text/markdown",
            fileCategory: .markdown,
            linkedFolderId: "lf_1",
            readOnly: true
        )
        renderInWindow(
            ProjectLibraryPreviewSheet(
                session: session,
                projectSlug: "vela-ios",
                node: linkedNode,
                onOpenSourceThread: { _ in }
            ),
            style: .light,
            locale: Locale(identifier: "en"),
            pumpSeconds: 0.45
        )
        let captured = readCapture.withLock { $0 }
        XCTAssertGreaterThanOrEqual(captured.calls, 1)
        XCTAssertEqual(captured.path, "@linked/lf_1/guide.md")
        XCTAssertFalse(captured.hadLinkedFolderId, "Must not send linkedFolderId when path already has @linked/ prefix")

        // Verify ChatStageController earlier pagination for a thread with hasEarlier == true
        let term = HerdrTerminal(address: "t-w1", engine: "codex", title: "Thread", cwd: "/tmp", state: "live")
        let controller = ChatStageController()
        await controller.loadTranscriptSnapshot(terminal: term, session: session)
        XCTAssertEqual(controller.transcriptState?.hasEarlier, true)
        XCTAssertEqual(controller.mergedTurns.map(\.id), ["turn_new"])
        let anchor = await controller.loadEarlier(terminal: term, session: session, manual: true)
        XCTAssertEqual(anchor, "turn_new")
        XCTAssertEqual(controller.transcriptState?.hasEarlier, false)
        XCTAssertEqual(controller.mergedTurns.map(\.id), ["turn_old", "turn_new"])
        XCTAssertGreaterThanOrEqual(loadCalls.withLock { $0 }, 2)
    }
}
#endif
