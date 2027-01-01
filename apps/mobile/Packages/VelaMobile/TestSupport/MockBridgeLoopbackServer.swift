import CryptoKit
import Foundation
import Network
import os

/// Shared hermetic `127.0.0.1` HTTP + bidirectional RFC 6455 WebSocket mock Bridge server
/// used across `VelaMobileTests`, `VelaTests`, and `VelaUITests`.
///
/// Supports bearer-authenticated `GET /v1/health`, `/v1/ws` upgrade with initial snapshot push,
/// scoped/bare JSON-RPC handlers, error/delay injection, server-pushed events, and binary PTY frames.
public final class MockBridgeLoopbackServer: @unchecked Sendable {
    public struct RPCRequest: @unchecked Sendable {
        public let id: String
        public let scope: String
        public let method: String
        public let payload: [String: Any]

        public var scopedMethod: String { "\(scope):\(method)" }
    }

    public enum RPCResponse: @unchecked Sendable {
        case data(Data)
        case json(Any)
        case null
        case error(code: String, message: String)
        case handled
    }

    public final class Connection: @unchecked Sendable {
        fileprivate let raw: NWConnection

        fileprivate init(_ raw: NWConnection) {
            self.raw = raw
        }

        public func sendJSON(_ object: [String: Any]) {
            guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
            sendText(data)
        }

        public func sendText(_ payload: Data) {
            raw.send(content: MockBridgeLoopbackServer.encodeFrame(opcode: 0x1, payload: payload), completion: .idempotent)
        }

        public func sendBinary(_ payload: Data) {
            raw.send(content: MockBridgeLoopbackServer.encodeFrame(opcode: 0x2, payload: payload), completion: .idempotent)
        }

        public func sendPTY(kind: UInt8, streamId: String, payload: Data) {
            let frame = MockBridgeLoopbackServer.encodePTYFrame(kind: kind, streamId: streamId, payload: payload)
            sendBinary(frame)
        }

        public func close(code: UInt16, reason: String = "") {
            var payload = Data([UInt8((code >> 8) & 0xFF), UInt8(code & 0xFF)])
            if !reason.isEmpty {
                payload.append(Data(reason.utf8))
            }
            raw.send(
                content: MockBridgeLoopbackServer.encodeFrame(opcode: 0x8, payload: payload),
                completion: .contentProcessed { [raw] _ in
                    raw.cancel()
                }
            )
        }
    }

    public typealias RequestHandler = @Sendable (RPCRequest, Connection) -> RPCResponse?
    public typealias BinaryHandler = @Sendable (Data, Connection) -> Void
    public typealias ScreenConnectHandler = @Sendable (String, Connection) -> Void
    public typealias ScreenMessageHandler = @Sendable (Data, Connection) -> Void

    public static let defaultSnapshotJSON =
        #"{"type":"event","event":"snapshot","data":{"connection":"connected","features":[],"terminals":[],"machines":[],"docs":{},"templates":[],"herdrAppAvailable":true,"sessionTitles":{}}}"#

    public private(set) var port: UInt16 = 0

    private let listener: NWListener
    private let queue = DispatchQueue(label: "si.velab.Vela.mock-bridge-loopback")
    private let connections = OSAllocatedUnfairLock<[NWConnection]>(initialState: [])
    private let state = OSAllocatedUnfairLock<ServerState>(initialState: ServerState())
    private let healthBody: String
    private let initialSnapshotJSON: String
    private let onRequest: RequestHandler?
    private let onBinaryFrame: BinaryHandler?
    private let onScreenConnect: ScreenConnectHandler?
    private let onScreenMessage: ScreenMessageHandler?

    private struct ServerState: @unchecked Sendable {
        var methods: [String] = []
        var scopedMethods: [String] = []
        var lastPayloads: [String: [String: Any]] = [:]
        var handlers: [String: @Sendable ([String: Any]) -> Data] = [:]
        var errors: [String: (code: String, message: String)] = [:]
        var delays: [String: TimeInterval] = [:]
    }

