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
}
