import Foundation

// MARK: - Sidebar Model, Tab Panes, Needs You & Space Context Builder

public enum HerdrSidebarBuilder {
    private struct TabMembership {
        let tabKey: String
        let paneOrder: Int
    }

    private struct DocIndex {
        let spaces: [HerdrSpace]
        let terminalToSpace: [String: HerdrSpace]
        let spaceById: [String: HerdrSpace]
        let spaceOrder: [String: Int]
        let terminalOrder: [String: Int]
    }


    public static func buildSidebarModel(from snapshot: HerdrSnapshot) -> HerdrSidebarModel {
        guard snapshot.connection == .connected else { return HerdrSidebarModel() }
        let live = snapshot.terminals.filter { $0.state == "live" }
        var byMachine: [String: [HerdrTerminal]] = [:]
        for terminal in live {
            let key = terminal.machine ?? ""
            byMachine[key, default: []].append(terminal)
        }

        let machineMeta = Dictionary(uniqueKeysWithValues: snapshot.machines.map { ($0.name, $0) })
        let machineRank = Dictionary(uniqueKeysWithValues: snapshot.machines.enumerated().map { ($1.name, $0) })
        let machineKeys = byMachine.keys.sorted { a, b in
            if a.isEmpty && !b.isEmpty { return true }
            if !a.isEmpty && b.isEmpty { return false }
            let rA = machineRank[a]
            let rB = machineRank[b]
            if let rA, let rB, rA != rB { return rA < rB }
            if rA != nil && rB == nil { return true }
            if rA == nil && rB != nil { return false }
            return a < b
        }

        var otherTerminals: [HerdrTerminal] = []
        var machines: [HerdrSidebarMachineGroup] = []

        for machineKey in machineKeys {
            let groupTerminals = byMachine[machineKey] ?? []
            let docIndex = indexDocSpaces(snapshot.docs[machineKey])
            let byAddr = Dictionary(uniqueKeysWithValues: groupTerminals.map { ($0.address, $0) })
            var bySpaceId: [String: (docSpace: HerdrSpace?, terminals: [HerdrTerminal])] = [:]
            var placedSpaceByAddr: [String: String] = [:]

            func place(_ terminal: HerdrTerminal, spaceId: String, docSpace: HerdrSpace? = nil) {
                var entry = bySpaceId[spaceId] ?? (docSpace ?? docIndex.spaceById[spaceId], [])
                entry.terminals.append(terminal)
                bySpaceId[spaceId] = entry
                placedSpaceByAddr[terminal.address] = spaceId
            }

            // Pass 1: Explicit `herdr.space` label or `herdr-app` doc membership.
            var unplaced: [HerdrTerminal] = []
            for terminal in groupTerminals {
                let docSpace = docIndex.terminalToSpace[terminal.address]
                let labelSpace = terminal.labels[HerdrLabels.space]?.trimmingCharacters(in: .whitespacesAndNewlines)
                if docSpace != nil || (labelSpace != nil && !labelSpace!.isEmpty) {
                    let resolvedDoc = docSpace ?? labelSpace.flatMap { docIndex.spaceById[$0] }
                    let spaceId = resolvedDoc?.id ?? labelSpace!
                    place(terminal, spaceId: spaceId, docSpace: resolvedDoc)
                } else {
                    unplaced.append(terminal)
                }
            }

            struct SpaceRoot {
                let spaceId: String
                let docSpace: HerdrSpace?
                let root: String
                let hasLive: Bool
            }
            var spaceRoots: [SpaceRoot] = []
            for (spaceId, entry) in bySpaceId {
                if let effective = computeEffectiveSpaceFolder(docSpace: entry.docSpace, terminals: entry.terminals),
                    effective != "/"
                {
                    spaceRoots.append(SpaceRoot(spaceId: spaceId, docSpace: entry.docSpace, root: effective, hasLive: true))
                }
            }
            for docSpace in docIndex.spaces where bySpaceId[docSpace.id] == nil {
                let root = HerdrPathHelpers.normalizeFolder(docSpace.folder)
                if !root.isEmpty && root != "/" {
                    spaceRoots.append(SpaceRoot(spaceId: docSpace.id, docSpace: docSpace, root: root, hasLive: false))
                }
            }

            func matchDeepestSpace(_ cwdKey: String) -> SpaceRoot? {
                var best: SpaceRoot?
                for candidate in spaceRoots where HerdrPathHelpers.isSameOrSubpath(cwdKey, root: candidate.root) {
                    guard let currentBest = best else {
                        best = candidate
                        continue
                    }
                    if candidate.root.count > currentBest.root.count {
                        best = candidate
                    } else if candidate.root.count == currentBest.root.count {
                        if candidate.hasLive != currentBest.hasLive {
                            if candidate.hasLive { best = candidate }
                            continue
                        }
                        let aOrd = docIndex.spaceOrder[candidate.spaceId] ?? Int.max
                        let bOrd = docIndex.spaceOrder[currentBest.spaceId] ?? Int.max
                        if aOrd < bOrd || (aOrd == bOrd && candidate.spaceId < currentBest.spaceId) {
                            best = candidate
                        }
                    }
                }
                return best
            }

            func placeByAncestor(_ list: [HerdrTerminal]) -> [HerdrTerminal] {
                var remaining: [HerdrTerminal] = []
                for terminal in list {
                    if let ancestorSpace = resolvePlacedAncestorSpace(
                        terminal,
                        byAddr: byAddr,
                        placedSpaceByAddr: placedSpaceByAddr
                    ) {
                        place(terminal, spaceId: ancestorSpace)
                    } else {
                        remaining.append(terminal)
                    }
                }
                return remaining
            }

            // Pass 2a: Placed ancestors
            unplaced = placeByAncestor(unplaced)

            // Pass 2b: Deepest strict cwd containment
            var afterCwdMatch: [HerdrTerminal] = []
            for terminal in unplaced {
                let cwdKey = terminalCwdKey(terminal)
                if !cwdKey.isEmpty, let matched = matchDeepestSpace(cwdKey) {
                    place(terminal, spaceId: matched.spaceId, docSpace: matched.docSpace)
                } else {
                    afterCwdMatch.append(terminal)
                }
            }

            // Pass 2c: Re-check ancestors after cwd placement
            var remaining = placeByAncestor(afterCwdMatch)

            // Pass 2d: Synthetic folder spaces for roots with non-empty cwd, then pull in children
            let remainingSet = Set(remaining.map(\.address))
            var nextRemaining: [HerdrTerminal] = []
            for terminal in remaining {
                let hasUnplacedParent =
                    terminal.parent != nil
                    && terminal.parent != terminal.address
                    && remainingSet.contains(terminal.parent!)
                let cwdKey = terminalCwdKey(terminal)
                if !hasUnplacedParent && !cwdKey.isEmpty {
                    place(terminal, spaceId: "folder:\(cwdKey)")
                } else {
                    nextRemaining.append(terminal)
                }
            }
            remaining = placeByAncestor(nextRemaining)

            // Pass 2e: Remaining cwd-bearing -> folder space; truly spaceless/cwd-less -> `other`
            for terminal in remaining {
                let cwdKey = terminalCwdKey(terminal)
                if !cwdKey.isEmpty {
                    place(terminal, spaceId: "folder:\(cwdKey)")
                } else {
                    otherTerminals.append(terminal)
                }
            }

            let machine: String? = machineKey.isEmpty ? nil : machineKey
            var builtSpaces: [HerdrSidebarSpaceGroup] = []
            for (spaceId, entry) in bySpaceId {
                var agents: [HerdrTerminal] = []
                var nonAgents: [HerdrTerminal] = []
                for terminal in entry.terminals {
                    if HerdrTerminalClassifier.classify(terminal) == .agent {
                        agents.append(terminal)
                    } else {
                        nonAgents.append(terminal)
                    }
                }
                let effectiveFolder = computeEffectiveSpaceFolder(docSpace: entry.docSpace, terminals: entry.terminals)
                let tabMembership = resolveSpaceTabMembership(
                    terminals: entry.terminals,
                    machineKey: machineKey,
                    spaceId: spaceId,
                    docs: snapshot.docs
                )
                let realSpaceId: String? = spaceId.hasPrefix("folder:") ? nil : spaceId
                builtSpaces.append(
                    HerdrSidebarSpaceGroup(
                        key: "\(machineKey)::\(spaceId)",
                        spaceId: spaceId,
                        realSpaceId: realSpaceId,
                        name: resolveSpaceName(
                            docSpace: entry.docSpace,
                            terminals: entry.terminals,
                            effectiveFolder: effectiveFolder,
                            fallbackId: spaceId
                        ),
                        folder: effectiveFolder,
                        machine: machine,
                        items: orderAgentItems(
                            agents,
                            snapshot: snapshot,
                            docOrder: docIndex.terminalOrder,
                            tabMembership: tabMembership
                        ),
                        terminals: orderNonAgentItems(
                            nonAgents,
                            snapshot: snapshot,
                            docOrder: docIndex.terminalOrder,
                            tabMembership: tabMembership
                        )
                    )
                )
            }

            builtSpaces.sort { a, b in
                let aHas = a.items.isEmpty ? 1 : 0
                let bHas = b.items.isEmpty ? 1 : 0
                if aHas != bHas { return aHas < bHas }
                let aOrd = docIndex.spaceOrder[a.spaceId]
                let bOrd = docIndex.spaceOrder[b.spaceId]
                if let aOrd, let bOrd, aOrd != bOrd { return aOrd < bOrd }
                if aOrd != nil && bOrd == nil { return true }
                if aOrd == nil && bOrd != nil { return false }
                let nameCmp = a.name.localizedCompare(b.name)
                if nameCmp != .orderedSame { return nameCmp == .orderedAscending }
                return a.spaceId < b.spaceId
            }

            if !builtSpaces.isEmpty {
                let meta = machine.flatMap { machineMeta[$0] }
                machines.append(
                    HerdrSidebarMachineGroup(
                        machine: machine,
                        isLocal: machine == nil,
                        state: machine == nil ? "connected" : (meta?.state ?? "unknown"),
                        host: meta?.host ?? meta?.target,
                        spaces: builtSpaces
                    )
                )
            }
        }

        return HerdrSidebarModel(
            machines: machines,
            other: orderAgentItems(otherTerminals, snapshot: snapshot, docOrder: nil, tabMembership: nil),
            totalLive: live.count
        )
    }

