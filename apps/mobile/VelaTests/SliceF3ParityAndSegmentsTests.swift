#if os(iOS)
import os
import SwiftUI
import UIKit
import VelaProtocol
@testable import VelaUI
import XCTest

/// iOS 26.5 Simulator integration & UI test suite for Epic 2 Slice F3 (`Part of #1240`):
/// - Host-projected `CanonicalDisplaySegment` rendering (all 5 kinds + `displayText` + `plainPreview`)
/// - `AlignPrompt` full command / multi-select / scroll / promptKey approval flows
/// - Rewind & Branch (`listRewindPoints`, `previewRewind`, `executeRewind`, `branchSession`)
/// - Scheduled Send (`setScheduledSend`, `sendScheduledNow`, `cancelScheduledSend`)
/// - Subagent Live Pill & Turn Changes Summary
/// - Cross-Machine Transcript Search (`searchTranscripts`)
/// - Archived Chats & Auto-Sleep 0-PTY Wake (`listArchivedChats`, `getArchivedTranscript`, `reopenArchivedChat`, `wakeTerminal`)
/// - `ByWord` Smooth Streaming Reveal respecting `accessibilityReduceMotion`
@MainActor
final class SliceF3ParityAndSegmentsTests: XCTestCase {
    private func connectSession(port: UInt16, token: String) async throws -> BridgeSessionModel {
        let creds = BridgeCredentials(
            baseURL: URL(string: "http://127.0.0.1:\(port)")!,
            token: token,
            name: "Loopback-F3"
        )
        let session = BridgeSessionModel(
            credentialStore: InMemoryCredentialStore(initial: creds),
            defaults: UserDefaults(suiteName: "VelaTest.f3.\(UUID().uuidString)")!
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
        pumpSeconds: TimeInterval = 0.6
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

    func testHostProjectedAllFiveDisplaySegmentsAndLivePreviewRenderInLightAndDark() async throws {
        let token = "f3-display-segments-token"
        let server = try Slice5LoopbackServer(expectedToken: token)
        defer { server.stop() }

        let userMsg: [String: Any] = [
            "id": "u-1",
            "sessionId": "t-f3",
            "role": "user",
            "text": "Audit release status\n\n[For this turn only: use intelligent-ui]",
            "createdAt": "2026-12-26T10:00:00Z",
        ]
        let assistantMsg: [String: Any] = [
            "id": "a-1",
            "sessionId": "t-f3",
            "role": "assistant",
            "text": "Fallback raw text",
            "createdAt": "2026-12-26T10:00:02Z",
            "tools": [
                [
                    "id": "e-1",
                    "name": "edit_file",
                    "input": [
                        "path": "/tmp/repo/Sources/App.swift",
                        "old_string": "let v = 1",
                        "new_string": "let v = 2\nlet ok = true",
                    ],
                    "status": "done",
                ],
                [
                    "id": "sub-1",
                    "name": "invoke_subagent",
                    "input": [
                        "description": "Verify iOS build",
                        "subagent_type": "verifier",
                        "prompt": "Run xcodebuild test",
                    ],
                    "output": "All tests passed.",
                    "status": "done",
                ],
            ],
        ]

        let transcriptPayload: [String: Any] = [
            "terminal": "t-f3",
            "binding": ["kind": "file", "engine": "pi", "sessionId": "s-f3", "source": "label"],
            "messages": [userMsg, assistantMsg],
            "canonicalTurns": [
                [
                    "id": "u-1",
                    "message": userMsg,
                    "mergedMessageIds": ["u-1"],
                    "segments": [],
                    "displayText": "Audit release status",
                    "plainPreview": "Audit release status",
                ],
                [
                    "id": "a-1",
                    "message": assistantMsg,
                    "mergedMessageIds": ["a-1"],
                    "segments": [["kind": "markdown", "id": "a-1:md:0", "text": "Fallback raw text"]],
                    "displaySegments": [
                        [
                            "kind": "prose",
                            "id": "a-1:md:0:prose:0",
                            "markdown": "Latency is $O(n)$ with budget \\$5.",
                            "hasMath": true,
                        ],
                        [
                            "kind": "code",
                            "id": "a-1:md:0:code:0",
                            "lang": "swift",
                            "code": "let ready = true",
                            "isClosed": true,
                        ],
                        [
                            "kind": "mdx",
                            "id": "a-1:md:0:mdx:0",
                            "source": "<Metric label=\"Ready\" value=\"100%\" />",
                            "mode": "mdx",
                            "isClosed": true,
                        ],
                        [
                            "kind": "artifact_card",
                            "id": "a-1:md:0:art:0",
                            "card": [
                                "artifactId": "a-1:md:0:art:0",
                                "kind": "html",
                                "title": "Release Board",
                                "language": "html",
                                "lineCount": 180,
                                "byteLength": 14_400,
                                "inlineSource": "<!doctype html><html><title>Release Board</title></html>",
                            ],
                        ],
                        [
                            "kind": "project_inline",
                            "id": "a-1:md:0:proj:0",
                            "inline": [
                                "kind": "thread_pill",
                                "threadId": "th-ios",
                                "label": "iOS Parity",
                                "status": "working",
                                "raw": "[[thread:th-ios|iOS Parity]]",
                            ],
                        ],
                        [
                            "kind": "project_inline",
                            "id": "a-1:md:0:proj:1",
                            "inline": [
                                "kind": "propose_threads_card",
                                "proposalId": "prop-1",
                                "projectSlug": "vela",
                                "title": "Start new threads",
                                "status": "pending",
                                "items": [
                                    [
                                        "itemId": "i-1",
                                        "title": "Run release smoke",
                                        "prompt": "Verify simulator",
                                        "engine": "pi",
                                        "status": "pending",
                                    ],
                                ],
                            ],
                        ],
                        [
                            "kind": "project_inline",
                            "id": "a-1:md:0:proj:2",
                            "inline": [
                                "kind": "p2p_approval_card",
                                "requestId": "p2p-1",
                                "fromProject": "vela",
                                "toProject": "website",
                                "mode": "ask",
                                "messageBody": "Publish v0.15 changelog?",
                                "hop": 1,
                                "status": "pending",
                            ],
                        ],
                    ],
                    "plainPreview": "Latency is O(n) iOS Parity",
                ],
            ],
            "hasEarlier": false,
            "totalLines": 2,
        ]
        let transcriptData = try JSONSerialization.data(withJSONObject: transcriptPayload)
        server.setHandler("getTranscript") { _ in transcriptData }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let terminal = HerdrTerminal(
            address: "t-f3",
            machine: "local",
            engine: "pi",
            name: "pi-f3",
            title: "Slice F3 Verification",
            argv: ["pi"],
            cwd: "/tmp/repo",
            state: "live",
            status: HerdrStatus(state: "idle", app: "pi")
        )

        for (style, localeId) in [(UIUserInterfaceStyle.dark, "en"), (UIUserInterfaceStyle.light, "zh-Hans")] {
            renderInWindow(
                ChatStageView(
                    session: session,
                    terminal: terminal,
                    showFindBar: .constant(false),
                    showBindSheet: .constant(false),
                    onSwitchToTerminal: {},
                    onJumpToTerminal: { _ in },
                    onNewAgentHere: { _ in },
                    onRemovedFinished: {}
                )
                .environment(\.scenePhase, .active),
                style: style,
                locale: Locale(identifier: localeId),
                pumpSeconds: 0.7
            )
        }

        // Also render live streaming preview with host displaySegments directly.
        let livePreview = HerdrLivePreview(
            terminal: "t-f3",
            engine: "pi",
            text: "Streaming words smoothly now",
            phase: .streaming,
            baseTotalLines: 2,
            turn: 2,
            updatedAt: 1_766_200_100_000,
            displaySegments: [
                .prose(id: "live:t-f3:2:prose:0", markdown: "Streaming words smoothly now", hasMath: nil),
            ],
            plainPreview: "Streaming words smoothly now"
        )
        renderInWindow(
            ScrollView {
                ChatLivePreviewView(
                    preview: livePreview,
                    engine: "pi",
                    textSize: .default,
                    session: session,
                    onSendToAgent: nil
                )
                .padding(16)
            },
            style: .dark,
            pumpSeconds: 0.5
        )
    }

    func testAlignPromptMultiSelectToggleKeepsCardAndSubmitClears() async throws {
        let token = "f3-align-approval-token"
        let server = try Slice5LoopbackServer(expectedToken: token)
        defer { server.stop() }

        let longCmd = (0..<18).map { "git status --step-\($0)" }.joined(separator: "\n")
        let approvalPayload: [String: Any] = [
            "address": "t-align",
            "foregroundPid": 9001,
            "turn": 3,
            "statusKind": "permission",
            "observedAtMs": 1_766_200_100_000,
            "promptKey": "pk-align-1",
            "parsed": [
                "kind": "permission",
                "mode": "numbered",
                "title": "Select tools to allow",
                "screen": "raw screen",
                "header": "Safety check",
                "cancel": true,
                "spaceToggles": true,
                "cursor": 0,
                "submit": ["label": "Confirm selection", "row": 2],
                "context": [
                    "title": "Bash",
                    "detail": ["Inspect repository state"],
                    "command": longCmd,
                    "notes": ["Read-only command"],
                    "queue": "1 of 2",
                ],
                "options": [
                    ["label": "Allow git status", "keys": ["Space"], "number": "1", "checked": false, "detail": "Safe read-only check"],
                    ["label": "Type something…", "keys": ["2"], "number": "2", "freeText": true],
                    ["label": "Effort", "keys": ["Right"], "value": "High", "cycles": true],
                ],
                "moreBelow": 3,
            ],
        ]
        let approvalData = try JSONSerialization.data(withJSONObject: approvalPayload)
        server.setHandler("getApproval") { _ in approvalData }
        server.setHandler("resolveApproval") { _ in
            try! JSONSerialization.data(withJSONObject: ["ok": true, "via": "align"])
        }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let term = HerdrTerminal(
            address: "t-align",
            engine: "claude",
            title: "AlignPrompt Test",
            state: "live",
            status: HerdrStatus(state: "blocked", app: "claude", kind: "permission")
        )
        let controller = ChatStageController()
        await controller.refreshApproval(terminal: term, session: session)
        let snap = try XCTUnwrap(controller.approvalSnapshot)
        XCTAssertEqual(snap.promptKey, "pk-align-1")

        // Render full AlignPrompt card in Light & Dark without crash.
        renderInWindow(
            ChatApprovalCardView(
                snapshot: snap,
                isResolving: false,
                errorMessage: nil,
                onAction: { _ in },
                onOpenTerminal: {},
                onRefresh: {}
            )
            .padding(16),
            style: .dark,
            pumpSeconds: 0.4
        )

        // Toggle checkbox keeps approvalSnapshot open for follow-up selections.
        await controller.resolveApproval(action: .toggle(0), terminal: term, session: session)
        XCTAssertNotNil(controller.approvalSnapshot, "Toggle action must keep multi-select card visible")

        // Submit clears approvalSnapshot.
        await controller.resolveApproval(action: .submit, terminal: term, session: session)
        XCTAssertNil(controller.approvalSnapshot, "Submit action must clear approvalSnapshot")
    }

    func testWaveParityRPCsRewindScheduleSearchArchiveAndAutoSleepWake() async throws {
        let token = "f3-wave-rpcs-token"
        let server = try Slice5LoopbackServer(expectedToken: token)
        defer { server.stop() }

        server.setHandler("listRewindPoints") { _ in
            try! JSONSerialization.data(withJSONObject: [
                "supported": true,
                "agent": "claude",
                "canRestoreConversation": true,
                "canRestoreCode": true,
                "points": [
                    [
                        "id": "u-1",
                        "text": "Refactor router",
                        "time": "10:02",
                        "canRestoreCode": true,
                        "modes": ["both", "conversation", "code"],
                        "checkpointSource": "git-shadow",
                    ],
                ],
            ])
        }
        server.setHandler("previewRewind") { _ in
            try! JSONSerialization.data(withJSONObject: [
                "available": true,
                "source": "git-shadow",
                "filesChanged": 1,
                "insertions": 2,
                "deletions": 1,
                "files": [
                    [
                        "path": "Sources/Router.swift",
                        "status": "modified",
                        "added": 2,
                        "removed": 1,
                        "rows": [
                            ["op": "remove", "oldLine": 1, "newLine": NSNull(), "text": "old"],
                            ["op": "add", "oldLine": NSNull(), "newLine": 1, "text": "new"],
                        ],
                    ],
                ],
            ])
        }
        server.setHandler("executeRewind") { _ in
            try! JSONSerialization.data(withJSONObject: [
                "ok": true,
                "mode": "conversation",
                "terminal": ["address": "t-1", "title": "Claude", "state": "live", "labels": [:], "argv": ["claude"], "cwd": "/tmp", "created_ms": 1, "cols": 80, "rows": 24, "keep": true, "turn": 1, "reported": false, "records": [:], "identity": "id1"],
                "text": "Refactor router",
                "filesChanged": 0,
            ])
        }
        server.setHandler("branchSession") { _ in
            try! JSONSerialization.data(withJSONObject: [
                "ok": true,
                "terminal": ["address": "t-branch-1", "title": "Branched", "state": "live", "labels": [:], "argv": ["claude"], "cwd": "/tmp", "created_ms": 2, "cols": 80, "rows": 24, "keep": true, "turn": 1, "reported": false, "records": [:], "identity": "id2"],
            ])
        }
        server.setHandler("setScheduledSend") { payload in
            let input = payload["input"] as? [String: Any] ?? [:]
            return try! JSONSerialization.data(withJSONObject: [
                "terminal": input["terminal"] ?? "t-1",
                "text": input["text"] ?? "Continue",
                "sendAt": input["sendAt"] ?? 1_766_300_000_000,
                "createdAt": 1_766_200_000_000,
            ])
        }
        server.setHandler("sendScheduledNow") { _ in Data("true".utf8) }
        server.setHandler("cancelScheduledSend") { _ in Data("true".utf8) }
        server.setHandler("searchTranscripts") { payload in
            let input = payload["input"] as? [String: Any] ?? [:]
            return try! JSONSerialization.data(withJSONObject: [
                "query": input["query"] ?? "",
                "truncated": false,
                "hits": [
                    [
                        "terminal": "remote-box/t-9",
                        "engine": "codex",
                        "machine": "remote-box",
                        "title": "Build Pipeline",
                        "workspace": "Vela",
                        "snippet": "Tailscale bridge latency dropped to 4ms",
                        "role": "assistant",
                        "live": true,
                        "updatedAt": 1_766_200_100_000,
                    ],
                ],
            ])
        }
        server.setHandler("listArchivedChats") { _ in
            try! JSONSerialization.data(withJSONObject: [
                [
                    "id": "arc-1",
                    "title": "Archived Audit",
                    "engine": "claude",
                    "machine": NSNull(),
                    "cwd": "/tmp/repo",
                    "terminalAddress": "t-old",
                    "archivedAt": 1_766_200_000_000,
                    "canReopen": true,
                ],
            ])
        }
        server.setHandler("getArchivedTranscript") { _ in
            try! JSONSerialization.data(withJSONObject: [
                "terminal": "archived:arc-1",
                "binding": ["kind": "file", "engine": "claude", "sessionId": "s-arc", "source": "label"],
                "messages": [
                    ["id": "m1", "sessionId": "s-arc", "role": "assistant", "text": "Audit complete.", "createdAt": "2026-12-26T00:00:00Z"],
                ],
                "hasEarlier": false,
                "totalLines": 1,
            ])
        }
        server.setHandler("reopenArchivedChat") { _ in
            try! JSONSerialization.data(withJSONObject: [
                "resumed": true,
                "reused": false,
                "terminal": ["address": "t-reopened", "title": "Archived Audit", "state": "live", "labels": [:], "argv": ["claude"], "cwd": "/tmp/repo", "created_ms": 3, "cols": 80, "rows": 24, "keep": true, "turn": 1, "reported": false, "records": [:], "identity": "id3"],
            ])
        }
        server.setHandler("wakeTerminal") { _ in
            try! JSONSerialization.data(withJSONObject: [
                "woken": true,
                "terminal": ["address": "t-woken-2", "title": "Slept Agent", "state": "live", "labels": [:], "argv": ["pi"], "cwd": "/tmp/repo", "created_ms": 4, "cols": 80, "rows": 24, "keep": true, "turn": 1, "reported": false, "records": [:], "identity": "id4"],
            ])
        }
        server.setHandler("send") { _ in
            try! JSONSerialization.data(withJSONObject: ["turn": 2, "started": true])
        }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        // 1. Rewind & Branch RPCs
        let rewindInfo = try await session.listRewindPoints(terminal: "t-1")
        XCTAssertTrue(rewindInfo.supported)
        XCTAssertEqual(rewindInfo.points.count, 1)

        let preview = try await session.previewRewind(terminal: "t-1", messageId: "u-1")
        XCTAssertEqual(preview.filesChanged, 1)

        let rewound = try await session.executeRewind(HerdrRewindInput(terminal: "t-1", messageId: "u-1", mode: .conversation))
        if case .ok(_, let term, _, _, let text, _) = rewound {
            XCTAssertEqual(term.address, "t-1")
            XCTAssertEqual(text, "Refactor router")
        } else {
            XCTFail("Expected executeRewind ok")
        }

        let branched = try await session.branchSession(HerdrBranchInput(terminal: "t-1", messageId: "u-1", mode: .after))
        if case .ok(let branchTerm, _, _) = branched {
            XCTAssertEqual(branchTerm.address, "t-branch-1")
        } else {
            XCTFail("Expected branchSession ok")
        }

        // 2. Scheduled Send RPCs
        let scheduled = try await session.setScheduledSend(
            HerdrSetScheduledSendInput(terminal: "t-1", text: "Check CI", sendAt: 1_766_300_000_000)
        )
        XCTAssertEqual(scheduled.text, "Check CI")
        let sentNow = try await session.sendScheduledNow(terminal: "t-1")
        XCTAssertTrue(sentNow)
        let cancelled = try await session.cancelScheduledSend(terminal: "t-1")
        XCTAssertTrue(cancelled)

        // 3. Cross-Machine Search
        let searchRes = try await session.searchTranscripts(query: "tailscale")
        XCTAssertEqual(searchRes.hits.count, 1)
        XCTAssertEqual(searchRes.hits.first?.machine, "remote-box")

        // 4. Archived Chats
        let archived = try await session.listArchivedChats()
        XCTAssertEqual(archived.first?.id, "arc-1")
        let archTranscript = try await session.getArchivedTranscript(archiveId: "arc-1")
        XCTAssertEqual(archTranscript.messages.count, 1)
        let reopened = try await session.reopenArchivedChat(archiveId: "arc-1")
        if case .true(let reopenedTerm, _) = reopened {
            XCTAssertEqual(reopenedTerm.address, "t-reopened")
        } else {
            XCTFail("Expected reopenArchivedChat resumed=true")
        }

        // 5. Auto-Sleep Wake on Send seamlessly wakes sleeping 0-PTY terminal and sends to relaunched address.
        let sleepingTerminal = HerdrTerminal(
            address: "t-slept-1",
            engine: "pi",
            title: "Slept Agent",
            cwd: "/tmp/repo",
            state: "live"
        )
        session.apply(
            .snapshot(
                HerdrSnapshot(
                    connection: .connected,
                    terminals: [sleepingTerminal],
                    sleeping: [
                        "t-slept-1": HerdrSleepState(
                            agent: "pi",
                            sessionId: "s-slept",
                            sleptAtMs: 1_766_200_000_000,
                            resting: true
                        ),
                    ]
                )
            )
        )
        XCTAssertTrue(session.isTerminalSleeping("t-slept-1"))

        let controller = ChatStageController()
        controller.draft = "Resume work"
        var relaunchedTo: String?
        await controller.submitComposer(
            terminal: sleepingTerminal,
            session: session,
            onSwitchToTerminal: {},
            onTerminalRelaunched: { relaunchedTo = $0 }
        )
        XCTAssertEqual(relaunchedTo, "t-woken-2")
        XCTAssertEqual(server.lastPayloadString(for: "wakeTerminal", key: "terminal"), "t-slept-1")
        XCTAssertEqual(server.lastPayloadString(for: "send", key: "terminal"), "t-woken-2")
        XCTAssertEqual(server.lastPayloadString(for: "send", key: "text"), "Resume work")

        // 6. Render new Wave A/B/C sheets without crash.
        renderInWindow(
            ChatRewindSheetView(
                session: session,
                terminalAddress: "t-1",
                initialMessageId: "u-1",
                onRewound: { _, _, _ in },
                onBranched: { _ in }
            ),
            style: .dark,
            pumpSeconds: 0.4
        )
        renderInWindow(
            ChatScheduledSendSheetView(
                session: session,
                terminalAddress: "t-1",
                existing: scheduled,
                initialDraft: "",
                onSaved: { _, _ in }
            ),
            style: .light,
            locale: Locale(identifier: "zh-Hans"),
            pumpSeconds: 0.4
        )
        renderInWindow(
            ArchivedChatsSheetView(session: session, initialChat: archived.first, onReopened: { _ in }),
            style: .dark,
            pumpSeconds: 0.4
        )
        renderInWindow(
            CrossMachineSearchSheetView(session: session, onSelectHit: { _, _ in }),
            style: .light,
            locale: Locale(identifier: "zh-Hans"),
            pumpSeconds: 0.4
        )
    }

    func testReviewRegressionsAutoWakeIuiSearchJumpRevealAndScheduledGuard() async throws {
        let token = "f3-review-regressions-token"
        let server = try Slice5LoopbackServer(expectedToken: token)
        defer { server.stop() }

        let sendScheduledNowCalls = OSAllocatedUnfairLock(initialState: 0)
        server.setHandler("wakeTerminal") { _ in
            try! JSONSerialization.data(withJSONObject: [
                "woken": true,
                "terminal": ["address": "t-woken-iui", "title": "Slept IUI", "state": "live", "labels": [:], "argv": ["pi"], "cwd": "/tmp", "created_ms": 5, "cols": 80, "rows": 24, "keep": true, "turn": 1, "reported": false, "records": [:], "identity": "id5"],
            ])
        }
        server.setHandler("send") { _ in
            try! JSONSerialization.data(withJSONObject: ["turn": 3, "started": true])
        }
        server.setHandler("sendScheduledNow") { _ in
            sendScheduledNowCalls.withLock { $0 += 1 }
            Thread.sleep(forTimeInterval: 0.15)
            return Data("true".utf8)
        }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let sleepingTerm = HerdrTerminal(
            address: "t-slept-iui",
            engine: "pi",
            title: "Slept IUI",
            cwd: "/tmp",
            state: "live"
        )
        session.apply(
            .snapshot(
                HerdrSnapshot(
                    connection: .connected,
                    terminals: [sleepingTerm],
                    sleeping: [
                        "t-slept-iui": HerdrSleepState(agent: "pi", sessionId: "s-iui", sleptAtMs: 1_766_200_000_000, resting: true),
                    ]
                )
            )
        )

        // 1. Intelligent UI sendToAgent auto-wakes sleeping 0-PTY terminal and sends to relaunched address.
        let controller = ChatStageController()
        var iuiRelaunchedTo: String?
        await controller.sendIntelligentUiMessage(
            "{\"action\":\"apply\"}",
            terminal: sleepingTerm,
            session: session,
            onSwitchToTerminal: {},
            onTerminalRelaunched: { iuiRelaunchedTo = $0 }
        )
        XCTAssertEqual(iuiRelaunchedTo, "t-woken-iui")
        XCTAssertEqual(server.lastPayloadString(for: "wakeTerminal", key: "terminal"), "t-slept-iui")
        XCTAssertEqual(server.lastPayloadString(for: "send", key: "terminal"), "t-woken-iui")
        XCTAssertFalse(controller.isWakingTerminal)

        // 2. Manual wake respects generation guard when switching terminals cleanly.
        await controller.wakeTerminal(terminal: sleepingTerm, session: session, onTerminalRelaunched: nil)
        XCTAssertFalse(controller.isWakingTerminal)

        // 3. Scheduled send in-flight guard blocks concurrent duplicate RPC dispatches.
        let liveTerm = HerdrTerminal(address: "t-woken-iui", engine: "pi", title: "Live", cwd: "/tmp", state: "live")
        async let firstSend: Void = controller.sendScheduledNow(terminal: liveTerm, session: session)
        async let secondSend: Void = controller.sendScheduledNow(terminal: liveTerm, session: session)
        _ = await (firstSend, secondSend)
        XCTAssertEqual(sendScheduledNowCalls.withLock { $0 }, 1, "Concurrent taps on Send now must dispatch only 1 RPC")
        XCTAssertFalse(controller.isScheduledActionInFlight)

        // 4. StreamingRevealDriver tracks syncedSegmentId cleanly and reflects same-length streaming edits without full flash.
        let driver = StreamingRevealDriver()
        XCTAssertNil(driver.syncedSegmentId)
        driver.sync(segmentId: "seg-1", targetText: "alpha beta gamma", streaming: true, reduceMotion: false)
        XCTAssertEqual(driver.syncedSegmentId, "seg-1")
        XCTAssertNotEqual(driver.visibleText, "alpha beta gamma", "Initial sync during streaming must not flash full un-paced text")
        driver.sync(segmentId: "seg-1", targetText: "bravo delta omega", streaming: false, reduceMotion: false)
        XCTAssertEqual(driver.visibleText, "bravo delta omega")
        driver.stop()
    }
}
#endif
