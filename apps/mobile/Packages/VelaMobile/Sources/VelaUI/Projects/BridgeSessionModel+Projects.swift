#if os(iOS)
import Foundation
import VelaProtocol

// MARK: - Stateful Projects Mobile Bridge RPCs (`scope: "projects"`)
// Stateless Projects & Worktree PR RPC methods are generated onto `BridgeRPCClientHost`
// in `ProjectsProtocol.generated.swift` and `HerdrProtocol.generated.swift`.

extension BridgeSessionModel {
    private static let projectLaunchTimeoutSeconds: Double = 45
    private static let projectRoutineTimeoutSeconds: Double = 60

    private func sendProjectRequest<R: Decodable & Sendable>(
        _ payload: ProjectsScopeRequest,
        timeoutSeconds: Double? = nil,
        createdTerminals: (R) -> [HerdrTerminal] = { _ in [] }
    ) async throws -> R {
        let result: R = if let timeoutSeconds {
            try await client.sendRequest(scope: .projects, payload: payload, as: R.self, timeoutSeconds: timeoutSeconds)
        } else {
            try await client.sendRequest(scope: .projects, payload: payload, as: R.self)
        }
        for terminal in createdTerminals(result) {
            recentlyCreatedTerminals[terminal.address] = terminal
        }
        return result
    }

    // MARK: - Stateful Launch / Spawn / Adopt (Update `recentlyCreatedTerminals`)

    public func launchProjectMain(
        slug: String, title: String? = nil, engineOverride: ProjectEngineTargetPatch? = nil,
        initialPrompt: String? = nil, bypassPermissions: Bool? = nil
    ) async throws -> ProjectLaunchMainResult {
        try await sendProjectRequest(
            .launchMain(projectSlug: slug, title: title, engineOverride: engineOverride, initialPrompt: initialPrompt, bypassPermissions: bypassPermissions),
            timeoutSeconds: Self.projectLaunchTimeoutSeconds
        ) { [$0.terminal] }
    }

    public func handoffProjectMain(
        slug: String, engine: ProjectEngineId? = nil, model: String? = nil, effort: String? = nil,
        reason: String? = nil, title: String? = nil, deliveryMode: String? = nil
    ) async throws -> ProjectHandoffMainResult {
        try await sendProjectRequest(
            .handoff(projectSlug: slug, engine: engine, model: model, effort: effort, reason: reason, title: title, deliveryMode: deliveryMode),
            timeoutSeconds: Self.projectLaunchTimeoutSeconds
        ) { [$0.launched.terminal] }
    }

    public func startProposedThread(
        slug: String, proposalId: String, itemId: String, overrides: ProjectStartProposedOverrides? = nil
    ) async throws -> ProjectStartProposedThreadResult {
        try await sendProjectRequest(
            .startProposedThread(projectSlug: slug, proposalId: proposalId, itemId: itemId, overrides: overrides),
            timeoutSeconds: Self.projectLaunchTimeoutSeconds
        ) { [$0.launched.terminal] }
    }

    public func startAllProposedThreads(
        slug: String, proposalId: String, overrides: ProjectStartProposedOverrides? = nil
    ) async throws -> ProjectStartAllProposedThreadsResult {
        try await sendProjectRequest(
            .startAllProposedThreads(projectSlug: slug, proposalId: proposalId, overrides: overrides),
            timeoutSeconds: Self.projectRoutineTimeoutSeconds
        ) { $0.started.map(\.terminal) }
    }

    public func spawnProjectThread(
        slug: String, title: String, repoId: String? = nil, repoPath: String? = nil, machine: String? = nil,
        branchName: String? = nil, baseRef: String? = nil, engineOverride: ProjectEngineTargetPatch? = nil,
        initialPrompt: String? = nil, runSetupScript: Bool? = nil, bypassPermissions: Bool? = nil
    ) async throws -> ProjectLaunchWorkerThreadResult {
        try await sendProjectRequest(
            .spawn(projectSlug: slug, title: title, repoId: repoId, repoPath: repoPath, machine: machine,
                   branchName: branchName, baseRef: baseRef, engineOverride: engineOverride,
                   initialPrompt: initialPrompt, runSetupScript: runSetupScript, bypassPermissions: bypassPermissions),
            timeoutSeconds: Self.projectLaunchTimeoutSeconds
        ) { [$0.terminal] }
    }

    public func adoptTerminalToProject(
        slug: String, terminalAddress: String, title: String? = nil, repoId: String? = nil
    ) async throws -> ProjectAdoptTerminalResult {
        try await sendProjectRequest(
            .adoptTerminal(projectSlug: slug, terminalAddress: terminalAddress, title: title, repoId: repoId),
            timeoutSeconds: Self.projectLaunchTimeoutSeconds
        ) { [$0.terminal] }
    }

    // MARK: - Layer-Aware Memory Helpers (`layer == .account` omits `projectSlug`)

    public func readProjectMemory(slug: String?, layer: ProjectMemoryLayer, filename: String, touchReadAt: Bool? = nil) async throws -> ProjectMemoryFileDetail? {
        try await sendProjectRequest(.memoryRead(projectSlug: layer == .project ? slug : nil, layer: layer, filename: filename, touchReadAt: touchReadAt))
    }

    public func quickAddProjectMemory(
        slug: String?, layer: ProjectMemoryLayer = .project, text: String,
        name: String? = nil, description: String? = nil, type: ProjectMemoryType? = nil, sourceThreadId: String? = nil
    ) async throws -> ProjectMemoryEntry {
        try await sendProjectRequest(.memoryQuickAdd(projectSlug: layer == .project ? slug : nil, layer: layer, text: text, name: name, description: description, type: type, sourceThreadId: sourceThreadId))
    }

    public func deleteProjectMemory(slug: String?, layer: ProjectMemoryLayer, filename: String) async throws -> ProjectDeletedResult {
        try await sendProjectRequest(.memoryDelete(projectSlug: layer == .project ? slug : nil, layer: layer, filename: filename))
    }
}
#endif
