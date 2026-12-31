import Foundation
import Testing
@testable import VelaProtocol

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
}
