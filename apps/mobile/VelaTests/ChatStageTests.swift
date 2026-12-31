import os
import VelaProtocol
import VelaTestSupport
@testable import VelaUI
import XCTest

final class ChatStageTests: XCTestCase {
    private func makeTerminal(address: String, engine: String = "claude") -> HerdrTerminal {
        HerdrTerminal(
            address: address,
            machine: "local",
            engine: engine,
            name: address,
            title: address,
            argv: [engine],
            cwd: "/tmp/repo",
            state: "live",
            status: HerdrStatus(state: "idle", app: engine)
        )
    }

    @MainActor
    private func connectSession(port: UInt16, token: String) async throws -> BridgeSessionModel {
        try await VelaTestHelpers.connectLoopbackSession(port: port, token: token, label: "chat-stage")
    }

    @MainActor
    func testPutAttachmentRejectsEmptyAndOversizedPayloadsLoudly() async {
        let session = BridgeSessionModel(
            credentialStore: InMemoryCredentialStore(),
            defaults: UserDefaults(suiteName: "VelaTest.putBounds.\(UUID().uuidString)")!
        )

        do {
            _ = try await session.putAttachment(terminal: "t-claude", name: "empty.txt", data: Data())
            XCTFail("Expected empty attachment to throw loudly")
        } catch let error as BridgeClientError {
            guard case .invalidEnvelope(let msg) = error else {
                return XCTFail("Expected invalidEnvelope, got \(error)")
            }
            XCTAssertTrue(msg.contains("empty"))
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        let oversized = Data(repeating: 0x41, count: HerdrLabels.maxPutBytes + 1)
        do {
            _ = try await session.putAttachment(terminal: "t-claude", name: "huge.bin", data: oversized)
            XCTFail("Expected > 8 MiB attachment to throw loudly")
        } catch let error as BridgeClientError {
            guard case .invalidEnvelope(let msg) = error else {
                return XCTFail("Expected invalidEnvelope, got \(error)")
            }
            XCTAssertTrue(msg.contains("8 MiB"))
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    @MainActor
    func testUnwatchAndSideChatCleanupTransmitWhenCallerTaskIsCancelled() async throws {
        let token = "s5-cancel-cleanup-token"
        let server = try MockBridgeLoopbackServer(expectedToken: token)
        defer { server.stop() }
        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let cancelledParent = Task { @MainActor in
            withUnsafeCurrentTask { $0?.cancel() }
            XCTAssertTrue(Task.isCancelled)
            await session.unwatchTranscript(terminal: "t-claude")
            await session.cancelSideChat(requestId: "sr-1")
            await session.closeSideChat(thread: "th-1")
        }
        await cancelledParent.value

        let received = await server.waitForMethods(["unwatchTranscript", "cancelSideChat", "closeSideChat"], timeout: 4.0)
        XCTAssertTrue(received.contains("unwatchTranscript"), "Expected unwatchTranscript under cancellation; got \(received)")
        XCTAssertTrue(received.contains("cancelSideChat"), "Expected cancelSideChat under cancellation; got \(received)")
        XCTAssertTrue(received.contains("closeSideChat"), "Expected closeSideChat under cancellation; got \(received)")
    }

    @MainActor
    func testWebSocketReceivesTranscriptLargerThanDefaultOneMiBLimit() async throws {
        let token = "s5-large-frame-token"
        let server = try MockBridgeLoopbackServer(expectedToken: token)
        defer { server.stop() }
        let largeBody = String(repeating: "A", count: 1_300_000)
        server.setHandler("getTranscript") { payload in
            let terminal = payload["terminal"] as? String ?? "t-large"
            return try! JSONSerialization.data(withJSONObject: [
                "terminal": terminal,
                "binding": ["kind": "file", "engine": "claude", "sessionId": "s-large", "source": "/tmp/large.jsonl"],
                "messages": [
                    ["id": "m1", "sessionId": terminal, "role": "assistant", "text": largeBody, "createdAt": "2026-12-20T08:00:00Z"]
                ],
                "hasEarlier": false,
                "totalLines": 1,
            ])
        }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let state = try await session.getTranscript(terminal: "t-large", watch: true)
        XCTAssertEqual(state.messages.count, 1)
        XCTAssertEqual(state.messages.first?.text.count, 1_300_000)
        XCTAssertTrue(session.connectionStatus.isConnected)
    }

    @MainActor
    func testSideChatClientTimeoutCancelsHostAsk() async throws {
        let token = "s5-side-timeout-token"
        let server = try MockBridgeLoopbackServer(expectedToken: token)
        defer { server.stop() }
        server.setDelay(method: "askSideChat", seconds: 2.0)

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let controller = ChatStageController()
        controller.sideChatTimeoutSeconds = 0.25
        controller.askNewSideQuestion("Why did CI fail?", terminal: makeTerminal(address: "t-claude"), session: session)

        let received = await server.waitForMethods(["askSideChat", "cancelSideChat"], timeout: 3.0)
        XCTAssertTrue(received.contains("askSideChat"))
        XCTAssertTrue(received.contains("cancelSideChat"), "Expected client-side timeout to cancel host ask; got \(received)")
    }

    @MainActor
    func testTerminalSwitchResetsPerTerminalStateAndIgnoresStaleResponses() async throws {
        let token = "s5-switch-guard-token"
        let server = try MockBridgeLoopbackServer(expectedToken: token)
        defer { server.stop() }
        server.setDelay(method: "getTranscript", seconds: 0.35)
        server.setHandler("getTranscript") { payload in
            let terminal = payload["terminal"] as? String ?? ""
            return try! JSONSerialization.data(withJSONObject: [
                "terminal": terminal,
                "binding": ["kind": "file", "engine": "claude", "sessionId": "s-\(terminal)", "source": "/tmp/\(terminal).jsonl"],
                "messages": [
                    ["id": "msg-\(terminal)", "sessionId": terminal, "role": "assistant", "text": "From \(terminal)", "createdAt": ""]
                ],
                "hasEarlier": false,
                "totalLines": 1,
            ])
        }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let controller = ChatStageController()
        let termA = makeTerminal(address: "t-A")
        let termB = makeTerminal(address: "t-B")
        controller.syncActiveTerminal(to: termA.address, session: session)
        controller.draft = "unsent draft on A"
        controller.attachments = [PendingChatAttachment(name: "a.txt", data: Data("hi".utf8))]

        let loadA = Task { @MainActor in
            await controller.loadTranscriptSnapshot(terminal: termA, session: session)
        }
        let startedLoading = try await VelaTestHelpers.waitUntil(timeout: .seconds(2)) {
            controller.isLoadingTranscript
        }
        XCTAssertTrue(startedLoading)

        // Switch mid-flight from A -> B.
        controller.syncActiveTerminal(to: termB.address, session: session)
        XCTAssertEqual(controller.draft, "")
        XCTAssertTrue(controller.attachments.isEmpty)
        XCTAssertFalse(controller.isLoadingTranscript)

        await loadA.value
        XCTAssertNil(controller.transcriptState, "Stale Terminal A transcript must not overwrite Terminal B")
        XCTAssertEqual(controller.draft, "")
    }

    @MainActor
    func testStaleModelErrorPersistsAcrossRefreshAndAttachmentsSendRawPaths() async throws {
        let token = "s5-model-attach-token"
        let server = try MockBridgeLoopbackServer(expectedToken: token)
        defer { server.stop() }

        server.setHandler("getModelControl") { payload in
            let terminal = payload["terminal"] as? String ?? "t-claude"
            return try! JSONSerialization.data(withJSONObject: [
                "terminal": terminal,
                "via": "claude",
                "binding": "bind-1",
                "capabilities": ["model": "live", "effort": "live", "mode": "live"],
                "current": ["model": "claude-sonnet-4-6", "effort": "medium"],
                "models": [["id": "claude-sonnet-4-6", "label": "Claude Sonnet 4.6"]],
                "efforts": ["low", "medium", "high"],
                "modes": [],
            ])
        }
        server.setHandler("applyModelChange") { _ in
            try! JSONSerialization.data(withJSONObject: ["ok": false, "code": "stale", "message": "Session moved to another turn"])
        }
        server.setHandler("put") { payload in
            let name = payload["name"] as? String ?? "file"
            return try! JSONSerialization.data(withJSONObject: ["path": "/tmp/herdr/\(name)", "bytes": 4])
        }
        server.setHandler("send") { _ in try! JSONSerialization.data(withJSONObject: ["turn": 1, "started": true]) }
        server.setHandler("loadEarlierTranscript") { payload in
            let terminal = payload["terminal"] as? String ?? "t-claude"
            return try! JSONSerialization.data(withJSONObject: [
                "terminal": terminal,
                "binding": ["kind": "file", "engine": "claude", "sessionId": "s1", "source": "/tmp/t.jsonl"],
                "messages": [],
                "hasEarlier": true,
                "totalLines": 10,
            ])
        }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let controller = ChatStageController()
        let term = makeTerminal(address: "t-claude")
        await controller.loadModelControl(terminal: term, refresh: false, session: session)
        await controller.applyModelChange(.effort("high"), terminal: term, session: session)
        XCTAssertEqual(controller.modelError, "Session moved to another turn")

        // Attachment upload sanitizes filename and joins raw paths with no `@` prefix.
        controller.draft = "Check log"
        controller.attachments = [PendingChatAttachment(name: "../bad/run\u{0007}.log", data: Data("test".utf8))]
        await controller.submitComposer(terminal: term, session: session, onSwitchToTerminal: {})
        let sentText = server.lastPayloadString(for: "send", key: "text")
        XCTAssertEqual(sentText, "Check log\n/tmp/herdr/run_.log")
        XCTAssertEqual(server.lastPayloadString(for: "put", key: "name"), "run_.log")

        // Empty-page autoload caps at maxConsecutiveEmptyAutoloads (3).
        server.setHandler("getTranscript") { payload in
            let terminal = payload["terminal"] as? String ?? "t-claude"
            return try! JSONSerialization.data(withJSONObject: [
                "terminal": terminal,
                "binding": ["kind": "file", "engine": "claude", "sessionId": "s1", "source": "/tmp/t.jsonl"],
                "messages": [],
                "hasEarlier": true,
                "totalLines": 10,
            ])
        }
        await controller.loadTranscriptSnapshot(terminal: term, session: session)
        for _ in 0..<5 {
            await controller.loadEarlier(terminal: term, session: session, manual: false)
        }
        XCTAssertEqual(server.callCount(for: "loadEarlierTranscript"), ChatStageController.maxConsecutiveEmptyAutoloads)
    }

    @MainActor
    func testRapidBackgroundToForegroundLeavesTranscriptWatchActive() async throws {
        let token = "s5-watch-order-token"
        let server = try MockBridgeLoopbackServer(expectedToken: token)
        defer { server.stop() }
        server.setDelay(method: "unwatchTranscript", seconds: 0.18)
        server.setHandler("getTranscript") { payload in
            let terminal = payload["terminal"] as? String ?? "t-claude"
            return try! JSONSerialization.data(withJSONObject: [
                "terminal": terminal,
                "binding": ["kind": "file", "engine": "claude", "sessionId": "s1", "source": "/tmp/t.jsonl"],
                "messages": [],
                "hasEarlier": false,
                "totalLines": 0,
            ])
        }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let controller = ChatStageController()
        let term = makeTerminal(address: "t-claude")

        // 1. Initial foreground watch lifecycle.
        let lifecycle1 = Task { @MainActor in
            await controller.watchTranscriptLifecycle(terminal: term, session: session)
        }
        _ = await server.waitForMethods(["getTranscript"], timeout: 3.0)

        // 2. Rapid inactive -> active: cancel lifecycle1, fire inactive unwatch, and immediately start lifecycle2.
        lifecycle1.cancel()
        let inactiveUnwatch = Task { @MainActor in
            await session.unwatchTranscript(terminal: term.address)
        }
        let unwatchDispatched = try await VelaTestHelpers.waitUntil(timeout: .seconds(2)) {
            server.callCount(for: "unwatchTranscript") >= 1
        }
        XCTAssertTrue(unwatchDispatched)
        let lifecycle2 = Task { @MainActor in
            await controller.watchTranscriptLifecycle(terminal: term, session: session)
        }
        defer { lifecycle2.cancel() }

        await inactiveUnwatch.value
        await lifecycle1.value

        let rewatched = try await VelaTestHelpers.waitUntil(timeout: .seconds(3)) {
            server.callCount(for: "getTranscript") >= 2
        }
        XCTAssertTrue(rewatched)
        let watchEvents = server.orderedMethods().filter { $0 == "getTranscript" || $0 == "unwatchTranscript" }
        XCTAssertEqual(
            watchEvents.last,
            "getTranscript",
            "Rapid inactive->active must leave Host Bridge with getTranscript(watch: true) last, got \(watchEvents)"
        )
    }

    @MainActor
    func testComposerEditsDuringAttachmentUploadArePreservedOnSuccessAndError() async throws {
        let token = "s5-upload-draft-token"
        let server = try MockBridgeLoopbackServer(expectedToken: token)
        defer { server.stop() }
        server.setDelay(method: "put", seconds: 0.2)
        server.setHandler("put") { payload in
            let name = payload["name"] as? String ?? "file"
            return try! JSONSerialization.data(withJSONObject: ["path": "/tmp/herdr/\(name)", "bytes": 4])
        }
        server.setHandler("send") { _ in
            try! JSONSerialization.data(withJSONObject: ["turn": 2, "started": true])
        }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let controller = ChatStageController()
        let term = makeTerminal(address: "t-claude")

        // 1. Success path: edits typed while attachment upload is in flight must survive.
        let att1 = PendingChatAttachment(name: "first.txt", data: Data("one".utf8))
        let att2 = PendingChatAttachment(name: "second.txt", data: Data("two".utf8))
        controller.draft = "First prompt"
        controller.attachments = [att1]

        let sendTask = Task { @MainActor in
            await controller.submitComposer(terminal: term, session: session, onSwitchToTerminal: {})
        }
        let draftCleared = try await VelaTestHelpers.waitUntil(timeout: .seconds(2)) {
            controller.draft.isEmpty && controller.attachments.isEmpty
        }
        XCTAssertTrue(draftCleared, "Submitted draft should clear immediately before upload finishes")
        XCTAssertEqual(controller.draft, "", "Submitted draft should clear immediately before upload finishes")
        XCTAssertTrue(controller.attachments.isEmpty)

        controller.draft = "Follow-up typed mid-upload"
        controller.attachments = [att2]
        await sendTask.value

        XCTAssertEqual(server.lastPayloadString(for: "send", key: "text"), "First prompt\n/tmp/herdr/first.txt")
        XCTAssertEqual(controller.draft, "Follow-up typed mid-upload")
        XCTAssertEqual(controller.attachments, [att2])

        // 2. Error path: failed send restores original draft when empty, or preserves new draft + merges attachments.
        server.setError(method: "send", code: "herdr_error", message: "Bridge rejected send")
        controller.draft = "Will fail"
        controller.attachments = [att1]
        let failTask = Task { @MainActor in
            await controller.submitComposer(terminal: term, session: session, onSwitchToTerminal: {})
        }
        let failDraftCleared = try await VelaTestHelpers.waitUntil(timeout: .seconds(2)) {
            controller.draft.isEmpty
        }
        XCTAssertTrue(failDraftCleared)
        controller.draft = "Do not clobber me"
        controller.attachments = [att2]
        await failTask.value

        XCTAssertEqual(controller.draft, "Do not clobber me")
        XCTAssertEqual(controller.attachments, [att1, att2])
        XCTAssertNotNil(controller.composerError)
    }

    @MainActor
    func testIntelligentUiCompileCachesRuntimeAndDirectSendPreservesDraft() async throws {
        let token = "s5-iui-compile-token"
        let server = try MockBridgeLoopbackServer(expectedToken: token)
        defer { server.stop() }

        let runtimeIncludeFlags = OSAllocatedUnfairLock<[Bool]>(initialState: [])
        server.setHandler("compile") { payload in
            let requestedRuntime = (payload["includeRuntime"] as? Bool) == true
            runtimeIncludeFlags.withLock { $0.append(requestedRuntime) }
            var body: [String: Any] = [
                "status": "ok",
                "code": "function __VelaUI() { return __h(Text, null, 'ok'); } return __VelaUI;",
                "autoClosedCount": 0,
                "compileMs": 0.4,
                "cached": !requestedRuntime,
                "hash": "deadbeef",
            ]
            if requestedRuntime {
                body["runtimeSource"] = "(function(){})"
            }
            return try! JSONSerialization.data(withJSONObject: body)
        }
        server.setHandler("send") { _ in
            try! JSONSerialization.data(withJSONObject: ["turn": 3, "started": true])
        }

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        // 1st compile requests runtimeSource; 2nd reuses cached runtime and omits includeRuntime.
        let first = try await session.compileIntelligentUi(source: "<Text>ok</Text>", streaming: false)
        XCTAssertEqual(first.status, .ok)
        XCTAssertEqual(session.cachedIntelligentUiRuntime, "(function(){})")

        let second = try await session.compileIntelligentUi(source: "<Text>ok</Text>", streaming: false)
        XCTAssertEqual(second.status, .ok)
        XCTAssertEqual(runtimeIncludeFlags.withLock { $0 }, [true, false])

        // Full-message MDX compile forwards mode="mdx" and ptySoftWrap=true over Bridge WS.
        let mdxRes = try await session.compileIntelligentUi(
            source: "For **{qps}**\n<vela-js>\nconst qps = 1\n</vela-js>",
            streaming: true,
            mode: .mdx,
            ptySoftWrap: true
        )
        XCTAssertEqual(mdxRes.status, .ok)
        XCTAssertEqual(server.lastPayloadString(for: "compile", key: "mode"), "mdx")
        XCTAssertEqual(server.lastPayloadBool(for: "compile", key: "ptySoftWrap"), true)
        XCTAssertEqual(server.lastPayloadBool(for: "compile", key: "streaming"), true)

        // Direct sendToAgent transmits immediately without touching user's composer draft or attachments.
        let controller = ChatStageController()
        let term = makeTerminal(address: "t-claude")
        let pendingFile = PendingChatAttachment(name: "notes.txt", data: Data("keep".utf8))
        controller.draft = "Unfinished user draft"
        controller.attachments = [pendingFile]

        await controller.sendIntelligentUiMessage(
            "1A 2A — approved",
            terminal: term,
            session: session,
            onSwitchToTerminal: {}
        )

        XCTAssertEqual(server.lastPayloadString(for: "send", key: "text"), "1A 2A — approved")
        XCTAssertEqual(controller.draft, "Unfinished user draft")
        XCTAssertEqual(controller.attachments, [pendingFile])
        XCTAssertEqual(controller.optimisticMessages.last?.text, "1A 2A — approved")
    }

    @MainActor
    func testInterruptAgentCapturesGenerationBeforeCancellingPendingSendWaits() async throws {
        let token = "s5-interrupt-gen-token"
        let server = try MockBridgeLoopbackServer(expectedToken: token)
        defer { server.stop() }
        server.setDelay(method: "interrupt", seconds: 0.15)
        server.setError(method: "interrupt", code: "err", message: "Interrupt failed on A")

        let session = try await connectSession(port: server.port, token: token)
        defer { try? session.unpair() }

        let controller = ChatStageController()
        let termA = makeTerminal(address: "t-A")
        let termB = makeTerminal(address: "t-B")
        let attachmentB = PendingChatAttachment(name: "b.txt", data: Data("keep".utf8))
        controller.syncActiveTerminal(to: termA.address, session: session)

        // Start interrupt on A; it suspends on `cancelPendingSendWaits()` across the BridgeClient actor.
        let interruptTask = Task { @MainActor in
            await controller.interruptAgent(terminal: termA, session: session)
        }
        await Task.yield()

        // Switch to B while `cancelPendingSendWaits()` is awaiting; B's state must not be clobbered.
        controller.syncActiveTerminal(to: termB.address, session: session)
        controller.draft = "keep B draft"
        controller.attachments = [attachmentB]

        await interruptTask.value
        XCTAssertEqual(controller.draft, "keep B draft")
        XCTAssertEqual(controller.attachments, [attachmentB])
        XCTAssertNil(controller.composerError, "Stale interrupt error from Terminal A must not surface on Terminal B")
    }
}
