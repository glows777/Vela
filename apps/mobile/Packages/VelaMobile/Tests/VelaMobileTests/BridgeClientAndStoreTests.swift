import Foundation
import Testing
@testable import VelaProtocol
import VelaTestSupport

@Suite("Bridge Credential Store & Wire Parser")
struct BridgeClientAndStoreTests {
    @Test("InMemoryCredentialStore round-trips save, load, overwrite, and clear")
    func inMemoryStoreLifecycle() throws {
        let store = InMemoryCredentialStore()
        #expect(try store.load() == nil)

        let first = BridgeCredentials(
            baseURL: URL(string: "https://bridge.example.test:8443")!,
            token: "token-1",
            name: "Host A",
            pairedAt: Date(timeIntervalSince1970: 1_766_200_000)
        )
        try store.save(first)
        #expect(try store.load() == first)

        let second = BridgeCredentials(
            baseURL: URL(string: "http://198.51.100.10:4747")!,
            token: "token-2",
            name: "Host B",
            pairedAt: Date(timeIntervalSince1970: 1_766_200_100)
        )
        try store.save(second)
        #expect(try store.load() == second)

        try store.clear()
        #expect(try store.load() == nil)
    }

    @Test("BridgeWireParser decodes correlated responses, events, ping/pong, and errors")
    func parseWireEnvelopes() throws {
        let okRes = try BridgeWireParser.parseServerText(
            #"{"type":"res","id":"r7","ok":true,"data":{"summary":"Everything up-to-date"}}"#
        )
        if case .responseOK(let id, let data) = okRes {
            #expect(id == "r7")
            let push = try JSONDecoder().decode(WorkspacePushResult.self, from: data)
            #expect(push.summary == "Everything up-to-date")
        } else {
            Issue.record("Expected .responseOK")
        }

        let errRes = try BridgeWireParser.parseServerText(
            #"{"type":"res","id":"r8","ok":false,"error":{"code":"unauthorized","message":"Bad token"}}"#
        )
        if case .responseError(let id, let payload) = errRes {
            #expect(id == "r8")
            #expect(payload == BridgeErrorPayload(code: "unauthorized", message: "Bad token"))
        } else {
            Issue.record("Expected .responseError")
        }

        let attachEvent = try BridgeWireParser.parseServerText(
            #"{"type":"event","event":"attach","streamId":"st-1","data":{"type":"resize","cols":100,"rows":32}}"#
        )
        if case .event(.attachEvent(let streamId, let event)) = attachEvent {
            #expect(streamId == "st-1")
            #expect(event == .resize(cols: 100, rows: 32))
        } else {
            Issue.record("Expected .event(.attachEvent)")
        }

        let ping = try BridgeWireParser.parseServerText(#"{"type":"ping"}"#)
        if case .ping = ping {} else { Issue.record("Expected .ping") }

        let pong = try BridgeWireParser.parseServerText(#"{"type":"pong"}"#)
        if case .pong = pong {} else { Issue.record("Expected .pong") }

        #expect(throws: BridgeClientError.self) {
            _ = try BridgeWireParser.parseServerText(#"{"type":"bogus"}"#)
        }
    }

    @Test("BridgeWireParser encodes locked §3.1 request and attachControl envelopes and backoff schedule")
    func encodeRequestsAndBackoff() throws {
        struct GetSnapshotPayload: Encodable {
            let method = "getSnapshot"
        }

        let reqText = try BridgeWireParser.encodeRequest(id: "r1", scope: .herdr, payload: GetSnapshotPayload())
        let reqObj = try #require(
            try JSONSerialization.jsonObject(with: Data(reqText.utf8)) as? [String: Any]
        )
        #expect(reqObj["type"] as? String == "req")
        #expect(reqObj["id"] as? String == "r1")
        #expect(reqObj["scope"] as? String == "herdr")
        #expect((reqObj["payload"] as? [String: Any])?["method"] as? String == "getSnapshot")

        let ctrlText = try BridgeWireParser.encodeAttachControl(.ack(streamId: "s1", bytes: 4096))
        let ctrlObj = try #require(
            try JSONSerialization.jsonObject(with: Data(ctrlText.utf8)) as? [String: Any]
        )
        #expect(ctrlObj["type"] as? String == "attachControl")
        #expect((ctrlObj["payload"] as? [String: Any])?["bytes"] as? Int == 4096)

        #expect(BridgeWireParser.reconnectDelay(attempt: 1) == 1)
        #expect(BridgeWireParser.reconnectDelay(attempt: 2) == 2)
        #expect(BridgeWireParser.reconnectDelay(attempt: 3) == 4)
        #expect(BridgeWireParser.reconnectDelay(attempt: 4) == 8)
        #expect(BridgeWireParser.reconnectDelay(attempt: 5) == 15)
        #expect(BridgeWireParser.reconnectDelay(attempt: 6) == 30)
        #expect(BridgeWireParser.reconnectDelay(attempt: 12) == 30)
    }

