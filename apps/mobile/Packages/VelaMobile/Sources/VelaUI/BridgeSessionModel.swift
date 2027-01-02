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

@MainActor
@Observable
public final class BridgeSessionModel: BridgeRPCClientHost {
    public typealias HealthVerifier = @Sendable (BridgeEndpoint, String) async throws -> BridgeHealthResponse

    private static let appearanceKey = "vela.monoAppearance"
    private static let textSizeKey = "vela.chatTextSize"
    private static let sidebarSortKey = "vela.herdr.sidebarSort"

    private let credentialStore: any BridgeCredentialStore
    let client: BridgeClient
    public nonisolated var rpcClient: BridgeClient { client }
    private let defaults: UserDefaults
    private let healthVerifier: HealthVerifier
    private let lifecycleTasks = OSAllocatedUnfairLock(initialState: SessionLifecycleTasks())
    private var pairingGuard = GenerationGuard()

    public private(set) var credentials: BridgeCredentials?
    public private(set) var connectionStatus: BridgeConnectionStatus = .disconnected
    public private(set) var snapshot: HerdrSnapshot?
    public private(set) var lastHealth: BridgeHealthResponse?
    public private(set) var lastWireError: String?
    public private(set) var signingExpiry: ProvisioningExpiryInfo?
    public private(set) var signingExpiryError: String?
    public private(set) var credentialStoreError: String?
    public private(set) var rootStage: RootPresentationStage = .welcome
    internal var recentlyCreatedTerminals: [String: HerdrTerminal] = [:]
    internal var optimisticScheduledSends: [String: HerdrScheduledSend] = [:]
    public internal(set) var skillSuggestions = SkillSuggestionStore()
    private var transcriptWatchGuard = KeyedGenerationGuard<String>()
    private var transcriptUnwatchTasks: [String: Task<Void, Never>] = [:]
    public internal(set) var cachedIntelligentUiRuntime: String?
    public let intelligentUiHandoff = IntelligentUISandboxHandoff()
    public let projects = ProjectsSessionModel()
    public let remoteScreen = ScreenLiveModel()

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

