import Foundation
import os

public struct ScreenConnectParams: Sendable, Equatable {
    public var displayId: UInt32?
    public var windowId: UInt32?
    public var fit: ScreenViewSize?
    public var binary: Bool
    public var ack: Bool

    public init(
        displayId: UInt32? = nil,
        windowId: UInt32? = nil,
        fit: ScreenViewSize? = nil,
        binary: Bool = true,
        ack: Bool = true
    ) {
        self.displayId = displayId
        self.windowId = windowId
        self.fit = fit
        self.binary = binary
        self.ack = ack
    }
}

public typealias ScreenTransportStatus = BridgeConnectionStatus

public enum ScreenTransportEvent: Sendable, Equatable {
    case statusChanged(ScreenTransportStatus)
    case hostMessage(ScreenHostMessage)
    case binaryFrame(ScreenBinaryFrame)
    case pulseStalled(elapsedSeconds: Double)
    case wireError(String)
}

public enum ScreenWebSocketError: Error, LocalizedError, Sendable, Equatable {
    case notConnected
    case invalidEndpoint(String)
    case emptyToken

    public var errorDescription: String? {
        switch self {
        case .notConnected:
            return "Remote screen WebSocket is not connected."
        case .invalidEndpoint(let detail):
            return "Invalid remote screen endpoint: \(detail)"
        case .emptyToken:
            return "Host Bridge bearer token is missing."
        }
    }
}

/// Transport abstraction for `/v1/screen/ws` so `ScreenLiveModel` stays testable offline.
public protocol ScreenTransport: Sendable {
    func events() async -> AsyncStream<ScreenTransportEvent>
    func connect(credentials: BridgeCredentials, params: ScreenConnectParams) async
    func disconnect() async
    func send(_ message: ScreenViewerMessage) async throws
    func reconnectNow() async
}