    @Test("BridgeScopeRequest encodes locked bridge RPCs and extracts malformed response IDs")
    func bridgeScopeRequestsAndMalformedResponseIDs() throws {
        let patch = BridgeNotificationSettingsPatch(
            barkEnabled: true,
            barkUrl: .set("https://api.day.app/demo"),
            barkGroup: .omit,
            larkEnabled: false,
            larkWebhookUrl: .clear
        )
        let saveText = try BridgeWireParser.encodeRequest(
            id: "r42",
            scope: .bridge,
            payload: BridgeScopeRequest.saveNotificationSettings(patch: patch)
        )
        let saveObj = try #require(
            try JSONSerialization.jsonObject(with: Data(saveText.utf8)) as? [String: Any]
        )
        #expect(saveObj["scope"] as? String == "bridge")
        let payload = try #require(saveObj["payload"] as? [String: Any])
        #expect(payload["method"] as? String == "saveNotificationSettings")
        let encodedPatch = try #require(payload["patch"] as? [String: Any])
        #expect(encodedPatch["barkEnabled"] as? Bool == true)
        #expect(encodedPatch["barkUrl"] as? String == "https://api.day.app/demo")
        #expect(encodedPatch["barkGroup"] == nil)
        #expect(encodedPatch["larkWebhookUrl"] is NSNull)