    public var sidebarSortMode: HerdrSidebarSortMode {
        didSet {
            defaults.set(sidebarSortMode.rawValue, forKey: Self.sidebarSortKey)
        }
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

        let savedSort = defaults.string(forKey: Self.sidebarSortKey).flatMap(HerdrSidebarSortMode.init(rawValue:))
        self.sidebarSortMode = savedSort ?? .space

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
        self.projects.attach(session: self)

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
        pairingGuard.invalidate()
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

        let token = pairingGuard.next()

        let health = try await healthVerifier(endpoint, trimmedToken)
        try Task.checkCancellation()
        guard pairingGuard.isCurrent(token) else {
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
        self.recentlyCreatedTerminals.removeAll()
        self.resetSkillSuggestions()
        self.projects.reset()
        self.remoteScreen.disconnectAndDismiss()
        self.cachedIntelligentUiRuntime = nil
        self.intelligentUiHandoff.disposeAll()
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
        if phase == .background {
            remoteScreen.handleScenePhase(isBackground: true)
            return
        }
        guard phase == .active else { return }
        remoteScreen.handleScenePhase(isBackground: false)
        guard credentials != nil else { return }
        let client = self.client
        let task = Task { [weak self] in
            await client.handleForegroundResume()
            guard !Task.isCancelled else { return }
            if await client.currentStatus().isConnected {
                if let refreshed = try? await client.sendRequest(
                    scope: .herdr,
                    payload: HerdrScopeRequest.getSnapshot,
                    as: HerdrSnapshot.self
                ) {
                    await MainActor.run {
                        guard let self, self.credentials != nil else { return }
                        self.snapshot = refreshed
                        self.lastWireError = nil
                    }
                    await self?.projects.refreshIfConnected()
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
        pairingGuard.invalidate()
        cancelTransitionTask()
        lifecycleTasks.withLock { tasks in
            tasks.foregroundTask?.cancel()
            tasks.foregroundTask = nil
        }
        try credentialStore.clear()
        credentials = nil
        connectionStatus = .disconnected
        snapshot = nil
        recentlyCreatedTerminals.removeAll()
        optimisticScheduledSends.removeAll()
        resetSkillSuggestions()
        projects.reset()
        remoteScreen.disconnectAndDismiss()
        cachedIntelligentUiRuntime = nil
        intelligentUiHandoff.disposeAll()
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

    public func openRemoteScreen() {
        guard let credentials else { return }
        remoteScreen.open(credentials: credentials)
    }

    // MARK: - Herdr Scope RPC Actions (Slice 4)

    public func terminal(for address: String) -> HerdrTerminal? {
        if let found = snapshot?.terminals.first(where: { $0.address == address }) {
            return found
        }
        return recentlyCreatedTerminals[address]
    }

    public func eventsStream() async -> AsyncStream<BridgePushEvent> {
        await client.events()
    }

    public func launchAgent(_ intent: HerdrLaunchAgentIntent) async throws -> HerdrTerminal {
        let created: HerdrTerminal = try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.launchAgent(intent: intent),
            as: HerdrTerminal.self
        )
        recentlyCreatedTerminals[created.address] = created
        return created
    }

    public func killTerminal(_ address: String) async throws -> HerdrTerminal {
        let updated: HerdrTerminal = try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.kill(terminal: address),
            as: HerdrTerminal.self
        )
        recentlyCreatedTerminals.removeValue(forKey: address)
        return updated
    }

    public func removeTerminal(_ address: String) async throws {
        try await client.sendVoidRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.rm(terminal: address)
        )
        recentlyCreatedTerminals.removeValue(forKey: address)
    }

    private func sendDetachedHerdrVoid(_ payload: HerdrScopeRequest) async {
        // Run inside an unstructured Task so SwiftUI `.task(id:)` cancellation does not abort
        // lifecycle teardown RPCs via `Task.checkCancellation()`.
        let client = self.client
        await Task { try? await client.sendVoidRequest(scope: .herdr, payload: payload) }.value
    }

    public func setActiveTerminal(_ address: String?) async {
        guard connectionStatus.isConnected else { return }
        await sendDetachedHerdrVoid(.setActiveTerminal(terminal: address))
    }

    public func detachTerminal(streamId: String) async {
        await sendDetachedHerdrVoid(.detach(streamId: streamId))
    }

    public func unwatchInteraction(terminal: String) async {
        await sendDetachedHerdrVoid(.unwatchInteraction(terminal: terminal))
    }

    public func unwatchSubagent(terminal: String, subagentId: String? = nil) async {
        await sendDetachedHerdrVoid(.unwatchSubagent(terminal: terminal, subagentId: subagentId))
    }

    public func sendAttachControl(_ control: HerdrAttachControl) async throws {
        try await client.sendAttachControl(control)
    }

    public func sendPTYInput(streamId: String, data: Data, automatic: Bool = false) async throws {
        let frame = PTYFrame(kind: automatic ? .ptyAutoIn : .ptyIn, streamId: streamId, payload: data)
        try await client.sendPTYFrame(frame)
    }

    // MARK: - Stateful Transcript Watch, Attachments & Side Chat Teardown

    public func cancelPendingSendWaits() async {
        await client.cancelPendingSendWaits()
    }

    public func putAttachment(
        terminal: String,
        name: String,
        data: Data
    ) async throws -> HerdrPutResult {
        guard !data.isEmpty else {
            throw BridgeClientError.invalidEnvelope("Attachment '\(name)' is empty.")
        }
        guard data.count <= HerdrLabels.maxPutBytes else {
            let maxMB = HerdrLabels.maxPutBytes / (1024 * 1024)
            throw BridgeClientError.invalidEnvelope("Attachment '\(name)' exceeds the \(maxMB) MiB upload limit.")
        }
        return try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.put(
                terminal: terminal,
                name: name,
                dataBase64: data.base64EncodedString()
            ),
            as: HerdrPutResult.self,
            waitForReconnect: true
        )
    }

    /// Claims a monotonic per-address watch generation token so stale lifecycle teardown
    /// cannot unwatch a terminal after a replacement watch has taken ownership.
    @discardableResult
    public func claimTranscriptWatchToken(terminal: String) -> UInt64 {
        transcriptWatchGuard.next(for: terminal).rawValue
    }

    public func getTranscript(
        terminal: String,
        watch: Bool = true,
        watchToken: UInt64? = nil
    ) async throws -> HerdrTranscriptState<ChatMessage> {
        let activeToken: GenerationGuard.Token?
        if watch {
            if let watchToken {
                activeToken = GenerationGuard.Token(rawValue: watchToken)
            } else {
                activeToken = transcriptWatchGuard.next(for: terminal)
            }
            if let pendingUnwatch = transcriptUnwatchTasks[terminal] {
                await pendingUnwatch.value
                try Task.checkCancellation()
            }
            if let activeToken, !transcriptWatchGuard.isCurrent(activeToken, for: terminal) {
                throw CancellationError()
            }
        } else {
            activeToken = nil
        }
        return try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.getTranscript(terminal: terminal, watch: watch),
            as: HerdrTranscriptState<ChatMessage>.self
        )
    }

