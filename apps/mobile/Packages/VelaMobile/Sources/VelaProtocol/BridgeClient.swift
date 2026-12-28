import Foundation
import os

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
    case replySuggestions(HerdrReplySuggestionsState)
    case stepSummary(HerdrStepSummaryUpdate)
    case attachEvent(streamId: String, event: HerdrAttachEvent)
    case project(ProjectBridgeEvent)
    case ptyFrame(PTYFrame)
    case wireError(String)
}

public enum BridgeClientError: Error, LocalizedError, Sendable, Equatable {
    case notConnected
    case disconnected(String)
    case invalidHealthStatus(statusCode: Int, message: String)
    case unhealthyBridge(String)
    case rpcError(code: String, message: String, detail: BridgeErrorPayload? = nil)
    case rpcTimeout(requestId: String)
    case invalidEnvelope(String)

    public var isApprovalConflict: Bool {
        if case .rpcError(_, _, let detail) = self {
            return detail?.isConflict == true
        }
        return false
    }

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
        case .rpcError(let code, let message, _):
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

    private struct ReplySuggestionsEnvelope: Decodable {
        let data: HerdrReplySuggestionsState
    }

    private struct StepSummaryEnvelope: Decodable {
        let data: HerdrStepSummaryUpdate
    }

    private struct AttachEnvelope: Decodable {
        let data: HerdrAttachEvent
    }

    private struct ProjectEventEnvelope: Decodable {
        let data: ProjectBridgeEvent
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
            case "replySuggestions":
                let env = try decoder.decode(ReplySuggestionsEnvelope.self, from: rawData)
                return .event(.replySuggestions(env.data))
            case "stepSummary":
                let env = try decoder.decode(StepSummaryEnvelope.self, from: rawData)
                return .event(.stepSummary(env.data))
            case "attach":
                guard let streamId = eventProbe.streamId, !streamId.isEmpty else {
                    throw BridgeClientError.invalidEnvelope("Attach event is missing streamId.")
                }
                let env = try decoder.decode(AttachEnvelope.self, from: rawData)
                return .event(.attachEvent(streamId: streamId, event: env.data))
            case "project":
                let env = try decoder.decode(ProjectEventEnvelope.self, from: rawData)
                return .event(.project(env.data))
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

