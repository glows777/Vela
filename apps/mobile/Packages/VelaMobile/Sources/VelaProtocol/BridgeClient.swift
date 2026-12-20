import Foundation

public enum BridgeConnectionStatus: Sendable, Equatable {
    case disconnected
    case connecting
    case connected
    case reconnecting(attempt: Int, delaySeconds: Double, lastError: String?)
    case failed(String)

    public var isConnected: Bool {
        if case .connected = self { return true }
        return false
    }
}

public enum BridgePushEvent: Sendable, Equatable {
    case connectionChanged(BridgeConnectionStatus)
    case snapshot(HerdrSnapshot)
    case transcript(HerdrTranscriptState<ChatMessage>)
    case livePreview(HerdrLivePreview)
    case attachEvent(streamId: String, event: HerdrAttachEvent)
    case ptyFrame(PTYFrame)
}

public enum BridgeClientError: Error, LocalizedError, Sendable, Equatable {
    case notConnected
    case disconnected(String)
    case invalidHealthStatus(statusCode: Int, message: String)
    case unhealthyBridge(String)
    case rpcError(code: String, message: String)
    case rpcTimeout(requestId: String)
    case invalidEnvelope(String)

    public var errorDescription: String? {
        switch self {
        case .notConnected:
            return "Host Bridge is not connected."
        case .disconnected(let reason):
            return "Host Bridge disconnected: \(reason)"
        case .invalidHealthStatus(let statusCode, let message):
            if statusCode == 401 || statusCode == 403 {
                return "Authentication rejected (HTTP \(statusCode)). Check your Bridge bearer token."
            }
            return "Host Bridge health check failed (HTTP \(statusCode)): \(message)"
        case .unhealthyBridge(let reason):
            return "Host Bridge reported unhealthy status: \(reason)"
        case .rpcError(let code, let message):
            return "Bridge RPC error [\(code)]: \(message)"
        case .rpcTimeout(let requestId):
            return "Bridge RPC request '\(requestId)' timed out."
        case .invalidEnvelope(let detail):
            return "Malformed Bridge wire message: \(detail)"
        }
    }
}

/// Parsed inbound text frame from the Host Bridge `/v1/ws` stream.
public enum BridgeInboundMessage: Sendable {
    case responseOK(id: String, data: Data)
    case responseError(id: String, error: BridgeErrorPayload)
    case event(BridgePushEvent)
    case ping
    case pong
}

/// Pure parser for Host Bridge JSON text envelopes (isolated for direct unit testing).
public enum BridgeWireParser {
    private struct TypeProbe: Decodable {
        let type: String
    }

    private struct ResponseProbe: Decodable {
        let id: String
        let ok: Bool
        let error: BridgeErrorPayload?
    }

    private struct EventProbe: Decodable {
        let event: String
        let streamId: String?
    }

    private struct SnapshotEnvelope: Decodable {
        let data: HerdrSnapshot
    }

    private struct TranscriptEnvelope: Decodable {
        let data: HerdrTranscriptState<ChatMessage>
    }

    private struct LivePreviewEnvelope: Decodable {
        let data: HerdrLivePreview
    }

    private struct AttachEnvelope: Decodable {
        let data: HerdrAttachEvent
    }

    public static func parseServerText(_ text: String) throws -> BridgeInboundMessage {
        guard let rawData = text.data(using: .utf8) else {
            throw BridgeClientError.invalidEnvelope("Server text frame is not valid UTF-8.")
        }
        return try parseServerData(rawData)
    }

