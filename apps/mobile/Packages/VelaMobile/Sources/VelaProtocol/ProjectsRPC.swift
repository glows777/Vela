import Foundation

// MARK: - Projects v2 RPC Wire Requests (`scope: "projects"`)
// Mirrors `apps/desktop/src/shared/protocol/projects-contract.ts` and
// `apps/desktop/src/shared/protocol/projects-schemas.ts` for all mobile-safe
// Bridge-exposed RPCs (intentionally excludes `local-electron-only` operations).

public struct ProjectEngineTargetPatch: Encodable, Sendable, Equatable {
    public var engine: ProjectEngineId?
    public var model: String?
    public var effort: String?

    public init(engine: ProjectEngineId? = nil, model: String? = nil, effort: String? = nil) {
        self.engine = engine
        self.model = model
        self.effort = effort
    }
}

public struct ProjectEngineDefaultsPatch: Encodable, Sendable, Equatable {
    public var coordinator: ProjectEngineTarget?
    public var defaultThread: ProjectEngineTarget?

    public init(coordinator: ProjectEngineTarget? = nil, defaultThread: ProjectEngineTarget? = nil) {
        self.coordinator = coordinator
        self.defaultThread = defaultThread
    }
}

public struct ProjectUpdatePatch: Encodable, Sendable, Equatable {
    public var name: String?
    public var goal: String?
    public var repos: [ProjectRepo]?
    public var engineDefaults: ProjectEngineDefaultsPatch?
    public var useAccountMemory: Bool?
    public var p2pEnabled: Bool?
    public var autoSleepIdleThreads: Bool?
    public var worktreeSetupScript: String?
    public var pinned: Bool?
    public var archived: Bool?

    public init(
        name: String? = nil,
        goal: String? = nil,
        repos: [ProjectRepo]? = nil,
        engineDefaults: ProjectEngineDefaultsPatch? = nil,
        useAccountMemory: Bool? = nil,
        p2pEnabled: Bool? = nil,
        autoSleepIdleThreads: Bool? = nil,
        worktreeSetupScript: String? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil
    ) {
        self.name = name
        self.goal = goal
        self.repos = repos
        self.engineDefaults = engineDefaults
        self.useAccountMemory = useAccountMemory
        self.p2pEnabled = p2pEnabled
        self.autoSleepIdleThreads = autoSleepIdleThreads
        self.worktreeSetupScript = worktreeSetupScript
        self.pinned = pinned
        self.archived = archived
    }
}

public struct ProjectProposeThreadItemInput: Encodable, Sendable, Equatable {
    public var id: String?
    public var title: String
    public var prompt: String?
    public var repoId: String?
    public var repoPath: String?
    public var machine: String?
    public var branchName: String?
    public var baseRef: String?
    public var engine: ProjectEngineTarget?

    public init(
        id: String? = nil,
        title: String,
        prompt: String? = nil,
        repoId: String? = nil,
        repoPath: String? = nil,
        machine: String? = nil,
        branchName: String? = nil,
        baseRef: String? = nil,
        engine: ProjectEngineTarget? = nil
    ) {
        self.id = id
        self.title = title
        self.prompt = prompt
        self.repoId = repoId
        self.repoPath = repoPath
        self.machine = machine
        self.branchName = branchName
        self.baseRef = baseRef
        self.engine = engine
    }
}

public struct ProjectStartProposedOverrides: Encodable, Sendable, Equatable {
    public var repoId: String?
    public var branchName: String?
    public var baseRef: String?
    public var engineOverride: ProjectEngineTargetPatch?
    public var notifyMain: Bool?
    public var runSetupScript: Bool?
    public var bypassPermissions: Bool?

    public init(
        repoId: String? = nil,
        branchName: String? = nil,
        baseRef: String? = nil,
        engineOverride: ProjectEngineTargetPatch? = nil,
        notifyMain: Bool? = nil,
        runSetupScript: Bool? = nil,
        bypassPermissions: Bool? = nil
    ) {
        self.repoId = repoId
        self.branchName = branchName
        self.baseRef = baseRef
        self.engineOverride = engineOverride
        self.notifyMain = notifyMain
        self.runSetupScript = runSetupScript
        self.bypassPermissions = bypassPermissions
    }
}

