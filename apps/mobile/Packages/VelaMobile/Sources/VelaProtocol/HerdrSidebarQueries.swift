import Foundation

// MARK: - Sidebar Queries, Tab Panes, Needs You & Space Context

extension HerdrSidebarBuilder {
    public static func needsYou(from snapshot: HerdrSnapshot) -> [HerdrTerminal] {
        guard snapshot.connection == .connected else { return [] }
        return snapshot.terminals
            .filter { $0.state == "live" && ($0.status?.state == "blocked" || $0.status?.state == "error") }
            .sorted { a, b in
                let timeA = a.statusMs ?? a.createdMs
                let timeB = b.statusMs ?? b.createdMs
                return timeA != timeB ? timeA > timeB : a.address < b.address
            }
    }

    public static func activeAgents(from snapshot: HerdrSnapshot) -> [HerdrTerminal] {
        guard snapshot.connection == .connected else { return [] }
        func rank(_ tone: HerdrAgentTone) -> Int {
            switch tone {
            case .running: 0
            case .unread: 1
            case .waiting, .idle: 2
            }
        }
        return snapshot.terminals
            .filter { terminal in
                terminal.state == "live"
                    && HerdrTerminalClassifier.classify(terminal) == .agent
                    && terminal.status?.state != "blocked"
                    && terminal.status?.state != "error"
            }
            .sorted { a, b in
                let toneA = rank(HerdrTerminalClassifier.terminalTone(a))
                let toneB = rank(HerdrTerminalClassifier.terminalTone(b))
                if toneA != toneB { return toneA < toneB }
                let pinA = HerdrTerminalClassifier.isPinned(a) ? 1 : 0
                let pinB = HerdrTerminalClassifier.isPinned(b) ? 1 : 0
                if pinA != pinB { return pinA > pinB }
                let timeA = a.statusMs ?? a.createdMs
                let timeB = b.statusMs ?? b.createdMs
                return timeA != timeB ? timeA > timeB : a.address < b.address
            }
    }

    public static func finishedTerminals(from snapshot: HerdrSnapshot) -> [HerdrTerminal] {
        snapshot.terminals
            .filter { $0.state != "live" }
            .sorted { a, b in
                let timeA = a.finishedMs ?? a.statusMs ?? a.createdMs
                let timeB = b.finishedMs ?? b.statusMs ?? b.createdMs
                return timeA != timeB ? timeA > timeB : a.address < b.address
            }
    }

    public static func footerSummary(from snapshot: HerdrSnapshot) -> (liveCount: Int, hostCount: Int) {
        guard snapshot.connection == .connected else { return (0, 0) }
        let liveCount = snapshot.terminals.filter { $0.state == "live" }.count
        let remoteOnline = snapshot.machines.filter { $0.state == "connected" }.count
        return (liveCount, 1 + remoteOnline)
    }

    public static func dependentChildCount(in snapshot: HerdrSnapshot, address: String) -> Int {
        var liveByAddr: [String: HerdrTerminal] = [:]
        for terminal in snapshot.terminals where terminal.state == "live" {
            liveByAddr[terminal.address] = terminal
        }
        var count = 0
        for terminal in liveByAddr.values where terminal.address != address {
            var cur = terminal.parent
            var seen: Set<String> = [terminal.address]
            while let parentAddr = cur, !seen.contains(parentAddr) {
                if parentAddr == address {
                    count += 1
                    break
                }
                seen.insert(parentAddr)
                cur = liveByAddr[parentAddr]?.parent
            }
        }
        return count
    }

    /// Ordered live sibling panes sharing `terminal`'s tab (`[]` when single-pane).
    public static func tabPanes(for terminal: HerdrTerminal, in snapshot: HerdrSnapshot?) -> [HerdrTabPaneInfo] {
        guard let snapshot, terminal.state == "live" else { return [] }
        var liveByAddr: [String: HerdrTerminal] = [:]
        for item in snapshot.terminals where item.state == "live" {
            liveByAddr[item.address] = item
        }

        var orderedLive: [HerdrTerminal] = []
        if let docEntry = HerdrTerminalClassifier.findDocEntry(
            address: terminal.address,
            machine: terminal.machine,
            docs: snapshot.docs
        ) {
            var seen: Set<String> = []
            for addr in docEntry.tab.terminals where !seen.contains(addr) {
                seen.insert(addr)
                if let live = liveByAddr[addr] {
                    orderedLive.append(live)
                }
            }
        } else {
            guard let tabLabel = terminal.labels[HerdrLabels.tab]?.trimmingCharacters(in: .whitespacesAndNewlines),
                !tabLabel.isEmpty
            else { return [] }
            let machineKey = terminal.machine ?? ""
            let spaceDisc = labelSpaceDiscriminator(terminal)
            guard !spaceDisc.isEmpty else { return [] }
            var siblings: [HerdrTerminal] = []
            for candidate in liveByAddr.values {
                guard (candidate.machine ?? "") == machineKey else { continue }
                guard candidate.labels[HerdrLabels.tab]?.trimmingCharacters(in: .whitespacesAndNewlines) == tabLabel else {
                    continue
                }
                guard labelSpaceDiscriminator(candidate) == spaceDisc else { continue }
                if HerdrTerminalClassifier.findDocEntry(
                    address: candidate.address,
                    machine: candidate.machine,
                    docs: snapshot.docs
                ) != nil {
                    continue
                }
                siblings.append(candidate)
            }
            siblings.sort { a, b in
                a.createdMs != b.createdMs ? a.createdMs < b.createdMs : a.address < b.address
            }
            orderedLive = siblings
        }

        guard orderedLive.count > 1 else { return [] }
        return orderedLive.enumerated().map { idx, pane in
            HerdrTabPaneInfo(
                address: pane.address,
                index: idx + 1,
                title: HerdrTerminalClassifier.displayTitle(pane, snapshot: snapshot),
                kind: HerdrTerminalClassifier.classify(pane)
            )
        }
    }

    public static func resolveSpaceContext(for terminal: HerdrTerminal, in snapshot: HerdrSnapshot?) -> HerdrSpaceContext {
        let fgCwd = terminal.foreground?.cwd
        let fallbackCwdRaw = (fgCwd?.isEmpty == false) ? fgCwd : (terminal.cwd.isEmpty ? nil : terminal.cwd)
        let fallbackName = fallbackCwdRaw.map(HerdrPathHelpers.pathBasename).flatMap { $0.isEmpty ? nil : $0 } ?? "workspace"
        let fallback = HerdrSpaceContext(
            spaceTerminals: [],
            spaceName: fallbackName,
            cwd: fallbackCwdRaw,
            realSpaceId: nil,
            machine: terminal.machine,
            connection: snapshot?.connection ?? .connected
        )
        guard let snapshot else { return fallback }
        let model = buildSidebarModel(from: snapshot)
        for machineGroup in model.machines {
            for space in machineGroup.spaces {
                let inItems = space.items.contains { $0.terminal.address == terminal.address }
                let inTerms = space.terminals.contains { $0.terminal.address == terminal.address }
                guard inItems || inTerms else { continue }
                let cwd = space.folder ?? fallbackCwdRaw
                return HerdrSpaceContext(
                    spaceTerminals: space.terminals.filter { $0.terminal.address != terminal.address },
                    spaceName: space.name.isEmpty ? fallbackName : space.name,
                    cwd: cwd,
                    realSpaceId: space.realSpaceId,
                    machine: machineGroup.machine ?? terminal.machine,
                    connection: snapshot.connection
                )
            }
        }
        return fallback
    }
}
