#if os(iOS)
import Foundation
import os
import SwiftUI
import VelaProtocol

/// Root visual presentation stage coordinating Paper Press -> Pairing -> Main App transitions
/// without clipping `VelaRootView`'s native iOS 26 `TabView` Liquid Glass.
public enum RootPresentationStage: Sendable, Equatable {
    /// Unpaired onboarding (`Welcome` + `PairingView` only).
    case welcome
    /// Pairing verified; `VelaRootView` pre-mounts underneath while `Welcome` holds the emerald checkmark beat.
    case pairingConfirmed(hostName: String)
    /// Inverse concentric portal cuts open `Welcome` over unclipped `VelaRootView` (or opacity crossfade under Reduce Motion).
    case portalReveal
    /// Live Mono Liquid Glass root (`VelaRootView` only; `Welcome` unmounted and `MTKView` detached).
    case main
    /// User replaying Paper Press from Settings (`Welcome(isReplayOverlay: true)` above `VelaRootView`).
    case replayingIntro
}

private struct SessionLifecycleTasks {
    var eventTask: Task<Void, Never>?
    var transitionTask: Task<Void, Never>?
    var foregroundTask: Task<Void, Never>?
}

private struct HerdrGetSnapshotRequest: Encodable, Sendable {
    let method = "getSnapshot"
}

@MainActor
@Observable
public final class BridgeSessionModel {
    public typealias HealthVerifier = @Sendable (BridgeEndpoint, String) async throws -> BridgeHealthResponse

    private static let appearanceKey = "vela.monoAppearance"
    private static let textSizeKey = "vela.chatTextSize"

    private let credentialStore: any BridgeCredentialStore
    private let client: BridgeClient
    private let defaults: UserDefaults
    private let healthVerifier: HealthVerifier
    private let lifecycleTasks = OSAllocatedUnfairLock(initialState: SessionLifecycleTasks())
    private var pairingGeneration: UInt64 = 0

    public private(set) var credentials: BridgeCredentials?
    public private(set) var connectionStatus: BridgeConnectionStatus = .disconnected
    public private(set) var snapshot: HerdrSnapshot?
    public private(set) var lastHealth: BridgeHealthResponse?
    public private(set) var lastWireError: String?
    public private(set) var signingExpiry: ProvisioningExpiryInfo?
    public private(set) var signingExpiryError: String?
    public private(set) var credentialStoreError: String?
    public private(set) var rootStage: RootPresentationStage = .welcome

    public var pendingTerminalAddress: String?
    public var pendingPairingPayload: VelaPairingPayload?
    public var deepLinkError: String?

    public var appearance: MonoAppearance {
        didSet {
            defaults.set(appearance.rawValue, forKey: Self.appearanceKey)
        }
    }

    public var chatTextSize: ChatTextSize {
        didSet {
            defaults.set(chatTextSize.rawValue, forKey: Self.textSizeKey)
        }
    }

    public var isPaired: Bool {
        credentials != nil
    }

    public var isReplayingIntro: Bool {
        rootStage == .replayingIntro
    }

    public var shouldMountMainView: Bool {
        rootStage != .welcome
    }

    public var shouldMountWelcomeOverlay: Bool {
        rootStage != .main
    }

    public init(
        credentialStore: any BridgeCredentialStore = KeychainCredentialStore(),
        client: BridgeClient = BridgeClient(),
        defaults: UserDefaults = .standard,
        bundle: Bundle = .main,
        healthVerifier: @escaping HealthVerifier = { endpoint, token in
            try await BridgeClient.verifyHealth(endpoint: endpoint, token: token)
        }
    ) {
        self.credentialStore = credentialStore
        self.client = client
        self.defaults = defaults
        self.healthVerifier = healthVerifier

        let savedAppearance = defaults.string(forKey: Self.appearanceKey).flatMap(MonoAppearance.init(rawValue:))
        self.appearance = savedAppearance ?? .system

        let savedTextSize = defaults.string(forKey: Self.textSizeKey).flatMap(ChatTextSize.init(rawValue:))
        self.chatTextSize = savedTextSize ?? .default

        do {
            self.signingExpiry = try ProvisioningExpiryReader.read(from: bundle)
        } catch {
            self.signingExpiryError = error.localizedDescription
        }

        do {
            self.credentials = try credentialStore.load()
        } catch {
            self.credentialStoreError = error.localizedDescription
        }

        self.rootStage = self.credentials != nil ? .main : .welcome

        startEventStream()
        if let credentials {
            connectClient(with: credentials)
        }
    }

    deinit {
        lifecycleTasks.withLock { tasks in
            tasks.eventTask?.cancel()
            tasks.transitionTask?.cancel()
            tasks.foregroundTask?.cancel()
        }
    }

    /// Invalidates any in-flight `/v1/health` pairing verification so dismissing a sheet
    /// or unpairing never persists stale credentials afterward.
    public func cancelPendingPairingVerification() {
        pairingGeneration &+= 1
    }

    /// Verifies `/v1/health`, persists credentials to Keychain, clears any previous host's
    /// snapshot, opens the WebSocket immediately so the initial snapshot arrives offscreen,
    /// and coordinates the onboarding-to-main choreography.
    @discardableResult
    public func verifyAndPair(
        urlString: String,
        token: String,
        name: String,
        reduceMotion: Bool = false
    ) async throws -> String {
        let endpoint = try BridgeEndpoint.normalize(urlString: urlString)
        let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedToken.isEmpty else {
            throw VelaDeepLinkError.emptyToken
        }

        pairingGeneration &+= 1
        let generation = pairingGeneration

        let health = try await healthVerifier(endpoint, trimmedToken)
        try Task.checkCancellation()
        guard generation == pairingGeneration else {
            throw CancellationError()
        }

        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedName: String
        if !trimmedName.isEmpty {
            resolvedName = trimmedName
        } else if !health.serverName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            resolvedName = health.serverName
        } else {
            resolvedName = endpoint.baseURL.host ?? "Host Bridge"
        }