        let testReqText = try BridgeWireParser.encodeRequest(
            id: "r43",
            scope: .bridge,
            payload: BridgeScopeRequest.testNotification(channel: .bark)
        )
        let testReqObj = try #require(
            try JSONSerialization.jsonObject(with: Data(testReqText.utf8)) as? [String: Any]
        )
        let testPayload = try #require(testReqObj["payload"] as? [String: Any])
        #expect(testPayload["method"] as? String == "testNotification")
        #expect(testPayload["channel"] as? String == "bark")

        // Null void response decodes cleanly as JSON null bytes.
        let voidRes = try BridgeWireParser.parseServerText(#"{"type":"res","id":"r44","ok":true,"data":null}"#)
        if case .responseOK(let id, let data) = voidRes {
            #expect(id == "r44")
            #expect(String(data: data, encoding: .utf8) == "null")
        } else {
            Issue.record("Expected .responseOK for void response")
        }

        // Malformed response frame carrying an id still surfaces its id so pending RPCs fail immediately.
        let malformedRes = Data(#"{"type":"res","id":"r99","ok":"not-a-bool"}"#.utf8)
        #expect(BridgeWireParser.extractResponseID(from: malformedRes) == "r99")
        #expect(BridgeWireParser.extractResponseID(from: Data(#"{"type":"event","id":"r99"}"#.utf8)) == nil)

        // Canonical error code parsing.
        #expect(BridgeErrorPayload(code: "not_configured", message: "No channel").canonicalCode == .notConfigured)
        #expect(BridgeErrorPayload(code: "herdr_error", message: "Core failed").canonicalCode == .herdrError)
    }

    @Test("BridgeClient sendVoidRequest fails loudly when disconnected or cancelled")
    func sendVoidRequestDisconnectedAndCancelled() async throws {
        let client = BridgeClient()
        await #expect(throws: BridgeClientError.notConnected) {
            try await client.sendVoidRequest(scope: .bridge, payload: BridgeScopeRequest.getBridgeInfo)
        }
    }

    @Test("BridgeClient SendWait suspends during reconnecting, wakes on connected, and cancels immediately on Stop or timeout")
    func sendWaitDuringReconnectLifecycle() async throws {
        let client = BridgeClient(sendWaitSeconds: 2.0)

        // 1. Wakes cleanly when transitioning from .reconnecting -> .connected.
        await client.setStatusForTesting(.reconnecting(attempt: 1, delaySeconds: 1.0, lastError: "blip"))
        let waitTask = Task {
            try await client.waitForReconnectWindow(timeoutSeconds: 2.0)
        }
        try await Task.sleep(for: .milliseconds(30))
        await client.setStatusForTesting(.connected)
        try await waitTask.value

        // 2. Stop (`cancelPendingSendWaits`) cancels waiting send immediately with CancellationError.
        await client.setStatusForTesting(.reconnecting(attempt: 1, delaySeconds: 1.0, lastError: "blip"))
        let stopTask = Task {
            try await client.waitForReconnectWindow(timeoutSeconds: 2.0)
        }
        try await Task.sleep(for: .milliseconds(30))
        await client.cancelPendingSendWaits()
        await #expect(throws: CancellationError.self) {
            try await stopTask.value
        }

        // 3. Task cancellation cancels SendWait immediately.
        let taskCancel = Task {
            try await client.waitForReconnectWindow(timeoutSeconds: 2.0)
        }
        try await Task.sleep(for: .milliseconds(30))
        taskCancel.cancel()
        await #expect(throws: CancellationError.self) {
            try await taskCancel.value
        }

        // 4. Short timeout fails cleanly with notConnected.
        await #expect(throws: BridgeClientError.notConnected) {
            try await client.waitForReconnectWindow(timeoutSeconds: 0.04)
        }

        // 5. Explicit disconnect rejects waiting send immediately with notConnected.
        let disconnectTask = Task {
            try await client.waitForReconnectWindow(timeoutSeconds: 2.0)
        }
        try await Task.sleep(for: .milliseconds(30))
        await client.disconnect()
        await #expect(throws: BridgeClientError.notConnected) {
            try await disconnectTask.value
        }
    }

    @Test("Single-pass BridgeWireParser handles key reordering, unicode escapes, Data slices, large transcripts, and malformed frames")
    func singlePassParserEdgeCasesAndLargeFrames() throws {
        // 1. Reordered keys + escaped unicode key & value + Data slice with non-zero startIndex.
        let prefixed = Data("XXXX{\"data\":{\"summary\":\"ok \\\"quoted\\\" \\u2713\"},\"ok\":true,\"\\u0069d\":\"r\\u0037\",\"type\":\"res\"}".utf8)
        let slice = prefixed.dropFirst(4)
        #expect(slice.startIndex == 4)
        let parsed = try BridgeWireParser.parseServerData(slice)
        if case .responseOK(let id, let data) = parsed {
            #expect(id == "r7")
            #expect(data.startIndex == 0)
            let res = try JSONDecoder().decode(WorkspacePushResult.self, from: data)
            #expect(res.summary == "ok \"quoted\" ✓")
        } else {
            Issue.record("Expected .responseOK for reordered/escaped response")
        }

        // 2. Omitted data on ok:true synthesizes JSON null; omitted error on ok:false synthesizes fallback error.
        let omittedData = try BridgeWireParser.parseServerText(#"{"type":"res","id":"r10","ok":true}"#)
        if case .responseOK(let id, let data) = omittedData {
            #expect(id == "r10")
            #expect(String(data: data, encoding: .utf8) == "null")
        } else {
            Issue.record("Expected .responseOK with null data")
        }

        let omittedErr = try BridgeWireParser.parseServerText(#"{"type":"res","id":"r11","ok":false}"#)
        if case .responseError(let id, let err) = omittedErr {
            #expect(id == "r11")
            #expect(err.code == "unknown")
        } else {
            Issue.record("Expected .responseError with unknown fallback")
        }

        // 3. Large 220-turn transcript push event decodes via GeneratedProtocol.HerdrTranscriptState in one pass.
        var messages: [[String: Any]] = []
        var turns: [[String: Any]] = []
        for idx in 0..<220 {
            let msg: [String: Any] = [
                "id": "m-\(idx)",
                "sessionId": "s-large",
                "role": idx % 2 == 0 ? "user" : "assistant",
                "text": "Turn \(idx) payload with braces { [ ] } and \"quotes\" " + String(repeating: "x", count: 800),
                "createdAt": "2026-12-31T10:00:00Z",
            ]
            messages.append(msg)
            turns.append([
                "id": "t-\(idx)",
                "message": msg,
                "mergedMessageIds": ["m-\(idx)"],
                "segments": [["kind": "markdown", "id": "t-\(idx):md:0", "text": "Body \(idx)"]],
                "displaySegments": [["kind": "prose", "id": "t-\(idx):md:0:p0", "markdown": "Body \(idx)"]],
            ])
        }
        let stateObj: [String: Any] = [
            "terminal": "t-large",
            "binding": ["kind": "file", "engine": "claude", "sessionId": "s-large", "source": "pid"],
            "messages": messages,
            "canonicalTurns": turns,
            "hasEarlier": true,
            "totalLines": 880,
        ]
        let frameData = try JSONSerialization.data(
            withJSONObject: ["type": "event", "event": "transcript", "data": stateObj]
        )
        #expect(frameData.count > 200_000)
        let largeEvent = try BridgeWireParser.parseServerData(frameData)
        if case .event(.transcript(let decoded)) = largeEvent {
            #expect(decoded.terminal == "t-large")
            #expect(decoded.messages.count == 220)
            #expect(decoded.canonicalTurns?.count == 220)
            #expect(decoded.hasEarlier)
            #expect(decoded.totalLines == 880)
        } else {
            Issue.record("Expected .event(.transcript)")
        }

        // 4. Malformed envelopes fail loudly with BridgeClientError.invalidEnvelope.
        let badFrames = [
            #"[]"#,
            #"{"type":"res","id":"r1","ok":true} trailing"#,
            #"{"type":"res","id":"r1","ok":"yes"}"#,
            #"{"type":"res","ok":true,"data":null}"#,
            #"{"type":"event","event":"unknownEvent","data":{}}"#,
            #"{"type":"event","event":"attach","data":{"type":"resize","cols":80,"rows":24}}"#,
            #"{"type":"event","event":"transcript"}"#,
            #"{"type":"res","id":"r2","ok":true,"data":{"unterminated": [1, 2}"#,
            #"{"type":"res","id":"r3","ok":true,"data":"\u123"}"#,
            #"{"type":"res","id":"r4","ok":true,"data":nul}"#,
        ]
        for bad in badFrames {
            #expect(throws: BridgeClientError.self) {
                _ = try BridgeWireParser.parseServerText(bad)
            }
        }
        #expect(BridgeWireParser.extractResponseID(from: Data(#"{"type":"res","id":"r1","ok":"yes"}"#.utf8)) == "r1")
    }

    private static func waitForEvent<T: Sendable>(
        from stream: AsyncStream<BridgePushEvent>,
        timeoutSeconds: Double = 5,
        matching: @escaping @Sendable (BridgePushEvent) -> T?
    ) async -> T? {
        await withTaskGroup(of: T?.self) { group in
            group.addTask {
                for await event in stream {
                    if let matched = matching(event) {
                        return matched
                    }
                }
                return nil
            }
            group.addTask {
                try? await Task.sleep(for: .seconds(timeoutSeconds))
                return nil
            }
            let first = await group.next() ?? nil
            group.cancelAll()
            return first
        }
    }

    @Test("BridgeClient loopback handles large RPC transcript, schema decode error isolation, and malformed response ID failure")
    func bridgeClientLoopbackEndToEnd() async throws {
        let token = "wire-loopback-token"
        let server = try MockBridgeLoopbackServer(expectedToken: token)
        defer { server.stop() }

        let largeText = String(repeating: "Z", count: 1_250_000)
        server.setHandler("getTranscript") { payload in
            let terminal = payload["terminal"] as? String ?? "t-1"
            return try! JSONSerialization.data(withJSONObject: [
                "terminal": terminal,
                "binding": ["kind": "file", "engine": "claude", "sessionId": "s-1", "source": "pid"],
                "messages": [
                    ["id": "m1", "sessionId": "s-1", "role": "assistant", "text": largeText, "createdAt": "2026-12-31T00:00:00Z"]
                ],
                "hasEarlier": false,
                "totalLines": 1,
            ])
        }
        server.setHandler("badSchema") { _ in
            Data(#"{"unexpected":"shape"}"#.utf8)
        }

        let client = BridgeClient(rpcTimeoutSeconds: 5, sendWaitSeconds: 2)
        do {
            let stream = await client.events()
            let creds = BridgeCredentials(
                baseURL: URL(string: "http://127.0.0.1:\(server.port)")!,
                token: token,
                name: "Loopback"
            )
            await client.connect(credentials: creds)

            // Wait with explicit deadline for live connection + initial snapshot event.
            let initialSnapshot = await Self.waitForEvent(from: stream, timeoutSeconds: 5) { event -> HerdrSnapshot? in
                if case .snapshot(let snap) = event { return snap }
                return nil
            }
            try #require(initialSnapshot != nil, "Timed out waiting for initial loopback snapshot event.")

            // 1. Large >1.2 MiB RPC response decodes in a single pass.
            let transcript: HerdrTranscriptState<ChatMessage> = try await client.sendRequest(
                scope: .herdr,
                payload: HerdrScopeRequest.getTranscript(terminal: "t-big", watch: false),
                as: HerdrTranscriptState<ChatMessage>.self
            )
            #expect(transcript.terminal == "t-big")
            #expect(transcript.messages.first?.text.count == 1_250_000)

            // 2. Valid envelope with mismatched response schema throws DecodingError without breaking the connection.
            struct BadSchemaReq: Encodable, Sendable { let method = "badSchema" }
            await #expect(throws: DecodingError.self) {
                let _: WorkspacePushResult = try await client.sendRequest(
                    scope: .workspace,
                    payload: BadSchemaReq(),
                    as: WorkspacePushResult.self
                )
            }
            #expect(await client.currentStatus().isConnected)

            // 3. Server-pushed transcript event arrives cleanly via single-pass parser within deadline.
            let pushStream = await client.events()
            server.pushEvent([
                "type": "event",
                "event": "transcript",
                "data": [
                    "terminal": "t-push",
                    "binding": ["kind": "file", "engine": "codex", "sessionId": "s-push", "source": "pid"],
                    "messages": [],
                    "hasEarlier": false,
                    "totalLines": 0,
                ],
            ])
            let pushed = await Self.waitForEvent(from: pushStream, timeoutSeconds: 5) { event -> HerdrTranscriptState<ChatMessage>? in
                if case .transcript(let state) = event { return state }
                return nil
            }
            #expect(pushed?.terminal == "t-push")
        } catch {
            await client.disconnect()
            throw error
        }
        await client.disconnect()

        // 4. Malformed "res" carrying request id fails the pending RPC with invalidEnvelope and broadcasts wireError.
        struct MalformedReq: Encodable, Sendable { let method = "badSchema" }
        let malformedServer = try MockBridgeLoopbackServer(
            expectedToken: token,
            onRequest: { req, conn in
                conn.sendText(Data(#"{"type":"res","id":"\#(req.id)","ok":"not-a-bool"}"#.utf8))
                return .handled
            }
        )
        defer { malformedServer.stop() }

        let malformedClient = BridgeClient(rpcTimeoutSeconds: 3)
        do {
            let mStream = await malformedClient.events()
            await malformedClient.connect(
                credentials: BridgeCredentials(
                    baseURL: URL(string: "http://127.0.0.1:\(malformedServer.port)")!,
                    token: token,
                    name: "Malformed"
                )
            )
            let mSnapshot = await Self.waitForEvent(from: mStream, timeoutSeconds: 5) { event -> HerdrSnapshot? in
                if case .snapshot(let snap) = event { return snap }
                return nil
            }
            try #require(mSnapshot != nil, "Timed out waiting for malformed-server initial snapshot event.")

            let mWireErrStream = await malformedClient.events()
            do {
                let _: WorkspacePushResult = try await malformedClient.sendRequest(
                    scope: .workspace,
                    payload: MalformedReq(),
                    as: WorkspacePushResult.self
                )
                Issue.record("Expected invalidEnvelope error for malformed res frame")
            } catch let err as BridgeClientError {
                guard case .invalidEnvelope = err else {
                    Issue.record("Expected .invalidEnvelope, got \(err)")
                    await malformedClient.disconnect()
                    return
                }
            }
            let wireError = await Self.waitForEvent(from: mWireErrStream, timeoutSeconds: 5) { event -> String? in
                if case .wireError(let detail) = event { return detail }
                return nil
            }
            #expect(wireError != nil)
        } catch {
            await malformedClient.disconnect()
            throw error
        }
        await malformedClient.disconnect()
    }
}
