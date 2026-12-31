#if os(iOS)
import Foundation
import VelaProtocol

// MARK: - Stateful Projects Mobile Bridge RPCs (`scope: "projects"`)
// Stateless Projects & Worktree PR RPC methods are generated onto `BridgeRPCClientHost`
// in `ProjectsProtocol.generated.swift` and `HerdrProtocol.generated.swift`.

extension BridgeSessionModel {
    private static let projectLaunchTimeoutSeconds: Double = 45
    private static let projectRoutineTimeoutSeconds: Double = 60

    // MARK: - Stateful Launch / Spawn / Adopt / Wake (Update `recentlyCreatedTerminals`)

    public func launchProjectMain(
        slug: String,
        title: String? = nil,
        engineOverride: ProjectEngineTargetPatch? = nil,
        initialPrompt: String? = nil,
        bypassPermissions: Bool? = nil
    ) async throws -> ProjectLaunchMainResult {
        let result: ProjectLaunchMainResult = try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.launchMain(
                projectSlug: slug,
                title: title,
                engineOverride: engineOverride,
                initialPrompt: initialPrompt,
                bypassPermissions: bypassPermissions
            ),
            as: ProjectLaunchMainResult.self,
            timeoutSeconds: Self.projectLaunchTimeoutSeconds
        )
        recentlyCreatedTerminals[result.terminal.address] = result.terminal
        return result
    }

    public func handoffProjectMain(
        slug: String,
        engine: ProjectEngineId? = nil,
        model: String? = nil,
        effort: String? = nil,
        reason: String? = nil,
        title: String? = nil,
        deliveryMode: String? = nil
    ) async throws -> ProjectHandoffMainResult {
        let result: ProjectHandoffMainResult = try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.handoff(
                projectSlug: slug,
                engine: engine,
                model: model,
                effort: effort,
                reason: reason,
                title: title,
                deliveryMode: deliveryMode
            ),
            as: ProjectHandoffMainResult.self,
            timeoutSeconds: Self.projectLaunchTimeoutSeconds
        )
        recentlyCreatedTerminals[result.launched.terminal.address] = result.launched.terminal
        return result
    }

    public func startProposedThread(
        slug: String,
        proposalId: String,
        itemId: String,
        overrides: ProjectStartProposedOverrides? = nil
    ) async throws -> ProjectStartProposedThreadResult {
        let result: ProjectStartProposedThreadResult = try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.startProposedThread(
                projectSlug: slug,
                proposalId: proposalId,
                itemId: itemId,
                overrides: overrides
            ),
            as: ProjectStartProposedThreadResult.self,
            timeoutSeconds: Self.projectLaunchTimeoutSeconds
        )
        recentlyCreatedTerminals[result.launched.terminal.address] = result.launched.terminal
        return result
    }

    public func startAllProposedThreads(
        slug: String,
        proposalId: String,
        overrides: ProjectStartProposedOverrides? = nil
    ) async throws -> ProjectStartAllProposedThreadsResult {
        let result: ProjectStartAllProposedThreadsResult = try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.startAllProposedThreads(
                projectSlug: slug,
                proposalId: proposalId,
                overrides: overrides
            ),
            as: ProjectStartAllProposedThreadsResult.self,
            timeoutSeconds: Self.projectRoutineTimeoutSeconds
        )
        for launched in result.started {
            recentlyCreatedTerminals[launched.terminal.address] = launched.terminal
        }
        return result
    }

    public func spawnProjectThread(
        slug: String,
        title: String,
        repoId: String? = nil,
        repoPath: String? = nil,
        machine: String? = nil,
        branchName: String? = nil,
        baseRef: String? = nil,
        engineOverride: ProjectEngineTargetPatch? = nil,
        initialPrompt: String? = nil,
        runSetupScript: Bool? = nil,
        bypassPermissions: Bool? = nil
    ) async throws -> ProjectLaunchWorkerThreadResult {
        let result: ProjectLaunchWorkerThreadResult = try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.spawn(
                projectSlug: slug,
                title: title,
                repoId: repoId,
                repoPath: repoPath,
                machine: machine,
                branchName: branchName,
                baseRef: baseRef,
                engineOverride: engineOverride,
                initialPrompt: initialPrompt,
                runSetupScript: runSetupScript,
                bypassPermissions: bypassPermissions
            ),
            as: ProjectLaunchWorkerThreadResult.self,
            timeoutSeconds: Self.projectLaunchTimeoutSeconds
        )
        recentlyCreatedTerminals[result.terminal.address] = result.terminal
        return result
    }

    public func adoptTerminalToProject(
        slug: String,
        terminalAddress: String,
        title: String? = nil,
        repoId: String? = nil
    ) async throws -> ProjectAdoptTerminalResult {
        let result: ProjectAdoptTerminalResult = try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.adoptTerminal(
                projectSlug: slug,
                terminalAddress: terminalAddress,
                title: title,
                repoId: repoId
            ),
            as: ProjectAdoptTerminalResult.self,
            timeoutSeconds: Self.projectLaunchTimeoutSeconds
        )
        recentlyCreatedTerminals[result.terminal.address] = result.terminal
        return result
    }

    public func wakeProjectThread(slug: String, threadId: String) async throws -> ProjectWakeThreadResult {
        let result: ProjectWakeThreadResult = try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.wakeThread(projectSlug: slug, threadId: threadId),
            as: ProjectWakeThreadResult.self,
            timeoutSeconds: Self.projectLaunchTimeoutSeconds
        )
        if case .woken(_, _, let terminal) = result {
            recentlyCreatedTerminals[terminal.address] = terminal
        }
        return result
    }

    // MARK: - Layer-Aware Memory Helpers (`layer == .account` omits `projectSlug`)

    public func readProjectMemory(
        slug: String?,
        layer: ProjectMemoryLayer,
        filename: String,
        touchReadAt: Bool? = nil
    ) async throws -> ProjectMemoryFileDetail? {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.memoryRead(
                projectSlug: layer == .project ? slug : nil,
                layer: layer,
                filename: filename,
                touchReadAt: touchReadAt
            ),
            as: ProjectMemoryFileDetail?.self
        )
    }

    public func quickAddProjectMemory(
        slug: String?,
        layer: ProjectMemoryLayer = .project,
        text: String,
        name: String? = nil,
        description: String? = nil,
        type: ProjectMemoryType? = nil,
        sourceThreadId: String? = nil
    ) async throws -> ProjectMemoryEntry {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.memoryQuickAdd(
                projectSlug: layer == .project ? slug : nil,
                layer: layer,
                text: text,
                name: name,
                description: description,
                type: type,
                sourceThreadId: sourceThreadId
            ),
            as: ProjectMemoryEntry.self
        )
    }

    public func deleteProjectMemory(
        slug: String?,
        layer: ProjectMemoryLayer,
        filename: String
    ) async throws -> ProjectDeletedResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.memoryDelete(
                projectSlug: layer == .project ? slug : nil,
                layer: layer,
                filename: filename
            ),
            as: ProjectDeletedResult.self
        )
    }
}
#endif