    // MARK: - Internal Helpers

    static func labelSpaceDiscriminator(_ terminal: HerdrTerminal) -> String {
        if let explicit = terminal.labels[HerdrLabels.space]?.trimmingCharacters(in: .whitespacesAndNewlines),
            !explicit.isEmpty
        {
            return "space:\(explicit)"
        }
        let cwd = terminalCwdKey(terminal)
        return cwd.isEmpty ? "" : "cwd:\(cwd)"
    }

    private static func terminalCwdKey(_ terminal: HerdrTerminal) -> String {
        let fgCwd = terminal.foreground?.cwd
        let raw = (fgCwd?.isEmpty == false) ? fgCwd : terminal.cwd
        return HerdrPathHelpers.normalizeFolder(raw)
    }

    private static func whereSpaceSegment(_ terminal: HerdrTerminal) -> String {
        guard let raw = terminal.labels["where"]?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return ""
        }
        if let slash = raw.firstIndex(of: "/") {
            return String(raw[..<slash]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return raw
    }

    private static func computeEffectiveSpaceFolder(
        docSpace: HerdrSpace?,
        terminals: [HerdrTerminal]
    ) -> String? {
        let docFolder = HerdrPathHelpers.normalizeFolder(docSpace?.folder)
        let cwds = terminals.map(terminalCwdKey).filter { !$0.isEmpty && $0 != "/" }
        if !cwds.isEmpty {
            if !docFolder.isEmpty && docFolder != "/"
                && cwds.contains(where: { HerdrPathHelpers.isSameOrSubpath($0, root: docFolder) })
            {
                return docFolder
            }
            let splitList = cwds.map { $0.split(separator: "/").map(String.init) }
            let isAbs = cwds.allSatisfy { $0.hasPrefix("/") }
            let minLen = splitList.map(\.count).min() ?? 0
            var common: [String] = []
            for i in 0..<minLen {
                let seg = splitList[0][i]
                if splitList.allSatisfy({ $0[i] == seg }) {
                    common.append(seg)
                } else {
                    break
                }
            }
            if common.count >= 2 || (common.count >= 1 && common.count == minLen) {
                return isAbs ? "/\(common.joined(separator: "/"))" : common.joined(separator: "/")
            }
            if !docFolder.isEmpty && docFolder != "/" { return docFolder }
            return cwds.min(by: { $0.count < $1.count })
        }
        return docFolder.isEmpty ? nil : docFolder
    }

    private static func resolveSpaceName(
        docSpace: HerdrSpace?,
        terminals: [HerdrTerminal],
        effectiveFolder: String?,
        fallbackId: String
    ) -> String {
        if let explicit = docSpace?.name.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
            return explicit
        }
        for terminal in terminals {
            let seg = whereSpaceSegment(terminal)
            if !seg.isEmpty { return seg }
        }
        if let effectiveFolder {
            let base = HerdrPathHelpers.pathBasename(effectiveFolder).trimmingCharacters(in: .whitespacesAndNewlines)
            if !base.isEmpty { return base }
        }
        for terminal in terminals {
            let fgCwd = terminal.foreground?.cwd
            let base = HerdrPathHelpers.pathBasename((fgCwd?.isEmpty == false ? fgCwd! : terminal.cwd))
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !base.isEmpty { return base }
        }
        if let folder = docSpace?.folder {
            let base = HerdrPathHelpers.pathBasename(folder).trimmingCharacters(in: .whitespacesAndNewlines)
            if !base.isEmpty { return base }
        }
        return fallbackId.isEmpty ? "Workspace" : fallbackId
    }

