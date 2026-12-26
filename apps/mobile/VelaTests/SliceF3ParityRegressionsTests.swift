#if os(iOS)
import os
import VelaProtocol
@testable import VelaUI
import XCTest

/// Focused iOS 26.5 Simulator regression tests for Slice F3 (`Part of #1240`) review & Codex findings:
/// - Auto-wake during Intelligent UI sends & attachment submissions when terminal address relaunches
/// - Rewind draft carryover across terminal identity switch (without cross-terminal leaks)
/// - Authoritative host snapshot reconciliation for scheduled sends (zero stale resurrection)
/// - `StreamingRevealDriver` segment sync & `sendScheduledNow` in-flight concurrency guard
@MainActor
final class SliceF3ParityRegressionsTests: XCTestCase {
    private func connectSession(port: UInt16, token: String) async throws -> BridgeSessionModel {
        let creds = BridgeCredentials(
            baseURL: URL(string: "http://127.0.0.1:\(port)")!,
            token: token,
            name: "Loopback-F3-Regressions"
        )
        let session = BridgeSessionModel(
            credentialStore: InMemoryCredentialStore(initial: creds),
            defaults: UserDefaults(suiteName: "VelaTest.f3.reg.\(UUID().uuidString)")!
        )
        let deadline = Date().addingTimeInterval(5.0)
        while !session.connectionStatus.isConnected && Date() < deadline {
            try await Task.sleep(for: .milliseconds(30))
        }
        XCTAssertTrue(session.connectionStatus.isConnected)
        return session
    }