        let newCredentials = BridgeCredentials(
            baseURL: endpoint.baseURL,
            token: trimmedToken,
            name: resolvedName,
            pairedAt: Date()
        )
        try credentialStore.save(newCredentials)
        self.credentials = newCredentials
        self.snapshot = nil
        self.connectionStatus = .connecting
        self.lastHealth = health
        self.lastWireError = nil
        self.credentialStoreError = nil
        self.pendingTerminalAddress = nil
        self.pendingPairingPayload = nil
        connectClient(with: newCredentials)

        if rootStage == .welcome {
            beginOnboardingToMainTransition(hostName: resolvedName, reduceMotion: reduceMotion)
        } else {
            cancelTransitionTask()
            rootStage = .main
        }
        return resolvedName
    }

    public func handleIncomingURL(_ url: URL) {
        do {
            let link = try VelaDeepLink.parse(url)
            switch link {
            case .pair(let payload):
                pendingPairingPayload = payload
                deepLinkError = nil
            case .terminal(let address):
                pendingTerminalAddress = address
                deepLinkError = nil
            }
        } catch {
            deepLinkError = error.localizedDescription
        }
    }

    public func handleScenePhase(_ phase: ScenePhase) {
        guard phase == .active, credentials != nil else { return }
        let client = self.client
        let task = Task { [weak self] in
            await client.handleForegroundResume()
            guard !Task.isCancelled else { return }
            if await client.currentStatus().isConnected {
                if let refreshed = try? await client.sendRequest(
                    scope: .herdr,
                    payload: HerdrGetSnapshotRequest(),
                    as: HerdrSnapshot.self
                ) {
                    await MainActor.run {
                        guard let self, self.credentials != nil else { return }
                        self.snapshot = refreshed
                        self.lastWireError = nil
                    }
                }
            }
        }
        lifecycleTasks.withLock { tasks in
            tasks.foregroundTask?.cancel()
            tasks.foregroundTask = task
        }
    }

    public func reconnect() {
        guard let credentials else { return }
        connectClient(with: credentials)
    }

    public func unpair() throws {
        pairingGeneration &+= 1
        cancelTransitionTask()
        lifecycleTasks.withLock { tasks in
            tasks.foregroundTask?.cancel()
            tasks.foregroundTask = nil
        }
        try credentialStore.clear()
        credentials = nil
        connectionStatus = .disconnected
        snapshot = nil
        lastHealth = nil
        lastWireError = nil
        pendingTerminalAddress = nil
        pendingPairingPayload = nil
        rootStage = .welcome
        Task {
            await client.disconnect()
        }
    }

    public func beginIntroReplay() {
        guard credentials != nil else { return }
        cancelTransitionTask()
        rootStage = .replayingIntro
    }

    public func finishIntroReplay() {
        cancelTransitionTask()
        rootStage = credentials != nil ? .main : .welcome
    }

    public func clearCredentialStoreError() {
        credentialStoreError = nil
    }

    private func beginOnboardingToMainTransition(hostName: String, reduceMotion: Bool) {
        cancelTransitionTask()
        rootStage = .pairingConfirmed(hostName: hostName)

        let holdDuration: Duration = reduceMotion ? .milliseconds(260) : .milliseconds(360)
        let revealDuration: Duration = reduceMotion ? .milliseconds(260) : .milliseconds(560)

        let task = Task { [weak self] in
            do {
                try await Task.sleep(for: holdDuration)
            } catch {
                return
            }
            guard !Task.isCancelled else { return }
            await MainActor.run {
                guard let self, case .pairingConfirmed = self.rootStage else { return }
                self.rootStage = .portalReveal
            }

            do {
                try await Task.sleep(for: revealDuration)
            } catch {
                return
            }
            guard !Task.isCancelled else { return }
            await MainActor.run {
                guard let self, self.rootStage == .portalReveal else { return }
                self.rootStage = .main
            }
        }
        lifecycleTasks.withLock { tasks in
            tasks.transitionTask = task
        }
    }

    private func cancelTransitionTask() {
        lifecycleTasks.withLock { tasks in
            tasks.transitionTask?.cancel()
            tasks.transitionTask = nil
        }
    }

    private func connectClient(with credentials: BridgeCredentials) {
        Task {
            await client.connect(credentials: credentials)
        }
    }

    private func startEventStream() {
        let client = self.client
        let task = Task { [weak self] in
            let stream = await client.events()
            for await event in stream {
                guard !Task.isCancelled else { return }
                await MainActor.run {
                    self?.apply(event)
                }
            }
        }
        lifecycleTasks.withLock { tasks in
            tasks.eventTask?.cancel()
            tasks.eventTask = task
        }
    }

    internal func apply(_ event: BridgePushEvent) {
        switch event {
        case .connectionChanged(let status):
            connectionStatus = credentials == nil ? .disconnected : status
        case .snapshot(let incoming):
            guard credentials != nil else { return }
            snapshot = incoming
            lastWireError = nil
        case .wireError(let detail):
            guard credentials != nil else { return }
            lastWireError = detail
        case .transcript, .livePreview, .attachEvent, .ptyFrame:
            break
        }
    }
}
#endif