public struct ProjectRoutineUpsertInput: Encodable, Sendable, Equatable {
    public var id: String?
    public var name: String
    public var prompt: String
    public var enabled: Bool
    public var trigger: ProjectRoutineTrigger
    public var engine: ProjectEngineTarget?
    public var target: ProjectRoutineTarget?
    public var notifyMain: Bool?

    public init(
        id: String? = nil,
        name: String,
        prompt: String,
        enabled: Bool = true,
        trigger: ProjectRoutineTrigger,
        engine: ProjectEngineTarget? = nil,
        target: ProjectRoutineTarget? = nil,
        notifyMain: Bool? = nil
    ) {
        self.id = id
        self.name = name
        self.prompt = prompt
        self.enabled = enabled
        self.trigger = trigger
        self.engine = engine
        self.target = target
        self.notifyMain = notifyMain
    }
}

/// Locked `scope: "projects"` RPC requests for Mobile Bridge clients.
public enum ProjectsScopeRequest: Encodable, Sendable, Equatable {
    case info(projectSlug: String)
    case listProjects(includeArchived: Bool? = nil)
    case createProject(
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
    )
    case updateProject(projectSlug: String, patch: ProjectUpdatePatch)
    case archiveProject(projectSlug: String)
    case unarchiveProject(projectSlug: String)
    case launchMain(
        projectSlug: String,
        title: String? = nil,
        engineOverride: ProjectEngineTargetPatch? = nil,
        initialPrompt: String? = nil,
        bypassPermissions: Bool? = nil
    )
    case threads(projectSlug: String, includeProposals: Bool? = nil)
    case propose(
        projectSlug: String,
        proposals: [ProjectProposeThreadItemInput],
        summary: String? = nil,
        createdByThreadId: String? = nil
    )
    case startProposedThread(
        projectSlug: String,
        proposalId: String,
        itemId: String,
        overrides: ProjectStartProposedOverrides? = nil
    )
    case dismissProposedThread(projectSlug: String, proposalId: String, itemId: String? = nil)
    case startAllProposedThreads(
        projectSlug: String,
        proposalId: String,
        overrides: ProjectStartProposedOverrides? = nil
    )
    case spawn(
        projectSlug: String,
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
    )
    case read(
        projectSlug: String,
        threadId: String,
        limit: Int? = nil,
        includeScreen: Bool? = nil,
        fresh: Bool? = nil
    )
    case steer(
        projectSlug: String,
        threadId: String,
        text: String,
        force: Bool? = nil,
        wakeIfSleeping: Bool? = nil
    )
    case resolve(projectSlug: String, threadId: String)
    case getApproval(projectSlug: String, threadId: String, probeUnreported: Bool? = nil)
    case resolveApproval(
        projectSlug: String,
        threadId: String,
        action: HerdrApprovalAction,
        expectedVersion: Int? = nil,
        promptFingerprint: String? = nil,
        expectedForegroundPid: Int? = nil,
        expectedTurn: Int? = nil,
        expectedPromptKey: String? = nil,
        allowUnreported: Bool? = nil
    )
    case adoptTerminal(
        projectSlug: String,
        terminalAddress: String,
        title: String? = nil,
        repoId: String? = nil
    )
    case sleepThread(
        projectSlug: String,
        threadId: String,
        manual: Bool? = nil,
        reclaimZeroPty: Bool? = nil
    )
    case wakeThread(projectSlug: String, threadId: String)