    private static func indexDocSpaces(_ doc: HerdrAppDoc?) -> DocIndex {
        guard let doc else {
            return DocIndex(spaces: [], terminalToSpace: [:], spaceById: [:], spaceOrder: [:], terminalOrder: [:])
        }
        var terminalToSpace: [String: HerdrSpace] = [:]
        var spaceById: [String: HerdrSpace] = [:]
        var spaceOrder: [String: Int] = [:]
        var terminalOrder: [String: Int] = [:]
        var termIdx = 0
        for (spaceIdx, space) in doc.spaces.enumerated() {
            spaceById[space.id] = space
            spaceOrder[space.id] = spaceIdx
            for tab in space.tabs {
                for addr in tab.terminals {
                    if terminalToSpace[addr] == nil { terminalToSpace[addr] = space }
                    if terminalOrder[addr] == nil {
                        terminalOrder[addr] = termIdx
                        termIdx += 1
                    }
                }
            }
        }
        return DocIndex(
            spaces: doc.spaces,
            terminalToSpace: terminalToSpace,
            spaceById: spaceById,
            spaceOrder: spaceOrder,
            terminalOrder: terminalOrder
        )
    }

    private static func resolveSpaceTabMembership(
        terminals: [HerdrTerminal],
        machineKey: String,
        spaceId: String,
        docs: [String: HerdrAppDoc]
    ) -> [String: TabMembership] {
        var result: [String: TabMembership] = [:]
        var fallbackByTab: [String: [HerdrTerminal]] = [:]
        for terminal in terminals {
            if let docEntry = HerdrTerminalClassifier.findDocEntry(
                address: terminal.address,
                machine: terminal.machine,
                docs: docs
            ) {
                let idx = docEntry.tab.terminals.firstIndex(of: terminal.address) ?? Int.max
                result[terminal.address] = TabMembership(
                    tabKey: "doc:\(docEntry.docKey):\(docEntry.space.id):\(docEntry.tab.id)",
                    paneOrder: idx
                )
                continue
            }
            if let tabLabel = terminal.labels[HerdrLabels.tab]?.trimmingCharacters(in: .whitespacesAndNewlines),
                !tabLabel.isEmpty
            {
                fallbackByTab[tabLabel, default: []].append(terminal)
            }
        }
        for (tabLabel, var list) in fallbackByTab {
            list.sort { a, b in a.createdMs != b.createdMs ? a.createdMs < b.createdMs : a.address < b.address }
            let tabKey = "label:\(machineKey):\(spaceId):\(tabLabel)"
            for (idx, terminal) in list.enumerated() {
                result[terminal.address] = TabMembership(tabKey: tabKey, paneOrder: idx)
            }
        }
        return result
    }

