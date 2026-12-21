import Foundation
import Testing
@testable import VelaProtocol

@Suite("Herdr Host-Projected Sidebar Tree, Sorting, Multi-Pane & launchAgent RPC Parity")
struct HerdrSidebarModelTests {
    private func makeTerminal(
        address: String,
        machine: String? = nil,
        engine: String? = "claude",
        title: String = "",
        name: String? = nil,
        labels: [String: String] = [:],
        argv: [String] = ["claude"],
        cwd: String = "/workspace/vela",
        state: String = "live",
        createdMs: Int64 = 1_766_200_000_000,
        finishedMs: Int64? = nil,
        parent: String? = nil,
        turn: Int = 1,
        status: HerdrStatus? = nil,
        statusMs: Int64? = nil,
        records: [String: HerdrStatus] = [:],
        foreground: HerdrForeground? = nil
    ) -> HerdrTerminal {
        HerdrTerminal(
            address: address,
            machine: machine,
            engine: engine,
            name: name,
            title: title,
            labels: labels,
            argv: argv,
            cwd: cwd,
            state: state,
            createdMs: createdMs,
            finishedMs: finishedMs,
            parent: parent,
            turn: turn,
            status: status,
            statusMs: statusMs,
            records: records,
            foreground: foreground
        )
    }

    @Test("Reads host-projected sidebarTree, multi-pane tabs, space context, and space selection")
    func sidebarTreeQueriesAndSpaceContext() {
        let nowMs: Int64 = 1_766_200_000_000
        let tWait = makeTerminal(
            address: "t-wait",
            title: "Confirm PR merge",
            labels: [HerdrLabels.space: "sp-vela", HerdrLabels.pinned: "1"],
            createdMs: nowMs - 120_000,
            status: HerdrStatus(state: "blocked", msg: "Allow edit?")
        )
        let tWork = makeTerminal(
            address: "t-work",
            engine: "agy",
            title: "Fix Terminal",
            labels: [HerdrLabels.space: "sp-vela"],
            createdMs: nowMs - 60_000,
            status: HerdrStatus(state: "working", msg: "Running tests", kind: "command")
        )
        let tShell = makeTerminal(
            address: "t-shell",
            engine: "zsh",
            title: "zsh",
            labels: [HerdrLabels.space: "sp-vela"],
            argv: ["zsh"],
            createdMs: nowMs - 30_000
        )

        let itemWait = HerdrSidebarTreeItem(
            terminal: tWait,
            kind: .agent,
            title: "Confirm PR merge",
            engineTag: "claude",
            tone: .waiting,
            statusMark: .blocked,
            pinned: true,
            depth: 0,
            tabKey: "doc::sp-vela:tab-1",
            paneDepth: 0,
            activityMs: nowMs - 120_000,
            attentionRank: 0
        )
        let itemWork = HerdrSidebarTreeItem(
            terminal: tWork,
            kind: .agent,
            title: "Fix Terminal",
            engineTag: "agy",
            tone: .working,
            statusMark: .working,
            pinned: false,
            depth: 1,
            tabKey: "doc::sp-vela:tab-1",
            paneDepth: 1,
            activityMs: nowMs - 60_000,
            attentionRank: 1
        )
        let itemShell = HerdrSidebarTreeItem(
            terminal: tShell,
            kind: .shell,
            title: "zsh",
            engineTag: "zsh",
            tone: .idle,
            statusMark: nil,
            pinned: false,
            depth: 0,
            paneDepth: 0,
            activityMs: nowMs - 30_000,
            attentionRank: 3
        )
        let panes = [
            HerdrSidebarTabPane(address: "t-wait", index: 1, title: "Confirm PR merge", kind: .agent),
            HerdrSidebarTabPane(address: "t-work", index: 2, title: "Fix Terminal", kind: .agent),
        ]
        let tree = HerdrSidebarTree(
            machines: [
                HerdrSidebarTreeMachineGroup(
                    machine: nil,
                    isLocal: true,
                    state: "connected",
                    spaces: [
                        HerdrSidebarTreeSpace(
                            key: "::sp-vela",
                            spaceId: "sp-vela",
                            realSpaceId: "sp-vela",
                            name: "Vela",
                            folder: "/workspace/vela",
                            machine: nil,
                            inHerdrDoc: true,
                            items: [itemWait, itemWork],
                            terminals: [itemShell]
                        )
                    ]
                )
            ],
            other: [],
            totalLive: 3,
            attentionAddresses: ["t-wait"],
            tabPanesByAddress: ["t-wait": panes, "t-work": panes]
        )

        let docs: [String: HerdrAppDoc] = [
            "": HerdrAppDoc(
                machine: nil,
                version: 2,
                spaces: [
                    HerdrSpace(id: "sp-vela", name: "Vela", folder: "/workspace/vela", tabs: []),
                    HerdrSpace(id: "sp-empty", name: "Empty Space", folder: "/workspace/empty", tabs: []),
                ]
            )
        ]

        let snapshot = HerdrSnapshot(
            connection: .connected,
            terminals: [tWait, tWork, tShell],
            machines: [],
            docs: docs,
            sidebarTree: tree
        )

        #expect(HerdrSidebarQueries.needsYou(from: snapshot).map(\.id) == ["t-wait"])
        #expect(HerdrSidebarQueries.activeAgents(from: snapshot).map(\.id) == ["t-work"])
        #expect(HerdrSidebarQueries.tabPanes(for: tWait, in: snapshot).map(\.address) == ["t-wait", "t-work"])
        #expect(HerdrSidebarQueries.footerSummary(from: snapshot) == (3, 1))
        #expect(HerdrSidebarQueries.displayTitle(for: tWait, in: snapshot) == "Confirm PR merge")
        #expect(HerdrSidebarQueries.statusMark(for: tWork, in: snapshot)?.statusMarkState == .working)

        let ctx = HerdrSidebarQueries.resolveSpaceContext(for: tWait, in: snapshot)
        #expect(ctx.spaceName == "Vela")
        let spaceTermIds: [String] = ctx.spaceTerminals.map(\.id)
        #expect(spaceTermIds == ["t-shell"])

        let options = HerdrSpaceSelection.collectSpaces(from: snapshot)
        #expect(options.contains(where: { $0.realSpaceId == "sp-vela" && !$0.empty }))
        #expect(options.contains(where: { $0.realSpaceId == "sp-empty" && $0.empty }))

        let statusView = HerdrSidebarSorter.buildStatusView(tree)
        let statusTones: [HerdrSidebarAgentTone] = statusView.sections.map(\.tone)
        #expect(statusTones == [.waiting, .working])
        let statusTermIds: [String] = statusView.terminals.map(\.id)
        #expect(statusTermIds == ["t-shell"])

        let now = Date(timeIntervalSince1970: Double(nowMs) / 1000.0)
        let timeView = HerdrSidebarSorter.buildTimeView(tree, now: now, calendar: Calendar(identifier: .gregorian))
        #expect(timeView.sections.first?.bucket == .pinned)
        #expect(HerdrSidebarSorter.formatRelativeTime(timestampMs: nowMs - 125_000, nowMs: nowMs) == "2m")
    }

