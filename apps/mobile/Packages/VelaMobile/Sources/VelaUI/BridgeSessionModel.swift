#if os(iOS)
import SwiftUI
import VelaProtocol

@MainActor
@Observable
public final class BridgeSessionModel {
    private static let appearanceKey = "vela.monoAppearance"
    private static let textSizeKey = "vela.chatTextSize"

    private let credentialStore: any BridgeCredentialStore
    private let client: BridgeClient
    private let defaults: UserDefaults
    private var eventTask: Task<Void, Never>?

    public private(set) var credentials: BridgeCredentials?
    public private(set) var connectionStatus: BridgeConnectionStatus = .disconnected
    public private(set) var snapshot: HerdrSnapshot?
    public private(set) var lastHealth: BridgeHealthResponse?
    public private(set) var signingExpiry: ProvisioningExpiryInfo?
    public private(set) var signingExpiryError: String?
    public private(set) var credentialStoreError: String?

    public var pendingTerminalAddress: String?
    public var pendingPairingPayload: VelaPairingPayload?
    public var deepLinkError: String?
    public var isReplayingIntro: Bool = false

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

    public init(
        credentialStore: any BridgeCredentialStore = KeychainCredentialStore(),
        client: BridgeClient = BridgeClient(),
        defaults: UserDefaults = .standard,
        bundle: Bundle = .main
    ) {
        self.credentialStore = credentialStore
        self.client = client
        self.defaults = defaults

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

        startEventStream()
        if let credentials {
            connectClient(with: credentials)
        }
    }

    public func verifyAndPair(urlString: String, token: String, name: String) async throws {
        let endpoint = try BridgeEndpoint.normalize(urlString: urlString)
        let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedToken.isEmpty else {
            throw VelaDeepLinkError.emptyToken
        }

        let health = try await BridgeClient.verifyHealth(endpoint: endpoint, token: trimmedToken)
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
        self.lastHealth = health
        self.credentialStoreError = nil
        self.pendingPairingPayload = nil
        self.isReplayingIntro = false
        connectClient(with: newCredentials)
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
        guard phase == .active else { return }
        Task {
            await client.handleForegroundResume()
        }
    }

    public func reconnect() {
        guard let credentials else { return }
        connectClient(with: credentials)
    }

    public func unpair() throws {
        try credentialStore.clear()
        credentials = nil
        snapshot = nil
        lastHealth = nil
        pendingTerminalAddress = nil
        isReplayingIntro = false
        Task {
            await client.disconnect()
        }
    }

    public func beginIntroReplay() {
        isReplayingIntro = true
    }

    public func finishIntroReplay() {
        isReplayingIntro = false
    }

    private func connectClient(with credentials: BridgeCredentials) {
        Task {
            await client.connect(credentials: credentials)
        }
    }

    private func startEventStream() {
        eventTask?.cancel()
        eventTask = Task { [weak self, client] in
            let stream = await client.events()
            for await event in stream {
                guard !Task.isCancelled else { return }
                await MainActor.run {
                    self?.apply(event)
                }
            }
        }
    }

    private func apply(_ event: BridgePushEvent) {
        switch event {
        case .connectionChanged(let status):
            connectionStatus = status
        case .snapshot(let incoming):
            snapshot = incoming
        case .transcript, .livePreview, .attachEvent, .ptyFrame:
            break
        }
    }
}
#endif
