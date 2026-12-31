import Foundation
import Testing
@testable import VelaProtocol

@Suite("Projects Pack A StatusMark Aggregation & Cross-Platform Parity")
struct ProjectsStatusMarkTests {
    private func makeProject(
        slug: String = "alpha",
        mainAddress: String? = "t-main"
    ) -> ProjectRecord {
        ProjectRecord(
            schemaVersion: 1,
            id: "proj_\(slug)",
            slug: slug,
            name: slug.capitalized,
            goal: "Unify status marks",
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
            pinned: false,
            archived: false,
            mainTerminalAddress: mainAddress,
            createdAt: 1_798_000_000_000,
            updatedAt: 1_798_000_000_000
        )
    }

    private func makeThread(
        id: String,
        address: String,
        status: ProjectThreadStatus = .working
    ) -> ProjectThreadRef {
        ProjectThreadRef(
            id: id,
            title: "Thread \(id)",
            terminalAddress: address,
            machine: nil,
            engine: .codex,
            repoId: "r1",
            worktreePath: "/tmp/wt/\(id)",
            branch: "feat/\(id)",
            baseRef: "main",
            status: status,
            pinned: false,
            createdAt: 1_798_000_000_000,
            updatedAt: 1_798_001_000_000
        )
    }

    @Test("Fallback HerdrSidebarQueries.statusMark classifies thinking vs working identically to Desktop terminal-classify")
    func fallbackThinkingVsWorkingClassification() {
        let thinkingBare = HerdrTerminal(
            address: "t-think-bare",
            engine: "claude",
            title: "Think",
            state: "live",
            status: HerdrStatus(state: "working", app: "claude")
        )
        let thinkingMsg = HerdrTerminal(
            address: "t-think-msg",
            engine: "claude",
            title: "Think",
            state: "live",
            status: HerdrStatus(state: "working", app: "claude", msg: "Reasoning through layout")
        )
        let workingMsg = HerdrTerminal(
            address: "t-work-msg",
            engine: "codex",
            title: "Work",
            state: "live",
            status: HerdrStatus(state: "working", app: "codex", msg: "Running swift test")
        )
        let workingKind = HerdrTerminal(
            address: "t-work-kind",
            engine: "codex",
            title: "Work",
            state: "live",
            status: HerdrStatus(state: "working", app: "codex", kind: "tool")
        )
        let blockedErr = HerdrTerminal(
            address: "t-err",
            engine: "agy",
            title: "Err",
            state: "live",
            status: HerdrStatus(state: "error", app: "agy", msg: "Quota reached")
        )

        #expect(HerdrSidebarQueries.statusMark(for: thinkingBare, in: nil) == .thinking)
        #expect(HerdrSidebarQueries.statusMark(for: thinkingMsg, in: nil) == .thinking)
        #expect(HerdrSidebarQueries.statusMark(for: workingMsg, in: nil) == .working)
        #expect(HerdrSidebarQueries.statusMark(for: workingKind, in: nil) == .working)
        #expect(HerdrSidebarQueries.statusMark(for: blockedErr, in: nil) == .blocked)
    }

