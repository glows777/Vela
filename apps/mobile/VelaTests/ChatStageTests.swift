import CryptoKit
import Network
import os
import VelaProtocol
@testable import VelaUI
import XCTest

final class ChatStageTests: XCTestCase {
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

        let creds = BridgeCredentials(
            baseURL: URL(string: "http://127.0.0.1:\(server.port)")!,
            token: token,
            name: "Loopback"
        )
        let session = BridgeSessionModel(
            credentialStore: InMemoryCredentialStore(initial: creds),
            defaults: UserDefaults(suiteName: "VelaTest.s5Cancel.\(UUID().uuidString)")!
        )
        defer { try? session.unpair() }

        let deadline = Date().addingTimeInterval(5.0)
        while !session.connectionStatus.isConnected && Date() < deadline {
            try await Task.sleep(for: .milliseconds(30))
        }
        XCTAssertTrue(session.connectionStatus.isConnected)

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
}

private final class Slice5LoopbackServer: @unchecked Sendable {
    private(set) var port: UInt16 = 0
    private let listener: NWListener
    private let queue = DispatchQueue(label: "si.velab.VelaTests.s5-loopback")
    private let connections = OSAllocatedUnfairLock<[NWConnection]>(initialState: [])
    private let methods = OSAllocatedUnfairLock<[String]>(initialState: [])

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

    func waitForMethods(_ expected: Set<String>, timeout: TimeInterval) async -> Set<String> {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            let current = Set(methods.withLock { $0 })
            if expected.isSubset(of: current) { return current }
            try? await Task.sleep(for: .milliseconds(25))
        }
        return Set(methods.withLock { $0 })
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
                    self.methods.withLock { $0.append(method) }
                    if let res = try? JSONSerialization.data(withJSONObject: ["type": "res", "id": id, "ok": true, "data": NSNull()]) {
                        conn.send(content: Self.encodeTextFrame(res), completion: .idempotent)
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
        } else {
            let c = UInt16(payload.count)
            frame.append(126)
            frame.append(UInt8((c >> 8) & 0xFF))
            frame.append(UInt8(c & 0xFF))
        }
        frame.append(payload)
        return frame
    }
}