    // Memory sub-actions
    case memoryList(
        projectSlug: String? = nil,
        layer: ProjectMemoryLayer? = nil,
        includeAccount: Bool? = nil
    )
    case memoryRead(
        projectSlug: String? = nil,
        layer: ProjectMemoryLayer? = nil,
        filename: String,
        touchReadAt: Bool? = nil
    )
    case memorySearch(
        projectSlug: String? = nil,
        layer: ProjectMemoryLayer? = nil,
        query: String,
        topK: Int? = nil,
        includeAccount: Bool? = nil
    )
    case memorySave(
        projectSlug: String? = nil,
        layer: ProjectMemoryLayer? = nil,
        name: String,
        description: String? = nil,
        type: ProjectMemoryType,
        content: String,
        filename: String? = nil,
        sourceThreadId: String? = nil,
        sources: [String]? = nil
    )
    case memoryQuickAdd(
        projectSlug: String? = nil,
        layer: ProjectMemoryLayer? = nil,
        text: String,
        name: String? = nil,
        description: String? = nil,
        type: ProjectMemoryType? = nil,
        sourceThreadId: String? = nil
    )
    case memoryDelete(
        projectSlug: String? = nil,
        layer: ProjectMemoryLayer? = nil,
        filename: String
    )
    case memoryLint(
        projectSlug: String? = nil,
        layer: ProjectMemoryLayer? = nil,
        includeAccount: Bool? = nil
    )
    case memoryDream(
        projectSlug: String? = nil,
        layer: ProjectMemoryLayer? = nil,
        dryRun: Bool? = nil
    )

    // Library sub-actions (mobile-safe only; inline content uploads only)
    case libraryListTree(
        projectSlug: String,
        type: ProjectLibraryFileTypeFilter? = nil,
        sortBy: ProjectLibrarySortField? = nil,
        sortDir: ProjectLibrarySortDirection? = nil,
        includeLinkedContents: Bool? = nil,
        maxDepth: Int? = nil
    )
    case libraryUpload(
        projectSlug: String,
        relativePath: String,
        content: String,
        encoding: ProjectLibraryEncoding? = nil,
        overwrite: Bool? = nil
    )
    case libraryCreateFolder(projectSlug: String, relativePath: String)
    case libraryRegisterArtifact(
        projectSlug: String,
        relativePath: String,
        content: String,
        encoding: ProjectLibraryEncoding? = nil,
        sourceThreadId: String,
        sourceThreadTitle: String? = nil,
        description: String? = nil,
        overwrite: Bool? = nil
    )
    case libraryReadFile(
        projectSlug: String,
        targetPath: String,
        offset: Int? = nil,
        maxBytes: Int? = nil,
        linkedFolderId: String? = nil
    )
    case libraryRemoveEntry(projectSlug: String, targetPath: String)

    // Cross-project P2P messaging & 3-button approvals
    case messageNotify(
        fromProjectSlug: String,
        toProjectSlug: String,
        body: String,
        correlationId: String? = nil,
        hop: Int? = nil,
        fromThreadId: String? = nil
    )
    case messageAsk(
        fromProjectSlug: String,
        toProjectSlug: String,
        body: String,
        correlationId: String? = nil,
        hop: Int? = nil,
        timeoutMs: Int? = nil,
        fromThreadId: String? = nil
    )
    case messageReply(
        fromProjectSlug: String,
        correlationId: String,
        body: String,
        fromThreadId: String? = nil
    )
    case messageListPendingApprovals(projectSlug: String? = nil)
    case messageResolveApproval(approvalId: String, decision: ProjectP2PApprovalDecision)
    case messageListGrants(projectSlug: String? = nil)
    case messageRevokeGrant(projectSlugA: String, projectSlugB: String)

    // Routines
    case routinesList(projectSlug: String, includeRecentRuns: Bool? = nil)
    case routinesUpsert(projectSlug: String, routine: ProjectRoutineUpsertInput)
    case routinesDelete(projectSlug: String, routineId: String)
    case routinesRunNow(projectSlug: String, routineId: String)

    // Handoff & instructions
    case handoff(
        projectSlug: String,
        engine: ProjectEngineId? = nil,
        model: String? = nil,
        effort: String? = nil,
        reason: String? = nil,
        title: String? = nil,
        deliveryMode: String? = nil
    )
    case instructionsRead(projectSlug: String)
    case instructionsWrite(projectSlug: String, content: String)
    case pendingMainUpdatesList(projectSlug: String)
    case pendingMainUpdatesSync(projectSlug: String)
    case pendingMainUpdatesDismiss(projectSlug: String)

