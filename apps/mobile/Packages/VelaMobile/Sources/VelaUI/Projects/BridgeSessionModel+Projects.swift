#if os(iOS)
import Foundation
import VelaProtocol

// MARK: - Projects Mobile Bridge RPCs (`scope: "projects"` + Worktree PR Status)

extension BridgeSessionModel {
    private static let projectLaunchTimeoutSeconds: Double = 45
    private static let projectRoutineTimeoutSeconds: Double = 60

    // MARK: - Project Lifecycle & Info

    public func listProjects(includeArchived: Bool? = nil) async throws -> [ProjectRecord] {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.listProjects(includeArchived: includeArchived),
            as: [ProjectRecord].self
        )
    }

    public func projectInfo(slug: String) async throws -> ProjectInfoResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.info(projectSlug: slug),
            as: ProjectInfoResult.self
        )
    }

    public func createProject(
        name: String,
        slug: String? = nil,
        goal: String? = nil,
        repos: [ProjectRepo]? = nil,
        engineDefaults: ProjectEngineDefaultsPatch? = nil,
        useAccountMemory: Bool? = nil,
        p2pEnabled: Bool? = nil,
        autoSleepIdleThreads: Bool? = nil,
        worktreeSetupScript: String? = nil,
        pinned: Bool? = nil
    ) async throws -> ProjectRecord {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.createProject(
                name: name,
                slug: slug,
                goal: goal,
                repos: repos,
                engineDefaults: engineDefaults,
                useAccountMemory: useAccountMemory,
                p2pEnabled: p2pEnabled,
                autoSleepIdleThreads: autoSleepIdleThreads,
                worktreeSetupScript: worktreeSetupScript,
                pinned: pinned
            ),
            as: ProjectRecord.self
        )
    }

    public func updateProject(slug: String, patch: ProjectUpdatePatch) async throws -> ProjectRecord {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.updateProject(projectSlug: slug, patch: patch),
            as: ProjectRecord.self
        )
    }

    public func archiveProject(slug: String) async throws -> ProjectRecord {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.archiveProject(projectSlug: slug),
            as: ProjectRecord.self
        )
    }

    public func unarchiveProject(slug: String) async throws -> ProjectRecord {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.unarchiveProject(projectSlug: slug),
            as: ProjectRecord.self
        )
    }

    // MARK: - Main Coordinator & Handoff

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

    // MARK: - Threads, Proposals, Approvals & Adoption

    public func listProjectThreadsWithProposals(slug: String) async throws -> ProjectThreadsWithProposalsResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.threads(projectSlug: slug, includeProposals: true),
            as: ProjectThreadsWithProposalsResult.self
        )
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

    public func dismissProposedThread(
        slug: String,
        proposalId: String,
        itemId: String? = nil
    ) async throws -> ProjectThreadProposal {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.dismissProposedThread(
                projectSlug: slug,
                proposalId: proposalId,
                itemId: itemId
            ),
            as: ProjectThreadProposal.self
        )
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

    public func readProjectThread(
        slug: String,
        threadId: String,
        limit: Int? = nil,
        includeScreen: Bool? = nil,
        fresh: Bool? = nil
    ) async throws -> ProjectReadThreadResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.read(
                projectSlug: slug,
                threadId: threadId,
                limit: limit,
                includeScreen: includeScreen,
                fresh: fresh
            ),
            as: ProjectReadThreadResult.self
        )
    }

    public func steerProjectThread(
        slug: String,
        threadId: String,
        text: String,
        force: Bool? = nil,
        wakeIfSleeping: Bool? = true
    ) async throws -> ProjectSteerThreadResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.steer(
                projectSlug: slug,
                threadId: threadId,
                text: text,
                force: force,
                wakeIfSleeping: wakeIfSleeping
            ),
            as: ProjectSteerThreadResult.self,
            timeoutSeconds: Self.projectLaunchTimeoutSeconds
        )
    }

    public func resolveProjectThread(slug: String, threadId: String) async throws -> ProjectThreadRef {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.resolve(projectSlug: slug, threadId: threadId),
            as: ProjectThreadRef.self
        )
    }

    public func getProjectThreadApproval(
        slug: String,
        threadId: String,
        probeUnreported: Bool? = nil
    ) async throws -> ProjectThreadApproval? {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.getApproval(
                projectSlug: slug,
                threadId: threadId,
                probeUnreported: probeUnreported
            ),
            as: ProjectThreadApproval?.self
        )
    }

    public func resolveProjectThreadApproval(
        slug: String,
        threadId: String,
        action: HerdrApprovalAction,
        expectedVersion: Int? = nil,
        promptFingerprint: String? = nil,
        expectedForegroundPid: Int? = nil,
        expectedTurn: Int? = nil,
        expectedPromptKey: String? = nil,
        allowUnreported: Bool? = nil
    ) async throws -> ProjectResolveApprovalResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.resolveApproval(
                projectSlug: slug,
                threadId: threadId,
                action: action,
                expectedVersion: expectedVersion,
                promptFingerprint: promptFingerprint,
                expectedForegroundPid: expectedForegroundPid,
                expectedTurn: expectedTurn,
                expectedPromptKey: expectedPromptKey,
                allowUnreported: allowUnreported
            ),
            as: ProjectResolveApprovalResult.self
        )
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

    public func sleepProjectThread(
        slug: String,
        threadId: String,
        manual: Bool? = true,
        reclaimZeroPty: Bool? = nil
    ) async throws -> ProjectSleepThreadResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.sleepThread(
                projectSlug: slug,
                threadId: threadId,
                manual: manual,
                reclaimZeroPty: reclaimZeroPty
            ),
            as: ProjectSleepThreadResult.self,
            timeoutSeconds: Self.projectLaunchTimeoutSeconds
        )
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

    // MARK: - Memory & Instructions

    public func readProjectInstructions(slug: String) async throws -> ProjectInstructionsReadResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.instructionsRead(projectSlug: slug),
            as: ProjectInstructionsReadResult.self
        )
    }

    public func writeProjectInstructions(slug: String, content: String) async throws -> ProjectInstructionsWriteResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.instructionsWrite(projectSlug: slug, content: content),
            as: ProjectInstructionsWriteResult.self
        )
    }

    public func listProjectMemory(
        slug: String,
        layer: ProjectMemoryLayer? = nil,
        includeAccount: Bool? = nil
    ) async throws -> [ProjectMemoryFileSummary] {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.memoryList(
                projectSlug: slug,
                layer: layer,
                includeAccount: includeAccount
            ),
            as: [ProjectMemoryFileSummary].self
        )
    }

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

    // MARK: - Library

    public func listProjectLibraryTree(
        slug: String,
        type: ProjectLibraryFileTypeFilter? = nil,
        sortBy: ProjectLibrarySortField? = nil,
        sortDir: ProjectLibrarySortDirection? = nil,
        includeLinkedContents: Bool? = true,
        maxDepth: Int? = 6
    ) async throws -> ProjectLibraryTreeResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.libraryListTree(
                projectSlug: slug,
                type: type,
                sortBy: sortBy,
                sortDir: sortDir,
                includeLinkedContents: includeLinkedContents,
                maxDepth: maxDepth
            ),
            as: ProjectLibraryTreeResult.self
        )
    }

    public func readProjectLibraryFile(
        slug: String,
        targetPath: String,
        offset: Int? = nil,
        maxBytes: Int? = ProjectsHelpers.defaultLibraryReadChunkBytes,
        linkedFolderId: String? = nil
    ) async throws -> ProjectLibraryReadFileResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.libraryReadFile(
                projectSlug: slug,
                targetPath: targetPath,
                offset: offset,
                maxBytes: maxBytes,
                linkedFolderId: linkedFolderId
            ),
            as: ProjectLibraryReadFileResult.self
        )
    }

    public func createProjectLibraryFolder(slug: String, relativePath: String) async throws -> ProjectLibraryNode {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.libraryCreateFolder(projectSlug: slug, relativePath: relativePath),
            as: ProjectLibraryNode.self
        )
    }

    public func removeProjectLibraryEntry(slug: String, targetPath: String) async throws -> ProjectRemovedResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.libraryRemoveEntry(projectSlug: slug, targetPath: targetPath),
            as: ProjectRemovedResult.self
        )
    }

    // MARK: - Cross-Project P2P Messaging

    public func sendProjectP2PNotify(
        fromSlug: String,
        toSlug: String,
        body: String
    ) async throws -> ProjectP2PDeliveryReceipt {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.messageNotify(
                fromProjectSlug: fromSlug,
                toProjectSlug: toSlug,
                body: body
            ),
            as: ProjectP2PDeliveryReceipt.self,
            timeoutSeconds: Self.projectLaunchTimeoutSeconds
        )
    }

    public func sendProjectP2PAsk(
        fromSlug: String,
        toSlug: String,
        body: String,
        timeoutMs: Int? = nil
    ) async throws -> ProjectP2PDeliveryReceipt {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.messageAsk(
                fromProjectSlug: fromSlug,
                toProjectSlug: toSlug,
                body: body,
                timeoutMs: timeoutMs
            ),
            as: ProjectP2PDeliveryReceipt.self,
            timeoutSeconds: Self.projectRoutineTimeoutSeconds
        )
    }

    public func listPendingP2PApprovals(slug: String? = nil) async throws -> [ProjectP2PApprovalRequest] {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.messageListPendingApprovals(projectSlug: slug),
            as: [ProjectP2PApprovalRequest].self
        )
    }

    public func resolveP2PApproval(
        approvalId: String,
        decision: ProjectP2PApprovalDecision
    ) async throws -> ProjectP2PResolveApprovalResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.messageResolveApproval(approvalId: approvalId, decision: decision),
            as: ProjectP2PResolveApprovalResult.self,
            timeoutSeconds: Self.projectLaunchTimeoutSeconds
        )
    }

    public func listP2PGrants(slug: String? = nil) async throws -> [ProjectP2PGrant] {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.messageListGrants(projectSlug: slug),
            as: [ProjectP2PGrant].self
        )
    }

    public func revokeP2PGrant(slugA: String, slugB: String) async throws -> ProjectRevokedResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.messageRevokeGrant(projectSlugA: slugA, projectSlugB: slugB),
            as: ProjectRevokedResult.self
        )
    }

    // MARK: - Routines

    public func listProjectRoutines(slug: String) async throws -> ProjectRoutinesListResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.routinesList(projectSlug: slug, includeRecentRuns: true),
            as: ProjectRoutinesListResult.self
        )
    }

    public func upsertProjectRoutine(
        slug: String,
        routine: ProjectRoutineUpsertInput
    ) async throws -> ProjectRoutine {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.routinesUpsert(projectSlug: slug, routine: routine),
            as: ProjectRoutine.self
        )
    }

    public func deleteProjectRoutine(slug: String, routineId: String) async throws -> ProjectDeletedResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.routinesDelete(projectSlug: slug, routineId: routineId),
            as: ProjectDeletedResult.self
        )
    }

    public func runProjectRoutineNow(slug: String, routineId: String) async throws -> ProjectRoutineRunRecord {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.routinesRunNow(projectSlug: slug, routineId: routineId),
            as: ProjectRoutineRunRecord.self,
            timeoutSeconds: Self.projectRoutineTimeoutSeconds
        )
    }

    // MARK: - Projects v3 Channel Messages, Subscriptions & Presence

    public func listProjectMessages(
        slug: String,
        target: String? = nil,
        limit: Int? = nil,
        beforeMessageId: String? = nil,
        aroundMessageId: String? = nil
    ) async throws -> ProjectMessagesPageResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.listMessages(
                projectSlug: slug,
                target: target,
                limit: limit,
                beforeMessageId: beforeMessageId,
                aroundMessageId: aroundMessageId
            ),
            as: ProjectMessagesPageResult.self
        )
    }

    public func sendProjectMessage(
        slug: String,
        target: String? = nil,
        content: String,
        quoteMessageId: String? = nil,
        attachedOutputs: [ProjectAttachedOutput]? = nil,
        attachments: [HerdrQueueAttachmentInput]? = nil
    ) async throws -> ProjectSendMessageResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.sendMessage(
                projectSlug: slug,
                target: target,
                content: content,
                quoteMessageId: quoteMessageId,
                attachedOutputs: attachedOutputs,
                attachments: attachments
            ),
            as: ProjectSendMessageResult.self,
            timeoutSeconds: Self.projectLaunchTimeoutSeconds,
            waitForReconnect: true
        )
    }

    public func listProjectSubscriptions(
        slug: String,
        threadId: String? = nil
    ) async throws -> ProjectSubscriptionsListResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.listSubscriptions(projectSlug: slug, threadId: threadId),
            as: ProjectSubscriptionsListResult.self
        )
    }

    public func setProjectPresenceView(
        slug: String,
        view: ProjectPresenceViewKind,
        threadId: String? = nil,
        hasMainDraft: Bool? = nil
    ) async throws -> ProjectPresenceViewResult {
        try await client.sendRequest(
            scope: .projects,
            payload: ProjectsScopeRequest.setPresenceView(
                projectSlug: slug,
                view: view,
                threadId: threadId,
                hasMainDraft: hasMainDraft
            ),
            as: ProjectPresenceViewResult.self
        )
    }

    // MARK: - Worktree PR / CI Badge (`scope: "herdr"`)

    public func getWorktreePrStatus(
        machine: String?,
        repoPath: String,
        branch: String?,
        refresh: Bool? = nil
    ) async throws -> HerdrWorktreePrStatus {
        try await client.sendRequest(
            scope: .herdr,
            payload: HerdrScopeRequest.getWorktreePrStatus(
                input: HerdrGetWorktreePrStatusInput(
                    machine: machine,
                    repoPath: repoPath,
                    branch: branch,
                    refresh: refresh
                )
            ),
            as: HerdrWorktreePrStatus.self
        )
    }
}
#endif