/// Dedicated `/v1/screen/ws` WebSocket client with `Authorization: Bearer` header authentication,
/// 9-byte big-endian binary JPEG frame decoding, 6s pulse stall watchdog, and bounded backoff reconnect.
public actor ScreenWebSocketClient: ScreenTransport {
    private static let logger = Logger(subsystem: "si.velab.Vela", category: "ScreenWebSocketClient")
    public static let maxMessageBytes = 16 * 1024 * 1024
    public static let defaultPulseStallSeconds: Double = 6.0

    private let session: URLSession
    private let pulseStallSeconds: Double
    private let pulseCheckIntervalSeconds: Double
    private let reconnectBaseDelaySeconds: Double
    private let reconnectMaxDelaySeconds: Double
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    private var credentials: BridgeCredentials?
    private var connectParams = ScreenConnectParams()
    private var shouldReconnect = false
    private var reconnectAttempt = 0
    private var status: ScreenTransportStatus = .disconnected
    private var connectionToken: UInt64 = 0

    private var webSocketTask: URLSessionWebSocketTask?
    private var receiveTask: Task<Void, Never>?
    private var watchdogTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var lastHostActivityAt: ContinuousClock.Instant?
    private var subscribers: [UUID: AsyncStream<ScreenTransportEvent>.Continuation] = [:]

    public init(
        session: URLSession = .shared,
        pulseStallSeconds: Double = ScreenWebSocketClient.defaultPulseStallSeconds,
        pulseCheckIntervalSeconds: Double = 1.0,
        reconnectBaseDelaySeconds: Double = 0.5,
        reconnectMaxDelaySeconds: Double = 8.0
    ) {
        self.session = session
        self.pulseStallSeconds = max(0.05, pulseStallSeconds)
        self.pulseCheckIntervalSeconds = max(0.02, pulseCheckIntervalSeconds)
        self.reconnectBaseDelaySeconds = max(0.05, reconnectBaseDelaySeconds)
        self.reconnectMaxDelaySeconds = max(reconnectBaseDelaySeconds, reconnectMaxDelaySeconds)
    }

    public func currentStatus() -> ScreenTransportStatus {
        status
    }

    public func events() -> AsyncStream<ScreenTransportEvent> {
        let id = UUID()
        return AsyncStream { continuation in
            subscribers[id] = continuation
            continuation.yield(.statusChanged(status))
            continuation.onTermination = { [weak self] _ in
                Task { await self?.removeSubscriber(id: id) }
            }
        }
    }

    public func connect(credentials: BridgeCredentials, params: ScreenConnectParams = ScreenConnectParams()) {
        self.credentials = credentials
        self.connectParams = params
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
        teardownSocket()
        updateStatus(.disconnected)
    }

    public func reconnectNow() {
        guard shouldReconnect, credentials != nil else { return }
        reconnectAttempt = 0
        reconnectTask?.cancel()
        reconnectTask = nil
        openSocket()
    }

    public func send(_ message: ScreenViewerMessage) async throws {
        guard let task = webSocketTask, status.isConnected else {
            throw ScreenWebSocketError.notConnected
        }
        let data = try encoder.encode(message)
        guard let text = String(data: data, encoding: .utf8) else {
            throw ScreenWebSocketError.invalidEndpoint("Failed to encode UTF-8 screen message.")
        }
        try await task.send(.string(text))
    }

    // MARK: - Internal Socket Lifecycle

    private func openSocket() {
        teardownSocket()

        guard let credentials else {
            updateStatus(.disconnected)
            return
        }
        let trimmedToken = credentials.token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedToken.isEmpty else {
            updateStatus(.failed(ScreenWebSocketError.emptyToken.localizedDescription))
            return
        }

        let endpoint: BridgeEndpoint
        do {
            endpoint = try credentials.normalizedEndpoint()
        } catch {
            updateStatus(.failed(error.localizedDescription))
            return
        }

        let screenURL = endpoint.screenWebSocketURL(
            displayId: connectParams.displayId,
            windowId: connectParams.windowId,
            fit: connectParams.fit,
            binary: connectParams.binary,
            ack: connectParams.ack
        )

        var request = URLRequest(url: screenURL)
        // Security invariant: Bearer token travels strictly in Authorization header, never URL query.
        request.setValue("Bearer \(trimmedToken)", forHTTPHeaderField: "Authorization")

        connectionToken &+= 1
        let activeToken = connectionToken
        let task = session.webSocketTask(with: request)
        task.maximumMessageSize = Self.maxMessageBytes
        webSocketTask = task
        lastHostActivityAt = nil
        updateStatus(reconnectAttempt == 0 ? .connecting : status)
        task.resume()

        receiveTask = Task { [weak self] in
            await self?.receiveLoop(task: task, token: activeToken)
        }
    }

    private func receiveLoop(task: URLSessionWebSocketTask, token: UInt64) async {
        while !Task.isCancelled {
            do {
                let message = try await task.receive()
                guard token == connectionToken else { return }
                let now = ContinuousClock.now
                lastHostActivityAt = now

                if !status.isConnected {
                    reconnectAttempt = 0
                    updateStatus(.connected)
                    startPulseWatchdog(token: token)
                }

                handleIncoming(message)
            } catch {
                guard token == connectionToken else { return }
                let detail = error.localizedDescription
                Self.logger.warning("Screen WebSocket receive ended: \(detail, privacy: .public)")
                if let fatalReason = Self.fatalDisconnectMessage(for: task) {
                    shouldReconnect = false
                    teardownSocket()
                    updateStatus(.failed(fatalReason))
                    return
                }
                handleDisconnect(reason: detail, token: token)
                return
            }
        }
    }

    private static func fatalDisconnectMessage(for task: URLSessionWebSocketTask) -> String? {
        if let http = task.response as? HTTPURLResponse {
            switch http.statusCode {
            case 401, 403:
                return "Authentication rejected (HTTP \(http.statusCode)). Re-pair your Host Bridge."
            case 404:
                return "Remote screen endpoint unavailable (HTTP 404). Update your Host Bridge."
            case 400, 426:
                return "Remote screen handshake rejected (HTTP \(http.statusCode))."
            default:
                break
            }
        }
        if task.closeCode.rawValue == 4001 {
            return "Host Bridge token was rotated or revoked (code 4001). Re-pair your Host Bridge."
        }
        return nil
    }

    private func handleIncoming(_ message: URLSessionWebSocketTask.Message) {
        switch message {
        case .string(let text):
            decodeHostJSON(Data(text.utf8))
        case .data(let data):
            if let first = data.first, first == ScreenFrameCodec.kindJpeg {
                do {
                    let frame = try ScreenFrameCodec.decode(data)
                    broadcast(.binaryFrame(frame))
                } catch {
                    broadcast(.wireError(error.localizedDescription))
                }
            } else {
                decodeHostJSON(data)
            }
        @unknown default:
            broadcast(.wireError("Unsupported WebSocket frame kind."))
        }
    }

    private func decodeHostJSON(_ data: Data) {
        do {
            let parsed = try decoder.decode(ScreenHostMessage.self, from: data)
            broadcast(.hostMessage(parsed))
        } catch {
            broadcast(.wireError("Malformed screen host message: \(error.localizedDescription)"))
        }
    }

    private func startPulseWatchdog(token: UInt64) {
        watchdogTask?.cancel()
        let checkInterval = pulseCheckIntervalSeconds
        let stallLimit = pulseStallSeconds
        watchdogTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(checkInterval))
                guard !Task.isCancelled, let self else { return }
                let stalled = await self.checkPulseStall(token: token, stallLimit: stallLimit)
                if stalled { return }
            }
        }
    }

    private func checkPulseStall(token: UInt64, stallLimit: Double) -> Bool {
        guard token == connectionToken, status.isConnected, let last = lastHostActivityAt else {
            return false
        }
        let elapsed = last.duration(to: ContinuousClock.now)
        let seconds = Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
        guard seconds >= stallLimit else { return false }

        broadcast(.pulseStalled(elapsedSeconds: seconds))
        handleDisconnect(reason: "Pulse stalled for \(String(format: "%.1f", seconds))s.", token: token)
        return true
    }

    private func handleDisconnect(reason: String, token: UInt64) {
        guard token == connectionToken else { return }
        teardownSocket()
        guard shouldReconnect, credentials != nil else {
            updateStatus(.disconnected)
            return
        }
        reconnectAttempt += 1
        let delay = min(reconnectMaxDelaySeconds, reconnectBaseDelaySeconds * pow(2.0, Double(max(0, reconnectAttempt - 1))))
        updateStatus(.reconnecting(attempt: reconnectAttempt, delaySeconds: delay, lastError: reason))
        reconnectTask?.cancel()
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled else { return }
            await self?.openSocket()
        }
    }

    private func teardownSocket() {
        connectionToken &+= 1
        receiveTask?.cancel()
        receiveTask = nil
        watchdogTask?.cancel()
        watchdogTask = nil
        webSocketTask?.cancel(with: .normalClosure, reason: nil)
        webSocketTask = nil
        lastHostActivityAt = nil
    }

    private func updateStatus(_ next: ScreenTransportStatus) {
        guard status != next else { return }
        status = next
        broadcast(.statusChanged(next))
    }

    private func broadcast(_ event: ScreenTransportEvent) {
        for continuation in subscribers.values {
            continuation.yield(event)
        }
    }

    private func removeSubscriber(id: UUID) {
        subscribers.removeValue(forKey: id)
    }
}
