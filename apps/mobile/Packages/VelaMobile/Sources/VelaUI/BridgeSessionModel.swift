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
public final class BridgeSessionModel {
    public typealias HealthVerifier = @Sendable (BridgeEndpoint, String) async throws -> BridgeHealthResponse

    private static let appearanceKey = "vela.monoAppearance"
    private static let textSizeKey = "vela.chatTextSize"
    private static let sidebarSortKey = "vela.herdr.sidebarSort"

    private let credentialStore: any BridgeCredentialStore
    let client: BridgeClient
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
    internal var recentlyCreatedTerminals: [String: HerdrTerminal] = [:]
    internal var optimisticScheduledSends: [String: HerdrScheduledSend] = [:]
    private var transcriptWatchGeneration: [String: UInt64] = [:]
    private var transcriptUnwatchTasks: [String: Task<Void, Never>] = [:]
    public internal(set) var cachedIntelligentUiRuntime: String?
    public let intelligentUiHandoff = IntelligentUISandboxHandoff()
    public let projects = ProjectsSessionModel()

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
        self.recentlyCreatedTerminals.removeAll()
        self.projects.reset()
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
        guard phase == .active, credentials != nil else { return }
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
        recentlyCreatedTerminals.removeAll()
        optimisticScheduledSends.removeAll()
        projects.reset()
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

    public func runAgent(_ input: HerdrRunInput) async throws -> HerdrTerminal {
        let created: HerdrTerminal = try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.run(input: input),
            as: HerdrTerminal.self
        )
        recentlyCreatedTerminals[created.address] = created
        return created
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

