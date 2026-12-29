import Foundation

// MARK: - Projects RPC Wire Request Input Types (`scope: "projects"`)
// Companion input DTOs for `ProjectsScopeRequest` (`ProjectsRPC.swift`).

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
    public var runSetupScript: Bool?
    public var bypassPermissions: Bool?

    public init(
        repoId: String? = nil,
        branchName: String? = nil,
        baseRef: String? = nil,
        engineOverride: ProjectEngineTargetPatch? = nil,
        runSetupScript: Bool? = nil,
        bypassPermissions: Bool? = nil
    ) {
        self.repoId = repoId
        self.branchName = branchName
        self.baseRef = baseRef
        self.engineOverride = engineOverride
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

    public init(
        id: String? = nil,
        name: String,
        prompt: String,
        enabled: Bool = true,
        trigger: ProjectRoutineTrigger,
        engine: ProjectEngineTarget? = nil,
        target: ProjectRoutineTarget? = nil
    ) {
        self.id = id
        self.name = name
        self.prompt = prompt
        self.enabled = enabled
        self.trigger = trigger
        self.engine = engine
        self.target = target
    }
}

public enum ProjectPresenceViewKind: String, Encodable, Sendable, Equatable {
    case channel
    case thread
    case none
}