    public init(
        expectedToken: String,
        serverId: String = "mock-srv",
        serverName: String = "Workstation",
        initialSnapshotJSON: String? = nil,
        onRequest: RequestHandler? = nil,
        onBinaryFrame: BinaryHandler? = nil,
        onScreenConnect: ScreenConnectHandler? = nil,
        onScreenMessage: ScreenMessageHandler? = nil
    ) throws {
        self.healthBody =
            #"{"ok":true,"bridgeVersion":"0.14.0","serverId":"\#(serverId)","serverName":"\#(serverName)","coreVersion":"0.1.23","coreName":"herdr-core","connection":"connected"}"#
        self.initialSnapshotJSON = initialSnapshotJSON ?? Self.defaultSnapshotJSON
        self.onRequest = onRequest
        self.onBinaryFrame = onBinaryFrame
        self.onScreenConnect = onScreenConnect
        self.onScreenMessage = onScreenMessage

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
            case .failed(let error):
                startup.withLock { $0.error = error }
                ready.signal()
            default:
                break
            }
        }
        listener.newConnectionHandler = { [weak self, queue] conn in
            guard let self else { return }
            self.connections.withLock { $0.append(conn) }
            conn.start(queue: queue)
            self.handleHTTPOrUpgrade(connection: conn, expectedToken: expectedToken)
        }

        listener.start(queue: queue)
        _ = ready.wait(timeout: .now() + 3)
        let result = startup.withLock { $0 }
        if let startError = result.error {
            listener.cancel()
            throw startError
        }
        guard let boundPort = result.port, boundPort > 0 else {
            listener.cancel()
            throw NSError(
                domain: "MockBridgeLoopbackServer",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Failed to bind loopback port."]
            )
        }
        self.port = boundPort
    }

    // MARK: - Handler, Fault & Inspection API

    public func setHandler(_ key: String, handler: @escaping @Sendable ([String: Any]) -> Data) {
        state.withLock { $0.handlers[key] = handler }
    }

    public func setJSONHandler(_ key: String, handler: @escaping @Sendable ([String: Any]) -> Any) {
        setHandler(key) { body in
            let value = handler(body)
            if value is NSNull { return Data("null".utf8) }
            return (try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]))
                ?? Data("null".utf8)
        }
    }

    public func setError(method: String, code: String, message: String) {
        state.withLock { $0.errors[method] = (code, message) }
    }

    public func clearError(method: String) {
        _ = state.withLock { $0.errors.removeValue(forKey: method) }
    }

    public func setDelay(method: String, seconds: TimeInterval) {
        state.withLock { $0.delays[method] = seconds }
    }

    public func orderedMethods() -> [String] {
        state.withLock { $0.methods }
    }

    public func recordedMethods() -> [String] {
        state.withLock { $0.scopedMethods }
    }

    public func callCount(for method: String) -> Int {
        state.withLock { s in
            if method.contains(":") {
                return s.scopedMethods.filter { $0 == method }.count
            }
            return s.methods.filter { $0 == method }.count
        }
    }

    public func lastPayloadString(for method: String, key: String) -> String? {
        state.withLock { $0.lastPayloads[method]?[key] as? String }
    }

    public func lastPayloadBool(for method: String, key: String) -> Bool? {
        state.withLock { $0.lastPayloads[method]?[key] as? Bool }
    }

    public func waitForMethods(_ expected: Set<String>, timeout: TimeInterval) async -> Set<String> {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            let current = Set(state.withLock { $0.methods })
            if expected.isSubset(of: current) { return current }
            try? await Task.sleep(for: .milliseconds(25))
        }
        return Set(state.withLock { $0.methods })
    }

    public func pushEvent(_ object: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
        pushText(data)
    }

    public func pushText(_ payload: Data) {
        let frame = Self.encodeFrame(opcode: 0x1, payload: payload)
        for conn in connections.withLock({ $0 }) {
            conn.send(content: frame, completion: .idempotent)
        }
    }

    public func pushBinary(_ payload: Data) {
        let frame = Self.encodeFrame(opcode: 0x2, payload: payload)
        for conn in connections.withLock({ $0 }) {
            conn.send(content: frame, completion: .idempotent)
        }
    }

    public func stop() {
        listener.cancel()
        let active = connections.withLock { list -> [NWConnection] in
            let copy = list
            list.removeAll()
            return copy
        }
        for conn in active {
            conn.cancel()
        }
    }

    // MARK: - PTY & Blocking Wait Helpers

    public static func encodePTYFrame(kind: UInt8, streamId: String, payload: Data) -> Data {
        let idBytes = Data(streamId.utf8)
        let len = UInt16(idBytes.count)
        var out = Data(capacity: 3 + idBytes.count + payload.count)
        out.append(kind)
        out.append(UInt8((len >> 8) & 0xFF))
        out.append(UInt8(len & 0xFF))
        out.append(idBytes)
        out.append(payload)
        return out
    }

    public static func decodePTYFrame(_ frame: Data) -> (kind: UInt8, streamId: String, payload: Data)? {
        guard frame.count >= 4 else { return nil }
        let kind = frame[frame.startIndex]
        let hi = UInt16(frame[frame.startIndex + 1])
        let lo = UInt16(frame[frame.startIndex + 2])
        let streamLen = Int((hi << 8) | lo)
        guard frame.count >= 3 + streamLen else { return nil }
        let idStart = frame.startIndex + 3
        let idEnd = idStart + streamLen
        guard let streamId = String(data: frame[idStart..<idEnd], encoding: .utf8) else { return nil }
        return (kind, streamId, Data(frame[idEnd..<frame.endIndex]))
    }

    public static func waitUntil(
        timeout: TimeInterval,
        pollInterval: TimeInterval = 0.03,
        predicate: () -> Bool
    ) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if predicate() { return true }
            Thread.sleep(forTimeInterval: pollInterval)
        }
        return predicate()
    }

    // MARK: - HTTP & RFC 6455 Framing

    private func handleHTTPOrUpgrade(connection: NWConnection, expectedToken: String) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16384) { [weak self] data, _, _, _ in
            guard let self else { return }
            let request = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            let authorized = request.localizedCaseInsensitiveContains("authorization: bearer \(expectedToken)")

            let requestLine = request.components(separatedBy: "\r\n").first ?? ""
            let queryTokenPresent = requestLine.lowercased().contains("token=")
                || requestLine.lowercased().contains("auth=")

            if authorized && !queryTokenPresent && requestLine.contains("GET /v1/screen/ws"),
                let key = Self.headerValue(named: "sec-websocket-key", in: request)
            {
                let accept = Self.webSocketAccept(for: key)
                let upgrade =
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
                connection.send(content: Data(upgrade.utf8), completion: .idempotent)
                let wrapped = Connection(connection)
                self.onScreenConnect?(requestLine, wrapped)
                self.readWebSocketLoop(connection: connection, buffer: Data(), isScreenSocket: true)
                return
            }

            if authorized && request.contains("GET /v1/ws"),
                let key = Self.headerValue(named: "sec-websocket-key", in: request)
            {
                let accept = Self.webSocketAccept(for: key)
                let upgrade =
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
                var packet = Data(upgrade.utf8)
                if !self.initialSnapshotJSON.isEmpty {
                    packet.append(Self.encodeFrame(opcode: 0x1, payload: Data(self.initialSnapshotJSON.utf8)))
                }
                connection.send(content: packet, completion: .idempotent)
                self.readWebSocketLoop(connection: connection, buffer: Data(), isScreenSocket: false)
                return
            }

            let response: String
            if authorized && request.contains("GET /v1/health") {
                response =
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(self.healthBody.utf8.count)\r\nConnection: close\r\n\r\n\(self.healthBody)"
            } else {
                let body = #"{"ok":false,"error":"unauthorized"}"#
                response =
                    "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
            }
            connection.send(content: Data(response.utf8), completion: .contentProcessed { _ in
                connection.cancel()
            })
        }
    }

    private func readWebSocketLoop(connection: NWConnection, buffer: Data, isScreenSocket: Bool) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            guard let self, let data, !data.isEmpty, error == nil else { return }
            var next = buffer
            next.append(data)

            while let (opcode, payload, consumed) = Self.parseClientFrame(from: next) {
                next.removeFirst(consumed)
                switch opcode {
                case 0x1:
                    if isScreenSocket {
                        self.onScreenMessage?(payload, Connection(connection))
                    } else {
                        self.handleTextFrame(payload, on: connection)
                    }
                case 0x2:
                    self.onBinaryFrame?(payload, Connection(connection))
                case 0x9:
                    connection.send(content: Self.encodeFrame(opcode: 0xA, payload: payload), completion: .idempotent)
                case 0x8:
                    connection.cancel()
                    return
                default:
                    break
                }
            }

            if !isComplete {
                self.readWebSocketLoop(connection: connection, buffer: next, isScreenSocket: isScreenSocket)
            }
        }
    }

    private func handleTextFrame(_ payload: Data, on connection: NWConnection) {
        guard let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any],
            (obj["type"] as? String) == "req",
            let id = obj["id"] as? String,
            let body = obj["payload"] as? [String: Any],
            let method = body["method"] as? String
        else { return }

        let scope = (obj["scope"] as? String) ?? ""
        let scopedKey = "\(scope):\(method)"
        let request = RPCRequest(id: id, scope: scope, method: method, payload: body)
        let (registeredHandler, rpcErr, delay) = state.withLock {
            s -> ((@Sendable ([String: Any]) -> Data)?, (code: String, message: String)?, TimeInterval) in
            s.methods.append(method)
            s.scopedMethods.append(scopedKey)
            s.lastPayloads[method] = request.payload
            s.lastPayloads[scopedKey] = request.payload
            let handler = s.handlers[scopedKey] ?? s.handlers[method]
            let err = s.errors[scopedKey] ?? s.errors[method]
            let delay = s.delays[scopedKey] ?? s.delays[method] ?? 0
            return (handler, err, delay)
        }

        let response: RPCResponse
        if let rpcErr {
            response = .error(code: rpcErr.code, message: rpcErr.message)
        } else if let registeredHandler {
            response = .data(registeredHandler(request.payload))
        } else if let custom = onRequest?(request, Connection(connection)) {
            response = custom
        } else {
            response = .null
        }

        guard let envelope = Self.encodeResponseEnvelope(id: id, response: response) else { return }
        let frame = Self.encodeFrame(opcode: 0x1, payload: envelope)
        if delay > 0 {
            queue.asyncAfter(deadline: .now() + delay) {
                connection.send(content: frame, completion: .idempotent)
            }
        } else {
            connection.send(content: frame, completion: .idempotent)
        }
    }

    private static func encodeResponseEnvelope(id: String, response: RPCResponse) -> Data? {
        let escapedId = id
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
        switch response {
        case .handled:
            return nil
        case .null:
            return Data("{\"type\":\"res\",\"id\":\"\(escapedId)\",\"ok\":true,\"data\":null}".utf8)
        case .data(let rawJSON):
            var buf = Data("{\"type\":\"res\",\"id\":\"\(escapedId)\",\"ok\":true,\"data\":".utf8)
            buf.append(rawJSON)
            buf.append(Data("}".utf8))
            return buf
        case .json(let value):
            return try? JSONSerialization.data(withJSONObject: ["type": "res", "id": id, "ok": true, "data": value])
        case .error(let code, let message):
            return try? JSONSerialization.data(
                withJSONObject: [
                    "type": "res",
                    "id": id,
                    "ok": false,
                    "error": ["code": code, "message": message],
                ]
            )
        }
    }

    private static func headerValue(named name: String, in request: String) -> String? {
        let needle = name.lowercased() + ":"
        for line in request.components(separatedBy: "\r\n") where line.lowercased().hasPrefix(needle) {
            return line.dropFirst(needle.count).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return nil
    }

    private static func webSocketAccept(for key: String) -> String {
        let digest = Insecure.SHA1.hash(data: Data((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))
        return Data(digest).base64EncodedString()
    }

    private static func parseClientFrame(from data: Data) -> (opcode: UInt8, payload: Data, consumed: Int)? {
        let bytes = [UInt8](data)
        guard bytes.count >= 2 else { return nil }
        let opcode = bytes[0] & 0x0F
        let masked = (bytes[1] & 0x80) != 0
        var length = Int(bytes[1] & 0x7F)
        var offset = 2
        if length == 126 {
            guard bytes.count >= 4 else { return nil }
            length = Int((UInt16(bytes[2]) << 8) | UInt16(bytes[3]))
            offset = 4
        } else if length == 127 {
            guard bytes.count >= 10 else { return nil }
            var full: UInt64 = 0
            for idx in 2..<10 { full = (full << 8) | UInt64(bytes[idx]) }
            length = Int(full)
            offset = 10
        }
        let maskLen = masked ? 4 : 0
        guard bytes.count >= offset + maskLen + length else { return nil }
        var payload = Array(bytes[(offset + maskLen)..<(offset + maskLen + length)])
        if masked {
            let mask = [bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]]
            for idx in 0..<payload.count { payload[idx] ^= mask[idx % 4] }
        }
        return (opcode, Data(payload), offset + maskLen + length)
    }

    private static func encodeFrame(opcode: UInt8, payload: Data) -> Data {
        var frame = Data([0x80 | (opcode & 0x0F)])
        if payload.count < 126 {
            frame.append(UInt8(payload.count))
        } else if payload.count <= Int(UInt16.max) {
            let count = UInt16(payload.count)
            frame.append(126)
            frame.append(UInt8((count >> 8) & 0xFF))
            frame.append(UInt8(count & 0xFF))
        } else {
            let count = UInt64(payload.count)
            frame.append(127)
            for shift in stride(from: 56, through: 0, by: -8) {
                frame.append(UInt8((count >> shift) & 0xFF))
            }
        }
        frame.append(payload)
        return frame
    }
}