    public func renameTerminal(_ address: String, title: String) async throws -> HerdrTerminal {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.rename(terminal: address, title: title),
            as: HerdrTerminal.self
        )
    }

    public func setPinned(_ address: String, pinned: Bool) async throws -> HerdrTerminal {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.setPinned(terminal: address, pinned: pinned),
            as: HerdrTerminal.self
        )
    }

    public func markSeen(_ address: String, again: Bool? = nil) async throws {
        try await client.sendVoidRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.markSeen(terminal: address, again: again)
        )
    }

    public func markUnread(_ address: String) async throws {
        try await client.sendVoidRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.markUnread(terminal: address)
        )
    }

    public func interruptTerminal(_ address: String, timeout: Int? = nil) async throws -> HerdrInterruptResult {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.interrupt(terminal: address, timeout: timeout),
            as: HerdrInterruptResult.self
        )
    }

    public func setActiveTerminal(_ address: String?) async {
        guard connectionStatus.isConnected else { return }
        let client = self.client
        // Run inside an unstructured Task so cancellation from `.task(id:)` teardown
        // or backgrounding still transmits `setActiveTerminal(nil)` to unblock push alerts.
        let rpc = Task {
            try? await client.sendVoidRequest(
                scope: .herdr,
                payload: HerdrScopeRequest.setActiveTerminal(terminal: address)
            )
        }
        await rpc.value
    }

    public func attachTerminal(streamId: String, options: HerdrAttachOptions) async throws -> HerdrAttachInfo {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.attach(streamId: streamId, opts: options),
            as: HerdrAttachInfo.self
        )
    }

    public func detachTerminal(streamId: String) async {
        let client = self.client
        // Run inside an unstructured Task so SwiftUI `.task(id:)` cancellation does not abort
        // `herdr.detach` via `Task.checkCancellation()` inside `BridgeClient.sendRawRequest`.
        let rpc = Task {
            try? await client.sendVoidRequest(
                scope: .herdr,
                payload: HerdrScopeRequest.detach(streamId: streamId)
            )
        }
        await rpc.value
    }

    public func sendAttachControl(_ control: HerdrAttachControl) async throws {
        try await client.sendAttachControl(control)
    }

    public func sendPTYInput(streamId: String, data: Data, automatic: Bool = false) async throws {
        let frame = PTYFrame(kind: automatic ? .ptyAutoIn : .ptyIn, streamId: streamId, payload: data)
        try await client.sendPTYFrame(frame)
    }

    // MARK: - Structured Chat, Approvals, Model Control, Slash & Side Chat RPCs (Slice 5)

    public func cancelPendingSendWaits() async {
        await client.cancelPendingSendWaits()
    }

    public func sendMessage(
        terminal: String,
        text: String,
        opts: HerdrSendOptions? = nil
    ) async throws -> HerdrSendResult {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.send(terminal: terminal, text: text, opts: opts),
            as: HerdrSendResult.self,
            waitForReconnect: true
        )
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
        let next = (transcriptWatchGeneration[terminal] ?? 0) &+ 1
        transcriptWatchGeneration[terminal] = next
        return next
    }

    public func getTranscript(
        terminal: String,
        watch: Bool = true,
        watchToken: UInt64? = nil
    ) async throws -> HerdrTranscriptState<ChatMessage> {
        let activeToken: UInt64?
        if watch {
            if let watchToken {
                activeToken = watchToken
            } else {
                activeToken = claimTranscriptWatchToken(terminal: terminal)
            }
            if let pendingUnwatch = transcriptUnwatchTasks[terminal] {
                await pendingUnwatch.value
                try Task.checkCancellation()
            }
            if let activeToken, transcriptWatchGeneration[terminal] != activeToken {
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
        if let expectedToken, transcriptWatchGeneration[terminal] != expectedToken {
            return
        }
        let unwatchGen = claimTranscriptWatchToken(terminal: terminal)
        let previousUnwatch = transcriptUnwatchTasks[terminal]
        let client = self.client
        let rpc = Task { @MainActor [weak self] in
            if let previousUnwatch {
                await previousUnwatch.value
            }
            guard let self, self.transcriptWatchGeneration[terminal] == unwatchGen else {
                return
            }
            try? await client.sendVoidRequest(
                scope: .herdr,
                payload: HerdrScopeRequest.unwatchTranscript(terminal: terminal)
            )
            if self.transcriptWatchGeneration[terminal] == unwatchGen {
                self.transcriptUnwatchTasks[terminal] = nil
            }
        }
        transcriptUnwatchTasks[terminal] = rpc
        await rpc.value
    }

    public func loadEarlierTranscript(terminal: String) async throws -> HerdrTranscriptState<ChatMessage> {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.loadEarlierTranscript(terminal: terminal),
            as: HerdrTranscriptState<ChatMessage>.self
        )
    }

    public func listTranscriptCandidates(terminal: String) async throws -> [HerdrTranscriptCandidate] {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.listTranscriptCandidates(terminal: terminal),
            as: [HerdrTranscriptCandidate].self
        )
    }

    public func bindTranscript(
        terminal: String,
        sessionId: String,
        path: String
    ) async throws -> HerdrTranscriptState<ChatMessage> {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.bindTranscript(terminal: terminal, sessionId: sessionId, path: path),
            as: HerdrTranscriptState<ChatMessage>.self
        )
    }

    public func getApproval(
        terminal: String,
        probeUnreported: Bool? = nil
    ) async throws -> HerdrApprovalSnapshot? {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.getApproval(terminal: terminal, probeUnreported: probeUnreported),
            as: HerdrApprovalSnapshot?.self
        )
    }

    public func resolveApproval(_ input: HerdrResolveApprovalInput) async throws -> HerdrResolveApprovalResult {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.resolveApproval(input: input),
            as: HerdrResolveApprovalResult.self
        )
    }

    public func getModelControl(terminal: String, refresh: Bool = false) async throws -> HerdrModelState? {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.getModelControl(terminal: terminal, refresh: refresh),
            as: HerdrModelState?.self
        )
    }

    public func applyModelChange(_ input: HerdrModelChangeInput) async throws -> HerdrModelChangeResult {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.applyModelChange(input: input),
            as: HerdrModelChangeResult.self
        )
    }

    public func listCommands(terminal: String) async throws -> [HerdrSlashCommand] {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.listCommands(terminal: terminal),
            as: [HerdrSlashCommand].self
        )
    }

    /// Matches Desktop `DEFAULT_ANSWER_MS` (150s) with 10s headroom so real `/btw` asks do not
    /// time out prematurely at the default 20s RPC timer.
    public static let sideChatRPCTimeoutSeconds: Double = 160

    public func askSideChat(
        _ input: HerdrSideChatAskInput,
        timeoutSeconds: Double = BridgeSessionModel.sideChatRPCTimeoutSeconds
    ) async throws -> HerdrSideChatAskResult {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.askSideChat(input: input),
            as: HerdrSideChatAskResult.self,
            timeoutSeconds: timeoutSeconds
        )
    }

    public func cancelSideChat(requestId: String) async {
        let client = self.client
        let rpc = Task {
            try? await client.sendVoidRequest(
                scope: .herdr,
                payload: HerdrScopeRequest.cancelSideChat(input: HerdrSideChatCancelInput(requestId: requestId))
            )
        }
        await rpc.value
    }

    public func closeSideChat(thread: String) async {
        let client = self.client
        let rpc = Task {
            try? await client.sendVoidRequest(
                scope: .herdr,
                payload: HerdrScopeRequest.closeSideChat(input: HerdrSideChatCloseInput(thread: thread))
            )
        }
        await rpc.value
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
        case .transcript, .livePreview, .replySuggestions, .stepSummary, .attachEvent, .ptyFrame:
            break
        }
    }
}
#endif
