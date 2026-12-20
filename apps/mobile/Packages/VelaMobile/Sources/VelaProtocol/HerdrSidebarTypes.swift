import Foundation

// MARK: - Sidebar Grouping, Status Mark, Classification & Multi-Pane Parity
// Exact port of:
// - `apps/desktop/src/shared/herdr-space.ts`
// - `apps/desktop/src/renderer/herdr/view-helpers.ts`
// - `apps/desktop/src/renderer/herdr/herdr-tab-panes.ts`
// - `apps/desktop/src/renderer/herdr/herdr-sidebar-model.ts`
// - `apps/desktop/src/renderer/ui/status-mark.tsx`

public enum HerdrTerminalKind: String, Codable, Sendable, Equatable {
    case agent
    case process
    case shell
}

public enum HerdrAgentTone: String, Codable, Sendable, Equatable {
    case waiting
    case running
    case unread
    case idle
}

public enum HerdrStatusMarkState: String, Codable, Sendable, Equatable {
    case thinking
    case working
    case blocked
    case thought
    case done
    case loading
}

public struct HerdrTabPaneInfo: Sendable, Equatable, Identifiable {
    public var id: String { address }
    public var address: String
    /// 1-based pane ordinal (`1..N`) in layout-tree order.
    public var index: Int
    public var title: String
    public var kind: HerdrTerminalKind

    public init(address: String, index: Int, title: String, kind: HerdrTerminalKind) {
        self.address = address
        self.index = index
        self.title = title
        self.kind = kind
    }
}

public struct HerdrSidebarItem: Sendable, Equatable, Identifiable {
    public var id: String { terminal.address }
    public var terminal: HerdrTerminal
    public var kind: HerdrTerminalKind
    public var title: String
    public var engineTag: String
    public var tone: HerdrAgentTone
    public var statusMark: HerdrStatusMarkState?
    public var pinned: Bool
    public var depth: Int
    public var tabKey: String?
    public var paneDepth: Int

    public init(
        terminal: HerdrTerminal,
        kind: HerdrTerminalKind,
        title: String,
        engineTag: String,
        tone: HerdrAgentTone,
        statusMark: HerdrStatusMarkState?,
        pinned: Bool,
        depth: Int,
        tabKey: String? = nil,
        paneDepth: Int = 0
    ) {
        self.terminal = terminal
        self.kind = kind
        self.title = title
        self.engineTag = engineTag
        self.tone = tone
        self.statusMark = statusMark
        self.pinned = pinned
        self.depth = depth
        self.tabKey = tabKey
        self.paneDepth = paneDepth
    }
}

public struct HerdrSidebarSpaceGroup: Sendable, Equatable, Identifiable {
    public var id: String { key }
    public var key: String
    public var spaceId: String
    /// Real `Herdr.app` / `herdr.space` ID when present (`nil` for synthetic folder spaces).
    public var realSpaceId: String?
    public var name: String
    public var folder: String?
    public var machine: String?
    /// AI coding agents (`kind == .agent`) shown directly under the project folder.
    public var items: [HerdrSidebarItem]
    /// Non-AI processes (`kind == .process`, sorted first) and plain shells (`kind == .shell`).
    public var terminals: [HerdrSidebarItem]

    public init(
        key: String,
        spaceId: String,
        realSpaceId: String? = nil,
        name: String,
        folder: String? = nil,
        machine: String? = nil,
        items: [HerdrSidebarItem] = [],
        terminals: [HerdrSidebarItem] = []
    ) {
        self.key = key
        self.spaceId = spaceId
        self.realSpaceId = realSpaceId
        self.name = name
        self.folder = folder
        self.machine = machine
        self.items = items
        self.terminals = terminals
    }
}

public struct HerdrSidebarMachineGroup: Sendable, Equatable, Identifiable {
    public var id: String { machine ?? "__local__" }
    public var machine: String?
    public var isLocal: Bool
    public var state: String
    public var host: String?
    public var spaces: [HerdrSidebarSpaceGroup]

    public init(
        machine: String?,
        isLocal: Bool,
        state: String,
        host: String?,
        spaces: [HerdrSidebarSpaceGroup]
    ) {
        self.machine = machine
        self.isLocal = isLocal
        self.state = state
        self.host = host
        self.spaces = spaces
    }

    public var displayName: String {
        machine ?? "This computer"
    }
}

public struct HerdrSidebarModel: Sendable, Equatable {
    public var machines: [HerdrSidebarMachineGroup]
    public var other: [HerdrSidebarItem]
    public var totalLive: Int

    public init(
        machines: [HerdrSidebarMachineGroup] = [],
        other: [HerdrSidebarItem] = [],
        totalLive: Int = 0
    ) {
        self.machines = machines
        self.other = other
        self.totalLive = totalLive
    }
}

public struct HerdrSpaceContext: Sendable, Equatable {
    public var spaceTerminals: [HerdrSidebarItem]
    public var spaceName: String
    public var cwd: String?
    public var realSpaceId: String?
    public var machine: String?
    public var connection: HerdrConnectionState

    public init(
        spaceTerminals: [HerdrSidebarItem],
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

// MARK: - Path & Space Normalization (`shared/herdr-space.ts`)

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

    public static func isSameOrSubpath(_ cwd: String, root: String) -> Bool {
        guard !cwd.isEmpty, !root.isEmpty, root != "/" else { return false }
        return cwd == root || cwd.hasPrefix(root + "/")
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