    @Test("Encodes HerdrScopeRequest.launchAgent intent and setActiveTerminal nil")
    func launchAgentIntentAndRPCEncoding() throws {
        #expect(HerdrLaunchAgentIntent.supportsBypassPermissions(agent: "claude"))
        #expect(HerdrLaunchAgentIntent.supportsBypassPermissions(agent: "codex"))
        #expect(HerdrLaunchAgentIntent.supportsBypassPermissions(agent: "agy"))
        #expect(!HerdrLaunchAgentIntent.supportsBypassPermissions(agent: "pi"))
        #expect(!HerdrLaunchAgentIntent.supportsBypassPermissions(agent: "vela"))
        #expect(HerdrLaunchAgentIntent.bypassFlagDescription(for: "codex") == "--dangerously-bypass-approvals-and-sandbox")

        let launchReq = HerdrScopeRequest.launchAgent(
            intent: HerdrLaunchAgentIntent(
                agent: "agy",
                machine: "linux-box",
                folder: "/srv/app",
                name: "audit",
                firstMessage: "Fix build",
                spaceId: "sp-1",
                bypassPermissions: true
            )
        )
        let launchWire = try BridgeWireParser.encodeRequest(
            id: "r-launch",
            scope: .herdr,
            payload: launchReq
        )
        let launchObj = try #require(JSONSerialization.jsonObject(with: Data(launchWire.utf8)) as? [String: Any])
        let launchPayload = try #require(launchObj["payload"] as? [String: Any])
        #expect(launchPayload["method"] as? String == "launchAgent")
        let intentObj = try #require(launchPayload["intent"] as? [String: Any])
        #expect(intentObj["agent"] as? String == "agy")
        #expect(intentObj["machine"] as? String == "linux-box")
        #expect(intentObj["firstMessage"] as? String == "Fix build")
        #expect(intentObj["bypassPermissions"] as? Bool == true)

        let activeNil = try BridgeWireParser.encodeRequest(
            id: "r1",
            scope: .herdr,
            payload: HerdrScopeRequest.setActiveTerminal(terminal: nil)
        )
        let obj = try #require(JSONSerialization.jsonObject(with: Data(activeNil.utf8)) as? [String: Any])
        let payload = try #require(obj["payload"] as? [String: Any])
        #expect(payload["method"] as? String == "setActiveTerminal")
        #expect(payload["terminal"] is NSNull)
    }
}