    public static func parseServerData(_ rawData: Data) throws -> BridgeInboundMessage {
        let decoder = JSONDecoder()
        let probe: TypeProbe
        do {
            probe = try decoder.decode(TypeProbe.self, from: rawData)
        } catch {
            throw BridgeClientError.invalidEnvelope("Missing or invalid 'type' field: \(error.localizedDescription)")
        }

        switch probe.type {
        case "ping":
            return .ping
        case "pong":
            return .pong
        case "res":
            let res = try decoder.decode(ResponseProbe.self, from: rawData)
            if res.ok {
                let dataBytes = try extractResponseDataField(from: rawData)
                return .responseOK(id: res.id, data: dataBytes)
            } else {
                let errorPayload = res.error ?? BridgeErrorPayload(code: "unknown", message: "Request failed.")
                return .responseError(id: res.id, error: errorPayload)
            }
        case "event":
            let eventProbe = try decoder.decode(EventProbe.self, from: rawData)
            switch eventProbe.event {
            case "snapshot":
                let env = try decoder.decode(SnapshotEnvelope.self, from: rawData)
                return .event(.snapshot(env.data))
            case "transcript":
                let env = try decoder.decode(TranscriptEnvelope.self, from: rawData)
                return .event(.transcript(env.data))
            case "livePreview":
                let env = try decoder.decode(LivePreviewEnvelope.self, from: rawData)
                return .event(.livePreview(env.data))
            case "attach":
                guard let streamId = eventProbe.streamId, !streamId.isEmpty else {
                    throw BridgeClientError.invalidEnvelope("Attach event is missing streamId.")
                }
                let env = try decoder.decode(AttachEnvelope.self, from: rawData)
                return .event(.attachEvent(streamId: streamId, event: env.data))
            default:
                throw BridgeClientError.invalidEnvelope("Unknown server push event '\(eventProbe.event)'.")
            }
        default:
            throw BridgeClientError.invalidEnvelope("Unknown server frame type '\(probe.type)'.")
        }
    }

    private static func extractResponseDataField(from rawData: Data) throws -> Data {
        let object = try JSONSerialization.jsonObject(with: rawData, options: [.fragmentsAllowed])
        guard let dict = object as? [String: Any] else {
            throw BridgeClientError.invalidEnvelope("Response envelope must be a JSON object.")
        }
        guard let value = dict["data"], !(value is NSNull) else {
            return Data("null".utf8)
        }
        return try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed])
    }

    private struct RequestEnvelope<P: Encodable>: Encodable {
        let type = "req"
        let id: String
        let scope: BridgeRequestScope
        let payload: P
    }

    private struct AttachControlEnvelope: Encodable {
        let type = "attachControl"
        let payload: HerdrAttachControl
    }

    public static func encodeRequest<Payload: Encodable>(
        id: String,
        scope: BridgeRequestScope,
        payload: Payload
    ) throws -> String {
        let encoded = try JSONEncoder().encode(RequestEnvelope(id: id, scope: scope, payload: payload))
        guard let text = String(data: encoded, encoding: .utf8) else {
            throw BridgeClientError.invalidEnvelope("Failed to encode request as UTF-8.")
        }
        return text
    }

    public static func encodeAttachControl(_ control: HerdrAttachControl) throws -> String {
        let encoded = try JSONEncoder().encode(AttachControlEnvelope(payload: control))
        guard let text = String(data: encoded, encoding: .utf8) else {
            throw BridgeClientError.invalidEnvelope("Failed to encode attachControl as UTF-8.")
        }
        return text
    }

    /// Computes exponential backoff delay (1s, 2s, 4s, 8s, 15s, 30s max).
    public static func reconnectDelay(attempt: Int) -> Double {
        let schedule: [Double] = [1, 2, 4, 8, 15, 30]
        let clampedIndex = max(0, min(attempt - 1, schedule.count - 1))
        return schedule[clampedIndex]
    }
}

