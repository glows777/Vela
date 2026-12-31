import CryptoKit
import Network
import os
import VelaProtocol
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
        let server = try Slice5LoopbackServer(expectedToken: token)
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
        let server = try Slice5LoopbackServer(expectedToken: token)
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
        let server = try Slice5LoopbackServer(expectedToken: token)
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
        let server = try Slice5LoopbackServer(expectedToken: token)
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
        let server = try Slice5LoopbackServer(expectedToken: token)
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
        let server = try Slice5LoopbackServer(expectedToken: token)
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
        let server = try Slice5LoopbackServer(expectedToken: token)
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
        let server = try Slice5LoopbackServer(expectedToken: token)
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
}

final class Slice5LoopbackServer: @unchecked Sendable {
    private(set) var port: UInt16 = 0
    private let listener: NWListener
    private let queue = DispatchQueue(label: "si.velab.VelaTests.s5-loopback")
    private let connections = OSAllocatedUnfairLock<[NWConnection]>(initialState: [])
    private let state = OSAllocatedUnfairLock<ServerState>(initialState: ServerState())

    private struct ServerState: @unchecked Sendable {
        var methods: [String] = []
        var lastPayloads: [String: [String: Any]] = [:]
        var handlers: [String: @Sendable ([String: Any]) -> Data] = [:]
        var errors: [String: (code: String, message: String)] = [:]
        var delays: [String: TimeInterval] = [:]
    }

