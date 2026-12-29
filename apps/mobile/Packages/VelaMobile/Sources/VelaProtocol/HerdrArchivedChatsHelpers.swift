import Foundation

// MARK: - Past & Archived Chats Pure Query, Filtering, Grouping & Optimistic Mutation Helpers

/// Distinguishes non-destructive hiding of auto-discovered external CLI sessions
/// from removing manually archived chats.
public enum HerdrArchivedChatRemovalAction: String, Sendable, Equatable {
    case hide
    case forget
}

public extension HerdrArchivedChat {
    /// Returns `true` for auto-discovered external CLI sessions (`source == .past` or legacy `past:` ID).
    var isPastSession: Bool {
        if let source {
            return source == .past
        }
        return id.hasPrefix("past:")
    }

    /// Non-destructive `Hide` for discovered external CLI sessions; `Forget` for manual archives.
    var removalAction: HerdrArchivedChatRemovalAction {
        isPastSession ? .hide : .forget
    }

    /// Canonical lowercase engine identifier (`claude`, `codex`, `agy`, `pi`, `vela`, ...).
    var normalizedEngine: String {
        HerdrEngine.normalize(engine) ?? engine.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    /// Best non-empty workspace label (`spaceName`, else `cwd` basename, else raw `cwd`).
    /// Empty only when both `spaceName` and `cwd` are blank (UI falls back to localized `"Other"`).
    var workspaceName: String {
        if let trimmed = spaceName?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
            return trimmed
        }
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty else { return "" }
        let base = HerdrPathHelpers.pathBasename(trimmedCwd)
        return base.isEmpty ? trimmedCwd : base
    }

    /// Stable grouping key scoping workspaces per machine so local and remote folders never collide.
    var workspaceGroupKey: String {
        let machineKey = machine?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if let rawSpaceId = spaceId?.trimmingCharacters(in: .whitespacesAndNewlines),
            !rawSpaceId.isEmpty
        {
            let localId = HerdrPathHelpers.stripMachinePrefix(rawSpaceId, machine: machine)
            if !localId.isEmpty && !localId.hasPrefix("folder:") {
                return "space::\(machineKey)::\(localId)"
            }
        }
        let normFolder = HerdrPathHelpers.normalizeFolder(cwd)
        if !normFolder.isEmpty {
            return "folder::\(machineKey)::\(normFolder)"
        }
        let nameKey = workspaceName.lowercased()
        return nameKey.isEmpty ? "other::\(machineKey)" : "name::\(machineKey)::\(nameKey)"
    }
}

/// Workspace-grouped slice of Past & Archived chats, ordered newest-first within each group.
public struct HerdrArchivedWorkspaceGroup: Sendable, Equatable, Identifiable {
    public var id: String
    public var workspaceName: String
    public var machine: String?
    public var cwd: String
    public var chats: [HerdrArchivedChat]
    public var latestArchivedAt: Int64

    public init(
        id: String,
        workspaceName: String,
        machine: String?,
        cwd: String,
        chats: [HerdrArchivedChat],
        latestArchivedAt: Int64
    ) {
        self.id = id
        self.workspaceName = workspaceName
        self.machine = machine
        self.cwd = cwd
        self.chats = chats
        self.latestArchivedAt = latestArchivedAt
    }
}

/// Pure, deterministic filtering, engine-chip extraction, workspace grouping, and optimistic
/// mutation helpers shared between `ArchivedChatsSheetView` and unit tests.
public enum HerdrArchivedChatsQuery {
    private static let canonicalEngineOrder = ["claude", "codex", "agy", "pi", "vela"]

    /// Deterministic newest-first comparator matching backend `compareChatsNewestFirst`.
    public static func compareNewestFirst(_ a: HerdrArchivedChat, _ b: HerdrArchivedChat) -> Bool {
        if a.archivedAt != b.archivedAt {
            return a.archivedAt > b.archivedAt
        }
        let rankA = a.isPastSession ? 1 : 0
        let rankB = b.isPastSession ? 1 : 0
        if rankA != rankB {
            return rankA < rankB
        }
        return a.id < b.id
    }

    /// Returns unique normalized engines present in `chats`, ordered by canonical 5-engine order
    /// followed alphabetically by any additional engine names.
    public static func availableEngines(in chats: [HerdrArchivedChat]) -> [String] {
        var unique: Set<String> = []
        for chat in chats {
            let norm = chat.normalizedEngine
            if !norm.isEmpty {
                unique.insert(norm)
            }
        }
        return unique.sorted { a, b in
            let idxA = canonicalEngineOrder.firstIndex(of: a)
            let idxB = canonicalEngineOrder.firstIndex(of: b)
            switch (idxA, idxB) {
            case (let iA?, let iB?): return iA < iB
            case (_?, nil): return true
            case (nil, _?): return false
            case (nil, nil): return a < b
            }
        }
    }

    /// Searchable display alias for canonical engines (e.g. `"agy"` also matches `"antigravity"`).
    public static func engineSearchAlias(for normalizedEngine: String) -> String {
        switch normalizedEngine {
        case "claude": "claude code"
        case "codex": "codex"
        case "agy": "antigravity"
        case "pi": "pi"
        case "vela": "vela"
        default: normalizedEngine
        }
    }

