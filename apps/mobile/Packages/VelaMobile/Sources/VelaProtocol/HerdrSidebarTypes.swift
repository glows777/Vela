import Foundation

// MARK: - Sidebar UI View Types, Path Helpers & New-Agent Space Options
// Consumes host-canonical `HerdrSidebarTree` directly with zero duplicate classification or grouping.

public enum HerdrStatusMarkState: String, Codable, Sendable, Equatable {
    case thinking
    case working
    case blocked
    case thought
    case done
    case loading
}

public extension HerdrSidebarStatusMarkKind {
    var statusMarkState: HerdrStatusMarkState {
        switch self {
        case .thinking: .thinking
        case .working: .working
        case .blocked: .blocked
        case .done: .done
        }
    }
}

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
    public var item: HerdrSidebarTreeItem
    public var spaceName: String
    public var spaceKey: String
    public var machine: String?

    public init(
        item: HerdrSidebarTreeItem,
        spaceName: String,
        spaceKey: String,
        machine: String?
    ) {
        self.item = item
        self.spaceName = spaceName
        self.spaceKey = spaceKey
        self.machine = machine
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
    public var tone: HerdrSidebarAgentTone
    public var label: String
    public var items: [HerdrGroupedSidebarItem]

    public init(tone: HerdrSidebarAgentTone, label: String, items: [HerdrGroupedSidebarItem]) {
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

public struct HerdrSpaceContext: Sendable, Equatable {
    public var spaceTerminals: [HerdrSidebarTreeItem]
    public var spaceName: String
    public var cwd: String?
    public var realSpaceId: String?
    public var machine: String?
    public var connection: HerdrConnectionState

    public init(
        spaceTerminals: [HerdrSidebarTreeItem],
        spaceName: String,
        cwd: String?,
        realSpaceId: String?,
        machine: String?,
        connection: HerdrConnectionState
    ) {
        self.spaceTerminals = spaceTerminals
        self.spaceName = spaceName
        self.cwd = cwd
        self.realSpaceId = realSpaceId
        self.machine = machine
        self.connection = connection
    }
}

// MARK: - Path Helpers & New-Agent Space Options

public enum HerdrPathHelpers {
    public static func normalizeFolder(_ folder: String?) -> String {
        guard let folder else { return "" }
        let trimmed = folder.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
        guard !trimmed.isEmpty else { return "" }
        if trimmed.count == 1 { return trimmed }
        var result = trimmed
        while result.count > 1 && result.hasSuffix("/") {
            result.removeLast()
        }
        return result
    }

    public static func stripMachinePrefix(_ id: String, machine: String?) -> String {
        guard let machine, !machine.isEmpty else { return id }
        let prefix = "\(machine)/"
        return id.hasPrefix(prefix) ? String(id.dropFirst(prefix.count)) : id
    }

    public static func isValidLocalSpaceId(_ id: String) -> Bool {
        !id.isEmpty && !id.contains("/")
    }

    public static func pathBasename(_ rawPath: String) -> String {
        var trimmed = rawPath
        while trimmed.hasSuffix("/") || trimmed.hasSuffix("\\") {
            trimmed.removeLast()
        }
        guard !trimmed.isEmpty else { return rawPath }
        let normalized = trimmed.replacingOccurrences(of: "\\", with: "/")
        if let idx = normalized.lastIndex(of: "/") {
            return String(normalized[normalized.index(after: idx)...])
        }
        return normalized
    }

    public static func shortenedCwd(_ cwd: String) -> String {
        guard !cwd.isEmpty else { return "" }
        let parts = cwd.replacingOccurrences(of: "\\", with: "/")
            .split(separator: "/", omittingEmptySubsequences: true)
            .map(String.init)
        if parts.count <= 2 { return cwd }
        return "…/\(parts.suffix(2).joined(separator: "/"))"
    }

    public static func collectDocSpaces(
        from docs: [String: HerdrAppDoc],
        machine: String?,
        validateLocalId: Bool = false
    ) -> [HerdrSpace] {
        if machine == nil {
            return (docs[""]?.spaces ?? []).filter { space in
                validateLocalId ? isValidLocalSpaceId(space.id) : !space.id.contains("/")
            }
        }
        let target = machine!
        var out: [HerdrSpace] = []
        var seenLocalIds: Set<String> = []
        for space in docs[target]?.spaces ?? [] {
            let localId = stripMachinePrefix(space.id, machine: target)
            if (validateLocalId && !isValidLocalSpaceId(localId)) || seenLocalIds.contains(localId) {
                continue
            }
            seenLocalIds.insert(localId)
            out.append(space)
        }
        let prefix = "\(target)/"
        for space in docs[""]?.spaces ?? [] where space.id.hasPrefix(prefix) {
            let localId = stripMachinePrefix(space.id, machine: target)
            if (validateLocalId && !isValidLocalSpaceId(localId)) || seenLocalIds.contains(localId) {
                continue
            }
            seenLocalIds.insert(localId)
            out.append(space)
        }
        return out
    }
}

public struct NewAgentSpacePrefill: Sendable, Equatable, Hashable {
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
        let tree = HerdrSidebarQueries.tree(from: snapshot)
        let byMachine = Dictionary(uniqueKeysWithValues: tree.machines.map { ($0.machine ?? "", $0) })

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

            for space in byMachine[machineKey]?.spaces ?? [] {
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
                            inHerdrDoc: space.inHerdrDoc || docByLocalId[localId] != nil,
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
        let tree = HerdrSidebarQueries.tree(from: snapshot)
        for group in tree.machines {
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