    /// Runs inside an unstructured non-cancelled Task serialized per terminal so teardown and
    /// backgrounding cleanly unwatch without ever racing ahead of a newer `watch: true` claim.
    public func unwatchTranscript(terminal: String, expectedToken: UInt64? = nil) async {
        if let expectedToken,
            !transcriptWatchGuard.isCurrent(GenerationGuard.Token(rawValue: expectedToken), for: terminal)
        {
            return
        }
        let unwatchToken = transcriptWatchGuard.next(for: terminal)
        let previousUnwatch = transcriptUnwatchTasks[terminal]
        let client = self.client
        let rpc = Task { @MainActor [weak self] in
            if let previousUnwatch {
                await previousUnwatch.value
            }
            guard let self, self.transcriptWatchGuard.isCurrent(unwatchToken, for: terminal) else {
                return
            }
            try? await client.sendVoidRequest(
                scope: .herdr,
                payload: HerdrScopeRequest.unwatchTranscript(terminal: terminal)
            )
            if self.transcriptWatchGuard.isCurrent(unwatchToken, for: terminal) {
                self.transcriptUnwatchTasks[terminal] = nil
            }
        }
        transcriptUnwatchTasks[terminal] = rpc
        await rpc.value
    }

    /// Matches Desktop `DEFAULT_ANSWER_MS` (150s) with 10s headroom so real `/btw` asks do not
    /// time out prematurely at the default 20s RPC timer.
    public static let sideChatRPCTimeoutSeconds: Double = 160

    public func cancelSideChat(requestId: String) async {
        await sendDetachedHerdrVoid(.cancelSideChat(input: HerdrSideChatCancelInput(requestId: requestId)))
    }

    public func closeSideChat(thread: String) async {
        await sendDetachedHerdrVoid(.closeSideChat(input: HerdrSideChatCloseInput(thread: thread)))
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
            let effective: BridgeConnectionStatus = credentials == nil ? .disconnected : status
            connectionStatus = effective
            if effective == .disconnected {
                resetSkillSuggestions()
            }
            projects.handleConnectionStatusChanged(effective)
        case .snapshot(let incoming):
            guard credentials != nil else { return }
            snapshot = incoming
            for terminal in incoming.terminals {
                recentlyCreatedTerminals.removeValue(forKey: terminal.address)
            }
            // Any host snapshot received after an optimistic scheduled-send write is authoritative:
            // if the schedule is still active, `incoming.scheduledSends` contains it; if dispatched
            // or cancelled remotely, removing the optimistic entry prevents stale resurrection.
            optimisticScheduledSends.removeAll()
            lastWireError = nil
        case .wireError(let detail):
            guard credentials != nil else { return }
            lastWireError = detail
        case .project(let projectEvent):
            guard credentials != nil else { return }
            projects.apply(projectEvent)
        case .skillSuggestion(let update):
            guard credentials != nil else { return }
            applySkillSuggestionUpdate(update)
        case .transcript, .livePreview, .replySuggestions, .stepSummary, .interaction, .attachEvent, .ptyFrame:
            break
        }
    }
}
#endif
