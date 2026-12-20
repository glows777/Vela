import Foundation
import Testing
@testable import VelaProtocol

@Suite("Herdr Sidebar Model, Sorting, Multi-Pane & RPC Parity")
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

    @Test("Strictly enforces herdr.seen missing !== 0 and herdr.pinned truthiness")
    func seenMissingIsNotZeroAndPinnedSemantics() {
        let missingSeen = makeTerminal(address: "t1", turn: 5)
        #expect(HerdrTerminalClassifier.terminalTone(missingSeen) == .idle)
        #expect(HerdrTerminalClassifier.sidebarStatusMark(missingSeen) == nil)

        let unread = makeTerminal(address: "t2", labels: [HerdrLabels.seen: "4"], turn: 5)
        #expect(HerdrTerminalClassifier.terminalTone(unread) == .unread)
        #expect(HerdrTerminalClassifier.sidebarStatusMark(unread) == .done)

        let read = makeTerminal(address: "t3", labels: [HerdrLabels.seen: "5"], turn: 5)
        #expect(HerdrTerminalClassifier.terminalTone(read) == .idle)
        #expect(HerdrTerminalClassifier.sidebarStatusMark(read) == nil)

        let blocked = makeTerminal(
            address: "t4",
            labels: [HerdrLabels.seen: "5"],
            turn: 5,
            status: HerdrStatus(state: "blocked", msg: "Allow edit?")
        )
        #expect(HerdrTerminalClassifier.terminalTone(blocked) == .waiting)
        #expect(HerdrTerminalClassifier.sidebarStatusMark(blocked) == .blocked)

        let thinking = makeTerminal(
            address: "t5",
            status: HerdrStatus(state: "working", msg: "Reasoning through diff")
        )
        #expect(HerdrTerminalClassifier.terminalTone(thinking) == .running)
        #expect(HerdrTerminalClassifier.sidebarStatusMark(thinking) == .thinking)

        let working = makeTerminal(
            address: "t6",
            status: HerdrStatus(state: "working", msg: "Running swift test", kind: "command")
        )
        #expect(HerdrTerminalClassifier.sidebarStatusMark(working) == .working)

        #expect(HerdrTerminalClassifier.isPinned(makeTerminal(address: "p1", labels: [HerdrLabels.pinned: "1"])))
        #expect(HerdrTerminalClassifier.isPinned(makeTerminal(address: "p2", labels: [HerdrLabels.pinned: "true"])))
        #expect(!HerdrTerminalClassifier.isPinned(makeTerminal(address: "p3", labels: [HerdrLabels.pinned: "0"])))
        #expect(!HerdrTerminalClassifier.isPinned(makeTerminal(address: "p4", labels: [HerdrLabels.pinned: "false"])))
        #expect(!HerdrTerminalClassifier.isPinned(makeTerminal(address: "p5", labels: [HerdrLabels.pinned: ""])))
        #expect(!HerdrTerminalClassifier.isPinned(makeTerminal(address: "p6")))
    }

    @Test("Classifies agents, non-AI processes, and plain shells and strips OSC title prefixes safely")
    func classificationAndTitleResolution() {
        let shell = makeTerminal(address: "s1", engine: nil, argv: ["/bin/zsh", "-li"], foreground: HerdrForeground(pid: 1, name: "zsh", argv: ["-zsh"], cwd: "/workspace/vela"))
        #expect(HerdrTerminalClassifier.classify(shell) == .shell)

        let proc = makeTerminal(
            address: "pr1",
            engine: nil,
            argv: ["python3", "-m", "http.server"],
            foreground: HerdrForeground(pid: 2, name: "python3", argv: ["python3", "-m", "http.server"], cwd: "/workspace/vela")
        )
        #expect(HerdrTerminalClassifier.classify(proc) == .process)
        #expect(HerdrTerminalClassifier.displayTitle(proc) == "http.server")
        #expect(HerdrTerminalClassifier.processRuntimeTag(proc, title: "http.server") == "python")

        let wrappedClaude = makeTerminal(
            address: "a1",
            engine: nil,
            title: "✳ Claude Code · Refactor SwiftUI shell",
            argv: ["/bin/zsh", "-lic", "exec \"$@\"", "_", "claude", "--model", "opus"]
        )
        #expect(HerdrTerminalClassifier.classify(wrappedClaude) == .agent)
        #expect(HerdrTerminalClassifier.displayTitle(wrappedClaude) == "Refactor SwiftUI shell")

        // Preserves kebab-case repo/branch names without corrupting hyphens.
        #expect(HerdrTerminalClassifier.stripAgentTitlePrefix("claude-code-review") == "claude-code-review")
        #expect(HerdrTerminalClassifier.stripAgentTitlePrefix("vela-leader") == "vela-leader")
        #expect(HerdrTerminalClassifier.stripAgentTitlePrefix("Antigravity CLI · Fix Terminal") == "Fix Terminal")
    }

    @Test("Groups Machine -> Space/Project with multi-pane L-nesting, processes before shells, and cwd containment")
    func sidebarGroupingMultiPaneAndTerminals() {
        let pane1 = makeTerminal(
            address: "t1",
            engine: "claude",
            title: "Pane One",
            labels: [HerdrLabels.space: "sp-vela"],
            createdMs: 100
        )
        let pane2 = makeTerminal(
            address: "t2",
            engine: "codex",
            title: "Pane Two",
            labels: [HerdrLabels.space: "sp-vela"],
            createdMs: 200
        )
        let devProc = makeTerminal(
            address: "t3",
            engine: nil,
            title: "",
            argv: ["bun", "run", "dev"],
            cwd: "/workspace/vela/apps/desktop",
            createdMs: 300,
            foreground: HerdrForeground(pid: 30, name: "bun", argv: ["bun", "run", "dev"], cwd: "/workspace/vela/apps/desktop")
        )
        let shell = makeTerminal(
            address: "t4",
            engine: nil,
            title: "zsh",
            argv: ["/bin/zsh", "-li"],
            cwd: "/workspace/vela",
            createdMs: 400,
            foreground: HerdrForeground(pid: 40, name: "zsh", argv: ["-zsh"], cwd: "/workspace/vela")
        )
        let remotePi = makeTerminal(
            address: "linux-box/t9",
            machine: "linux-box",
            engine: "pi",
            title: "Remote runner",
            cwd: "/srv/app",
            createdMs: 500
        )
        let spaceless = makeTerminal(
            address: "t-other",
            engine: "vela",
            title: "Floating",
            cwd: ""
        )

        let doc = HerdrAppDoc(
            machine: nil,
            version: 2,
            spaces: [
                HerdrSpace(
                    id: "sp-vela",
                    name: "Vela",
                    folder: "/workspace/vela",
                    tabs: [
                        HerdrTab(
                            id: "tab-1",
                            name: "Main",
                            terminals: ["t1", "t2"],
                            panes: [
                                "t1": HerdrTabPane(paneId: "p1", title: "Architect"),
                                "t2": HerdrTabPane(paneId: "p2", title: "Implementer"),
                            ]
                        )
                    ]
                ),
                HerdrSpace(id: "sp-empty", name: "Sandbox", folder: "/workspace/sandbox", tabs: []),
            ]
        )

        let snapshot = HerdrSnapshot(
            connection: .connected,
            version: "0.1.23",
            terminals: [pane1, pane2, devProc, shell, remotePi, spaceless],
            machines: [
                HerdrMachine(
                    name: "linux-box",
                    target: "dev@linux-box.example.test",
                    id: "m1",
                    host: "linux-box.example.test",
                    version: "0.1.23",
                    state: "connected"
                )
            ],
            docs: ["": doc]
        )

        let model = HerdrSidebarBuilder.buildSidebarModel(from: snapshot)
        #expect(model.totalLive == 6)
        #expect(model.machines.count == 2)
        #expect(model.machines[0].isLocal)
        #expect(model.machines[1].machine == "linux-box")
        #expect(model.other.map(\.terminal.address) == ["t-other"])

        let velaSpace = try! #require(model.machines[0].spaces.first)
        #expect(velaSpace.name == "Vela")
        #expect(velaSpace.realSpaceId == "sp-vela")
        // Multi-pane nesting: t2 nests under t1 with paneDepth == 1 and doc pane titles.
        #expect(velaSpace.items.map(\.terminal.address) == ["t1", "t2"])
        #expect(velaSpace.items[0].depth == 0)
        #expect(velaSpace.items[0].paneDepth == 0)
        #expect(velaSpace.items[0].title == "Architect")
        #expect(velaSpace.items[1].depth == 1)
        #expect(velaSpace.items[1].paneDepth == 1)
        #expect(velaSpace.items[1].title == "Implementer")

        // CWD-contained non-AI terminals: process sorted before plain shell.
        #expect(velaSpace.terminals.map(\.terminal.address) == ["t3", "t4"])
        #expect(velaSpace.terminals[0].kind == .process)
        #expect(velaSpace.terminals[1].kind == .shell)

        // Multi-pane switcher returns [1, 2] in doc layout order.
        let panes = HerdrSidebarBuilder.tabPanes(for: pane1, in: snapshot)
        #expect(panes.map(\.address) == ["t1", "t2"])
        #expect(panes.map(\.index) == [1, 2])

        // Space context for Space Terminals strip excludes current terminal if non-agent, lists space terminals for agent.
        let ctx = HerdrSidebarBuilder.resolveSpaceContext(for: pane1, in: snapshot)
        #expect(ctx.spaceName == "Vela")
        #expect(ctx.spaceTerminals.map(\.terminal.address) == ["t3", "t4"])

        // NewAgent space collection includes live spaces + empty doc space + remote machine synthetic folder.
        let options = HerdrSpaceSelection.collectSpaces(from: snapshot)
        #expect(options.contains(where: { $0.realSpaceId == "sp-vela" && !$0.empty }))
        #expect(options.contains(where: { $0.realSpaceId == "sp-empty" && $0.empty }))
        #expect(options.contains(where: { $0.machine == "linux-box" && $0.folder == "/srv/app" }))
    }

    @Test("Sorts by recent/status/name and counts dependent children")
    func sortingAndDependentChildren() {
        let now = Date(timeIntervalSince1970: 1_766_200_000)
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        let parent = makeTerminal(
            address: "t-parent",
            title: "Parent",
            labels: [HerdrLabels.pinned: "1"],
            createdMs: nowMs - 120_000,
            status: HerdrStatus(state: "working", msg: "Building")
        )
        let child = makeTerminal(
            address: "t-child",
            title: "Alpha Child",
            createdMs: nowMs - 3_600_000 * 30,
            parent: "t-parent",
            status: HerdrStatus(state: "blocked", msg: "Confirm?")
        )
        let snapshot = HerdrSnapshot(connection: .connected, terminals: [parent, child])
        #expect(HerdrSidebarBuilder.dependentChildCount(in: snapshot, address: "t-parent") == 1)
        #expect(HerdrSidebarBuilder.needsYou(from: snapshot).map(\.address) == ["t-child"])
        #expect(HerdrSidebarBuilder.activeAgents(from: snapshot).map(\.address) == ["t-parent"])

        let model = HerdrSidebarBuilder.buildSidebarModel(from: snapshot)
        let statusView = HerdrSidebarSorter.buildStatusView(model)
        #expect(statusView.sections.map(\.tone) == [.waiting, .running])

        let timeView = HerdrSidebarSorter.buildTimeView(model, now: now, calendar: Calendar(identifier: .gregorian))
        #expect(timeView.sections.first?.bucket == .pinned)
        #expect(HerdrSidebarSorter.formatRelativeTime(timestampMs: nowMs - 125_000, nowMs: nowMs) == "2m")
    }

    @Test("Builds Desktop-parity HerdrRunInput for all 5 engines and encodes HerdrScopeRequest RPCs")
    func runInputAndRPCEncoding() throws {
        let claude = HerdrRunInput.buildAgentLaunch(
            machine: HerdrSpaceSelection.localMachineValue,
            agent: "claude",
            folder: "/workspace/vela",
            name: "review",
            firstMessage: "Audit Slice 4",
            spaceId: "sp-vela",
            bypassPermissions: true
        )
        #expect(claude.argv == ["claude", "--", "Audit Slice 4"])
        #expect(claude.on == nil)
        #expect(claude.bypassPermissions == true)
        #expect(claude.spaceId == "sp-vela")

        let agy = HerdrRunInput.buildAgentLaunch(
            machine: "linux-box",
            agent: "agy",
            folder: "/srv/app",
            firstMessage: "Fix build",
            spaceId: "folder:/srv/app",
            bypassPermissions: true
        )
        #expect(agy.argv == ["agy", "--prompt-interactive=Fix build"])
        #expect(agy.on == "linux-box")
        #expect(agy.spaceId == nil)
        #expect(agy.bypassPermissions == true)

        let velaDash = HerdrRunInput.buildAgentLaunch(
            machine: nil,
            agent: "vela",
            folder: "/workspace/vela",
            firstMessage: "--help",
            bypassPermissions: true
        )
        #expect(velaDash.argv == ["vela", "--", "--help"])
        #expect(velaDash.bypassPermissions == nil)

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