    private static func makeSidebarItem(
        _ terminal: HerdrTerminal,
        depth: Int,
        snapshot: HerdrSnapshot,
        paneDepth: Int = 0,
        tabKey: String? = nil
    ) -> HerdrSidebarItem {
        let kind = HerdrTerminalClassifier.classify(terminal)
        let title = HerdrTerminalClassifier.displayTitle(terminal, snapshot: snapshot)
        let engineTag =
            kind == .process
            ? HerdrTerminalClassifier.processRuntimeTag(terminal, title: title)
            : HerdrTerminalClassifier.engineTag(terminal)
        return HerdrSidebarItem(
            terminal: terminal,
            kind: kind,
            title: title,
            engineTag: engineTag,
            tone: HerdrTerminalClassifier.terminalTone(terminal),
            statusMark: HerdrTerminalClassifier.sidebarStatusMark(terminal),
            pinned: HerdrTerminalClassifier.isPinned(terminal),
            depth: depth,
            tabKey: tabKey,
            paneDepth: paneDepth
        )
    }

    private static func compareTerminals(
        _ a: HerdrTerminal,
        _ b: HerdrTerminal,
        docOrder: [String: Int]?
    ) -> Bool {
        let pinA = HerdrTerminalClassifier.isPinned(a) ? 1 : 0
        let pinB = HerdrTerminalClassifier.isPinned(b) ? 1 : 0
        if pinA != pinB { return pinA > pinB }
        if let docOrder {
            let aOrd = docOrder[a.address]
            let bOrd = docOrder[b.address]
            if let aOrd, let bOrd, aOrd != bOrd { return aOrd < bOrd }
            if aOrd != nil && bOrd == nil { return true }
            if aOrd == nil && bOrd != nil { return false }
        }
        let timeA = a.statusMs ?? a.createdMs
        let timeB = b.statusMs ?? b.createdMs
        return timeA != timeB ? timeA > timeB : a.address < b.address
    }