    enum CodingKeys: String, CodingKey {
        case method, action, projectSlug, includeArchived, name, slug, goal, repos
        case engineDefaults, useAccountMemory, p2pEnabled, autoSleepIdleThreads
        case worktreeSetupScript, pinned, patch, title, engineOverride, initialPrompt
        case bypassPermissions, includeProposals, proposals, summary, createdByThreadId
        case proposalId, itemId, overrides, repoId, repoPath, machine, branchName
        case baseRef, runSetupScript, threadId, limit, includeScreen, fresh, text
        case force, wakeIfSleeping, probeUnreported, expectedVersion, promptFingerprint
        case expectedForegroundPid, expectedTurn, expectedPromptKey, allowUnreported
        case terminalAddress, manual, reclaimZeroPty, layer, includeAccount, filename
        case touchReadAt, query, topK, description, type, content, sourceThreadId
        case sources, dryRun, sortBy, sortDir, includeLinkedContents, maxDepth
        case relativePath, encoding, overwrite, sourceThreadTitle, targetPath, offset
        case maxBytes, linkedFolderId, fromProjectSlug, toProjectSlug, body
        case correlationId, hop, fromThreadId, timeoutMs, approvalId, decision
        case projectSlugA, projectSlugB, includeRecentRuns, routine, routineId
        case engine, model, effort, reason, deliveryMode
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .info(let projectSlug):
            try c.encode("info", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
        case .listProjects(let includeArchived):
            try c.encode("listProjects", forKey: .method)
            try c.encodeIfPresent(includeArchived, forKey: .includeArchived)
        case .createProject(
            let name, let slug, let goal, let repos, let engineDefaults,
            let useAccountMemory, let p2pEnabled, let autoSleepIdleThreads,
            let worktreeSetupScript, let pinned
        ):
            try c.encode("createProject", forKey: .method)
            try c.encode(name, forKey: .name)
            try c.encodeIfPresent(slug, forKey: .slug)
            try c.encodeIfPresent(goal, forKey: .goal)
            try c.encodeIfPresent(repos, forKey: .repos)
            try c.encodeIfPresent(engineDefaults, forKey: .engineDefaults)
            try c.encodeIfPresent(useAccountMemory, forKey: .useAccountMemory)
            try c.encodeIfPresent(p2pEnabled, forKey: .p2pEnabled)
            try c.encodeIfPresent(autoSleepIdleThreads, forKey: .autoSleepIdleThreads)
            try c.encodeIfPresent(worktreeSetupScript, forKey: .worktreeSetupScript)
            try c.encodeIfPresent(pinned, forKey: .pinned)
        case .updateProject(let projectSlug, let patch):
            try c.encode("updateProject", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(patch, forKey: .patch)
        case .archiveProject(let projectSlug):
            try c.encode("archiveProject", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
        case .unarchiveProject(let projectSlug):
            try c.encode("unarchiveProject", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
        case .launchMain(let projectSlug, let title, let engineOverride, let initialPrompt, let bypassPermissions):
            try c.encode("launchMain", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encodeIfPresent(title, forKey: .title)
            try c.encodeIfPresent(engineOverride, forKey: .engineOverride)
            try c.encodeIfPresent(initialPrompt, forKey: .initialPrompt)
            try c.encodeIfPresent(bypassPermissions, forKey: .bypassPermissions)
        case .threads(let projectSlug, let includeProposals):
            try c.encode("threads", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encodeIfPresent(includeProposals, forKey: .includeProposals)
        case .propose(let projectSlug, let proposals, let summary, let createdByThreadId):
            try c.encode("propose", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(proposals, forKey: .proposals)
            try c.encodeIfPresent(summary, forKey: .summary)
            try c.encodeIfPresent(createdByThreadId, forKey: .createdByThreadId)
        case .startProposedThread(let projectSlug, let proposalId, let itemId, let overrides):
            try c.encode("startProposedThread", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(proposalId, forKey: .proposalId)
            try c.encode(itemId, forKey: .itemId)
            try c.encodeIfPresent(overrides, forKey: .overrides)
        case .dismissProposedThread(let projectSlug, let proposalId, let itemId):
            try c.encode("dismissProposedThread", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(proposalId, forKey: .proposalId)
            try c.encodeIfPresent(itemId, forKey: .itemId)
        case .startAllProposedThreads(let projectSlug, let proposalId, let overrides):
            try c.encode("startAllProposedThreads", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(proposalId, forKey: .proposalId)
            try c.encodeIfPresent(overrides, forKey: .overrides)
        case .spawn(
            let projectSlug, let title, let repoId, let repoPath, let machine,
            let branchName, let baseRef, let engineOverride, let initialPrompt,
            let runSetupScript, let bypassPermissions
        ):
            try c.encode("spawn", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(title, forKey: .title)
            try c.encodeIfPresent(repoId, forKey: .repoId)
            try c.encodeIfPresent(repoPath, forKey: .repoPath)
            try c.encodeIfPresent(machine, forKey: .machine)
            try c.encodeIfPresent(branchName, forKey: .branchName)
            try c.encodeIfPresent(baseRef, forKey: .baseRef)
            try c.encodeIfPresent(engineOverride, forKey: .engineOverride)
            try c.encodeIfPresent(initialPrompt, forKey: .initialPrompt)
            try c.encodeIfPresent(runSetupScript, forKey: .runSetupScript)
            try c.encodeIfPresent(bypassPermissions, forKey: .bypassPermissions)
        case .read(let projectSlug, let threadId, let limit, let includeScreen, let fresh):
            try c.encode("read", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(threadId, forKey: .threadId)
            try c.encodeIfPresent(limit, forKey: .limit)
            try c.encodeIfPresent(includeScreen, forKey: .includeScreen)
            try c.encodeIfPresent(fresh, forKey: .fresh)
        case .steer(let projectSlug, let threadId, let text, let force, let wakeIfSleeping):
            try c.encode("steer", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(threadId, forKey: .threadId)
            try c.encode(text, forKey: .text)
            try c.encodeIfPresent(force, forKey: .force)
            try c.encodeIfPresent(wakeIfSleeping, forKey: .wakeIfSleeping)
        case .resolve(let projectSlug, let threadId):
            try c.encode("resolve", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(threadId, forKey: .threadId)
        case .getApproval(let projectSlug, let threadId, let probeUnreported):
            try c.encode("getApproval", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(threadId, forKey: .threadId)
            try c.encodeIfPresent(probeUnreported, forKey: .probeUnreported)
        case .resolveApproval(
            let projectSlug, let threadId, let action, let expectedVersion,
            let promptFingerprint, let expectedForegroundPid, let expectedTurn,
            let expectedPromptKey, let allowUnreported
        ):
            try c.encode("resolveApproval", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(threadId, forKey: .threadId)
            try c.encode(action, forKey: .action)
            try c.encodeIfPresent(expectedVersion, forKey: .expectedVersion)
            try c.encodeIfPresent(promptFingerprint, forKey: .promptFingerprint)
            try c.encodeIfPresent(expectedForegroundPid, forKey: .expectedForegroundPid)
            try c.encodeIfPresent(expectedTurn, forKey: .expectedTurn)
            try c.encodeIfPresent(expectedPromptKey, forKey: .expectedPromptKey)
            try c.encodeIfPresent(allowUnreported, forKey: .allowUnreported)
        case .adoptTerminal(let projectSlug, let terminalAddress, let title, let repoId):
            try c.encode("adoptTerminal", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(terminalAddress, forKey: .terminalAddress)
            try c.encodeIfPresent(title, forKey: .title)
            try c.encodeIfPresent(repoId, forKey: .repoId)
        case .sleepThread(let projectSlug, let threadId, let manual, let reclaimZeroPty):
            try c.encode("sleepThread", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(threadId, forKey: .threadId)
            try c.encodeIfPresent(manual, forKey: .manual)
            try c.encodeIfPresent(reclaimZeroPty, forKey: .reclaimZeroPty)
        case .wakeThread(let projectSlug, let threadId):
            try c.encode("wakeThread", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(threadId, forKey: .threadId)
        case .memoryList(let projectSlug, let layer, let includeAccount):
            try c.encode("memory", forKey: .method)
            try c.encode("list", forKey: .action)
            try c.encodeIfPresent(projectSlug, forKey: .projectSlug)
            try c.encodeIfPresent(layer, forKey: .layer)
            try c.encodeIfPresent(includeAccount, forKey: .includeAccount)
        case .memoryRead(let projectSlug, let layer, let filename, let touchReadAt):
            try c.encode("memory", forKey: .method)
            try c.encode("read", forKey: .action)
            try c.encodeIfPresent(projectSlug, forKey: .projectSlug)
            try c.encodeIfPresent(layer, forKey: .layer)
            try c.encode(filename, forKey: .filename)
            try c.encodeIfPresent(touchReadAt, forKey: .touchReadAt)
        case .memorySearch(let projectSlug, let layer, let query, let topK, let includeAccount):
            try c.encode("memory", forKey: .method)
            try c.encode("search", forKey: .action)
            try c.encodeIfPresent(projectSlug, forKey: .projectSlug)
            try c.encodeIfPresent(layer, forKey: .layer)
            try c.encode(query, forKey: .query)
            try c.encodeIfPresent(topK, forKey: .topK)
            try c.encodeIfPresent(includeAccount, forKey: .includeAccount)
        case .memorySave(
            let projectSlug, let layer, let name, let description, let type,
            let content, let filename, let sourceThreadId, let sources
        ):
            try c.encode("memory", forKey: .method)
            try c.encode("save", forKey: .action)
            try c.encodeIfPresent(projectSlug, forKey: .projectSlug)
            try c.encodeIfPresent(layer, forKey: .layer)
            try c.encode(name, forKey: .name)
            try c.encodeIfPresent(description, forKey: .description)
            try c.encode(type, forKey: .type)
            try c.encode(content, forKey: .content)
            try c.encodeIfPresent(filename, forKey: .filename)
            try c.encodeIfPresent(sourceThreadId, forKey: .sourceThreadId)
            try c.encodeIfPresent(sources, forKey: .sources)
        case .memoryQuickAdd(let projectSlug, let layer, let text, let name, let description, let type, let sourceThreadId):
            try c.encode("memory", forKey: .method)
            try c.encode("quickAdd", forKey: .action)
            try c.encodeIfPresent(projectSlug, forKey: .projectSlug)
            try c.encodeIfPresent(layer, forKey: .layer)
            try c.encode(text, forKey: .text)
            try c.encodeIfPresent(name, forKey: .name)
            try c.encodeIfPresent(description, forKey: .description)
            try c.encodeIfPresent(type, forKey: .type)
            try c.encodeIfPresent(sourceThreadId, forKey: .sourceThreadId)
        case .memoryDelete(let projectSlug, let layer, let filename):
            try c.encode("memory", forKey: .method)
            try c.encode("delete", forKey: .action)
            try c.encodeIfPresent(projectSlug, forKey: .projectSlug)
            try c.encodeIfPresent(layer, forKey: .layer)
            try c.encode(filename, forKey: .filename)
        case .memoryLint(let projectSlug, let layer, let includeAccount):
            try c.encode("memory", forKey: .method)
            try c.encode("lint", forKey: .action)
            try c.encodeIfPresent(projectSlug, forKey: .projectSlug)
            try c.encodeIfPresent(layer, forKey: .layer)
            try c.encodeIfPresent(includeAccount, forKey: .includeAccount)
        case .memoryDream(let projectSlug, let layer, let dryRun):
            try c.encode("memory", forKey: .method)
            try c.encode("dream", forKey: .action)
            try c.encodeIfPresent(projectSlug, forKey: .projectSlug)
            try c.encodeIfPresent(layer, forKey: .layer)
            try c.encodeIfPresent(dryRun, forKey: .dryRun)
        case .libraryListTree(let projectSlug, let type, let sortBy, let sortDir, let includeLinkedContents, let maxDepth):
            try c.encode("library", forKey: .method)
            try c.encode("listTree", forKey: .action)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encodeIfPresent(type, forKey: .type)
            try c.encodeIfPresent(sortBy, forKey: .sortBy)
            try c.encodeIfPresent(sortDir, forKey: .sortDir)
            try c.encodeIfPresent(includeLinkedContents, forKey: .includeLinkedContents)
            try c.encodeIfPresent(maxDepth, forKey: .maxDepth)
        case .libraryUpload(let projectSlug, let relativePath, let content, let encoding, let overwrite):
            try c.encode("library", forKey: .method)
            try c.encode("upload", forKey: .action)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(relativePath, forKey: .relativePath)
            try c.encode(content, forKey: .content)
            try c.encodeIfPresent(encoding, forKey: .encoding)
            try c.encodeIfPresent(overwrite, forKey: .overwrite)
        case .libraryCreateFolder(let projectSlug, let relativePath):
            try c.encode("library", forKey: .method)
            try c.encode("createFolder", forKey: .action)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(relativePath, forKey: .relativePath)
        case .libraryRegisterArtifact(
            let projectSlug, let relativePath, let content, let encoding,
            let sourceThreadId, let sourceThreadTitle, let description, let overwrite
        ):
            try c.encode("library", forKey: .method)
            try c.encode("registerArtifact", forKey: .action)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(relativePath, forKey: .relativePath)
            try c.encode(content, forKey: .content)
            try c.encodeIfPresent(encoding, forKey: .encoding)
            try c.encode(sourceThreadId, forKey: .sourceThreadId)
            try c.encodeIfPresent(sourceThreadTitle, forKey: .sourceThreadTitle)
            try c.encodeIfPresent(description, forKey: .description)
            try c.encodeIfPresent(overwrite, forKey: .overwrite)
        case .libraryReadFile(let projectSlug, let targetPath, let offset, let maxBytes, let linkedFolderId):
            try c.encode("library", forKey: .method)
            try c.encode("readFile", forKey: .action)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(targetPath, forKey: .targetPath)
            try c.encodeIfPresent(offset, forKey: .offset)
            try c.encodeIfPresent(maxBytes, forKey: .maxBytes)
            try c.encodeIfPresent(linkedFolderId, forKey: .linkedFolderId)
        case .libraryRemoveEntry(let projectSlug, let targetPath):
            try c.encode("library", forKey: .method)
            try c.encode("removeEntry", forKey: .action)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(targetPath, forKey: .targetPath)
        case .messageNotify(let fromProjectSlug, let toProjectSlug, let body, let correlationId, let hop, let fromThreadId):
            try c.encode("message", forKey: .method)
            try c.encode("notify", forKey: .action)
            try c.encode(fromProjectSlug, forKey: .fromProjectSlug)
            try c.encode(toProjectSlug, forKey: .toProjectSlug)
            try c.encode(body, forKey: .body)
            try c.encodeIfPresent(correlationId, forKey: .correlationId)
            try c.encodeIfPresent(hop, forKey: .hop)
            try c.encodeIfPresent(fromThreadId, forKey: .fromThreadId)
        case .messageAsk(let fromProjectSlug, let toProjectSlug, let body, let correlationId, let hop, let timeoutMs, let fromThreadId):
            try c.encode("message", forKey: .method)
            try c.encode("ask", forKey: .action)
            try c.encode(fromProjectSlug, forKey: .fromProjectSlug)
            try c.encode(toProjectSlug, forKey: .toProjectSlug)
            try c.encode(body, forKey: .body)
            try c.encodeIfPresent(correlationId, forKey: .correlationId)
            try c.encodeIfPresent(hop, forKey: .hop)
            try c.encodeIfPresent(timeoutMs, forKey: .timeoutMs)
            try c.encodeIfPresent(fromThreadId, forKey: .fromThreadId)
        case .messageReply(let fromProjectSlug, let correlationId, let body, let fromThreadId):
            try c.encode("message", forKey: .method)
            try c.encode("reply", forKey: .action)
            try c.encode(fromProjectSlug, forKey: .fromProjectSlug)
            try c.encode(correlationId, forKey: .correlationId)
            try c.encode(body, forKey: .body)
            try c.encodeIfPresent(fromThreadId, forKey: .fromThreadId)
        case .messageListPendingApprovals(let projectSlug):
            try c.encode("message", forKey: .method)
            try c.encode("listPendingApprovals", forKey: .action)
            try c.encodeIfPresent(projectSlug, forKey: .projectSlug)
        case .messageResolveApproval(let approvalId, let decision):
            try c.encode("message", forKey: .method)
            try c.encode("resolveApproval", forKey: .action)
            try c.encode(approvalId, forKey: .approvalId)
            try c.encode(decision, forKey: .decision)
        case .messageListGrants(let projectSlug):
            try c.encode("message", forKey: .method)
            try c.encode("listGrants", forKey: .action)
            try c.encodeIfPresent(projectSlug, forKey: .projectSlug)
        case .messageRevokeGrant(let projectSlugA, let projectSlugB):
            try c.encode("message", forKey: .method)
            try c.encode("revokeGrant", forKey: .action)
            try c.encode(projectSlugA, forKey: .projectSlugA)
            try c.encode(projectSlugB, forKey: .projectSlugB)
        case .routinesList(let projectSlug, let includeRecentRuns):
            try c.encode("routines", forKey: .method)
            try c.encode("list", forKey: .action)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encodeIfPresent(includeRecentRuns, forKey: .includeRecentRuns)
        case .routinesUpsert(let projectSlug, let routine):
            try c.encode("routines", forKey: .method)
            try c.encode("upsert", forKey: .action)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(routine, forKey: .routine)
        case .routinesDelete(let projectSlug, let routineId):
            try c.encode("routines", forKey: .method)
            try c.encode("delete", forKey: .action)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(routineId, forKey: .routineId)
        case .routinesRunNow(let projectSlug, let routineId):
            try c.encode("routines", forKey: .method)
            try c.encode("runNow", forKey: .action)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(routineId, forKey: .routineId)
        case .handoff(let projectSlug, let engine, let model, let effort, let reason, let title, let deliveryMode):
            try c.encode("handoff", forKey: .method)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encodeIfPresent(engine, forKey: .engine)
            try c.encodeIfPresent(model, forKey: .model)
            try c.encodeIfPresent(effort, forKey: .effort)
            try c.encodeIfPresent(reason, forKey: .reason)
            try c.encodeIfPresent(title, forKey: .title)
            try c.encodeIfPresent(deliveryMode, forKey: .deliveryMode)
        case .instructionsRead(let projectSlug):
            try c.encode("instructions", forKey: .method)
            try c.encode("read", forKey: .action)
            try c.encode(projectSlug, forKey: .projectSlug)
        case .instructionsWrite(let projectSlug, let content):
            try c.encode("instructions", forKey: .method)
            try c.encode("write", forKey: .action)
            try c.encode(projectSlug, forKey: .projectSlug)
            try c.encode(content, forKey: .content)
        case .pendingMainUpdatesList(let projectSlug):
            try c.encode("pendingMainUpdates", forKey: .method)
            try c.encode("list", forKey: .action)
            try c.encode(projectSlug, forKey: .projectSlug)
        case .pendingMainUpdatesSync(let projectSlug):
            try c.encode("pendingMainUpdates", forKey: .method)
            try c.encode("sync", forKey: .action)
            try c.encode(projectSlug, forKey: .projectSlug)
        case .pendingMainUpdatesDismiss(let projectSlug):
            try c.encode("pendingMainUpdates", forKey: .method)
            try c.encode("dismiss", forKey: .action)
            try c.encode(projectSlug, forKey: .projectSlug)
        }
    }
}
