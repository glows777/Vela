import Foundation

// MARK: - Sidebar Sorting (`herdr-sidebar-sort.ts`) & New Agent Spaces (`new-agent-spaces.ts`)

public enum HerdrSidebarSortMode: String, CaseIterable, Codable, Sendable, Identifiable {
    case space
    case time
    case status
    case name

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .space: "By space"
        case .time: "By recent"
        case .status: "By status"
        case .name: "By name"
        }
    }
}

public struct HerdrGroupedSidebarItem: Sendable, Equatable, Identifiable {
    public var id: String { item.terminal.address }
    public var item: HerdrSidebarItem
    public var spaceName: String
    public var spaceKey: String
    public var machine: String?
    public var activityMs: Int64

    public init(
        item: HerdrSidebarItem,
        spaceName: String,
        spaceKey: String,
        machine: String?,
        activityMs: Int64
    ) {
        self.item = item
        self.spaceName = spaceName
        self.spaceKey = spaceKey
        self.machine = machine
        self.activityMs = activityMs
    }
}

public enum HerdrTimeBucket: String, CaseIterable, Sendable, Equatable, Identifiable {
    case pinned
    case today
    case yesterday
    case earlier

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .pinned: "Pinned"
        case .today: "Today"
        case .yesterday: "Yesterday"
        case .earlier: "Earlier"
        }
    }
}

public struct HerdrTimeSection: Sendable, Equatable, Identifiable {
    public var id: String { bucket.rawValue }
    public var bucket: HerdrTimeBucket
    public var label: String
    public var items: [HerdrGroupedSidebarItem]

    public init(bucket: HerdrTimeBucket, label: String, items: [HerdrGroupedSidebarItem]) {
        self.bucket = bucket
        self.label = label
        self.items = items
    }
}

public struct HerdrTimeSidebarView: Sendable, Equatable {
    public var sections: [HerdrTimeSection]
    public var terminals: [HerdrGroupedSidebarItem]

    public init(sections: [HerdrTimeSection], terminals: [HerdrGroupedSidebarItem]) {
        self.sections = sections
        self.terminals = terminals
    }
}

public struct HerdrStatusSection: Sendable, Equatable, Identifiable {
    public var id: String { tone.rawValue }
    public var tone: HerdrAgentTone
    public var label: String
    public var items: [HerdrGroupedSidebarItem]

    public init(tone: HerdrAgentTone, label: String, items: [HerdrGroupedSidebarItem]) {
        self.tone = tone
        self.label = label
        self.items = items
    }
}

public struct HerdrStatusSidebarView: Sendable, Equatable {
    public var sections: [HerdrStatusSection]
    public var terminals: [HerdrGroupedSidebarItem]

    public init(sections: [HerdrStatusSection], terminals: [HerdrGroupedSidebarItem]) {
        self.sections = sections
        self.terminals = terminals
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

    public static func sortModel(_ model: HerdrSidebarModel, mode: HerdrSidebarSortMode) -> HerdrSidebarModel {
        guard mode == .name else { return model }
        return HerdrSidebarModel(
            machines: model.machines.map { group in
                HerdrSidebarMachineGroup(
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
                            HerdrSidebarSpaceGroup(
                                key: space.key,
                                spaceId: space.spaceId,
                                realSpaceId: space.realSpaceId,
                                name: space.name,
                                folder: space.folder,
                                machine: space.machine,
                                items: space.items
                                    .map { flattened($0) }
                                    .sorted(by: compareItemsByName),
                                terminals: space.terminals.sorted(by: compareItemsByName)
                            )
                        }
                )
            },
            other: model.other.map { flattened($0) }.sorted(by: compareItemsByName),
            totalLive: model.totalLive
        )
    }

