import Foundation

// MARK: - Host-Projected Sidebar Queries & Scalar-Key Sorting

public enum HerdrSidebarQueries {
    public static func tree(from snapshot: HerdrSnapshot) -> HerdrSidebarTree {
        guard snapshot.connection == .connected, let sidebarTree = snapshot.sidebarTree else {
            return HerdrSidebarTree(
                machines: [],
                other: [],
                totalLive: 0,
                attentionAddresses: [],
                tabPanesByAddress: [:]
            )
        }
        return sidebarTree
    }

    /// Returns the standalone `AGENTS` sidebar tree with all `vela.project`-labeled terminals
    /// filtered out so Project Main Coordinators and Threads never duplicate in standalone lists.
    public static func standaloneTree(from snapshot: HerdrSnapshot) -> HerdrSidebarTree {
        excludingProjectTerminals(from: tree(from: snapshot))
    }

    public static func excludingProjectTerminals(from tree: HerdrSidebarTree) -> HerdrSidebarTree {
        var totalLive = 0
        var excludedAddresses: Set<String> = []

        func keep(_ item: HerdrSidebarTreeItem) -> Bool {
            if item.terminal.isProjectTerminal {
                excludedAddresses.insert(item.terminal.address)
                return false
            }
            return true
        }

        let machines: [HerdrSidebarTreeMachineGroup] = tree.machines.compactMap { group in
            let spaces: [HerdrSidebarTreeSpace] = group.spaces.compactMap { space in
                let items = space.items.filter(keep)
                let terminals = space.terminals.filter(keep)
                guard !items.isEmpty || !terminals.isEmpty else { return nil }
                totalLive += items.count + terminals.count
                return HerdrSidebarTreeSpace(
                    key: space.key,
                    spaceId: space.spaceId,
                    realSpaceId: space.realSpaceId,
                    name: space.name,
                    folder: space.folder,
                    machine: space.machine,
                    inHerdrDoc: space.inHerdrDoc,
                    items: items,
                    terminals: terminals
                )
            }
            guard !spaces.isEmpty else { return nil }
            return HerdrSidebarTreeMachineGroup(
                machine: group.machine,
                isLocal: group.isLocal,
                state: group.state,
                host: group.host,
                spaces: spaces
            )
        }

        let other = tree.other.filter(keep)
        totalLive += other.count

        let attention = tree.attentionAddresses.filter { !excludedAddresses.contains($0) }
        var tabPanes: [String: [HerdrSidebarTabPane]] = [:]
        for (addr, panes) in tree.tabPanesByAddress where !excludedAddresses.contains(addr) {
            let filtered = panes.filter { !excludedAddresses.contains($0.address) }
            if !filtered.isEmpty {
                tabPanes[addr] = filtered
            }
        }

        return HerdrSidebarTree(
            machines: machines,
            other: other,
            totalLive: totalLive,
            attentionAddresses: attention,
            tabPanesByAddress: tabPanes
        )
    }

    public static func item(for address: String, in snapshot: HerdrSnapshot?) -> HerdrSidebarTreeItem? {
        guard let snapshot, let tree = snapshot.sidebarTree else { return nil }
        for group in tree.machines {
            for space in group.spaces {
                if let hit = space.items.first(where: { $0.terminal.address == address }) {
                    return hit
                }
                if let hit = space.terminals.first(where: { $0.terminal.address == address }) {
                    return hit
                }
            }
        }
        return tree.other.first(where: { $0.terminal.address == address })
    }

    public static func allItems(in snapshot: HerdrSnapshot) -> [HerdrSidebarTreeItem] {
        let tree = tree(from: snapshot)
        var out: [HerdrSidebarTreeItem] = []
        for group in tree.machines {
            for space in group.spaces {
                out.append(contentsOf: space.items)
                out.append(contentsOf: space.terminals)
            }
        }
        out.append(contentsOf: tree.other)
        return out
    }