    /// Best-effort extraction of `"id"` from a malformed `"res"` frame so pending RPCs fail immediately.
    public static func extractResponseID(from rawData: Data) -> String? {
        guard let object = try? JSONSerialization.jsonObject(with: rawData, options: [.fragmentsAllowed]),
            let dict = object as? [String: Any],
            (dict["type"] as? String) == "res",
            let id = dict["id"] as? String,
            !id.isEmpty
        else {
            return nil
        }
        return id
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
    private static let logger = Logger(subsystem: "si.velab.Vela", category: "BridgeClient")

    /// Matches Host Bridge `BRIDGE_MAX_JSON_BYTES` (16 MiB) so large transcripts never trip
    /// `URLSessionWebSocketTask`'s default 1 MiB `EMSGSIZE` cap.
    public static let maxMessageBytes = 16 * 1024 * 1024

    private let session: URLSession
    private let pingIntervalSeconds: Double
    private let pongTimeoutSeconds: Double
    private let rpcTimeoutSeconds: Double

    private var credentials: BridgeCredentials?
    private var shouldReconnect = false
    private var reconnectAttempt = 0
    private var status: BridgeConnectionStatus = .disconnected

    private var webSocketTask: URLSessionWebSocketTask?
    private var receiveLoopTask: Task<Void, Never>?
    private var pingLoopTask: Task<Void, Never>?
    private var pendingPongTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?

    private var nextRequestSequence: UInt64 = 0
    private var activeRequestIDs: Set<String> = []
    private var pendingRPCs: [String: CheckedContinuation<Data, Error>] = [:]
    private var pendingRPCTimeoutTasks: [String: Task<Void, Never>] = [:]
    private var pendingRPCSendTasks: [String: Task<Void, Never>] = [:]
    private var cancelledRPCIDs: Set<String> = []
    private var subscribers: [UUID: AsyncStream<BridgePushEvent>.Continuation] = [:]

    public init(
        session: URLSession = .shared,
        pingIntervalSeconds: Double = 20,
        pongTimeoutSeconds: Double = 8,
        rpcTimeoutSeconds: Double = 20
    ) {
        self.session = session
        self.pingIntervalSeconds = pingIntervalSeconds
        self.pongTimeoutSeconds = pongTimeoutSeconds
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

    /// Probes an apparently connected socket (to catch half-open TCP after iOS suspension)
    /// or resets backoff and immediately reconnects when returning to the foreground.
    public func handleForegroundResume() {
        guard shouldReconnect, credentials != nil else { return }
        switch status {
        case .connected:
            guard let task = webSocketTask else {
                openSocket()
                return
            }
            pendingPongTask?.cancel()
            pendingPongTask = nil
            Task { [weak self] in
                await self?.sendPingProbe(for: task)
            }
        case .connecting:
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
        as responseType: Response.Type = Response.self,
        timeoutSeconds: Double? = nil
    ) async throws -> Response {
        let rawResponseData = try await sendRawRequest(
            scope: scope,
            payload: payload,
            timeoutSeconds: timeoutSeconds
        )
        return try JSONDecoder().decode(responseType, from: rawResponseData)
    }

    /// Sends a correlated JSON RPC request whose successful response carries `data: null`.
    public func sendVoidRequest<Payload: Encodable & Sendable>(
        scope: BridgeRequestScope,
        payload: Payload,
        timeoutSeconds: Double? = nil
    ) async throws {
        _ = try await sendRawRequest(
            scope: scope,
            payload: payload,
            timeoutSeconds: timeoutSeconds
        )
    }

    /// Compiles a `vela-ui` JSX/TS source block (or full-message MDX when `mode == .mdx`)
    /// on the Host Bridge (`scope: "ui"`, `method: "compile"`).
    public func compileIntelligentUi(
        source: String,
        streaming: Bool = false,
        includeRuntime: Bool = false,
        mode: VelaUiCompileMode = .fenced,
        ptySoftWrap: Bool = false,
        timeoutSeconds: Double? = nil
    ) async throws -> VelaUiCompileResult {
        try await sendRequest(
            scope: .ui,
            payload: UIScopeRequest.compile(
                source: source,
                streaming: streaming,
                includeRuntime: includeRuntime,
                mode: mode,
                ptySoftWrap: ptySoftWrap
            ),
            as: VelaUiCompileResult.self,
            timeoutSeconds: timeoutSeconds
        )
    }

    private func sendRawRequest<Payload: Encodable & Sendable>(
        scope: BridgeRequestScope,
        payload: Payload,
        timeoutSeconds: Double? = nil
    ) async throws -> Data {
        try Task.checkCancellation()
        guard let socket = webSocketTask, status.isConnected else {
            throw BridgeClientError.notConnected
        }

        nextRequestSequence &+= 1
        let requestId = "r\(nextRequestSequence)"
        let wireText = try BridgeWireParser.encodeRequest(id: requestId, scope: scope, payload: payload)
        activeRequestIDs.insert(requestId)

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                registerPendingRPC(
                    id: requestId,
                    wireText: wireText,
                    on: socket,
                    timeoutSeconds: timeoutSeconds,
                    continuation: continuation
                )
            }
        } onCancel: {
            Task { [weak self] in
                await self?.cancelPendingRPC(id: requestId)
            }
        }
    }

    private func registerPendingRPC(
        id requestId: String,
        wireText: String,
        on socket: URLSessionWebSocketTask,
        timeoutSeconds: Double?,
        continuation: CheckedContinuation<Data, Error>
    ) {
        if cancelledRPCIDs.remove(requestId) != nil || Task.isCancelled {
            activeRequestIDs.remove(requestId)
            continuation.resume(throwing: CancellationError())
            return
        }
        guard webSocketTask === socket, status.isConnected else {
            activeRequestIDs.remove(requestId)
            continuation.resume(throwing: BridgeClientError.notConnected)
            return
        }

        pendingRPCs[requestId] = continuation

        let effectiveTimeout = timeoutSeconds ?? self.rpcTimeoutSeconds
        pendingRPCTimeoutTasks[requestId] = Task { [weak self] in
            do {
                try await Task.sleep(for: .seconds(effectiveTimeout))
            } catch {
                return
            }
            await self?.expirePendingRPC(id: requestId)
        }

        pendingRPCSendTasks[requestId] = Task { [weak self] in
            do {
                try await socket.send(.string(wireText))
            } catch {
                await self?.failPendingRPC(id: requestId, error: error)
            }
        }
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
        task.maximumMessageSize = Self.maxMessageBytes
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
                guard !Task.isCancelled, webSocketTask === task else { return }
                pendingPongTask?.cancel()
                pendingPongTask = nil
                if !markedConnected {
                    markedConnected = true
                    reconnectAttempt = 0
                    updateStatus(.connected)
                }
                await handleWebSocketMessage(message, on: task)
            } catch {
                guard !Task.isCancelled, webSocketTask === task else { return }
                handleSocketFailure(error)
                return
            }
        }
    }

    private func runPingLoop(for task: URLSessionWebSocketTask) async {
        while !Task.isCancelled {
            do {
                try await Task.sleep(for: .seconds(pingIntervalSeconds))
            } catch {
                return
            }
            guard !Task.isCancelled, webSocketTask === task else { return }
            await sendPingProbe(for: task)
        }
    }