    public static func buildTimeView(
        _ model: HerdrSidebarModel,
        now: Date = Date(),
        calendar: Calendar = .current
    ) -> HerdrTimeSidebarView {
        let (agents, terminals) = collectGroupedEntries(model)
        let startOfTodayDate = calendar.startOfDay(for: now)
        let startOfTodayMs = Int64(startOfTodayDate.timeIntervalSince1970 * 1000)
        let startOfYesterdayDate = calendar.date(byAdding: .day, value: -1, to: startOfTodayDate) ?? startOfTodayDate
        let startOfYesterdayMs = Int64(startOfYesterdayDate.timeIntervalSince1970 * 1000)

        var buckets: [HerdrTimeBucket: [HerdrGroupedSidebarItem]] = [:]
        for entry in agents {
            if entry.item.pinned {
                buckets[.pinned, default: []].append(entry)
            } else if entry.activityMs >= startOfTodayMs {
                buckets[.today, default: []].append(entry)
            } else if entry.activityMs >= startOfYesterdayMs {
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

    public static func buildStatusView(_ model: HerdrSidebarModel) -> HerdrStatusSidebarView {
        let (agents, terminals) = collectGroupedEntries(model)
        let order: [(HerdrAgentTone, String)] = [
            (.waiting, "Needs input"),
            (.running, "Working"),
            (.unread, "Unread"),
            (.idle, "Idle"),
        ]
        var buckets: [HerdrAgentTone: [HerdrGroupedSidebarItem]] = [:]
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

    private static func flattened(_ item: HerdrSidebarItem) -> HerdrSidebarItem {
        var copy = item
        copy.depth = 0
        copy.paneDepth = 0
        return copy
    }

    private static func compareItemsByName(_ a: HerdrSidebarItem, _ b: HerdrSidebarItem) -> Bool {
        if a.pinned != b.pinned { return a.pinned }
        let cmp = a.title.localizedCaseInsensitiveCompare(b.title)
        return cmp != .orderedSame ? cmp == .orderedAscending : a.terminal.address < b.terminal.address
    }

    private static func compareActivityDesc(_ a: HerdrGroupedSidebarItem, _ b: HerdrGroupedSidebarItem) -> Bool {
        if a.activityMs != b.activityMs { return a.activityMs > b.activityMs }
        return a.item.terminal.address < b.item.terminal.address
    }

    private static func compareStatusItems(_ a: HerdrGroupedSidebarItem, _ b: HerdrGroupedSidebarItem) -> Bool {
        if a.item.pinned != b.item.pinned { return a.item.pinned }
        return compareActivityDesc(a, b)
    }

    private static func collectGroupedEntries(
        _ model: HerdrSidebarModel
    ) -> (agents: [HerdrGroupedSidebarItem], terminals: [HerdrGroupedSidebarItem]) {
        var agents: [HerdrGroupedSidebarItem] = []
        var terminals: [HerdrGroupedSidebarItem] = []

        func makeEntry(_ item: HerdrSidebarItem, spaceName: String, spaceKey: String, machine: String?) -> HerdrGroupedSidebarItem {
            HerdrGroupedSidebarItem(
                item: flattened(item),
                spaceName: spaceName,
                spaceKey: spaceKey,
                machine: machine,
                activityMs: item.terminal.statusMs ?? item.terminal.createdMs
            )
        }

        for group in model.machines {
            for space in group.spaces {
                for item in space.items {
                    agents.append(makeEntry(item, spaceName: space.name, spaceKey: space.key, machine: group.machine))
                }
                for term in space.terminals {
                    terminals.append(makeEntry(term, spaceName: space.name, spaceKey: space.key, machine: group.machine))
                }
            }
        }
        for item in model.other {
            let entry = makeEntry(item, spaceName: "Other", spaceKey: "__other__", machine: item.terminal.machine)
            if item.kind == .agent { agents.append(entry) } else { terminals.append(entry) }
        }
        return (agents, terminals)
    }
}

// MARK: - New Agent Space Options (`new-agent-spaces.ts`)

public struct NewAgentSpacePrefill: Sendable, Equatable {
    public var machine: String?
    public var cwd: String?
    public var spaceId: String?

    public init(machine: String? = nil, cwd: String? = nil, spaceId: String? = nil) {
        self.machine = machine
        self.cwd = cwd
        self.spaceId = spaceId
    }
}

public struct NewAgentSpaceOption: Sendable, Equatable, Identifiable {
    public var id: String { key }
    public var key: String
    public var machine: String?
    public var machineLabel: String
    public var realSpaceId: String?
    public var name: String
    public var folder: String?
    public var inHerdrDoc: Bool
    public var empty: Bool

    public init(
        key: String,
        machine: String?,
        machineLabel: String,
        realSpaceId: String? = nil,
        name: String,
        folder: String? = nil,
        inHerdrDoc: Bool = false,
        empty: Bool = false
    ) {
        self.key = key
        self.machine = machine
        self.machineLabel = machineLabel
        self.realSpaceId = realSpaceId
        self.name = name
        self.folder = folder
        self.inHerdrDoc = inHerdrDoc
        self.empty = empty
    }
}

public enum HerdrSpaceSelection {
    public static let localMachineValue = "__local__"
    public static let customSpaceValue = "__custom__"

    public static func collectSpaces(from snapshot: HerdrSnapshot) -> [NewAgentSpaceOption] {
        guard snapshot.connection == .connected else { return [] }
        let sidebar = HerdrSidebarBuilder.buildSidebarModel(from: snapshot)
        let sidebarByMachine = Dictionary(uniqueKeysWithValues: sidebar.machines.map { ($0.machine ?? "", $0) })

        var targets: [(machine: String?, label: String)] = [(nil, "This computer")]
        for machine in snapshot.machines where machine.state == "connected" {
            targets.append((machine.name, machine.name))
        }

        var out: [NewAgentSpaceOption] = []
        for target in targets {
            let machineKey = target.machine ?? ""
            let docSpaces = HerdrPathHelpers.collectDocSpaces(
                from: snapshot.docs,
                machine: target.machine,
                validateLocalId: true
            )
            let docByLocalId = Dictionary(
                uniqueKeysWithValues: docSpaces.map {
                    (HerdrPathHelpers.stripMachinePrefix($0.id, machine: target.machine), $0)
                }
            )
            var seenLocalIds: Set<String> = []
            var seenFolders: Set<String> = []

            for space in sidebarByMachine[machineKey]?.spaces ?? [] {
                if let realId = space.realSpaceId {
                    let localId = HerdrPathHelpers.stripMachinePrefix(realId, machine: target.machine)
                    guard HerdrPathHelpers.isValidLocalSpaceId(localId), !seenLocalIds.contains(localId) else { continue }
                    seenLocalIds.insert(localId)
                    let normFolder = HerdrPathHelpers.normalizeFolder(space.folder)
                    if !normFolder.isEmpty { seenFolders.insert(normFolder) }
                    out.append(
                        NewAgentSpaceOption(
                            key: "\(machineKey)::\(localId)",
                            machine: target.machine,
                            machineLabel: target.label,
                            realSpaceId: localId,
                            name: space.name,
                            folder: space.folder,
                            inHerdrDoc: docByLocalId[localId] != nil,
                            empty: false
                        )
                    )
                } else {
                    let normFolder = HerdrPathHelpers.normalizeFolder(space.folder)
                    guard !normFolder.isEmpty, !seenFolders.contains(normFolder) else { continue }
                    seenFolders.insert(normFolder)
                    out.append(
                        NewAgentSpaceOption(
                            key: "\(machineKey)::folder:\(normFolder)",
                            machine: target.machine,
                            machineLabel: target.label,
                            realSpaceId: nil,
                            name: space.name,
                            folder: space.folder,
                            inHerdrDoc: false,
                            empty: false
                        )
                    )
                }
            }

            for docSpace in docSpaces {
                let localId = HerdrPathHelpers.stripMachinePrefix(docSpace.id, machine: target.machine)
                guard HerdrPathHelpers.isValidLocalSpaceId(localId), !seenLocalIds.contains(localId) else { continue }
                seenLocalIds.insert(localId)
                let normFolder = HerdrPathHelpers.normalizeFolder(docSpace.folder)
                let folder: String? = normFolder.isEmpty ? nil : normFolder
                let trimmedName = docSpace.name.trimmingCharacters(in: .whitespacesAndNewlines)
                let name = !trimmedName.isEmpty
                    ? trimmedName
                    : (folder.map(HerdrPathHelpers.pathBasename).flatMap { $0.isEmpty ? nil : $0 } ?? localId)
                out.append(
                    NewAgentSpaceOption(
                        key: "\(machineKey)::\(localId)",
                        machine: target.machine,
                        machineLabel: target.label,
                        realSpaceId: localId,
                        name: name,
                        folder: folder,
                        inHerdrDoc: true,
                        empty: true
                    )
                )
            }
        }
        return out
    }

    public static func resolveInitialSelection(
        snapshot: HerdrSnapshot,
        spaces: [NewAgentSpaceOption],
        prefill: NewAgentSpacePrefill? = nil,
        activeAgentAddress: String? = nil
    ) -> (spaceKey: String, machine: String, folder: String) {
        if let prefill, prefill.spaceId != nil || prefill.cwd != nil || prefill.machine != nil {
            if let matched = matchOption(spaces: spaces, machine: prefill.machine, spaceId: prefill.spaceId, cwd: prefill.cwd) {
                return (matched.key, matched.machine ?? localMachineValue, matched.folder ?? "")
            }
            return (customSpaceValue, prefill.machine ?? localMachineValue, prefill.cwd ?? "")
        }

        if let activeAgentAddress, let activeSpace = findSpace(for: activeAgentAddress, in: snapshot, spaces: spaces) {
            return (activeSpace.key, activeSpace.machine ?? localMachineValue, activeSpace.folder ?? "")
        }
        if let first = spaces.first {
            return (first.key, first.machine ?? localMachineValue, first.folder ?? "")
        }
        return (customSpaceValue, localMachineValue, "")
    }

    private static func matchOption(
        spaces: [NewAgentSpaceOption],
        machine: String?,
        spaceId: String?,
        cwd: String?
    ) -> NewAgentSpaceOption? {
        if let trimmed = spaceId?.trimmingCharacters(in: .whitespacesAndNewlines),
            !trimmed.isEmpty,
            !trimmed.hasPrefix("folder:")
        {
            let localId = HerdrPathHelpers.stripMachinePrefix(trimmed, machine: machine)
            if let byId = spaces.first(where: { $0.machine == machine && $0.realSpaceId == localId }) {
                return byId
            }
        }
        let normFolder = HerdrPathHelpers.normalizeFolder(cwd)
        guard !normFolder.isEmpty else { return nil }
        var best: NewAgentSpaceOption?
        for item in spaces where item.machine == machine && HerdrPathHelpers.normalizeFolder(item.folder) == normFolder {
            let rank = (item.inHerdrDoc ? 2 : 0) + (item.empty ? 0 : 1)
            let bestRank = best.map { ($0.inHerdrDoc ? 2 : 0) + ($0.empty ? 0 : 1) } ?? -1
            if rank > bestRank { best = item }
        }
        return best
    }

    private static func findSpace(
        for terminalAddress: String,
        in snapshot: HerdrSnapshot,
        spaces: [NewAgentSpaceOption]
    ) -> NewAgentSpaceOption? {
        let sidebar = HerdrSidebarBuilder.buildSidebarModel(from: snapshot)
        for group in sidebar.machines {
            for space in group.spaces {
                let contains =
                    space.items.contains { $0.terminal.address == terminalAddress }
                    || space.terminals.contains { $0.terminal.address == terminalAddress }
                guard contains else { continue }
                return matchOption(spaces: spaces, machine: group.machine, spaceId: space.realSpaceId, cwd: space.folder)
            }
        }
        return nil
    }
}