    public static func displayTitle(for terminal: HerdrTerminal, in snapshot: HerdrSnapshot?) -> String {
        if let projected = item(for: terminal.address, in: snapshot) {
            return projected.title
        }
        if let custom = terminal.labels[HerdrLabels.title]?.trimmingCharacters(in: .whitespacesAndNewlines),
            !custom.isEmpty
        {
            return custom
        }
        if let sessionTitle = snapshot?.sessionTitles[terminal.address]?.trimmingCharacters(in: .whitespacesAndNewlines),
            !sessionTitle.isEmpty
        {
            return sessionTitle
        }
        let rawTitle = terminal.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !rawTitle.isEmpty { return rawTitle }
        if let name = terminal.name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            return name
        }
        let cwdBase = HerdrPathHelpers.pathBasename(terminal.foreground?.cwd ?? terminal.cwd)
        return cwdBase.isEmpty ? terminal.address : cwdBase
    }

    public static func engineTag(for terminal: HerdrTerminal, in snapshot: HerdrSnapshot?) -> String {
        if let projected = item(for: terminal.address, in: snapshot) {
            return projected.engineTag
        }
        return terminal.normalizedEngine ?? "shell"
    }

    public static func kind(for terminal: HerdrTerminal, in snapshot: HerdrSnapshot?) -> HerdrSidebarTerminalKind {
        item(for: terminal.address, in: snapshot)?.kind ?? .agent
    }

    public static func hasActiveSubagentWork(for terminal: HerdrTerminal, in snapshot: HerdrSnapshot?) -> Bool {
        guard terminal.isLive,
            snapshot?.sleeping?[terminal.address] == nil,
            snapshot?.snoozed?[terminal.address] == nil,
            disconnectedInfo(for: terminal.address, in: snapshot) == nil,
            !terminal.needsAttention,
            let state = snapshot?.activeSubagents?[terminal.address],
            state.count > 0
        else { return false }
        return true
    }

    public static func tone(for terminal: HerdrTerminal, in snapshot: HerdrSnapshot?) -> HerdrSidebarAgentTone {
        if let projected = item(for: terminal.address, in: snapshot) {
            return projected.tone
        }
        if terminal.needsAttention { return .waiting }
        if terminal.status?.state == "working" || hasActiveSubagentWork(for: terminal, in: snapshot) {
            return .working
        }
        return .idle
    }

    public static func statusMark(for terminal: HerdrTerminal, in snapshot: HerdrSnapshot?) -> HerdrSidebarStatusMarkKind? {
        if disconnectedInfo(for: terminal.address, in: snapshot) != nil {
            return nil
        }
        if let projected = item(for: terminal.address, in: snapshot) {
            return projected.statusMark
        }
        if terminal.needsAttention { return .blocked }
        if let status = terminal.status, status.state == "working" {
            let msg = status.msg?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let kind = status.kind?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let explicitThinking = !msg.isEmpty && matchesLeadingWord(msg, words: thinkingLeadingWords)
            let hasConcreteWork =
                status.progress != nil
                || (!kind.isEmpty && matchesLeadingWord(kind, words: workingLeadingKinds))
                || (!msg.isEmpty && !explicitThinking)
                || (!terminal.records.isEmpty && !explicitThinking)
            return hasConcreteWork ? .working : .thinking
        }
        if hasActiveSubagentWork(for: terminal, in: snapshot) {
            return .working
        }
        return nil
    }

    private static let thinkingLeadingWords: Set<String> = [
        "thinking", "reasoning", "planning", "waiting", "deliberating", "pondering",
    ]

    private static let workingLeadingKinds: Set<String> = [
        "tool", "command", "exec", "run", "bash", "shell", "build", "test", "edit", "write", "read", "search", "task",
    ]

    private static func matchesLeadingWord(_ text: String, words: Set<String>) -> Bool {
        let token = text.prefix(while: { $0.isLetter || $0.isNumber || $0 == "_" }).lowercased()
        return !token.isEmpty && words.contains(token)
    }

    public static func isPinned(for terminal: HerdrTerminal, in snapshot: HerdrSnapshot?) -> Bool {
        if let projected = item(for: terminal.address, in: snapshot) {
            return projected.pinned
        }
        let raw = terminal.labels[HerdrLabels.pinned]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        return !raw.isEmpty && raw != "0" && raw != "false"
    }

    public static func sleepState(for address: String, in snapshot: HerdrSnapshot?) -> HerdrSleepState? {
        snapshot?.sleeping?[address]
    }

    public static func isSleeping(_ address: String, in snapshot: HerdrSnapshot?) -> Bool {
        snapshot?.sleeping?[address] != nil
    }

    public static func scheduledSend(for address: String, in snapshot: HerdrSnapshot?) -> HerdrScheduledSend? {
        snapshot?.scheduledSends?[address]
    }

    public static func queueState(for address: String, in snapshot: HerdrSnapshot?) -> HerdrTerminalQueueState? {
        guard let queue = snapshot?.queues?[address], !queue.items.isEmpty else { return nil }
        return queue
    }

    public static func snoozeState(for address: String, in snapshot: HerdrSnapshot?) -> HerdrSnoozeState? {
        snapshot?.snoozed?[address]
    }

    public static func snoozedEntries(
        in snapshot: HerdrSnapshot?,
        excludingProjectTerminals: Bool = false
    ) -> [HerdrSnoozeState] {
        guard let snapshot, snapshot.connection == .connected, let snoozed = snapshot.snoozed else {
            return []
        }
        let byAddr = Dictionary(uniqueKeysWithValues: snapshot.terminals.map { ($0.address, $0) })
        return snoozed.values
            .filter { entry in
                if let terminal = byAddr[entry.terminal] {
                    if excludingProjectTerminals && terminal.isProjectTerminal { return false }
                    if !terminal.isLive && snapshot.sleeping?[entry.terminal] == nil { return false }
                }
                return true
            }
            .sorted { a, b in
                a.resumeAtMs != b.resumeAtMs ? a.resumeAtMs < b.resumeAtMs : a.terminal < b.terminal
            }
    }

    public static func ongoingState(for address: String, in snapshot: HerdrSnapshot?) -> HerdrOngoingState? {
        snapshot?.ongoing?[address]
    }

    public static func activeSubagents(for address: String, in snapshot: HerdrSnapshot?) -> HerdrActiveSubagentsState? {
        snapshot?.activeSubagents?[address]
    }

    public static func disconnectedInfo(for address: String, in snapshot: HerdrSnapshot?) -> HerdrDisconnectedInfo? {
        guard snapshot?.sleeping?[address] == nil else { return nil }
        return snapshot?.disconnected?[address]
    }

    public static func isDisconnected(_ address: String, in snapshot: HerdrSnapshot?) -> Bool {
        disconnectedInfo(for: address, in: snapshot) != nil
    }

    public static func archivedChats(in snapshot: HerdrSnapshot?) -> [HerdrArchivedChat] {
        snapshot?.archivedChats ?? []
    }

    public static func totalPastAndArchivedCount(in snapshot: HerdrSnapshot?) -> Int {
        let archivedCount = snapshot?.archivedChats?.count ?? 0
        let pastCount = max(0, snapshot?.pastChatsCount ?? 0)
        return archivedCount + pastCount
    }

    public static func needsYou(
        from snapshot: HerdrSnapshot,
        excludingProjectTerminals: Bool = false
    ) -> [HerdrSidebarTreeItem] {
        let items = allItems(in: snapshot)
        return items
            .filter {
                $0.tone == .waiting
                    && snapshot.snoozed?[$0.terminal.address] == nil
                    && (!excludingProjectTerminals || !$0.terminal.isProjectTerminal)
            }
            .sorted { a, b in
                a.activityMs != b.activityMs ? a.activityMs > b.activityMs : a.terminal.address < b.terminal.address
            }
    }

    public static func activeAgents(
        from snapshot: HerdrSnapshot,
        excludingProjectTerminals: Bool = false
    ) -> [HerdrSidebarTreeItem] {
        let tree = excludingProjectTerminals ? standaloneTree(from: snapshot) : tree(from: snapshot)
        var agents: [HerdrSidebarTreeItem] = []
        for group in tree.machines {
            for space in group.spaces {
                agents.append(contentsOf: space.items)
            }
        }
        agents.append(contentsOf: tree.other.filter { $0.kind == .agent })

        func rank(_ tone: HerdrSidebarAgentTone) -> Int {
            switch tone {
            case .working: 0
            case .unread: 1
            case .waiting, .idle: 2
            }
        }

        return agents
            .filter { $0.tone != .waiting }
            .sorted { a, b in
                let rA = rank(a.tone)
                let rB = rank(b.tone)
                if rA != rB { return rA < rB }
                if a.pinned != b.pinned { return a.pinned }
                if a.activityMs != b.activityMs { return a.activityMs > b.activityMs }
                return a.terminal.address < b.terminal.address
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
        let tree = tree(from: snapshot)
        let liveCount = snapshot.sidebarTree != nil ? tree.totalLive : snapshot.terminals.filter(\.isLive).count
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

    public static func tabPanes(for terminal: HerdrTerminal, in snapshot: HerdrSnapshot?) -> [HerdrSidebarTabPane] {
        guard let snapshot, terminal.state == "live" else { return [] }
        return snapshot.sidebarTree?.tabPanesByAddress[terminal.address] ?? []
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
        let tree = tree(from: snapshot)
        for machineGroup in tree.machines {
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

public enum HerdrSidebarSorter {
    private static let minuteMs: Int64 = 60_000
    private static let hourMs: Int64 = 3_600_000
    private static let dayMs: Int64 = 86_400_000

    public static func formatRelativeTime(timestampMs: Int64, nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> String {
        let diff = max(0, nowMs - timestampMs)
        if diff < minuteMs { return "now" }
        if diff < hourMs { return "\(diff / minuteMs)m" }
        if diff < dayMs { return "\(diff / hourMs)h" }
        return "\(diff / dayMs)d"
    }

    public static func sortTree(_ tree: HerdrSidebarTree, mode: HerdrSidebarSortMode) -> HerdrSidebarTree {
        guard mode == .name else { return tree }
        return HerdrSidebarTree(
            machines: tree.machines.map { group in
                HerdrSidebarTreeMachineGroup(
                    machine: group.machine,
                    isLocal: group.isLocal,
                    state: group.state,
                    host: group.host,
                    spaces: group.spaces
                        .sorted { a, b in
                            let cmp = a.name.localizedCaseInsensitiveCompare(b.name)
                            return cmp != .orderedSame ? cmp == .orderedAscending : a.spaceId < b.spaceId
                        }
                        .map { space in
                            HerdrSidebarTreeSpace(
                                key: space.key,
                                spaceId: space.spaceId,
                                realSpaceId: space.realSpaceId,
                                name: space.name,
                                folder: space.folder,
                                machine: space.machine,
                                inHerdrDoc: space.inHerdrDoc,
                                items: space.items
                                    .map { flattened($0) }
                                    .sorted(by: compareItemsByName),
                                terminals: space.terminals.sorted(by: compareItemsByName)
                            )
                        }
                )
            },
            other: tree.other.map { flattened($0) }.sorted(by: compareItemsByName),
            totalLive: tree.totalLive,
            attentionAddresses: tree.attentionAddresses,
            tabPanesByAddress: tree.tabPanesByAddress
        )
    }

    public static func buildTimeView(
        _ tree: HerdrSidebarTree,
        now: Date = Date(),
        calendar: Calendar = .current
    ) -> HerdrTimeSidebarView {
        let (agents, terminals) = collectGroupedEntries(tree)
        let startOfTodayDate = calendar.startOfDay(for: now)
        let startOfTodayMs = Int64(startOfTodayDate.timeIntervalSince1970 * 1000)
        let startOfYesterdayDate = calendar.date(byAdding: .day, value: -1, to: startOfTodayDate) ?? startOfTodayDate
        let startOfYesterdayMs = Int64(startOfYesterdayDate.timeIntervalSince1970 * 1000)

        var buckets: [HerdrTimeBucket: [HerdrGroupedSidebarItem]] = [:]
        for entry in agents {
            if entry.item.pinned {
                buckets[.pinned, default: []].append(entry)
            } else if entry.item.activityMs >= startOfTodayMs {
                buckets[.today, default: []].append(entry)
            } else if entry.item.activityMs >= startOfYesterdayMs {
                buckets[.yesterday, default: []].append(entry)
            } else {
                buckets[.earlier, default: []].append(entry)
            }
        }

        var sections: [HerdrTimeSection] = []
        for bucket in HerdrTimeBucket.allCases {
            var list = buckets[bucket] ?? []
            guard !list.isEmpty else { continue }
            list.sort(by: compareActivityDesc)
            sections.append(HerdrTimeSection(bucket: bucket, label: bucket.label, items: list))
        }
        return HerdrTimeSidebarView(
            sections: sections,
            terminals: terminals.sorted(by: compareStatusItems)
        )
    }

    public static func buildStatusView(_ tree: HerdrSidebarTree) -> HerdrStatusSidebarView {
        let (agents, terminals) = collectGroupedEntries(tree)
        let order: [(HerdrSidebarAgentTone, String)] = [
            (.waiting, "Needs input"),
            (.working, "Working"),
            (.unread, "Unread"),
            (.idle, "Idle"),
        ]
        var buckets: [HerdrSidebarAgentTone: [HerdrGroupedSidebarItem]] = [:]
        for entry in agents {
            buckets[entry.item.tone, default: []].append(entry)
        }
        var sections: [HerdrStatusSection] = []
        for (tone, label) in order {
            var list = buckets[tone] ?? []
            guard !list.isEmpty else { continue }
            list.sort(by: compareStatusItems)
            sections.append(HerdrStatusSection(tone: tone, label: label, items: list))
        }
        return HerdrStatusSidebarView(
            sections: sections,
            terminals: terminals.sorted(by: compareStatusItems)
        )
    }

    private static func flattened(_ item: HerdrSidebarTreeItem) -> HerdrSidebarTreeItem {
        var copy = item
        copy.depth = 0
        copy.paneDepth = 0
        return copy
    }

    private static func collectGroupedEntries(_ tree: HerdrSidebarTree) -> (agents: [HerdrGroupedSidebarItem], terminals: [HerdrGroupedSidebarItem]) {
        var agents: [HerdrGroupedSidebarItem] = []
        var terminals: [HerdrGroupedSidebarItem] = []
        for group in tree.machines {
            for space in group.spaces {
                for item in space.items {
                    agents.append(
                        HerdrGroupedSidebarItem(
                            item: flattened(item),
                            spaceName: space.name,
                            spaceKey: space.key,
                            machine: space.machine
                        )
                    )
                }
                for term in space.terminals {
                    terminals.append(
                        HerdrGroupedSidebarItem(
                            item: flattened(term),
                            spaceName: space.name,
                            spaceKey: space.key,
                            machine: space.machine
                        )
                    )
                }
            }
        }
        for item in tree.other {
            let entry = HerdrGroupedSidebarItem(
                item: flattened(item),
                spaceName: "Other",
                spaceKey: "__other__",
                machine: item.terminal.machine
            )
            if item.kind == .agent {
                agents.append(entry)
            } else {
                terminals.append(entry)
            }
        }
        return (agents, terminals)
    }

    private static func compareItemsByName(_ a: HerdrSidebarTreeItem, _ b: HerdrSidebarTreeItem) -> Bool {
        if a.pinned != b.pinned { return a.pinned }
        let cmp = a.title.localizedCaseInsensitiveCompare(b.title)
        if cmp != .orderedSame { return cmp == .orderedAscending }
        return a.terminal.address < b.terminal.address
    }

    private static func compareActivityDesc(_ a: HerdrGroupedSidebarItem, _ b: HerdrGroupedSidebarItem) -> Bool {
        if a.item.activityMs != b.item.activityMs {
            return a.item.activityMs > b.item.activityMs
        }
        return a.item.terminal.address < b.item.terminal.address
    }

    private static func compareStatusItems(_ a: HerdrGroupedSidebarItem, _ b: HerdrGroupedSidebarItem) -> Bool {
        if a.item.attentionRank != b.item.attentionRank {
            return a.item.attentionRank < b.item.attentionRank
        }
        if a.item.pinned != b.item.pinned { return a.item.pinned }
        return compareActivityDesc(a, b)
    }
}
