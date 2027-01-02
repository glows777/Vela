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
    case skillSuggestion(SkillSuggestionUpdate)
    case interaction(HerdrInteractionState)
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

    public var isUnsupportedMethodError: Bool {
        if case .rpcError(let code, let message, _) = self {
            return code == "invalid_request" && message.localizedCaseInsensitiveContains("Unsupported")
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

/// WebSocket + HTTP client actor for the Vela Host Bridge over Tailscale.
public actor BridgeClient {
    private static let logger = Logger(subsystem: "si.velab.Vela", category: "BridgeClient")

    /// Matches Host Bridge `BRIDGE_MAX_JSON_BYTES` (16 MiB) so large transcripts never trip
    /// `URLSessionWebSocketTask`'s default 1 MiB `EMSGSIZE` cap.
    public static let maxMessageBytes = 16 * 1024 * 1024
    public static let defaultSendWaitSeconds: Double = 5

    private let session: URLSession
    private let jsonDecoder = JSONDecoder()
    private let pingIntervalSeconds: Double
    private let pongTimeoutSeconds: Double
    private let rpcTimeoutSeconds: Double
    private let sendWaitSeconds: Double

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
    private var pendingRPCDecoders: [String: BridgeWireParser.ResponseDataDecoder] = [:]
    private var pendingRPCDeliverers: [String: (Result<any Sendable, Error>) -> Void] = [:]
    private var pendingRPCTimeoutTasks: [String: Task<Void, Never>] = [:]
    private var pendingRPCSendTasks: [String: Task<Void, Never>] = [:]
    private var cancelledRPCIDs: Set<String> = []
    private var activeSendWaitIDs: Set<UUID> = []
    private var sendWaiters: [UUID: CheckedContinuation<Void, Error>] = [:]
    private var sendWaitTimeoutTasks: [UUID: Task<Void, Never>] = [:]
    private var cancelledSendWaitIDs: Set<UUID> = []
    private var subscribers: [UUID: AsyncStream<BridgePushEvent>.Continuation] = [:]

    public init(
        session: URLSession = .shared,
        pingIntervalSeconds: Double = 20,
        pongTimeoutSeconds: Double = 8,
        rpcTimeoutSeconds: Double = 20,
        sendWaitSeconds: Double = BridgeClient.defaultSendWaitSeconds
    ) {
        self.session = session
        self.pingIntervalSeconds = pingIntervalSeconds
        self.pongTimeoutSeconds = pongTimeoutSeconds
        self.rpcTimeoutSeconds = rpcTimeoutSeconds
        self.sendWaitSeconds = max(0, sendWaitSeconds)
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
        failAllSendWaiters(error: BridgeClientError.notConnected)
        teardownSocket(reason: "Disconnected by client.")
        updateStatus(.disconnected)
    }

    /// Cancels any sends currently waiting in the transient reconnect `SendWait` window.
    public func cancelPendingSendWaits() {
        failAllSendWaiters(error: CancellationError())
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

    /// Sends a correlated JSON RPC request and decodes the response `data` field in a single wire pass.
    public func sendRequest<Payload: Encodable & Sendable, Response: Decodable & Sendable>(
        scope: BridgeRequestScope,
        payload: Payload,
        as responseType: Response.Type = Response.self,
        timeoutSeconds: Double? = nil,
        waitForReconnect: Bool = false
    ) async throws -> Response {
        try await sendTypedRequest(
            scope: scope,
            payload: payload,
            timeoutSeconds: timeoutSeconds,
            waitForReconnect: waitForReconnect
        ) { container in
            if !container.contains(.data) {
                return try JSONDecoder().decode(responseType, from: BridgeWireParser.nullJSONData)
            }
            return try container.decode(responseType, forKey: .data)
        }
    }

    /// Sends a correlated JSON RPC request whose successful response carries `data: null`.
    public func sendVoidRequest<Payload: Encodable & Sendable>(
        scope: BridgeRequestScope,
        payload: Payload,
        timeoutSeconds: Double? = nil,
        waitForReconnect: Bool = false
    ) async throws {
        let _: Void = try await sendTypedRequest(
            scope: scope,
            payload: payload,
            timeoutSeconds: timeoutSeconds,
            waitForReconnect: waitForReconnect
        ) { _ in
            ()
        }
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

    private func sendTypedRequest<Payload: Encodable & Sendable, Response: Sendable>(
        scope: BridgeRequestScope,
        payload: Payload,
        timeoutSeconds: Double? = nil,
        waitForReconnect: Bool = false,
        decodeData: @escaping @Sendable (KeyedDecodingContainer<BridgeWireParser.EnvelopeKey>) throws -> Response
    ) async throws -> Response {
        try Task.checkCancellation()
        if !(webSocketTask != nil && status.isConnected),
            waitForReconnect,
            sendWaitSeconds > 0,
            canWaitForReconnect()
        {
            let waitLimit = min(sendWaitSeconds, timeoutSeconds ?? rpcTimeoutSeconds)
            try await waitForReconnectWindow(timeoutSeconds: waitLimit)
        }
        try Task.checkCancellation()
        guard let socket = webSocketTask, status.isConnected else {
            throw BridgeClientError.notConnected
        }

        nextRequestSequence &+= 1
        let requestId = "r\(nextRequestSequence)"
        let wireText = try BridgeWireParser.encodeRequest(id: requestId, scope: scope, payload: payload)
        activeRequestIDs.insert(requestId)

        let decoder: BridgeWireParser.ResponseDataDecoder = { container in
            Result { try decodeData(container) }
        }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Response, Error>) in
                registerPendingRPC(
                    id: requestId,
                    wireText: wireText,
                    on: socket,
                    timeoutSeconds: timeoutSeconds,
                    decoder: decoder
                ) { result in
                    switch result {
                    case .success(let value as Response):
                        continuation.resume(returning: value)
                    case .success:
                        continuation.resume(throwing: BridgeClientError.invalidEnvelope("Unexpected RPC response type."))
                    case .failure(let error):
                        continuation.resume(throwing: error)
                    }
                }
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
        decoder: @escaping BridgeWireParser.ResponseDataDecoder,
        deliver: @escaping (Result<any Sendable, Error>) -> Void
    ) {
        if cancelledRPCIDs.remove(requestId) != nil || Task.isCancelled {
            activeRequestIDs.remove(requestId)
            deliver(.failure(CancellationError()))
            return
        }
        guard webSocketTask === socket, status.isConnected else {
            activeRequestIDs.remove(requestId)
            deliver(.failure(BridgeClientError.notConnected))
            return
        }

        pendingRPCDecoders[requestId] = decoder
        pendingRPCDeliverers[requestId] = deliver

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
            let rawData = Data(text.utf8)
            do {
                let parsed = try BridgeWireParser.parseServerData(
                    rawData,
                    decoder: jsonDecoder,
                    responseDecoders: pendingRPCDecoders
                )
                guard webSocketTask === task else { return }
                switch parsed {
                case .handledResponse(let id, let result):
                    if let result { deliverPendingRPC(id: id, result: result) }
                case .message(let inbound):
                    await dispatchInbound(inbound, on: task)
                }
            } catch {
                let detail = error.localizedDescription
                Self.logger.error("Bridge text frame parse failure: \(detail, privacy: .public)")
                if let failedId = BridgeWireParser.extractResponseID(from: rawData) {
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
        case .responseOK:
            break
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

        let inFlight = pendingRPCDeliverers
        pendingRPCDecoders.removeAll()
        pendingRPCDeliverers.removeAll()
        for (_, deliver) in inFlight {
            deliver(.failure(BridgeClientError.disconnected(reason)))
        }
    }

    private func cleanupPendingRPCTasks(id: String) {
        pendingRPCTimeoutTasks.removeValue(forKey: id)?.cancel()
        pendingRPCSendTasks.removeValue(forKey: id)?.cancel()
        pendingRPCDecoders.removeValue(forKey: id)
        activeRequestIDs.remove(id)
        cancelledRPCIDs.remove(id)
    }

    private func deliverPendingRPC(id: String, result: Result<any Sendable, Error>) {
        cleanupPendingRPCTasks(id: id)
        if let deliver = pendingRPCDeliverers.removeValue(forKey: id) {
            deliver(result)
        }
    }

    private func expirePendingRPC(id: String) {
        deliverPendingRPC(id: id, result: .failure(BridgeClientError.rpcTimeout(requestId: id)))
    }

    private func failPendingRPC(id: String, error: Error) {
        deliverPendingRPC(id: id, result: .failure(error))
    }

    private func cancelPendingRPC(id: String) {
        let wasActive = activeRequestIDs.contains(id)
        cleanupPendingRPCTasks(id: id)
        if let deliver = pendingRPCDeliverers.removeValue(forKey: id) {
            deliver(.failure(CancellationError()))
        } else if wasActive {
            cancelledRPCIDs.insert(id)
        }
    }

    private func updateStatus(_ newStatus: BridgeConnectionStatus) {
        guard status != newStatus else { return }
        status = newStatus
        switch newStatus {
        case .connected:
            resolveAllSendWaiters()
        case .disconnected, .failed:
            failAllSendWaiters(error: BridgeClientError.notConnected)
        case .connecting, .reconnecting:
            break
        }
        broadcast(.connectionChanged(newStatus))
    }

    private func canWaitForReconnect() -> Bool {
        switch status {
        case .reconnecting:
            return true
        case .connecting:
            return shouldReconnect
        case .connected, .disconnected, .failed:
            return false
        }
    }

    internal func waitForReconnectWindow(timeoutSeconds: Double) async throws {
        try Task.checkCancellation()
        if status.isConnected { return }
        guard canWaitForReconnect(), timeoutSeconds > 0 else {
            throw BridgeClientError.notConnected
        }
        let waitID = UUID()
        activeSendWaitIDs.insert(waitID)
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                registerSendWaiter(id: waitID, timeoutSeconds: timeoutSeconds, continuation: continuation)
            }
        } onCancel: {
            Task { [weak self] in
                await self?.cancelSendWaiter(id: waitID)
            }
        }
    }

    private func registerSendWaiter(
        id: UUID,
        timeoutSeconds: Double,
        continuation: CheckedContinuation<Void, Error>
    ) {
        if cancelledSendWaitIDs.remove(id) != nil || Task.isCancelled {
            activeSendWaitIDs.remove(id)
            continuation.resume(throwing: CancellationError())
            return
        }
        if status.isConnected {
            activeSendWaitIDs.remove(id)
            continuation.resume(returning: ())
            return
        }
        guard canWaitForReconnect() else {
            activeSendWaitIDs.remove(id)
            continuation.resume(throwing: BridgeClientError.notConnected)
            return
        }
        sendWaiters[id] = continuation
        sendWaitTimeoutTasks[id] = Task { [weak self] in
            do {
                try await Task.sleep(for: .seconds(timeoutSeconds))
            } catch {
                return
            }
            await self?.expireSendWaiter(id: id)
        }
    }

    private func cleanupSendWaiter(id: UUID) {
        sendWaitTimeoutTasks.removeValue(forKey: id)?.cancel()
        activeSendWaitIDs.remove(id)
        cancelledSendWaitIDs.remove(id)
    }

    private func expireSendWaiter(id: UUID) {
        cleanupSendWaiter(id: id)
        if let continuation = sendWaiters.removeValue(forKey: id) {
            continuation.resume(throwing: BridgeClientError.notConnected)
        }
    }

    private func cancelSendWaiter(id: UUID) {
        let wasActive = activeSendWaitIDs.contains(id)
        cleanupSendWaiter(id: id)
        if let continuation = sendWaiters.removeValue(forKey: id) {
            continuation.resume(throwing: CancellationError())
        } else if wasActive {
            cancelledSendWaitIDs.insert(id)
        }
    }

    private func resolveAllSendWaiters() {
        drainSendWaiters(.success(()))
    }

    private func failAllSendWaiters(error: Error) {
        drainSendWaiters(.failure(error))
    }

    private func drainSendWaiters(_ result: Result<Void, Error>) {
        for (_, task) in sendWaitTimeoutTasks {
            task.cancel()
        }
        sendWaitTimeoutTasks.removeAll()
        activeSendWaitIDs.removeAll()
        cancelledSendWaitIDs.removeAll()
        let waiters = sendWaiters
        sendWaiters.removeAll()
        for (_, continuation) in waiters {
            continuation.resume(with: result)
        }
    }

    internal func setStatusForTesting(_ newStatus: BridgeConnectionStatus, shouldReconnect: Bool = true) {
        self.shouldReconnect = shouldReconnect
        updateStatus(newStatus)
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
