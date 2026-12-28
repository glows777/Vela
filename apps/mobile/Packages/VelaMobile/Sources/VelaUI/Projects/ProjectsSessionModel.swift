#if os(iOS)
import Foundation
import os
import SwiftUI
import VelaProtocol

private struct ProjectsControllerTasks {
    var reconnectRefreshTask: Task<Void, Never>?
    var summaryRefreshTask: Task<Void, Never>?
    var prRefreshTask: Task<Void, Never>?
}

/// Live `@MainActor @Observable` state controller for Vela Projects v2 on iOS 26.
/// Subscribes to F2 `event: "project"` live delta frames forwarded by `BridgeSessionModel`,
/// refreshes cleanly on reconnect, and surfaces all RPC errors loudly without swallowing failures.
@MainActor
@Observable
public final class ProjectsSessionModel {
    internal weak var session: BridgeSessionModel?
    private let tasks = OSAllocatedUnfairLock(initialState: ProjectsControllerTasks())
    private var lastConnectionWasConnected = false

    public internal(set) var liveState = ProjectsLiveState()
    public var showArchived: Bool = false

    public private(set) var isLoadingProjects = false
    public var projectsError: String?
    public private(set) var summaryRefreshErrorsBySlug: [String: String] = [:]

    public private(set) var activeProjectSlug: String?
    public private(set) var isLoadingActiveProject = false
    public var activeProjectError: String?

    public private(set) var libraryBySlug: [String: ProjectLibraryTreeResult] = [:]
    public private(set) var isLoadingLibrary = false
    public var libraryError: String?

    public private(set) var memoryBySlug: [String: [ProjectMemoryFileSummary]] = [:]
    public private(set) var isLoadingMemory = false
    public var memoryError: String?

    public private(set) var isLoadingRoutines = false
    public var routinesError: String?
    public private(set) var runningRoutineIds: Set<String> = []

    public private(set) var prStatusByThreadId: [String: HerdrWorktreePrStatus] = [:]
    public private(set) var approvalRevisionByThreadId: [String: Int] = [:]
    public private(set) var busyProposalKeys: Set<String> = []
    public private(set) var busyP2PApprovalIds: Set<String> = []
    public internal(set) var busyPendingUpdateSlugs: Set<String> = []
    public private(set) var globalPendingP2PApprovals: [ProjectP2PApprovalRequest] = []
    public var lastActionError: String?

    public init() {}

    deinit {
        tasks.withLock { box in
            box.reconnectRefreshTask?.cancel()
            box.summaryRefreshTask?.cancel()
            box.prRefreshTask?.cancel()
        }
    }

    internal func attach(session: BridgeSessionModel) {
        self.session = session
    }

    public func reset() {
        cancelBackgroundTasks()
        lastConnectionWasConnected = false
        liveState = ProjectsLiveState()
        isLoadingProjects = false
        projectsError = nil
        summaryRefreshErrorsBySlug = [:]
        activeProjectSlug = nil
        isLoadingActiveProject = false
        activeProjectError = nil
        libraryBySlug = [:]
        isLoadingLibrary = false
        libraryError = nil
        memoryBySlug = [:]
        isLoadingMemory = false
        memoryError = nil
        isLoadingRoutines = false
        routinesError = nil
        runningRoutineIds = []
        prStatusByThreadId = [:]
        approvalRevisionByThreadId = [:]
        busyProposalKeys = []
        busyP2PApprovalIds = []
        busyPendingUpdateSlugs = []
        globalPendingP2PApprovals = []
        lastActionError = nil
    }

    private func cancelBackgroundTasks() {
        tasks.withLock { box in
            box.reconnectRefreshTask?.cancel()
            box.reconnectRefreshTask = nil
            box.summaryRefreshTask?.cancel()
            box.summaryRefreshTask = nil
            box.prRefreshTask?.cancel()
            box.prRefreshTask = nil
        }
    }

    // MARK: - Derived Projections

    public var allProjects: [ProjectRecord] {
        liveState.projects
    }

    public var hasArchivedProjects: Bool {
        liveState.projects.contains(where: \.archived)
    }

    public var visibleProjects: [ProjectRecord] {
        ProjectsHelpers.sortedProjects(liveState.projects, includeArchived: showArchived)
    }

    public var activeProjects: [ProjectRecord] {
        ProjectsHelpers.sortedProjects(liveState.projects, includeArchived: false)
    }

    public func project(for slug: String) -> ProjectRecord? {
        liveState.infoBySlug[slug]?.project ?? liveState.projects.first(where: { $0.slug == slug })
    }