    private func sendPingProbe(for task: URLSessionWebSocketTask) async {
        guard !Task.isCancelled, webSocketTask === task else { return }
        if pendingPongTask == nil {
            let timeoutSeconds = self.pongTimeoutSeconds
            pendingPongTask = Task { [weak self] in
                do {
                    try await Task.sleep(for: .seconds(timeoutSeconds))
                } catch {
                    return
                }
                await self?.handlePongTimeout(for: task)
            }
        }
        do {
            try await task.send(.string(#"{"type":"ping"}"#))
        } catch {
            guard !Task.isCancelled, webSocketTask === task else { return }
            handleSocketFailure(error)
        }
    }

    private func handlePongTimeout(for task: URLSessionWebSocketTask) {
        guard webSocketTask === task else { return }
        pendingPongTask = nil
        Self.logger.warning("Host Bridge ping timed out waiting for pong; reconnecting.")
        handleSocketFailure(BridgeClientError.disconnected("Bridge ping timed out waiting for pong."))
    }

    private func handleWebSocketMessage(
        _ message: URLSessionWebSocketTask.Message,
        on task: URLSessionWebSocketTask
    ) async {
        guard webSocketTask === task else { return }
        switch message {
        case .string(let text):
            do {
                let parsed = try BridgeWireParser.parseServerText(text)
                guard webSocketTask === task else { return }
                await dispatchInbound(parsed, on: task)
            } catch {
                let detail = error.localizedDescription
                Self.logger.error("Bridge text frame parse failure: \(detail, privacy: .public)")
                if let rawData = text.data(using: .utf8),
                    let failedId = BridgeWireParser.extractResponseID(from: rawData)
                {
                    failPendingRPC(id: failedId, error: BridgeClientError.invalidEnvelope(detail))
                }
                broadcast(.wireError(detail))
            }
        case .data(let bytes):
            do {
                let frame = try PTYFrameCodec.decode(bytes)
                broadcast(.ptyFrame(frame))
            } catch {
                let detail = error.localizedDescription
                Self.logger.error("Bridge binary PTY frame decode failure: \(detail, privacy: .public)")
                broadcast(.wireError(detail))
            }
        @unknown default:
            return
        }
    }

    private func dispatchInbound(_ message: BridgeInboundMessage, on task: URLSessionWebSocketTask) async {
        guard webSocketTask === task else { return }
        switch message {
        case .ping:
            try? await task.send(.string(#"{"type":"pong"}"#))
        case .pong:
            pendingPongTask?.cancel()
            pendingPongTask = nil
        case .responseOK(let id, let data):
            resolvePendingRPC(id: id, data: data)
        case .responseError(let id, let error):
            failPendingRPC(
                id: id,
                error: BridgeClientError.rpcError(code: error.code, message: error.message, detail: error)
            )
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
            do {
                try await Task.sleep(for: .seconds(delay))
            } catch {
                return
            }
            guard !Task.isCancelled else { return }
            await self?.attemptScheduledReconnect()
        }
    }

    private func attemptScheduledReconnect() {
        guard shouldReconnect, credentials != nil else { return }
        openSocket()
    }

    private func teardownSocket(reason: String) {
        let task = webSocketTask
        webSocketTask = nil

        receiveLoopTask?.cancel()
        receiveLoopTask = nil
        pingLoopTask?.cancel()
        pingLoopTask = nil
        pendingPongTask?.cancel()
        pendingPongTask = nil

        task?.cancel(with: .normalClosure, reason: nil)

        for (_, timeoutTask) in pendingRPCTimeoutTasks {
            timeoutTask.cancel()
        }
        pendingRPCTimeoutTasks.removeAll()

        for (_, sendTask) in pendingRPCSendTasks {
            sendTask.cancel()
        }
        pendingRPCSendTasks.removeAll()
        activeRequestIDs.removeAll()
        cancelledRPCIDs.removeAll()

        let inFlight = pendingRPCs
        pendingRPCs.removeAll()
        for (_, continuation) in inFlight {
            continuation.resume(throwing: BridgeClientError.disconnected(reason))
        }
    }

    private func cleanupPendingRPCTasks(id: String) {
        pendingRPCTimeoutTasks.removeValue(forKey: id)?.cancel()
        pendingRPCSendTasks.removeValue(forKey: id)?.cancel()
        activeRequestIDs.remove(id)
        cancelledRPCIDs.remove(id)
    }

    private func resolvePendingRPC(id: String, data: Data) {
        cleanupPendingRPCTasks(id: id)
        if let continuation = pendingRPCs.removeValue(forKey: id) {
            continuation.resume(returning: data)
        }
    }

    private func expirePendingRPC(id: String) {
        cleanupPendingRPCTasks(id: id)
        if let continuation = pendingRPCs.removeValue(forKey: id) {
            continuation.resume(throwing: BridgeClientError.rpcTimeout(requestId: id))
        }
    }

    private func failPendingRPC(id: String, error: Error) {
        cleanupPendingRPCTasks(id: id)
        if let continuation = pendingRPCs.removeValue(forKey: id) {
            continuation.resume(throwing: error)
        }
    }

    private func cancelPendingRPC(id: String) {
        let wasActive = activeRequestIDs.contains(id)
        cleanupPendingRPCTasks(id: id)
        if let continuation = pendingRPCs.removeValue(forKey: id) {
            continuation.resume(throwing: CancellationError())
        } else if wasActive {
            cancelledRPCIDs.insert(id)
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
