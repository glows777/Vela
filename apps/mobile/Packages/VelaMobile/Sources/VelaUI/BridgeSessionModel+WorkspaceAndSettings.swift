#if os(iOS)
import Foundation
import VelaProtocol

// MARK: - Slice 6 Workspace Inspector, Bridge Notifications & Herdr Machine/Settings RPCs

extension BridgeSessionModel {
    private static let gitWriteTimeoutSeconds: Double = 60

    // MARK: Workspace Inspector (`scope: "workspace"`)

    public func workspaceGitStatus(target: WorkspaceInspectorTarget) async throws -> WorkspaceGitStatus {
        try await client.sendRequest(
            scope: .workspace,
            payload: WorkspaceScopeRequest.gitStatus(target: target),
            as: WorkspaceGitStatus.self
        )
    }

    public func workspaceGitDiff(
        target: WorkspaceInspectorTarget,
        options: WorkspaceDiffOptions
    ) async throws -> WorkspaceDiffPatch {
        try await client.sendRequest(
            scope: .workspace,
            payload: WorkspaceScopeRequest.gitDiff(target: target, options: options),
            as: WorkspaceDiffPatch.self
        )
    }

    public func workspaceStage(
        target: WorkspaceInspectorTarget,
        paths: WorkspaceStagePaths
    ) async throws -> WorkspaceGitStatus {
        try await client.sendRequest(
            scope: .workspace,
            payload: WorkspaceScopeRequest.stage(target: target, paths: paths),
            as: WorkspaceGitStatus.self
        )
    }

    public func workspaceUnstage(
        target: WorkspaceInspectorTarget,
        paths: WorkspaceStagePaths
    ) async throws -> WorkspaceGitStatus {
        try await client.sendRequest(
            scope: .workspace,
            payload: WorkspaceScopeRequest.unstage(target: target, paths: paths),
            as: WorkspaceGitStatus.self
        )
    }

    public func workspaceDiscard(
        target: WorkspaceInspectorTarget,
        path: String,
        untracked: Bool? = nil
    ) async throws -> WorkspaceGitStatus {
        try await client.sendRequest(
            scope: .workspace,
            payload: WorkspaceScopeRequest.discard(target: target, path: path, untracked: untracked),
            as: WorkspaceGitStatus.self
        )
    }

    public func workspaceCommit(
        target: WorkspaceInspectorTarget,
        message: String,
        stageAll: Bool? = nil
    ) async throws -> WorkspaceCommitResult {
        try await client.sendRequest(
            scope: .workspace,
            payload: WorkspaceScopeRequest.commit(target: target, message: message, stageAll: stageAll),
            as: WorkspaceCommitResult.self,
            timeoutSeconds: Self.gitWriteTimeoutSeconds
        )
    }

    public func workspacePush(target: WorkspaceInspectorTarget) async throws -> WorkspacePushResult {
        try await client.sendRequest(
            scope: .workspace,
            payload: WorkspaceScopeRequest.push(target: target),
            as: WorkspacePushResult.self,
            timeoutSeconds: Self.gitWriteTimeoutSeconds
        )
    }

    public func workspaceGitLog(
        target: WorkspaceInspectorTarget,
        limit: Int? = 50
    ) async throws -> WorkspaceCommitLog {
        try await client.sendRequest(
            scope: .workspace,
            payload: WorkspaceScopeRequest.gitLog(target: target, limit: limit),
            as: WorkspaceCommitLog.self
        )
    }

    public func workspaceCommitDetail(
        target: WorkspaceInspectorTarget,
        sha: String
    ) async throws -> WorkspaceCommitDetail {
        try await client.sendRequest(
            scope: .workspace,
            payload: WorkspaceScopeRequest.gitCommitDetail(target: target, sha: sha),
            as: WorkspaceCommitDetail.self
        )
    }

    public func workspaceCommitDiff(
        target: WorkspaceInspectorTarget,
        sha: String,
        path: String
    ) async throws -> WorkspaceDiffPatch {
        try await client.sendRequest(
            scope: .workspace,
            payload: WorkspaceScopeRequest.gitCommitDiff(target: target, sha: sha, path: path),
            as: WorkspaceDiffPatch.self
        )
    }

    public func workspaceListDir(
        target: WorkspaceInspectorTarget,
        dir: String? = nil
    ) async throws -> WorkspaceDirListing {
        try await client.sendRequest(
            scope: .workspace,
            payload: WorkspaceScopeRequest.listDir(target: target, dir: dir),
            as: WorkspaceDirListing.self
        )
    }

    public func workspaceSearchFiles(
        target: WorkspaceInspectorTarget,
        query: String
    ) async throws -> WorkspaceFileSearchResult {
        try await client.sendRequest(
            scope: .workspace,
            payload: WorkspaceScopeRequest.searchFiles(target: target, query: query),
            as: WorkspaceFileSearchResult.self
        )
    }