/// WebSocket + HTTP client actor for the Vela Host Bridge over Tailscale.
public actor BridgeClient {
    private let session: URLSession
    private let pingIntervalSeconds: Double
    private let rpcTimeoutSeconds: Double

    private var credentials: BridgeCredentials?
    private var shouldReconnect = false
    private var reconnectAttempt = 0
    private var status: BridgeConnectionStatus = .disconnected

    private var webSocketTask: URLSessionWebSocketTask?
    private var receiveLoopTask: Task<Void, Never>?
    private var pingLoopTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?

    private var nextRequestSequence: UInt64 = 0
    private var pendingRPCs: [String: CheckedContinuation<Data, Error>] = [:]
    private var subscribers: [UUID: AsyncStream<BridgePushEvent>.Continuation] = [:]

    public init(
        session: URLSession = .shared,
        pingIntervalSeconds: Double = 20,
        rpcTimeoutSeconds: Double = 20
    ) {
        self.session = session
        self.pingIntervalSeconds = pingIntervalSeconds
        self.rpcTimeoutSeconds = rpcTimeoutSeconds
    }

    /// Verifies connectivity and bearer token authentication against `GET /v1/health`.
    public static func verifyHealth(
        endpoint: BridgeEndpoint,
        token: String,
        session: URLSession = .shared
    ) async throws -> BridgeHealthResponse {
        let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedToken.isEmpty else {
            throw VelaDeepLinkError.emptyToken
        }

        var request = URLRequest(url: endpoint.healthURL)
        request.httpMethod = "GET"
        request.timeoutInterval = 10
        request.setValue("Bearer \(trimmedToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw BridgeClientError.invalidHealthStatus(statusCode: 0, message: "Non-HTTP response received.")
        }
        guard (200...299).contains(http.statusCode) else {
            let body = String(data: data, encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let summary = body.isEmpty ? HTTPURLResponse.localizedString(forStatusCode: http.statusCode) : body
            throw BridgeClientError.invalidHealthStatus(statusCode: http.statusCode, message: summary)
        }

        let health = try JSONDecoder().decode(BridgeHealthResponse.self, from: data)
        guard health.ok else {
            throw BridgeClientError.unhealthyBridge("Bridge returned ok=false.")
        }
        return health
    }

    public func currentStatus() -> BridgeConnectionStatus {
        status
    }

    /// Returns a live stream of connection changes, snapshots, transcripts, previews, and PTY frames.
    public func events() -> AsyncStream<BridgePushEvent> {
        let subscriberId = UUID()
        return AsyncStream { continuation in
            subscribers[subscriberId] = continuation
            continuation.yield(.connectionChanged(status))
            continuation.onTermination = { [weak self] _ in
                Task { await self?.removeSubscriber(id: subscriberId) }
            }
        }
    }

    public func connect(credentials: BridgeCredentials) {
        self.credentials = credentials
        self.shouldReconnect = true
        self.reconnectAttempt = 0
        reconnectTask?.cancel()
        reconnectTask = nil
        openSocket()
    }

    public func disconnect() {
        shouldReconnect = false
        reconnectAttempt = 0
        reconnectTask?.cancel()
        reconnectTask = nil
        teardownSocket(reason: "Disconnected by client.")
        updateStatus(.disconnected)
    }

    /// Resets reconnect backoff and immediately resumes the WebSocket when returning to foreground.
    public func handleForegroundResume() {
        guard shouldReconnect, credentials != nil else { return }
        switch status {
        case .connected, .connecting:
            return
        case .disconnected, .reconnecting, .failed:
            reconnectAttempt = 0
            reconnectTask?.cancel()
            reconnectTask = nil
            openSocket()
        }
    }

    /// Sends a correlated JSON RPC request and decodes the response `data` field.
    public func sendRequest<Payload: Encodable & Sendable, Response: Decodable & Sendable>(
        scope: BridgeRequestScope,
        payload: Payload,
        as responseType: Response.Type = Response.self
    ) async throws -> Response {
        guard let socket = webSocketTask, status.isConnected else {
            throw BridgeClientError.notConnected
        }

        nextRequestSequence &+= 1
        let requestId = "r\(nextRequestSequence)"
        let wireText = try BridgeWireParser.encodeRequest(id: requestId, scope: scope, payload: payload)

        let rawResponseData: Data = try await withCheckedThrowingContinuation { continuation in
            pendingRPCs[requestId] = continuation

            let timeoutSeconds = self.rpcTimeoutSeconds
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(timeoutSeconds))
                await self?.expirePendingRPC(id: requestId)
            }

            Task { [weak self] in
                do {
                    try await socket.send(.string(wireText))
                } catch {
                    await self?.failPendingRPC(id: requestId, error: error)
                }
            }
        }

        return try JSONDecoder().decode(responseType, from: rawResponseData)
    }

    public func sendAttachControl(_ control: HerdrAttachControl) async throws {
        guard let socket = webSocketTask, status.isConnected else {
            throw BridgeClientError.notConnected
        }
        let wireText = try BridgeWireParser.encodeAttachControl(control)
        try await socket.send(.string(wireText))
    }

    public func sendPTYFrame(_ frame: PTYFrame) async throws {
        guard let socket = webSocketTask, status.isConnected else {
            throw BridgeClientError.notConnected
        }
        let wireBytes = try PTYFrameCodec.encode(frame)
        try await socket.send(.data(wireBytes))
    }

    // MARK: - Internal Socket Lifecycle

    private func openSocket() {
        teardownSocket(reason: "Opening new connection.")
        guard let credentials else {
            updateStatus(.disconnected)
            return
        }

        let endpoint: BridgeEndpoint
        do {
            endpoint = try credentials.normalizedEndpoint()
        } catch {
            shouldReconnect = false
            updateStatus(.failed(error.localizedDescription))
            return
        }

        updateStatus(.connecting)

        var request = URLRequest(url: endpoint.webSocketURL)
        request.setValue("Bearer \(credentials.token)", forHTTPHeaderField: "Authorization")

        let task = session.webSocketTask(with: request)
        self.webSocketTask = task
        task.resume()

        receiveLoopTask = Task { [weak self] in
            await self?.runReceiveLoop(for: task)
        }
        pingLoopTask = Task { [weak self] in
            await self?.runPingLoop(for: task)
        }
    }

    private func runReceiveLoop(for task: URLSessionWebSocketTask) async {
        var markedConnected = false
        while !Task.isCancelled {
            do {
                let message = try await task.receive()
                if !markedConnected {
                    markedConnected = true
                    reconnectAttempt = 0
                    updateStatus(.connected)
                }
                await handleWebSocketMessage(message, on: task)
            } catch {
                guard webSocketTask === task else { return }
                handleSocketFailure(error)
                return
            }
        }
    }

    private func runPingLoop(for task: URLSessionWebSocketTask) async {
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(pingIntervalSeconds))
            guard !Task.isCancelled, webSocketTask === task else { return }
            do {
                try await task.send(.string(#"{"type":"ping"}"#))
            } catch {
                guard webSocketTask === task else { return }
                handleSocketFailure(error)
                return
            }
        }
    }

    private func handleWebSocketMessage(
        _ message: URLSessionWebSocketTask.Message,
        on task: URLSessionWebSocketTask
    ) async {
        switch message {
        case .string(let text):
            do {
                let parsed = try BridgeWireParser.parseServerText(text)
                await dispatchInbound(parsed, on: task)
            } catch {
                // Keep socket alive on unrecognized future events while failing RPCs loudly if needed.
                return
            }
        case .data(let bytes):
            if let frame = try? PTYFrameCodec.decode(bytes) {
                broadcast(.ptyFrame(frame))
            }
        @unknown default:
            return
        }
    }

    private func dispatchInbound(_ message: BridgeInboundMessage, on task: URLSessionWebSocketTask) async {
        switch message {
        case .ping:
            try? await task.send(.string(#"{"type":"pong"}"#))
        case .pong:
            return
        case .responseOK(let id, let data):
            if let continuation = pendingRPCs.removeValue(forKey: id) {
                continuation.resume(returning: data)
            }
        case .responseError(let id, let error):
            if let continuation = pendingRPCs.removeValue(forKey: id) {
                continuation.resume(throwing: BridgeClientError.rpcError(code: error.code, message: error.message))
            }
        case .event(let pushEvent):
            broadcast(pushEvent)
        }
    }

    private func handleSocketFailure(_ error: Error) {
        let message = error.localizedDescription
        teardownSocket(reason: message)
        guard shouldReconnect else {
            updateStatus(.disconnected)
            return
        }

        reconnectAttempt += 1
        let delay = BridgeWireParser.reconnectDelay(attempt: reconnectAttempt)
        updateStatus(.reconnecting(attempt: reconnectAttempt, delaySeconds: delay, lastError: message))

        reconnectTask?.cancel()
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled else { return }
            await self?.attemptScheduledReconnect()
        }
    }

    private func attemptScheduledReconnect() {
        guard shouldReconnect, credentials != nil else { return }
        openSocket()
    }

    private func teardownSocket(reason: String) {
        receiveLoopTask?.cancel()
        receiveLoopTask = nil
        pingLoopTask?.cancel()
        pingLoopTask = nil

        if let task = webSocketTask {
            webSocketTask = nil
            task.cancel(with: .normalClosure, reason: nil)
        }

        let inFlight = pendingRPCs
        pendingRPCs.removeAll()
        for (_, continuation) in inFlight {
            continuation.resume(throwing: BridgeClientError.disconnected(reason))
        }
    }

    private func expirePendingRPC(id: String) {
        if let continuation = pendingRPCs.removeValue(forKey: id) {
            continuation.resume(throwing: BridgeClientError.rpcTimeout(requestId: id))
        }
    }

    private func failPendingRPC(id: String, error: Error) {
        if let continuation = pendingRPCs.removeValue(forKey: id) {
            continuation.resume(throwing: error)
        }
    }

    private func updateStatus(_ newStatus: BridgeConnectionStatus) {
        guard status != newStatus else { return }
        status = newStatus
        broadcast(.connectionChanged(newStatus))
    }

    private func broadcast(_ event: BridgePushEvent) {
        for continuation in subscribers.values {
            continuation.yield(event)
        }
    }

    private func removeSubscriber(id: UUID) {
        subscribers.removeValue(forKey: id)
    }
}