    public func info(for slug: String) -> ProjectInfoResult? {
        liveState.infoBySlug[slug]
    }

    public func threads(for slug: String) -> [ProjectThreadRef] {
        liveState.infoBySlug[slug]?.threads ?? []
    }

    public func pendingProposals(for slug: String) -> [ProjectThreadProposal] {
        liveState.infoBySlug[slug]?.pendingProposals ?? []
    }

    public func pendingP2PApprovals(for slug: String) -> [ProjectP2PApprovalRequest] {
        var byId: [String: ProjectP2PApprovalRequest] = [:]
        for item in liveState.infoBySlug[slug]?.pendingP2PApprovals ?? [] where item.status == .pending {
            byId[item.id] = item
        }
        for item in globalPendingP2PApprovals where item.status == .pending
            && (item.fromProjectSlug == slug || item.toProjectSlug == slug)
        {
            byId[item.id] = item
        }
        return byId.values.sorted { $0.createdAt > $1.createdAt }
    }

    public var allPendingP2PApprovals: [ProjectP2PApprovalRequest] {
        var byId: [String: ProjectP2PApprovalRequest] = [:]
        for item in globalPendingP2PApprovals where item.status == .pending {
            byId[item.id] = item
        }
        for info in liveState.infoBySlug.values {
            for item in info.pendingP2PApprovals where item.status == .pending {
                byId[item.id] = item
            }
        }
        return byId.values.sorted { $0.createdAt > $1.createdAt }
    }

    public func liveProposal(for proposalId: String) -> ProjectThreadProposal? {
        liveState.proposalsById[proposalId]
    }

    public func liveP2PApproval(for requestId: String) -> ProjectP2PApprovalRequest? {
        liveState.p2pApprovalsById[requestId]
    }

    public func todoSummary(for threadId: String) -> ProjectThreadTodoSummary? {
        liveState.todoByThreadId[threadId]
    }

    public func prInfo(for threadId: String) -> HerdrWorktreePrInfo? {
        prStatusByThreadId[threadId]?.pr
    }

    public func waitingThreadCount(for slug: String) -> Int {
        liveState.waitingThreadCount(for: slug, snapshot: session?.snapshot)
    }

    public func waitingCount(for slug: String) -> Int {
        liveState.waitingCount(
            for: slug,
            snapshot: session?.snapshot,
            extraPendingP2P: globalPendingP2PApprovals
        )
    }

    public func workingCount(for slug: String) -> Int {
        liveState.workingCount(for: slug, snapshot: session?.snapshot)
    }

    public func indicator(for slug: String) -> ProjectRowIndicator {
        liveState.indicator(
            for: slug,
            snapshot: session?.snapshot,
            extraPendingP2P: globalPendingP2PApprovals
        )
    }

    public var summaryRefreshError: String? {
        guard !summaryRefreshErrorsBySlug.isEmpty else { return nil }
        return summaryRefreshErrorsBySlug
            .sorted { $0.key < $1.key }
            .map { "\($0.key): \($0.value)" }
            .joined(separator: " · ")
    }

    public var totalWaitingOnYouCount: Int {
        activeProjects.reduce(0) { $0 + waitingCount(for: $1.slug) }
    }

    public func routinesResult(for slug: String) -> ProjectRoutinesListResult? {
        liveState.routinesBySlug[slug]
    }

    // MARK: - Live Delta Handling & Reconnect Refresh

    public func apply(_ event: ProjectBridgeEvent) {
        liveState.apply(event)
        switch event {
        case .approvalResolved(_, let threadId, _, _):
            approvalRevisionByThreadId[threadId, default: 0] += 1
        case .p2pApprovalRequested(let req):
            globalPendingP2PApprovals.removeAll { $0.id == req.id }
            globalPendingP2PApprovals.insert(req, at: 0)
        case .p2pApprovalResolved(let req, _):
            globalPendingP2PApprovals.removeAll { $0.id == req.id }
        case .p2pMessageDelivered(let receipt):
            if let req = receipt.approvalRequest {
                globalPendingP2PApprovals.removeAll { $0.id == req.id }
                if req.status == .pending {
                    globalPendingP2PApprovals.insert(req, at: 0)
                }
            }
        case .projectDeleted(let slug):
            libraryBySlug.removeValue(forKey: slug)
            memoryBySlug.removeValue(forKey: slug)
            summaryRefreshErrorsBySlug.removeValue(forKey: slug)
            globalPendingP2PApprovals.removeAll { $0.fromProjectSlug == slug || $0.toProjectSlug == slug }
            if activeProjectSlug == slug {
                activeProjectSlug = nil
            }
        default:
            break
        }
    }