    public func workspaceReadFile(
        target: WorkspaceInspectorTarget,
        path: String
    ) async throws -> WorkspaceFilePreview {
        try await client.sendRequest(
            scope: .workspace,
            payload: WorkspaceScopeRequest.readFile(target: target, path: path),
            as: WorkspaceFilePreview.self
        )
    }

    // MARK: Host Bridge Info & Notifications (`scope: "bridge"`)

    public func getBridgeInfo() async throws -> BridgeInfo {
        try await client.sendRequest(
            scope: .bridge,
            payload: BridgeScopeRequest.getBridgeInfo,
            as: BridgeInfo.self
        )
    }

    public func getNotificationSettings() async throws -> BridgeNotificationSettings {
        try await client.sendRequest(
            scope: .bridge,
            payload: BridgeScopeRequest.getNotificationSettings,
            as: BridgeNotificationSettings.self
        )
    }

    public func saveNotificationSettings(
        _ patch: BridgeNotificationSettingsPatch
    ) async throws -> BridgeNotificationSettings {
        try await client.sendRequest(
            scope: .bridge,
            payload: BridgeScopeRequest.saveNotificationSettings(patch: patch),
            as: BridgeNotificationSettings.self
        )
    }

    public func testNotification(
        channel: BridgeNotificationChannel? = nil
    ) async throws -> BridgeTestNotificationResult {
        try await client.sendRequest(
            scope: .bridge,
            payload: BridgeScopeRequest.testNotification(channel: channel),
            as: BridgeTestNotificationResult.self,
            timeoutSeconds: 30
        )
    }

    // MARK: Herdr Remote Machines & Settings (`scope: "herdr"`)

    public func machineConnect(_ machine: String) async throws {
        try await client.sendVoidRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.machineConnect(machine: machine),
            timeoutSeconds: 30
        )
    }

    public func machineAdd(_ input: HerdrMachineAddInput) async throws {
        try await client.sendVoidRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.machineAdd(input: input),
            timeoutSeconds: 30
        )
    }

    public func machineRename(_ input: HerdrMachineRenameInput) async throws {
        try await client.sendVoidRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.machineRename(input: input)
        )
    }

    public func machineRm(_ machine: String) async throws {
        try await client.sendVoidRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.machineRm(machine: machine)
        )
    }

    public func getHerdrSettings() async throws -> HerdrSettings {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.getSettings,
            as: HerdrSettings.self
        )
    }

    public func saveHerdrSettings(_ patch: HerdrSettingsPatch) async throws -> HerdrSettings {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.saveSettings(patch: patch),
            as: HerdrSettings.self
        )
    }

    // MARK: Intelligent UI Host Compiler (`scope: "ui"`)

    public func compileIntelligentUi(
        source: String,
        streaming: Bool = false,
        mode: VelaUiCompileMode = .fenced,
        ptySoftWrap: Bool = false
    ) async throws -> VelaUiCompileResult {
        let includeRuntime = cachedIntelligentUiRuntime == nil
        let result = try await client.compileIntelligentUi(
            source: source,
            streaming: streaming,
            includeRuntime: includeRuntime,
            mode: mode,
            ptySoftWrap: ptySoftWrap
        )
        if let runtime = result.runtimeSource, !runtime.isEmpty {
            cachedIntelligentUiRuntime = runtime
        }
        return result
    }

    // MARK: Usage Stats & Live Quotas (`scope: "usage"`)

    public func usageGetStats(
        period: UsagePeriod? = nil,
        date: String? = nil,
        engine: UsageEngine? = nil,
        host: String? = nil,
        model: String? = nil
    ) async throws -> UsageStatsResponse {
        try await client.usageGetStats(
            period: period,
            date: date,
            engine: engine,
            host: host,
            model: model
        )
    }

    public func usageGetQuotas(force: Bool? = nil) async throws -> UsageQuotasResponse {
        try await client.usageGetQuotas(force: force)
    }

    public func usageRefresh(
        includeRemote: Bool? = nil,
        forceRemote: Bool? = nil
    ) async throws -> UsageRefreshResult {
        try await client.usageRefresh(
            includeRemote: includeRemote,
            forceRemote: forceRemote
        )
    }

    public func usageGetPreferences() async throws -> UsagePreferences {
        try await client.usageGetPreferences()
    }

    public func usageSetIncludedEngines(
        _ includedEngines: [String: Bool]
    ) async throws -> UsagePreferences {
        try await client.usageSetIncludedEngines(includedEngines)
    }
}

extension BridgeSessionModel: UsageRPCTransport {
    public var isUsageTransportConnected: Bool {
        connectionStatus.isConnected
    }
}
#endif