    func testAutoWakeIuiRevealDriverAndScheduledInFlightGuard() async throws {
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

        // 1. Intelligent UI sendToAgent auto-wakes sleeping 0-PTY terminal, completes send, then relaunches UI cleanly.
        let controller = ChatStageController()
        controller.syncActiveTerminal(to: sleepingTerm.address, session: session)
        controller.draft = "Unsent composer note"
        var iuiRelaunchedTo: String?
        await controller.sendIntelligentUiMessage(
            "{\"action\":\"apply\"}",
            terminal: sleepingTerm,
            session: session,
            onSwitchToTerminal: {},
            onTerminalRelaunched: { nextAddress in
                iuiRelaunchedTo = nextAddress
                controller.syncActiveTerminal(to: nextAddress, session: session)
            }
        )
        XCTAssertEqual(iuiRelaunchedTo, "t-woken-iui")
        XCTAssertEqual(server.lastPayloadString(for: "wakeTerminal", key: "terminal"), "t-slept-iui")
        XCTAssertEqual(server.lastPayloadString(for: "send", key: "terminal"), "t-woken-iui")
        XCTAssertEqual(controller.draft, "Unsent composer note", "In-progress draft must survive IUI auto-wake relaunch")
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

    func testWakeAttachmentCarryoverRewindDraftAndScheduledSnapshotReconcile() async throws {
        let token = "f3-codex-fixes-token"
        let server = try Slice5LoopbackServer(expectedToken: token)
        defer { server.stop() }

        let sendCalls = OSAllocatedUnfairLock(initialState: [(terminal: String, text: String)]())
        let putCalls = OSAllocatedUnfairLock(initialState: [String]())

        server.setHandler("wakeTerminal") { _ in
            try! JSONSerialization.data(withJSONObject: [
                "woken": true,
                "terminal": ["address": "t-woken-att", "title": "Woken", "state": "live", "labels": [:], "argv": ["pi"], "cwd": "/tmp", "created_ms": 10, "cols": 80, "rows": 24, "keep": true, "turn": 1, "reported": false, "records": [:], "identity": "id10"],
            ])
        }
        server.setHandler("put") { payload in
            let terminal = payload["terminal"] as? String ?? ""
            putCalls.withLock { $0.append(terminal) }
            return try! JSONSerialization.data(withJSONObject: ["path": "/tmp/uploads/spec.txt", "bytes": 5])
        }
        server.setHandler("send") { payload in
            let terminal = payload["terminal"] as? String ?? ""
            let text = payload["text"] as? String ?? ""
            sendCalls.withLock { $0.append((terminal, text)) }
            return try! JSONSerialization.data(withJSONObject: ["turn": 2, "started": true])
        }
        server.setHandler("setScheduledSend") { payload in
            let input = payload["input"] as? [String: Any] ?? [:]
            return try! JSONSerialization.data(withJSONObject: [
                "terminal": input["terminal"] ?? "t-sched",
                "text": input["text"] ?? "Ship release",
                "sendAt": input["sendAt"] ?? 1_766_400_000_000,
                "createdAt": 1_766_200_000_000,
            ])
        }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let sleepingTerm = HerdrTerminal(address: "t-slept-att", engine: "pi", title: "Slept", cwd: "/tmp", state: "live")
        session.apply(
            .snapshot(
                HerdrSnapshot(
                    connection: .connected,
                    terminals: [sleepingTerm],
                    sleeping: [
                        "t-slept-att": HerdrSleepState(agent: "pi", sessionId: "s-att", sleptAtMs: 1_766_200_000_000, resting: true),
                    ]
                )
            )
        )

        // 1. P1: Sleeping terminal wakes to a new address during attachment submission.
        // Simulate immediate `syncActiveTerminal` on `onTerminalRelaunched` (matching AgentDetailShellView -> ChatStageView).
        // `putAttachment` and `sendMessage` must complete on `t-woken-att` BEFORE navigation resets generation.
        let controller = ChatStageController()
        controller.syncActiveTerminal(to: sleepingTerm.address, session: session)
        controller.draft = "Review attached spec"
        controller.attachments = [
            PendingChatAttachment(name: "spec.txt", data: Data("hello".utf8)),
        ]
        var navigatedTo: String?
        await controller.submitComposer(
            terminal: sleepingTerm,
            session: session,
            onSwitchToTerminal: {},
            onTerminalRelaunched: { nextAddress in
                navigatedTo = nextAddress
                controller.syncActiveTerminal(to: nextAddress, session: session)
            }
        )
        XCTAssertEqual(navigatedTo, "t-woken-att")
        XCTAssertEqual(putCalls.withLock { $0 }, ["t-woken-att"])
        let sent = sendCalls.withLock { $0 }
        XCTAssertEqual(sent.count, 1)
        XCTAssertEqual(sent.first?.terminal, "t-woken-att")
        XCTAssertTrue(sent.first?.text.contains("Review attached spec") == true)
        XCTAssertTrue(sent.first?.text.contains("/tmp/uploads/spec.txt") == true)
        XCTAssertNotNil(session.terminal(for: "t-woken-att"))

        // 2. P2: Rewind draft survives terminal identity switch and does NOT leak to unrelated terminals.
        controller.stageDraftForTerminalSwitch("Restored rewind prompt", targetAddress: "t-rewound-2")
        controller.syncActiveTerminal(to: "t-rewound-2", session: session)
        XCTAssertEqual(controller.draft, "Restored rewind prompt")

        controller.stageDraftForTerminalSwitch("Staged for target only", targetAddress: "t-target-a")
        controller.syncActiveTerminal(to: "t-unrelated-b", session: session)
        XCTAssertEqual(controller.draft, "")

        // 3. P2: Authoritative snapshot removal clears optimistic scheduled send instead of resurrecting it.
        let schedTerm = HerdrTerminal(address: "t-sched", engine: "pi", title: "Sched", cwd: "/tmp", state: "live")
        let saved = try await session.setScheduledSend(
            HerdrSetScheduledSendInput(terminal: "t-sched", text: "Ship release", sendAt: 1_766_400_000_000)
        )
        XCTAssertEqual(controller.activeScheduledSend(for: "t-sched", session: session), saved)

        // Snapshot acknowledges scheduled send.
        session.apply(
            .snapshot(
                HerdrSnapshot(
                    connection: .connected,
                    terminals: [schedTerm],
                    scheduledSends: ["t-sched": saved]
                )
            )
        )
        XCTAssertEqual(controller.activeScheduledSend(for: "t-sched", session: session), saved)

        // Subsequent snapshot removes it (host dispatched or cancelled by another client): must return nil.
        session.apply(
            .snapshot(
                HerdrSnapshot(
                    connection: .connected,
                    terminals: [schedTerm],
                    scheduledSends: [:]
                )
            )
        )
        XCTAssertNil(controller.activeScheduledSend(for: "t-sched", session: session))
        XCTAssertNil(session.scheduledSend(for: "t-sched"))
    }
}
#endif