    public func handleConnectionStatusChanged(_ status: BridgeConnectionStatus) {
        let isNowConnected = status.isConnected
        if isNowConnected && !lastConnectionWasConnected {
            lastConnectionWasConnected = true
            scheduleReconnectRefresh()
        } else if !isNowConnected {
            lastConnectionWasConnected = false
            tasks.withLock { box in
                box.reconnectRefreshTask?.cancel()
                box.reconnectRefreshTask = nil
            }
        }
    }

    public func refreshIfConnected() async {
        guard let session, session.connectionStatus.isConnected else { return }
        await refreshProjects()
        if let slug = activeProjectSlug {
            await refreshProjectInfo(slug: slug)
        }
    }

    private func scheduleReconnectRefresh() {
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.refreshIfConnected()
        }
        tasks.withLock { box in
            box.reconnectRefreshTask?.cancel()
            box.reconnectRefreshTask = task
        }
    }

    // MARK: - Project List & Info Refresh

    public func refreshProjects() async {
        guard let session, session.connectionStatus.isConnected else { return }
        isLoadingProjects = true
        defer { isLoadingProjects = false }
        do {
            let list = try await session.listProjects(includeArchived: true)
            liveState.setProjects(list)
            projectsError = nil
            do {
                let pendingP2P = try await session.listPendingP2PApprovals(slug: nil)
                globalPendingP2PApprovals = pendingP2P.filter { $0.status == .pending }
                liveState.reconcilePendingP2P(pendingP2P)
            } catch is CancellationError {
                return
            } catch {
                lastActionError = error.localizedDescription
            }
            scheduleSummaryRefresh(for: list.filter { !$0.archived })
        } catch is CancellationError {
            return
        } catch {
            projectsError = error.localizedDescription
        }
    }

    private func scheduleSummaryRefresh(for projects: [ProjectRecord]) {
        let slugs = projects.map(\.slug)
        let activeSet = Set(slugs)
        summaryRefreshErrorsBySlug = summaryRefreshErrorsBySlug.filter { activeSet.contains($0.key) }
        guard !slugs.isEmpty else { return }
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.refreshProjectSummaries(forSlugs: slugs)
        }
        tasks.withLock { box in
            box.summaryRefreshTask?.cancel()
            box.summaryRefreshTask = task
        }
    }

    /// Refreshes thread/proposal summaries for the given active project slugs. Preserves cached
    /// summaries on partial failures while recording per-project errors loudly so callers can
    /// render an explicit warning + retry action instead of silently displaying zero counts.
    public func refreshProjectSummaries(forSlugs slugs: [String]? = nil) async {
        guard let session, session.connectionStatus.isConnected else { return }
        let targetSlugs = slugs ?? activeProjects.map(\.slug)
        for slug in targetSlugs {
            guard !Task.isCancelled, session.connectionStatus.isConnected else { return }
            do {
                let result = try await session.listProjectThreadsWithProposals(slug: slug)
                guard !Task.isCancelled else { return }
                liveState.setThreadsWithProposals(result)
                summaryRefreshErrorsBySlug.removeValue(forKey: slug)
            } catch is CancellationError {
                return
            } catch {
                summaryRefreshErrorsBySlug[slug] = error.localizedDescription
            }
        }
    }

    public func openProject(slug: String) async {
        activeProjectSlug = slug
        await refreshProjectInfo(slug: slug)
    }

    public func refreshProjectInfo(slug: String) async {
        guard let session, session.connectionStatus.isConnected else { return }
        isLoadingActiveProject = true
        defer { isLoadingActiveProject = false }
        do {
            let info = try await session.projectInfo(slug: slug)
            liveState.setInfo(info)
            summaryRefreshErrorsBySlug.removeValue(forKey: slug)
            activeProjectError = nil
            schedulePrStatusRefresh(for: info)
        } catch is CancellationError {
            return
        } catch {
            activeProjectError = error.localizedDescription
        }
    }

    private func schedulePrStatusRefresh(for info: ProjectInfoResult) {
        let candidates: [(threadId: String, machine: String?, repoPath: String, branch: String)] =
            info.threads.compactMap { thread in
                guard let branch = thread.branch?.trimmingCharacters(in: .whitespacesAndNewlines),
                    !branch.isEmpty
                else { return nil }
                let repo = info.project.repos.first(where: { $0.id == thread.repoId })
                let repoPath = thread.worktreePath ?? repo?.path ?? thread.cwd
                guard let repoPath, !repoPath.isEmpty else { return nil }
                return (thread.id, thread.machine ?? repo?.machine, repoPath, branch)
            }
        guard !candidates.isEmpty else { return }
        let task = Task { @MainActor [weak self] in
            guard let self, let session = self.session else { return }
            for item in candidates {
                guard !Task.isCancelled, session.connectionStatus.isConnected else { return }
                if let status = try? await session.getWorktreePrStatus(
                    machine: item.machine,
                    repoPath: item.repoPath,
                    branch: item.branch
                ) {
                    guard !Task.isCancelled else { return }
                    self.prStatusByThreadId[item.threadId] = status
                }
            }
        }
        tasks.withLock { box in
            box.prRefreshTask?.cancel()
            box.prRefreshTask = task
        }
    }

    // MARK: - Project CRUD & Coordinator Lifecycle

    @discardableResult
    public func createProject(
        name: String,
        goal: String? = nil,
        repos: [ProjectRepo]
    ) async throws -> ProjectRecord {
        guard let session else { throw BridgeClientError.notConnected }
        let created = try await session.createProject(name: name, goal: goal, repos: repos)
        liveState.apply(.projectCreated(project: created))
        projectsError = nil
        return created
    }

    @discardableResult
    public func updateProject(slug: String, patch: ProjectUpdatePatch) async throws -> ProjectRecord {
        guard let session else { throw BridgeClientError.notConnected }
        let updated = try await session.updateProject(slug: slug, patch: patch)
        liveState.apply(.projectUpdated(project: updated))
        if patch.p2pEnabled == false {
            liveState.apply(.p2pGrantsRevoked(projectSlug: slug, removedGrants: 0))
        }
        return updated
    }

    @discardableResult
    public func archiveProject(slug: String) async throws -> ProjectRecord {
        guard let session else { throw BridgeClientError.notConnected }
        let updated = try await session.archiveProject(slug: slug)
        liveState.apply(.projectUpdated(project: updated))
        return updated
    }

    @discardableResult
    public func unarchiveProject(slug: String) async throws -> ProjectRecord {
        guard let session else { throw BridgeClientError.notConnected }
        let updated = try await session.unarchiveProject(slug: slug)
        liveState.apply(.projectUpdated(project: updated))
        return updated
    }

    @discardableResult
    public func launchMain(
        slug: String,
        initialPrompt: String? = nil,
        engineOverride: ProjectEngineTargetPatch? = nil
    ) async throws -> ProjectLaunchMainResult {
        guard let session else { throw BridgeClientError.notConnected }
        let result = try await session.launchProjectMain(
            slug: slug,
            engineOverride: engineOverride,
            initialPrompt: initialPrompt
        )
        liveState.apply(
            .mainLaunched(
                projectSlug: slug,
                project: result.project,
                threadId: result.threadId,
                terminalAddress: result.terminal.address,
                engine: result.engine
            )
        )
        return result
    }

    @discardableResult
    public func handoffMain(
        slug: String,
        engine: ProjectEngineId? = nil,
        model: String? = nil,
        effort: String? = nil,
        reason: String? = nil
    ) async throws -> ProjectHandoffMainResult {
        guard let session else { throw BridgeClientError.notConnected }
        let result = try await session.handoffProjectMain(
            slug: slug,
            engine: engine,
            model: model,
            effort: effort,
            reason: reason
        )
        liveState.apply(
            .mainHandedOff(
                projectSlug: slug,
                project: result.project,
                threadId: result.launched.threadId,
                terminalAddress: result.launched.terminal.address,
                engine: result.launched.engine,
                previousMain: result.previousMain
            )
        )
        return result
    }

    // MARK: - Proposals, Threads, Adoption & P2P Approvals

    public func isProposalBusy(proposalId: String, itemId: String? = nil) -> Bool {
        if let itemId {
            return busyProposalKeys.contains("\(proposalId)::\(itemId)") || busyProposalKeys.contains("\(proposalId)::*")
        }
        return busyProposalKeys.contains("\(proposalId)::*")
    }

    public func startProposedItem(
        slug: String,
        proposalId: String,
        itemId: String,
        notifyMain: Bool? = nil
    ) async {
        guard let session else {
            lastActionError = BridgeClientError.notConnected.localizedDescription
            return
        }
        let key = "\(proposalId)::\(itemId)"
        guard !busyProposalKeys.contains(key) else { return }
        busyProposalKeys.insert(key)
        defer { busyProposalKeys.remove(key) }
        do {
            let overrides = notifyMain.map { ProjectStartProposedOverrides(notifyMain: $0) }
            let res = try await session.startProposedThread(
                slug: slug,
                proposalId: proposalId,
                itemId: itemId,
                overrides: overrides
            )
            liveState.apply(.proposalUpdated(proposal: res.proposal))
            liveState.apply(.threadLaunched(projectSlug: slug, thread: res.launched.thread))
            lastActionError = nil
        } catch {
            lastActionError = error.localizedDescription
        }
    }

    public func dismissProposedItem(slug: String, proposalId: String, itemId: String?) async {
        guard let session else {
            lastActionError = BridgeClientError.notConnected.localizedDescription
            return
        }
        let key = "\(proposalId)::\(itemId ?? "*")"
        guard !busyProposalKeys.contains(key) else { return }
        busyProposalKeys.insert(key)
        defer { busyProposalKeys.remove(key) }
        do {
            let updated = try await session.dismissProposedThread(slug: slug, proposalId: proposalId, itemId: itemId)
            liveState.apply(.proposalUpdated(proposal: updated))
            lastActionError = nil
        } catch {
            lastActionError = error.localizedDescription
        }
    }

    public func startAllProposed(
        slug: String,
        proposalId: String,
        notifyMain: Bool? = nil
    ) async {
        guard let session else {
            lastActionError = BridgeClientError.notConnected.localizedDescription
            return
        }
        let key = "\(proposalId)::*"
        guard !busyProposalKeys.contains(key) else { return }
        busyProposalKeys.insert(key)
        defer { busyProposalKeys.remove(key) }
        do {
            let overrides = notifyMain.map { ProjectStartProposedOverrides(notifyMain: $0) }
            let res = try await session.startAllProposedThreads(
                slug: slug,
                proposalId: proposalId,
                overrides: overrides
            )
            liveState.apply(.proposalUpdated(proposal: res.proposal))
            for launched in res.started {
                liveState.apply(.threadLaunched(projectSlug: slug, thread: launched.thread))
            }
            if !res.failed.isEmpty {
                lastActionError = res.failed.map { "\($0.title): \($0.error)" }.joined(separator: "\n")
            } else {
                lastActionError = nil
            }
        } catch {
            lastActionError = error.localizedDescription
        }
    }

    @discardableResult
    public func spawnThread(
        slug: String,
        title: String,
        repoId: String? = nil,
        branchName: String? = nil,
        engineOverride: ProjectEngineTargetPatch? = nil,
        initialPrompt: String? = nil
    ) async throws -> ProjectLaunchWorkerThreadResult {
        guard let session else { throw BridgeClientError.notConnected }
        let res = try await session.spawnProjectThread(
            slug: slug,
            title: title,
            repoId: repoId,
            branchName: branchName,
            engineOverride: engineOverride,
            initialPrompt: initialPrompt
        )
        liveState.apply(.threadLaunched(projectSlug: slug, thread: res.thread))
        return res
    }

    @discardableResult
    public func resolveThread(slug: String, threadId: String) async throws -> ProjectThreadRef {
        guard let session else { throw BridgeClientError.notConnected }
        let resolved = try await session.resolveProjectThread(slug: slug, threadId: threadId)
        liveState.apply(.threadResolved(projectSlug: slug, thread: resolved))
        return resolved
    }

    @discardableResult
    public func readThread(slug: String, threadId: String, limit: Int = 80) async throws -> ProjectReadThreadResult {
        guard let session else { throw BridgeClientError.notConnected }
        let result = try await session.readProjectThread(slug: slug, threadId: threadId, limit: limit)
        liveState.setTodo(result.todo, for: threadId)
        return result
    }

    @discardableResult
    public func adoptTerminal(
        slug: String,
        terminalAddress: String,
        title: String? = nil,
        repoId: String? = nil
    ) async throws -> ProjectAdoptTerminalResult {
        guard let session else { throw BridgeClientError.notConnected }
        let res = try await session.adoptTerminalToProject(
            slug: slug,
            terminalAddress: terminalAddress,
            title: title,
            repoId: repoId
        )
        liveState.apply(.projectUpdated(project: res.project))
        liveState.apply(.threadAdopted(projectSlug: slug, thread: res.thread))
        return res
    }

    public func resolveP2PApproval(approvalId: String, decision: ProjectP2PApprovalDecision) async {
        guard let session else {
            lastActionError = BridgeClientError.notConnected.localizedDescription
            return
        }
        guard !busyP2PApprovalIds.contains(approvalId) else { return }
        busyP2PApprovalIds.insert(approvalId)
        defer { busyP2PApprovalIds.remove(approvalId) }
        do {
            let res = try await session.resolveP2PApproval(approvalId: approvalId, decision: decision)
            apply(.p2pApprovalResolved(request: res.approval, grant: res.grant))
            lastActionError = nil
        } catch {
            lastActionError = error.localizedDescription
        }
    }

    public func revokeP2PGrant(slugA: String, slugB: String) async throws {
        guard let session else { throw BridgeClientError.notConnected }
        _ = try await session.revokeP2PGrant(slugA: slugA, slugB: slugB)
        for slug in [slugA, slugB] {
            if var info = liveState.infoBySlug[slug] {
                info.p2pGrants.removeAll { grant in
                    grant.projects.contains(slugA) && grant.projects.contains(slugB)
                }
                liveState.setInfo(info)
            }
        }
        await refreshProjectInfo(slug: slugA)
    }

    // MARK: - Library, Memory & Routines Refresh

    public func refreshLibrary(
        slug: String,
        type: ProjectLibraryFileTypeFilter = .all,
        sortBy: ProjectLibrarySortField = .name,
        sortDir: ProjectLibrarySortDirection = .asc
    ) async {
        guard let session, session.connectionStatus.isConnected else { return }
        isLoadingLibrary = true
        defer { isLoadingLibrary = false }
        do {
            let tree = try await session.listProjectLibraryTree(
                slug: slug,
                type: type == .all ? nil : type,
                sortBy: sortBy,
                sortDir: sortDir
            )
            libraryBySlug[slug] = tree
            libraryError = nil
        } catch is CancellationError {
            return
        } catch {
            libraryError = error.localizedDescription
        }
    }

    public func refreshMemory(slug: String, includeAccount: Bool? = nil) async {
        guard let session, session.connectionStatus.isConnected else { return }
        isLoadingMemory = true
        defer { isLoadingMemory = false }
        do {
            let files = try await session.listProjectMemory(slug: slug, includeAccount: includeAccount)
            memoryBySlug[slug] = files
            memoryError = nil
        } catch is CancellationError {
            return
        } catch {
            memoryError = error.localizedDescription
        }
    }

    public func saveInstructions(slug: String, content: String) async throws {
        guard let session else { throw BridgeClientError.notConnected }
        _ = try await session.writeProjectInstructions(slug: slug, content: content)
        if var info = liveState.infoBySlug[slug] {
            info.instructions = content
            liveState.setInfo(info)
        }
    }

    public func refreshRoutines(slug: String) async {
        guard let session, session.connectionStatus.isConnected else { return }
        isLoadingRoutines = true
        defer { isLoadingRoutines = false }
        do {
            let res = try await session.listProjectRoutines(slug: slug)
            liveState.setRoutines(res, for: slug)
            routinesError = nil
        } catch is CancellationError {
            return
        } catch {
            routinesError = error.localizedDescription
        }
    }

    public func toggleRoutineEnabled(slug: String, routine: ProjectRoutine, enabled: Bool) async {
        guard let session else {
            routinesError = BridgeClientError.notConnected.localizedDescription
            return
        }
        do {
            _ = try await session.upsertProjectRoutine(
                slug: slug,
                routine: ProjectRoutineUpsertInput(
                    id: routine.id,
                    name: routine.name,
                    prompt: routine.prompt,
                    enabled: enabled,
                    trigger: routine.trigger,
                    engine: routine.engine,
                    target: routine.target,
                    notifyMain: routine.target == .main ? nil : routine.notifyMain
                )
            )
            await refreshRoutines(slug: slug)
        } catch {
            routinesError = error.localizedDescription
        }
    }

    public func runRoutineNow(slug: String, routineId: String) async {
        guard let session else {
            routinesError = BridgeClientError.notConnected.localizedDescription
            return
        }
        guard !runningRoutineIds.contains(routineId) else { return }
        runningRoutineIds.insert(routineId)
        defer { runningRoutineIds.remove(routineId) }
        do {
            let record = try await session.runProjectRoutineNow(slug: slug, routineId: routineId)
            apply(.routineRun(record: record))
            routinesError = nil
        } catch {
            routinesError = error.localizedDescription
        }
    }
}
#endif