    init(expectedToken: String) throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: params)
        self.listener = listener

        let ready = DispatchSemaphore(value: 0)
        let startup = OSAllocatedUnfairLock<(port: UInt16?, error: Error?)>(initialState: (nil, nil))
        listener.stateUpdateHandler = { state in
            switch state {
            case .ready:
                startup.withLock { $0.port = listener.port?.rawValue }
                ready.signal()
            case .failed(let err):
                startup.withLock { $0.error = err }
                ready.signal()
            default:
                break
            }
        }
        listener.newConnectionHandler = { [weak self, queue] conn in
            guard let self else { return }
            self.connections.withLock { $0.append(conn) }
            conn.start(queue: queue)
            conn.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, _, _ in
                guard let self, let data, let req = String(data: data, encoding: .utf8),
                    req.localizedCaseInsensitiveContains("authorization: bearer \(expectedToken)"),
                    let key = Self.headerValue("sec-websocket-key", in: req)
                else {
                    conn.cancel()
                    return
                }
                let digest = Insecure.SHA1.hash(data: Data((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))
                let accept = Data(digest).base64EncodedString()
                let upgrade =
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
                let snap =
                    #"{"type":"event","event":"snapshot","data":{"connection":"connected","features":[],"terminals":[],"machines":[],"docs":{},"templates":[],"herdrAppAvailable":true,"sessionTitles":{}}}"#
                var packet = Data(upgrade.utf8)
                packet.append(Self.encodeTextFrame(Data(snap.utf8)))
                conn.send(content: packet, completion: .idempotent)
                self.readLoop(conn: conn, buffer: Data())
            }
        }

        listener.start(queue: queue)
        _ = ready.wait(timeout: .now() + 3)
        let res = startup.withLock { $0 }
        if let err = res.error {
            listener.cancel()
            throw err
        }
        guard let bound = res.port, bound > 0 else {
            listener.cancel()
            throw NSError(domain: "Slice5LoopbackServer", code: 1)
        }
        self.port = bound
    }

    func setHandler(_ method: String, handler: @escaping @Sendable ([String: Any]) -> Data) {
        state.withLock { $0.handlers[method] = handler }
    }

    func setError(method: String, code: String, message: String) {
        state.withLock { $0.errors[method] = (code, message) }
    }

    func clearError(method: String) {
        _ = state.withLock { $0.errors.removeValue(forKey: method) }
    }

    func orderedMethods() -> [String] {
        state.withLock { $0.methods }
    }

    func setDelay(method: String, seconds: TimeInterval) {
        state.withLock { $0.delays[method] = seconds }
    }

    func lastPayloadString(for method: String, key: String) -> String? {
        state.withLock { $0.lastPayloads[method]?[key] as? String }
    }

    func lastPayloadBool(for method: String, key: String) -> Bool? {
        state.withLock { $0.lastPayloads[method]?[key] as? Bool }
    }

    func callCount(for method: String) -> Int {
        state.withLock { $0.methods.filter { $0 == method }.count }
    }

    func pushEvent(_ object: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
        let frame = Self.encodeTextFrame(data)
        let active = connections.withLock { $0 }
        for conn in active {
            conn.send(content: frame, completion: .idempotent)
        }
    }

    func waitForMethods(_ expected: Set<String>, timeout: TimeInterval) async -> Set<String> {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            let current = Set(state.withLock { $0.methods })
            if expected.isSubset(of: current) { return current }
            try? await Task.sleep(for: .milliseconds(25))
        }
        return Set(state.withLock { $0.methods })
    }

    func stop() {
        listener.cancel()
        let active = connections.withLock { list -> [NWConnection] in
            let copy = list
            list.removeAll()
            return copy
        }
        for conn in active { conn.cancel() }
    }

    private func readLoop(conn: NWConnection, buffer: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, done, err in
            guard let self, let data, !data.isEmpty, err == nil else { return }
            var next = buffer
            next.append(data)
            while let (opcode, payload, consumed) = Self.parseFrame(next) {
                next.removeFirst(consumed)
                if opcode == 0x1,
                    let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any],
                    (obj["type"] as? String) == "req",
                    let id = obj["id"] as? String,
                    let body = obj["payload"] as? [String: Any],
                    let method = body["method"] as? String
                {
                    let (handler, rpcErr, delay) = self.state.withLock {
                        s -> (@Sendable ([String: Any]) -> Data, (code: String, message: String)?, TimeInterval) in
                        s.methods.append(method)
                        s.lastPayloads[method] = body
                        return (s.handlers[method] ?? { _ in Data("null".utf8) }, s.errors[method], s.delays[method] ?? 0)
                    }
                    let escapedID = id.replacingOccurrences(of: "\"", with: "\\\"")
                    let envelope: Data
                    if let rpcErr {
                        envelope = Data(
                            "{\"type\":\"res\",\"id\":\"\(escapedID)\",\"ok\":false,\"error\":{\"code\":\"\(rpcErr.code)\",\"message\":\"\(rpcErr.message)\"}}"
                                .utf8
                        )
                    } else {
                        let dataJSON = handler(body)
                        var buf = Data("{\"type\":\"res\",\"id\":\"\(escapedID)\",\"ok\":true,\"data\":".utf8)
                        buf.append(dataJSON)
                        buf.append(Data("}".utf8))
                        envelope = buf
                    }
                    let encodedFrame = Self.encodeTextFrame(envelope)
                    if delay > 0 {
                        self.queue.asyncAfter(deadline: .now() + delay) {
                            conn.send(content: encodedFrame, completion: .idempotent)
                        }
                    } else {
                        conn.send(content: encodedFrame, completion: .idempotent)
                    }
                }
            }
            if !done { self.readLoop(conn: conn, buffer: next) }
        }
    }

    private static func headerValue(_ name: String, in req: String) -> String? {
        let needle = name.lowercased() + ":"
        for line in req.components(separatedBy: "\r\n") where line.lowercased().hasPrefix(needle) {
            return line.dropFirst(needle.count).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return nil
    }

    private static func parseFrame(_ data: Data) -> (UInt8, Data, Int)? {
        let b = [UInt8](data)
        guard b.count >= 2 else { return nil }
        let opcode = b[0] & 0x0F
        let masked = (b[1] & 0x80) != 0
        var len = Int(b[1] & 0x7F)
        var off = 2
        if len == 126 {
            guard b.count >= 4 else { return nil }
            len = Int((UInt16(b[2]) << 8) | UInt16(b[3]))
            off = 4
        } else if len == 127 {
            guard b.count >= 10 else { return nil }
            var full: UInt64 = 0
            for idx in 2..<10 { full = (full << 8) | UInt64(b[idx]) }
            len = Int(full)
            off = 10
        }
        let maskLen = masked ? 4 : 0
        guard b.count >= off + maskLen + len else { return nil }
        var out = Array(b[(off + maskLen)..<(off + maskLen + len)])
        if masked {
            let mask = [b[off], b[off + 1], b[off + 2], b[off + 3]]
            for i in 0..<out.count { out[i] ^= mask[i % 4] }
        }
        return (opcode, Data(out), off + maskLen + len)
    }

    private static func encodeTextFrame(_ payload: Data) -> Data {
        var frame = Data([0x81])
        if payload.count < 126 {
            frame.append(UInt8(payload.count))
        } else if payload.count <= Int(UInt16.max) {
            let c = UInt16(payload.count)
            frame.append(126)
            frame.append(UInt8((c >> 8) & 0xFF))
            frame.append(UInt8(c & 0xFF))
        } else {
            let c = UInt64(payload.count)
            frame.append(127)
            for shift in stride(from: 56, through: 0, by: -8) {
                frame.append(UInt8((c >> shift) & 0xFF))
            }
        }
        frame.append(payload)
        return frame
    }
}