    /// Multi-token case- and diacritic-insensitive search across title, workspace name, `cwd`,
    /// `machine`, and `engine` (raw, normalized, and display alias).
    public static func matches(_ chat: HerdrArchivedChat, query: String) -> Bool {
        let tokens = query
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(whereSeparator: \.isWhitespace)
            .map(String.init)
        guard !tokens.isEmpty else { return true }

        let normEngine = chat.normalizedEngine
        let fields: [String] = [
            chat.title,
            chat.workspaceName,
            chat.spaceName ?? "",
            chat.cwd,
            chat.machine ?? "",
            chat.engine,
            normEngine,
            engineSearchAlias(for: normEngine),
        ]

        return tokens.allSatisfy { token in
            fields.contains { field in
                !field.isEmpty && field.localizedStandardContains(token)
            }
        }
    }

    /// Filters chats by optional engine and search query, sorted newest-first.
    public static func filter(
        _ chats: [HerdrArchivedChat],
        query: String = "",
        engine: String? = nil
    ) -> [HerdrArchivedChat] {
        let normalizedTarget = engine.flatMap { raw -> String? in
            let norm = HerdrEngine.normalize(raw) ?? raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return norm.isEmpty ? nil : norm
        }

        return chats
            .filter { chat in
                if let normalizedTarget, chat.normalizedEngine != normalizedTarget {
                    return false
                }
                return matches(chat, query: query)
            }
            .sorted(by: compareNewestFirst)
    }

    /// Filters and groups chats by workspace (scoped per machine), newest-first within each group
    /// and ordered by most recent group activity first.
    public static func groupByWorkspace(
        _ chats: [HerdrArchivedChat],
        query: String = "",
        engine: String? = nil
    ) -> [HerdrArchivedWorkspaceGroup] {
        let filtered = filter(chats, query: query, engine: engine)
        guard !filtered.isEmpty else { return [] }

        var buckets: [String: [HerdrArchivedChat]] = [:]
        for chat in filtered {
            buckets[chat.workspaceGroupKey, default: []].append(chat)
        }

        var groups: [HerdrArchivedWorkspaceGroup] = []
        groups.reserveCapacity(buckets.count)

        for (key, rawItems) in buckets {
            let sortedItems = rawItems.sorted(by: compareNewestFirst)
            guard let newest = sortedItems.first else { continue }

            let explicitSpaceName = sortedItems
                .compactMap { $0.spaceName?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .first { !$0.isEmpty }
            let workspaceName = explicitSpaceName ?? newest.workspaceName
            let machine = sortedItems
                .compactMap { $0.machine?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .first { !$0.isEmpty }
            let representativeCwd = sortedItems
                .map { $0.cwd.trimmingCharacters(in: .whitespacesAndNewlines) }
                .first { !$0.isEmpty } ?? ""

            groups.append(
                HerdrArchivedWorkspaceGroup(
                    id: key,
                    workspaceName: workspaceName,
                    machine: machine,
                    cwd: representativeCwd,
                    chats: sortedItems,
                    latestArchivedAt: newest.archivedAt
                )
            )
        }

        return groups.sorted { a, b in
            if a.latestArchivedAt != b.latestArchivedAt {
                return a.latestArchivedAt > b.latestArchivedAt
            }
            let nameCmp = a.workspaceName.localizedCaseInsensitiveCompare(b.workspaceName)
            if nameCmp != .orderedSame {
                return nameCmp == .orderedAscending
            }
            let machineA = a.machine ?? ""
            let machineB = b.machine ?? ""
            if machineA != machineB {
                return machineA < machineB
            }
            return a.id < b.id
        }
    }

    /// Optimistically removes a chat by ID, returning the updated list and removed snapshot for rollback.
    public static func optimisticallyRemove(
        id: String,
        from chats: [HerdrArchivedChat]
    ) -> (updated: [HerdrArchivedChat], removed: (chat: HerdrArchivedChat, index: Int)?) {
        guard let idx = chats.firstIndex(where: { $0.id == id }) else {
            return (chats, nil)
        }
        var next = chats
        let chat = next.remove(at: idx)
        return (next, (chat, idx))
    }

    /// Restores an optimistically removed chat at its original position (clamped and deduplicated).
    public static func rollbackRemoval(
        _ chat: HerdrArchivedChat,
        originalIndex: Int,
        into chats: [HerdrArchivedChat]
    ) -> [HerdrArchivedChat] {
        guard !chats.contains(where: { $0.id == chat.id }) else {
            return chats
        }
        var next = chats
        let targetIndex = min(max(0, originalIndex), next.count)
        next.insert(chat, at: targetIndex)
        return next
    }

    /// Reconciles a `listArchivedChats` response fetched at `fetchSeq` against in-flight mutations
    /// (`pendingIds`) and removals confirmed up to a load sequence (`removedUpToSeq`), preventing
    /// stale in-flight fetches from resurrecting hidden, forgotten, or reopened items while letting
    /// strictly newer fetches (`fetchSeq > removedSeq`) reflect live host truth.
    public static func reconcileFetched(
        _ fetched: [HerdrArchivedChat],
        pendingIds: Set<String>,
        removedUpToSeq: [String: UInt64],
        fetchSeq: UInt64
    ) -> [HerdrArchivedChat] {
        fetched.filter { chat in
            if pendingIds.contains(chat.id) {
                return false
            }
            if let removedSeq = removedUpToSeq[chat.id], removedSeq >= fetchSeq {
                return false
            }
            return true
        }
    }

    /// Clears `selectedEngine` when no remaining chat matches it so hiding, forgetting, reopening,
    /// or refreshing the last item of a filtered engine never leaves an empty filter stranded.
    public static func reconciledSelectedEngine(
        _ selectedEngine: String?,
        for chats: [HerdrArchivedChat]
    ) -> String? {
        guard let selectedEngine else { return nil }
        return availableEngines(in: chats).contains(selectedEngine) ? selectedEngine : nil
    }
}
