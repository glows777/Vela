import Foundation
import Testing
@testable import VelaProtocol
@testable import VelaUI

@Suite("Slice F4: Projects Live State Reducer, Agents Filtering, Grouping, Library Order & Redlines")
struct ProjectsStateAndFilterTests {
    private static var mobileRootURL: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // VelaMobileTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // VelaMobile
            .deletingLastPathComponent() // Packages
            .deletingLastPathComponent() // apps/mobile
    }

    private func makeProject(
        slug: String = "vela-ios",
        name: String = "Vela iOS",
        pinned: Bool = false,
        archived: Bool = false,
        updatedAt: Int64 = 1_798_000_000_000
    ) -> ProjectRecord {
        ProjectRecord(
            schemaVersion: 1,
            id: "proj_\(slug)",
            slug: slug,
            name: name,
            goal: "Ship Projects",
            repos: [
                ProjectRepo(id: "r1", path: "/Users/dev/Vela", machine: nil, defaultBranch: "main", label: "Vela"),
            ],
            engineDefaults: ProjectEngineDefaults(
                coordinator: ProjectEngineTarget(engine: .claude),
                defaultThread: ProjectEngineTarget(engine: .codex)
            ),
            useAccountMemory: true,
            p2pEnabled: true,
            autoSleepIdleThreads: true,
            worktreeSetupScript: ".vela/worktree-setup.sh",
            pinned: pinned,
            archived: archived,
            mainTerminalAddress: "t-main-\(slug)",
            createdAt: 1_798_000_000_000,
            updatedAt: updatedAt
        )
    }

    private func makeThread(
        id: String,
        title: String,
        address: String,
        status: ProjectThreadStatus = .working,
        pinned: Bool = false,
        updatedAt: Int64 = 1_798_001_000_000
    ) -> ProjectThreadRef {
        ProjectThreadRef(
            id: id,
            title: title,
            terminalAddress: address,
            machine: nil,
            engine: .codex,
            repoId: "r1",
            worktreePath: "/tmp/wt/\(id)",
            branch: "feat/\(id)",
            baseRef: "main",
            status: status,
            pinned: pinned,
            createdAt: 1_798_000_000_000,
            updatedAt: updatedAt
        )
    }

    @Test("Standalone Agents sidebar queries hide vela.project terminals while keeping standalone agents intact")
    func velaProjectAgentsFiltering() {
        let standalone = HerdrTerminal(
            address: "t-standalone",
            engine: "claude",
            title: "Standalone Chat",
            labels: ["herdr.space": "sp1"],
            cwd: "/Users/dev/Vela",
            state: "live",
            status: HerdrStatus(state: "blocked", app: "claude", msg: "Needs approval", kind: "permission")
        )
        let projectMain = HerdrTerminal(
            address: "t-proj-main",
            engine: "claude",
            title: "Project Main",
            labels: [HerdrLabels.project: "vela-ios", HerdrLabels.projectRole: "main"],
            cwd: "/Users/dev/.vela/projects/vela-ios",
            state: "live",
            status: HerdrStatus(state: "idle", app: "claude")
        )
        let projectWorker = HerdrTerminal(
            address: "t-proj-worker",
            engine: "codex",
            title: "Project Worker",
            labels: [HerdrLabels.project: "vela-ios", HerdrLabels.projectRole: "thread", HerdrLabels.projectThread: "thr_1"],
            cwd: "/Users/dev/wt/f4",
            state: "live",
            status: HerdrStatus(state: "blocked", app: "codex", msg: "Run swift test?", kind: "permission")
        )

        #expect(!standalone.isProjectTerminal)
        #expect(projectMain.isProjectTerminal)
        #expect(projectMain.projectSlug == "vela-ios")
        #expect(projectWorker.isProjectTerminal)

        let itemStandalone = HerdrSidebarTreeItem(
            terminal: standalone,
            kind: .agent,
            title: "Standalone Chat",
            engineTag: "claude",
            tone: .waiting,
            statusMark: .blocked,
            pinned: false,
            depth: 0,
            paneDepth: 0,
            activityMs: 1_000,
            attentionRank: 0
        )
        let itemProjectMain = HerdrSidebarTreeItem(
            terminal: projectMain,
            kind: .agent,
            title: "Project Main",
            engineTag: "claude",
            tone: .idle,
            statusMark: nil,
            pinned: false,
            depth: 0,
            paneDepth: 0,
            activityMs: 900,
            attentionRank: 2
        )
        let itemProjectWorker = HerdrSidebarTreeItem(
            terminal: projectWorker,
            kind: .agent,
            title: "Project Worker",
            engineTag: "codex",
            tone: .waiting,
            statusMark: .blocked,
            pinned: false,
            depth: 0,
            paneDepth: 0,
            activityMs: 950,
            attentionRank: 0
        )

        let spaceMixed = HerdrSidebarTreeSpace(
            key: "::sp1",
            spaceId: "sp1",
            realSpaceId: "sp1",
            name: "Vela",
            folder: "/Users/dev/Vela",
            machine: nil,
            inHerdrDoc: true,
            items: [itemStandalone, itemProjectWorker],
            terminals: []
        )
        let spaceProjectOnly = HerdrSidebarTreeSpace(
            key: "::sp-proj",
            spaceId: "sp-proj",
            realSpaceId: nil,
            name: "vela-ios",
            folder: "/Users/dev/.vela/projects/vela-ios",
            machine: nil,
            inHerdrDoc: false,
            items: [itemProjectMain],
            terminals: []
        )
        let tree = HerdrSidebarTree(
            machines: [
                HerdrSidebarTreeMachineGroup(
                    machine: nil,
                    isLocal: true,
                    state: "connected",
                    spaces: [spaceMixed, spaceProjectOnly]
                ),
            ],
            other: [],
            totalLive: 3,
            attentionAddresses: ["t-standalone", "t-proj-worker"],
            tabPanesByAddress: [:]
        )
        let snap = HerdrSnapshot(
            connection: .connected,
            terminals: [standalone, projectMain, projectWorker],
            sidebarTree: tree
        )

        let standaloneTree = HerdrSidebarQueries.standaloneTree(from: snap)
        #expect(standaloneTree.totalLive == 1)
        #expect(standaloneTree.machines.count == 1)
        #expect(standaloneTree.machines[0].spaces.count == 1)
        #expect(standaloneTree.machines[0].spaces[0].items.map(\.terminal.address) == ["t-standalone"])
        #expect(standaloneTree.attentionAddresses == ["t-standalone"])

        let urgentStandalone = HerdrSidebarQueries.needsYou(from: snap, excludingProjectTerminals: true)
        #expect(urgentStandalone.map(\.terminal.address) == ["t-standalone"])

        let urgentAll = HerdrSidebarQueries.needsYou(from: snap)
        #expect(urgentAll.count == 2)
    }

    @Test("ProjectsLiveState reduces live ProjectBridgeEvent deltas cleanly including Todo, Proposals, P2P, Routines, and Reconcile")
    func liveStateEventReduction() {
        var state = ProjectsLiveState()
        let pAlpha = makeProject(slug: "alpha", name: "Alpha", pinned: true, updatedAt: 200)
        var pBeta = makeProject(slug: "beta", name: "Beta", updatedAt: 100)
        pBeta.mainTerminalAddress = "t-beta-main"
        state.setProjects([pBeta, pAlpha])

        #expect(ProjectsHelpers.sortedProjects(state.projects).map(\.slug) == ["alpha", "beta"])
        #expect(state.indicator(for: "alpha", snapshot: nil) == .idle)

        // Blocked Main Coordinator terminal surfaces waiting badge on Project row while keeping
        // Overview thread waiting count scoped to child threads.
        let blockedMain = HerdrTerminal(
            address: "t-beta-main",
            engine: "claude",
            title: "Beta Main",
            labels: [HerdrLabels.project: "beta", HerdrLabels.projectRole: "main"],
            cwd: "/Users/dev/.vela/projects/beta",
            state: "live",
            status: HerdrStatus(state: "blocked", app: "claude", msg: "Approve action?", kind: "permission")
        )
        let blockedSnap = HerdrSnapshot(connection: .connected, terminals: [blockedMain], sidebarTree: nil)
        #expect(state.waitingCount(for: "beta", snapshot: blockedSnap) == 1)
        #expect(state.waitingThreadCount(for: "beta", snapshot: blockedSnap) == 0)
        #expect(state.indicator(for: "beta", snapshot: blockedSnap) == .blocked(waitingCount: 1))

        let workingMain = HerdrTerminal(
            address: "t-beta-main",
            engine: "claude",
            title: "Beta Main",
            labels: [HerdrLabels.project: "beta", HerdrLabels.projectRole: "main"],
            cwd: "/Users/dev/.vela/projects/beta",
            state: "live",
            status: HerdrStatus(state: "working", app: "claude", msg: "Running tests", kind: "command")
        )
        let workingSnap = HerdrSnapshot(connection: .connected, terminals: [workingMain], sidebarTree: nil)
        #expect(state.waitingCount(for: "beta", snapshot: workingSnap) == 0)
        #expect(state.workingCount(for: "beta", snapshot: workingSnap) == 1)
        #expect(state.indicator(for: "beta", snapshot: workingSnap) == .working)

        // Thread launched without live terminal detail -> Pack A thinking (3x3 halftone matrix)
        let t1 = makeThread(id: "thr_1", title: "API Wire", address: "t1", status: .working)
        state.apply(.threadLaunched(projectSlug: "alpha", thread: t1))
        #expect(state.indicator(for: "alpha", snapshot: nil) == .thinking)

        // Second thread waiting -> Pack A blocked takes precedence (carrying waiting count)
        let t2 = makeThread(id: "thr_2", title: "Approve PR", address: "t2", status: .waitingHuman)
        state.apply(.threadLaunched(projectSlug: "alpha", thread: t2))
        #expect(state.indicator(for: "alpha", snapshot: nil) == .blocked(waitingCount: 1))

        // Todo updates strictly track real todo summaries and remove on nil
        #expect(ProjectsHelpers.todoPillLabel(for: state.todoByThreadId["thr_1"]) == nil)
        let todo = ProjectThreadTodoSummary(
            completed: 2,
            total: 3,
            items: [
                ProjectThreadTodoItem(text: "Parse schema", status: .completed),
                ProjectThreadTodoItem(text: "Build UI", status: .completed),
                ProjectThreadTodoItem(text: "Run tests", status: .inProgress),
            ]
        )
        state.apply(.threadTodoUpdated(projectSlug: "alpha", threadId: "thr_1", terminalAddress: "t1", todo: todo))
        #expect(ProjectsHelpers.todoPillLabel(for: state.todoByThreadId["thr_1"]) == "2/3")
        state.apply(.threadTodoUpdated(projectSlug: "alpha", threadId: "thr_1", terminalAddress: "t1", todo: nil))
        #expect(state.todoByThreadId["thr_1"] == nil)

        // Proposal lifecycle preserves resolved entry in proposalsById while clearing pendingProposals
        let propPending = ProjectThreadProposal(
            id: "prop_1",
            projectSlug: "alpha",
            summary: "Start new threads",
            status: .pending,
            items: [ProjectThreadProposalItem(id: "i1", title: "Slice F4", status: .pending)],
            createdAt: 10,
            updatedAt: 10
        )
        state.apply(.proposalCreated(proposal: propPending))
        #expect(state.infoBySlug["alpha"]?.pendingProposals.count == 1)

        var propResolved = propPending
        propResolved.status = .resolved
        propResolved.items[0].status = .started
        propResolved.items[0].threadId = "thr_3"
        state.apply(.proposalUpdated(proposal: propResolved))
        #expect(state.infoBySlug["alpha"]?.pendingProposals.isEmpty == true)
        #expect(state.proposalsById["prop_1"]?.status == .resolved)

        // P2P 3-button approval lifecycle updates grants and preserves calm resolved request state
        let p2pReq = ProjectP2PApprovalRequest(
            id: "p2p_1",
            fromProjectSlug: "alpha",
            toProjectSlug: "beta",
            mode: .ask,
            body: "Ready for release?",
            correlationId: "c1",
            hop: 1,
            createdAt: 20,
            status: .pending
        )
        state.apply(.p2pApprovalRequested(request: p2pReq))
        #expect(state.infoBySlug["alpha"]?.pendingP2PApprovals.count == 1)
        // Pending outgoing P2P increments project waiting badge without counting on receiver
        #expect(state.waitingCount(for: "alpha", snapshot: nil) == 2)
        #expect(state.waitingThreadCount(for: "alpha", snapshot: nil) == 1)
        #expect(state.indicator(for: "alpha", snapshot: nil) == .blocked(waitingCount: 2))
        #expect(state.waitingCount(for: "beta", snapshot: nil) == 0)

        // Pending outgoing P2P on a project with zero waiting threads still shows blocked indicator
        let betaOutgoing = ProjectP2PApprovalRequest(
            id: "p2p_beta_1",
            fromProjectSlug: "beta",
            toProjectSlug: "alpha",
            mode: .notify,
            body: "Deploy ready",
            correlationId: "c2",
            hop: 1,
            createdAt: 21,
            status: .pending
        )
        #expect(state.indicator(for: "beta", snapshot: nil, extraPendingP2P: [betaOutgoing]) == .blocked(waitingCount: 1))
        state.apply(.p2pApprovalRequested(request: betaOutgoing))
        #expect(state.waitingCount(for: "beta", snapshot: nil, extraPendingP2P: [betaOutgoing]) == 1)
        state.reconcilePendingP2P([p2pReq])
        #expect(state.waitingCount(for: "beta", snapshot: nil) == 0)
        #expect(state.indicator(for: "beta", snapshot: nil) == .idle)

        var resolvedReq = p2pReq
        resolvedReq.status = .alwaysAllowed
        resolvedReq.decision = .alwaysAllow
        let grant = ProjectP2PGrant(key: "alpha:beta", projects: ["alpha", "beta"], grantedAt: 25, grantedBy: "user")
        state.apply(.p2pApprovalResolved(request: resolvedReq, grant: grant))
        #expect(state.infoBySlug["alpha"]?.pendingP2PApprovals.isEmpty == true)
        #expect(state.waitingCount(for: "alpha", snapshot: nil) == 1)
        #expect(state.p2pApprovalsById["p2p_1"]?.status == .alwaysAllowed)
        #expect(state.infoBySlug["alpha"]?.p2pGrants.count == 1)

        state.apply(.p2pGrantsRevoked(projectSlug: "alpha", removedGrants: 1))
        #expect(state.infoBySlug["alpha"]?.p2pGrants.isEmpty == true)

        // Routine run updates lastRunStatus including quiet (no output)
        let routine = ProjectRoutine(
            id: "rtn_1",
            name: "Nightly CI",
            prompt: "Check CI",
            enabled: true,
            trigger: .cron(expression: "0 9 * * *", timezone: nil),
            createdAt: 1,
            updatedAt: 1
        )
        state.setRoutines(ProjectRoutinesListResult(routines: [routine], recentRuns: []), for: "alpha")
        state.apply(
            .routineRun(
                record: ProjectRoutineRunRecord(
                    id: "run_1",
                    projectSlug: "alpha",
                    routineId: "rtn_1",
                    routineName: "Nightly CI",
                    triggerKind: .manual,
                    startedAt: 100,
                    finishedAt: 120,
                    status: .noOutput,
                    silent: true
                )
            )
        )
        #expect(state.routinesBySlug["alpha"]?.routines.first?.lastRunStatus == .noOutput)
        #expect(state.routinesBySlug["alpha"]?.recentRuns.first?.silent == true)

        // Track project subscriptions and clear on project deletion
        let sub = ProjectSubscriptionSummary.pr(
            id: "sub_1",
            projectSlug: "alpha",
            threadId: "thr_1",
            repo: "glows777/Vela",
            prNumber: 42,
            events: [.ciStatus, .reviewState],
            intervalSec: 300,
            createdAt: 200,
            lastPolledAt: 200,
            state: "OPEN",
            merged: false,
            title: "Projects v3",
            ciStatus: "passing",
            reviewState: "APPROVED"
        )
        state.apply(.projectSubscriptionsChanged(projectSlug: "alpha", subscriptions: [sub]))
        #expect(state.subscriptionsBySlug["alpha"] == [sub])

        // Reconcile removes disappeared threads and updates main address
        state.apply(
            .projectReconciled(
                projectSlug: "alpha",
                mainStatus: .reattached,
                mainTerminalAddress: "t-main-new",
                addedThreads: [],
                updatedThreads: [],
                disappearedThreadIds: ["thr_2"]
            )
        )
        #expect(state.infoBySlug["alpha"]?.project.mainTerminalAddress == "t-main-new")
        #expect(state.infoBySlug["alpha"]?.threads.map(\.id) == ["thr_1"])
        #expect(state.indicator(for: "alpha", snapshot: nil) == .thinking)

        state.apply(.projectDeleted(slug: "alpha"))
        #expect(state.subscriptionsBySlug["alpha"] == nil)
    }

    @Test("Projects v3 RPCs encode listMessages, sendMessage, listSubscriptions, setPresenceView, and routine target")
    func projectsV3RpcEncodingAndRoutineTriggerParity() throws {
        // 1. listMessages / sendMessage / listSubscriptions / setPresenceView
        let listMsgWire = try BridgeWireParser.encodeRequest(
            id: "v3-lm",
            scope: .projects,
            payload: ProjectsScopeRequest.listMessages(
                projectSlug: "alpha",
                target: "channel",
                limit: 25,
                beforeMessageId: "msg_10"
            )
        )
        let listMsgObj = try #require(try JSONSerialization.jsonObject(with: Data(listMsgWire.utf8)) as? [String: Any])
        let listMsgPayload = try #require(listMsgObj["payload"] as? [String: Any])
        #expect(listMsgPayload["method"] as? String == "listMessages")
        #expect(listMsgPayload["target"] as? String == "channel")
        #expect(listMsgPayload["limit"] as? Int == 25)
        #expect(listMsgPayload["beforeMessageId"] as? String == "msg_10")

        let sendMsgWire = try BridgeWireParser.encodeRequest(
            id: "v3-sm",
            scope: .projects,
            payload: ProjectsScopeRequest.sendMessage(
                projectSlug: "alpha",
                target: "channel",
                content: "Kick off audit",
                quoteMessageId: "msg_9"
            )
        )
        let sendMsgObj = try #require(try JSONSerialization.jsonObject(with: Data(sendMsgWire.utf8)) as? [String: Any])
        let sendMsgPayload = try #require(sendMsgObj["payload"] as? [String: Any])
        #expect(sendMsgPayload["method"] as? String == "sendMessage")
        #expect(sendMsgPayload["content"] as? String == "Kick off audit")
        #expect(sendMsgPayload["quoteMessageId"] as? String == "msg_9")

        let subsWire = try BridgeWireParser.encodeRequest(
            id: "v3-ls",
            scope: .projects,
            payload: ProjectsScopeRequest.listSubscriptions(projectSlug: "alpha", threadId: "thr_1")
        )
        let subsObj = try #require(try JSONSerialization.jsonObject(with: Data(subsWire.utf8)) as? [String: Any])
        let subsPayload = try #require(subsObj["payload"] as? [String: Any])
        #expect(subsPayload["method"] as? String == "listSubscriptions")
        #expect(subsPayload["threadId"] as? String == "thr_1")

        let presenceWire = try BridgeWireParser.encodeRequest(
            id: "v3-pv",
            scope: .projects,
            payload: ProjectsScopeRequest.setPresenceView(
                projectSlug: "alpha",
                view: .channel,
                hasMainDraft: true
            )
        )
        let presenceObj = try #require(try JSONSerialization.jsonObject(with: Data(presenceWire.utf8)) as? [String: Any])
        let presencePayload = try #require(presenceObj["payload"] as? [String: Any])
        #expect(presencePayload["method"] as? String == "setPresenceView")
        #expect(presencePayload["view"] as? String == "channel")
        #expect(presencePayload["hasMainDraft"] as? Bool == true)

        // 2. routinesUpsert target
        let routineWire = try BridgeWireParser.encodeRequest(
            id: "rtn-v3",
            scope: .projects,
            payload: ProjectsScopeRequest.routinesUpsert(
                projectSlug: "alpha",
                routine: ProjectRoutineUpsertInput(
                    name: "Nightly Audit",
                    prompt: "Check main",
                    enabled: true,
                    trigger: .cron(expression: "0 9 * * *", timezone: nil),
                    target: .thread
                )
            )
        )
        let routineObj = try #require(
            try JSONSerialization.jsonObject(with: Data(routineWire.utf8)) as? [String: Any]
        )
        let routinePayload = try #require(routineObj["payload"] as? [String: Any])
        let routineBody = try #require(routinePayload["routine"] as? [String: Any])
        #expect(routineBody["target"] as? String == "thread")

        // Editing an existing routine on iOS must preserve Cron timezone and Webhook repo/filter
        let cronPreserved = ProjectsHelpers.submittedRoutineTrigger(
            isCron: true,
            cronExpression: " 0 10 * * 1-5 ",
            webhookEvent: "pull_request",
            existing: .cron(expression: "0 9 * * 1-5", timezone: "Asia/Shanghai")
        )
        #expect(cronPreserved == .cron(expression: "0 10 * * 1-5", timezone: "Asia/Shanghai"))

        let webhookPreserved = ProjectsHelpers.submittedRoutineTrigger(
            isCron: false,
            cronExpression: "0 9 * * *",
            webhookEvent: " issues ",
            existing: .webhook(event: "pull_request", repo: "glows777/Vela", filter: "action=opened,branch=main")
        )
        #expect(
            webhookPreserved
                == .webhook(event: "issues", repo: "glows777/Vela", filter: "action=opened,branch=main")
        )

        // Switching trigger modes or creating a new routine starts with clean nil metadata
        let switchedToWebhook = ProjectsHelpers.submittedRoutineTrigger(
            isCron: false,
            cronExpression: "0 9 * * *",
            webhookEvent: "push",
            existing: .cron(expression: "0 9 * * *", timezone: "Asia/Shanghai")
        )
        #expect(switchedToWebhook == .webhook(event: "push", repo: nil, filter: nil))

        let createdCron = ProjectsHelpers.submittedRoutineTrigger(
            isCron: true,
            cronExpression: "0 9 * * *",
            webhookEvent: "pull_request",
            existing: nil
        )
        #expect(createdCron == .cron(expression: "0 9 * * *", timezone: nil))
    }

    @Test("collectInlineCardIds extracts inline proposal and P2P IDs across turns and live preview to prevent dock duplicates")
    func collectInlineCardIdsDeduplication() {
        let turn = CanonicalTurn(
            id: "turn_1",
            message: ChatMessage(
                id: "m_1",
                sessionId: "t-main",
                role: .assistant,
                text: "",
                createdAt: "2026-12-27T00:00:00Z"
            ),
            mergedMessageIds: ["m_1"],
            segments: [],
            displayText: "",
            displaySegments: [
                .projectInline(
                    id: "seg_1",
                    inline: .threadPill(threadId: "thr_1", label: "Fix API", status: "working", raw: "[[thread:thr_1]]")
                ),
                .projectInline(
                    id: "seg_2",
                    inline: .proposeThreadsCard(
                        proposalId: "prop_inline",
                        projectSlug: "alpha",
                        title: "Start",
                        status: .pending,
                        items: []
                    )
                ),
            ]
        )
        let preview = HerdrLivePreview(
            terminal: "t-main",
            engine: "claude",
            phase: .streaming,
            baseTotalLines: 1,
            turn: 2,
            updatedAt: 1_798_004_000_000,
            displaySegments: [
                .projectInline(
                    id: "seg_3",
                    inline: .p2pApprovalCard(
                        requestId: "p2p_inline",
                        fromProject: "alpha",
                        toProject: "beta",
                        mode: .ask,
                        messageBody: "Ping",
                        correlationId: "corr_1",
                        hop: 1,
                        status: .pending
                    )
                ),
            ]
        )

        let ids = ProjectsHelpers.collectInlineCardIds(turns: [turn], livePreview: preview)
        #expect(ids.proposalIds == ["prop_inline"])
        #expect(ids.p2pRequestIds == ["p2p_inline"])
    }

    @Test("Library ordering pins Artifacts first, then folders, then files, and Worktree PR RPC encodes cleanly")
    func libraryOrderingAndWorktreePrEncoding() throws {
        let nodes = [
            ProjectLibraryNode(path: "notes.md", name: "notes.md", kind: .file, sizeBytes: 120, updatedAt: 10),
            ProjectLibraryNode(path: "docs", name: "docs", kind: .directory, sizeBytes: 0, updatedAt: 10),
            ProjectLibraryNode(path: "@linked/l1", name: "Design", kind: .linkedFolder, sizeBytes: 0, updatedAt: 10),
            ProjectLibraryNode(path: "Artifacts", name: "Artifacts", kind: .directory, sizeBytes: 0, updatedAt: 10),
        ]
        let ordered = ProjectsHelpers.orderedLibraryNodes(nodes)
        #expect(ordered.map(\.name) == ["Artifacts", "docs", "Design", "notes.md"])

        let encoded = try BridgeWireParser.encodeRequest(
            id: "pr1",
            scope: .herdr,
            payload: HerdrScopeRequest.getWorktreePrStatus(
                input: HerdrGetWorktreePrStatusInput(machine: nil, repoPath: "/repo", branch: "projects/f4")
            )
        )
        let obj = try #require(try JSONSerialization.jsonObject(with: Data(encoded.utf8)) as? [String: Any])
        #expect(obj["scope"] as? String == "herdr")
        let payload = try #require(obj["payload"] as? [String: Any])
        #expect(payload["method"] as? String == "getWorktreePrStatus")

        // Linked file with @linked/<id>/... path omits linkedFolderId so host resolveLibraryReadTarget accepts it
        let linkedNode = ProjectLibraryNode(
            path: "@linked/lf_1/docs/spec.md",
            name: "spec.md",
            kind: .file,
            sizeBytes: 256,
            updatedAt: 10,
            linkedFolderId: "lf_1",
            readOnly: true
        )
        let linkedTarget = ProjectsHelpers.libraryReadTarget(for: linkedNode)
        #expect(linkedTarget.targetPath == "@linked/lf_1/docs/spec.md")
        #expect(linkedTarget.linkedFolderId == nil)

        let relativeLinkedNode = ProjectLibraryNode(
            path: "docs/spec.md",
            name: "spec.md",
            kind: .file,
            sizeBytes: 256,
            updatedAt: 10,
            linkedFolderId: "lf_1",
            readOnly: true
        )
        let relativeTarget = ProjectsHelpers.libraryReadTarget(for: relativeLinkedNode)
        #expect(relativeTarget.targetPath == "docs/spec.md")
        #expect(relativeTarget.linkedFolderId == "lf_1")

        // Submitted instructions save records only the submitted text so concurrent edits remain dirty
        let concurrentSave = ProjectsHelpers.markInstructionsSubmitted(
            submitted: "v1 rules",
            currentDraft: "v1 rules\nv2 unsaved edit"
        )
        #expect(concurrentSave.saved == "v1 rules")
        #expect(concurrentSave.isDirty == true)

        let cleanSave = ProjectsHelpers.markInstructionsSubmitted(
            submitted: "v2 rules",
            currentDraft: "v2 rules"
        )
        #expect(cleanSave.saved == "v2 rules")
        #expect(cleanSave.isDirty == false)
    }

    @Test("Hard Exit Gate: All non-generated mobile Swift files stay <= 800L, 0 WebKit/WKWebView, 0 MDX lexers")
    func hardExitGateLineBudgetAndZeroWebKit() throws {
        let mobileRoot = Self.mobileRootURL
        let sourceRoots = [
            mobileRoot.appendingPathComponent("Packages/VelaMobile/Sources"),
            mobileRoot.appendingPathComponent("Vela"),
        ]
        let allRoots = sourceRoots + [
            mobileRoot.appendingPathComponent("Packages/VelaMobile/Tests"),
            mobileRoot.appendingPathComponent("VelaTests"),
        ]

        // Verify all 3 deleted Swift MDX byte-lexer files stay absent.
        let protocolDir = mobileRoot.appendingPathComponent("Packages/VelaMobile/Sources/VelaProtocol")
        for deleted in [
            "IntelligentUIMdxDetector.swift",
            "IntelligentUIMdxExpr.swift",
            "IntelligentUIMdxStreamMask.swift",
        ] {
            #expect(!FileManager.default.fileExists(atPath: protocolDir.appendingPathComponent(deleted).path))
        }

        // Verify every non-generated Swift source & test file stays strictly <= 800 lines.
        var oversized: [String] = []
        for root in allRoots {
            guard let enumerator = FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil) else {
                continue
            }
            for case let url as URL in enumerator where url.pathExtension == "swift" {
                if url.lastPathComponent.hasSuffix(".generated.swift") { continue }
                let text = try String(contentsOf: url, encoding: .utf8)
                let lineCount = text.components(separatedBy: .newlines).count
                if lineCount > 800 {
                    oversized.append("\(url.lastPathComponent): \(lineCount)L")
                }
            }
        }
        #expect(oversized.isEmpty, "Swift files exceeding 800-line ceiling: \(oversized)")

        // Verify 0 WebKit imports or WKWebView usage anywhere in mobile production sources.
        let forbiddenWebView = "WKWeb" + "View("
        for root in sourceRoots {
            guard let enumerator = FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil) else {
                continue
            }
            for case let url as URL in enumerator where url.pathExtension == "swift" {
                let text = try String(contentsOf: url, encoding: .utf8)
                for line in text.components(separatedBy: .newlines) {
                    let trimmed = line.trimmingCharacters(in: .whitespaces)
                    if trimmed.hasPrefix("//") || trimmed.hasPrefix("*") { continue }
                    #expect(!trimmed.hasPrefix("import WebKit"), "Forbidden WebKit import in \(url.lastPathComponent)")
                    #expect(!trimmed.contains(forbiddenWebView), "Forbidden WKWebView in \(url.lastPathComponent)")
                }
            }
        }
    }
}