    private static func orderAgentItems(
        _ terminals: [HerdrTerminal],
        snapshot: HerdrSnapshot,
        docOrder: [String: Int]?,
        tabMembership: [String: TabMembership]?
    ) -> [HerdrSidebarItem] {
        let byAddr = Dictionary(uniqueKeysWithValues: terminals.map { ($0.address, $0) })
        var tabSiblingsByAnchor: [String: [HerdrTerminal]] = [:]
        var tabAnchorByAddr: [String: String] = [:]

        if let tabMembership, !tabMembership.isEmpty {
            var byTabKey: [String: [HerdrTerminal]] = [:]
            for terminal in terminals {
                if let info = tabMembership[terminal.address] {
                    byTabKey[info.tabKey, default: []].append(terminal)
                }
            }
            for var group in byTabKey.values where group.count >= 2 {
                group.sort { a, b in
                    let aOrd = tabMembership[a.address]?.paneOrder ?? 0
                    let bOrd = tabMembership[b.address]?.paneOrder ?? 0
                    return aOrd != bOrd ? aOrd < bOrd : compareTerminals(a, b, docOrder: docOrder)
                }
                let grouped =
                    HerdrTerminalClassifier.isPinned(group[0])
                    ? group
                    : group.filter { !HerdrTerminalClassifier.isPinned($0) }
                guard grouped.count >= 2 else { continue }
                let anchor = grouped[0]
                let siblings = Array(grouped.dropFirst())
                tabSiblingsByAnchor[anchor.address] = siblings
                for sibling in siblings {
                    tabAnchorByAddr[sibling.address] = anchor.address
                }
            }
        }

        var childrenByParent: [String: [HerdrTerminal]] = [:]
        var roots: [HerdrTerminal] = []
        for terminal in terminals {
            if tabAnchorByAddr[terminal.address] != nil { continue }
            if let parentAddr = terminal.parent,
                parentAddr != terminal.address,
                byAddr[parentAddr] != nil
            {
                var cyclic = false
                var cursor: String? = parentAddr
                var visited: Set<String> = [terminal.address]
                while let c = cursor, byAddr[c] != nil {
                    if visited.contains(c) {
                        cyclic = true
                        break
                    }
                    visited.insert(c)
                    cursor = tabAnchorByAddr[c] ?? byAddr[c]?.parent
                }
                if !cyclic {
                    childrenByParent[parentAddr, default: []].append(terminal)
                    continue
                }
            }
            roots.append(terminal)
        }

        roots.sort { compareTerminals($0, $1, docOrder: docOrder) }
        var out: [HerdrSidebarItem] = []
        var emitted: Set<String> = []

        func appendNested(anchorAddr: String) {
            if let siblings = tabSiblingsByAnchor[anchorAddr] {
                for sibling in siblings where !emitted.contains(sibling.address) {
                    emitted.insert(sibling.address)
                    out.append(
                        makeSidebarItem(
                            sibling,
                            depth: 1,
                            snapshot: snapshot,
                            paneDepth: 1,
                            tabKey: tabMembership?[sibling.address]?.tabKey
                        )
                    )
                    appendNested(anchorAddr: sibling.address)
                }
            }
            if var children = childrenByParent[anchorAddr] {
                children.sort { compareTerminals($0, $1, docOrder: docOrder) }
                for child in children where !emitted.contains(child.address) {
                    emitted.insert(child.address)
                    out.append(
                        makeSidebarItem(
                            child,
                            depth: 1,
                            snapshot: snapshot,
                            paneDepth: 0,
                            tabKey: tabMembership?[child.address]?.tabKey
                        )
                    )
                    appendNested(anchorAddr: child.address)
                }
            }
        }

        for root in roots where !emitted.contains(root.address) {
            emitted.insert(root.address)
            out.append(
                makeSidebarItem(
                    root,
                    depth: 0,
                    snapshot: snapshot,
                    paneDepth: 0,
                    tabKey: tabMembership?[root.address]?.tabKey
                )
            )
            appendNested(anchorAddr: root.address)
        }
        return out
    }