    @Test("ProjectRowIndicator enforces blocked > working > thinking > idle and never leaks stuck done checkmarks")
    func indicatorPriorityAndNoStuckDone() {
        var state = ProjectsLiveState()
        state.setProjects([makeProject(slug: "alpha", mainAddress: "t-main")])

        let thThink = makeThread(id: "th-1", address: "t-think", status: .working)
        let thWork = makeThread(id: "th-2", address: "t-work", status: .working)
        let thReady = makeThread(id: "th-3", address: "t-done", status: .readyForReview)
        state.apply(.threadLaunched(projectSlug: "alpha", thread: thThink))
        state.apply(.threadLaunched(projectSlug: "alpha", thread: thWork))
        state.apply(.threadLaunched(projectSlug: "alpha", thread: thReady))

        let termThink = HerdrTerminal(
            address: "t-think",
            engine: "claude",
            title: "Think",
            state: "live",
            status: HerdrStatus(state: "working", app: "claude")
        )
        let termWork = HerdrTerminal(
            address: "t-work",
            engine: "codex",
            title: "Work",
            state: "live",
            status: HerdrStatus(state: "working", app: "codex", msg: "Building app")
        )
        let termBlocked = HerdrTerminal(
            address: "t-main",
            engine: "claude",
            title: "Main",
            state: "live",
            status: HerdrStatus(state: "blocked", app: "claude", kind: "permission")
        )
        let termDoneUnread = HerdrTerminal(
            address: "t-done",
            engine: "codex",
            title: "Done",
            labels: [HerdrLabels.seen: "0"],
            state: "live",
            turn: 4,
            status: HerdrStatus(state: "done", app: "codex")
        )

        // blocked > working > thinking
        let blockedSnap = HerdrSnapshot(
            connection: .connected,
            terminals: [termThink, termWork, termBlocked, termDoneUnread]
        )
        #expect(state.indicator(for: "alpha", snapshot: blockedSnap) == .blocked(waitingCount: 1))
        #expect(state.indicator(for: "alpha", snapshot: blockedSnap).statusMarkState == .blocked)

        // working > thinking
        let workingSnap = HerdrSnapshot(
            connection: .connected,
            terminals: [termThink, termWork, termDoneUnread]
        )
        #expect(state.indicator(for: "alpha", snapshot: workingSnap) == .working)
        #expect(state.indicator(for: "alpha", snapshot: workingSnap).statusMarkState == .working)

        // thinking only (resolve th-2 to done)
        var resolvedWork = thWork
        resolvedWork.status = .done
        state.apply(.threadResolved(projectSlug: "alpha", thread: resolvedWork))
        let thinkingSnap = HerdrSnapshot(
            connection: .connected,
            terminals: [termThink, termDoneUnread]
        )
        #expect(state.indicator(for: "alpha", snapshot: thinkingSnap) == .thinking)
        #expect(state.indicator(for: "alpha", snapshot: thinkingSnap).statusMarkState == .thinking)

        // Host-projected sidebarTree .done checkmark on idle Project terminal must NOT stick
        var resolvedThink = thThink
        resolvedThink.status = .done
        state.apply(.threadResolved(projectSlug: "alpha", thread: resolvedThink))
        let projectedDoneItem = HerdrSidebarTreeItem(
            terminal: termDoneUnread,
            kind: .agent,
            title: "Done",
            engineTag: "codex",
            tone: .unread,
            statusMark: .done,
            pinned: false,
            depth: 0,
            paneDepth: 0,
            activityMs: 1_000,
            attentionRank: 2
        )
        let doneTree = HerdrSidebarTree(
            machines: [],
            other: [projectedDoneItem],
            totalLive: 1,
            attentionAddresses: [],
            tabPanesByAddress: [:]
        )
        let doneSnap = HerdrSnapshot(
            connection: .connected,
            terminals: [termDoneUnread],
            sidebarTree: doneTree
        )
        #expect(ProjectsHelpers.threadStatusMark(for: thReady, snapshot: doneSnap) == nil)
        #expect(state.indicator(for: "alpha", snapshot: doneSnap) == .idle)
        #expect(state.indicator(for: "alpha", snapshot: doneSnap).statusMarkState == nil)
    }

    @Test("Active background subagents promote an idle Project Main terminal to working")
    func activeSubagentsPromoteToWorking() {
        var state = ProjectsLiveState()
        state.setProjects([makeProject(slug: "alpha", mainAddress: "t-main")])
        let idleMain = HerdrTerminal(
            address: "t-main",
            engine: "claude",
            title: "Main",
            state: "live",
            status: HerdrStatus(state: "idle", app: "claude")
        )
        let subagentSnap = HerdrSnapshot(
            connection: .connected,
            terminals: [idleMain],
            activeSubagents: [
                "t-main": HerdrActiveSubagentsState(count: 1, entries: [], checkedAtMs: 1_798_000_000_000),
            ]
        )
        #expect(state.indicator(for: "alpha", snapshot: subagentSnap) == .working)
    }
}