    private static func orderNonAgentItems(
        _ terminals: [HerdrTerminal],
        snapshot: HerdrSnapshot,
        docOrder: [String: Int]?,
        tabMembership: [String: TabMembership]?
    ) -> [HerdrSidebarItem] {
        terminals
            .sorted { a, b in
                let rA = HerdrTerminalClassifier.classify(a) == .process ? 0 : 1
                let rB = HerdrTerminalClassifier.classify(b) == .process ? 0 : 1
                return rA != rB ? rA < rB : compareTerminals(a, b, docOrder: docOrder)
            }
            .map { terminal in
                makeSidebarItem(
                    terminal,
                    depth: 0,
                    snapshot: snapshot,
                    paneDepth: 0,
                    tabKey: tabMembership?[terminal.address]?.tabKey
                )
            }
    }

    private static func resolvePlacedAncestorSpace(
        _ terminal: HerdrTerminal,
        byAddr: [String: HerdrTerminal],
        placedSpaceByAddr: [String: String]
    ) -> String? {
        var cursor = terminal.parent
        var seen: Set<String> = [terminal.address]
        while let cur = cursor, !seen.contains(cur) {
            if let placed = placedSpaceByAddr[cur] { return placed }
            seen.insert(cur)
            cursor = byAddr[cur]?.parent
        }
        return nil
    }
}
