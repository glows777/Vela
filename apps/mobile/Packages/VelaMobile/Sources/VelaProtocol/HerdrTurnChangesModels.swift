import Foundation

// MARK: - Per-Turn Changed-Files Summary & Inline Hunk Diff Extractor
// Pure Swift counterpart to `apps/desktop/src/shared/turn-changes.ts`.

public struct TurnEditHunk: Sendable, Equatable, Identifiable {
    public var id: String
    public var filePath: String?
    public var oldStr: String?
    public var newStr: String?
    public var startLine: Int?

    public init(
        id: String,
        filePath: String? = nil,
        oldStr: String? = nil,
        newStr: String? = nil,
        startLine: Int? = nil
    ) {
        self.id = id
        self.filePath = filePath
        self.oldStr = oldStr
        self.newStr = newStr
        self.startLine = startLine
    }
}

public struct TurnChangedFile: Sendable, Equatable, Identifiable {
    public var id: String { path }
    public var path: String
    public var added: Int
    public var removed: Int
    public var hunks: [TurnEditHunk]

    public init(path: String, added: Int, removed: Int, hunks: [TurnEditHunk]) {
        self.path = path
        self.added = added
        self.removed = removed
        self.hunks = hunks
    }
}

public struct TurnChangesSummary: Sendable, Equatable {
    public var files: [TurnChangedFile]
    public var totalAdded: Int
    public var totalRemoved: Int

    public init(files: [TurnChangedFile] = [], totalAdded: Int = 0, totalRemoved: Int = 0) {
        self.files = files
        self.totalAdded = totalAdded
        self.totalRemoved = totalRemoved
    }

    public var isEmpty: Bool { files.isEmpty }
}

public struct TurnDiffPreviewLine: Sendable, Equatable, Identifiable {
    public enum Kind: Sendable, Equatable {
        case context
        case add
        case remove
    }

    public var id: Int
    public var kind: Kind
    public var text: String

    public init(id: Int, kind: Kind, text: String) {
        self.id = id
        self.kind = kind
        self.text = text
    }
}

public enum HerdrTurnChangesExtractor {
    private static let editToolNames: Set<String> = [
        "edit",
        "multiedit",
        "multi_edit",
        "filechange",
        "edit_file",
        "replace_file_content",
        "multi_replace_file_content",
        "apply_patch",
    ]

    private static let writeToolNames: Set<String> = [
        "write",
        "write_file",
        "write_to_file",
        "create_file",
    ]

    private static let filePathKeys = ["file_path", "path", "Path", "AbsolutePath", "TargetFile"]
    private static let contentKeys = ["content", "Content", "CodeContent"]

    private final class TurnChangesCacheBox: @unchecked Sendable {
        struct Entry {
            let tools: [MessageToolCall]
            let summary: TurnChangesSummary
        }

        private let lock = NSLock()
        private let maxEntries = 256
        private var entries: [String: Entry] = [:]
        private var order: [String] = []
        private var computeCount = 0

        func getOrCompute(
            turnId: String,
            tools: [MessageToolCall],
            compute: () -> TurnChangesSummary
        ) -> TurnChangesSummary {
            lock.lock()
            if let hit = entries[turnId], hit.tools == tools {
                lock.unlock()
                return hit.summary
            }
            lock.unlock()

            let summary = compute()

            lock.lock()
            computeCount += 1
            if entries[turnId] == nil {
                order.append(turnId)
            }
            entries[turnId] = Entry(tools: tools, summary: summary)
            while order.count > maxEntries {
                let oldest = order.removeFirst()
                entries.removeValue(forKey: oldest)
            }
            lock.unlock()
            return summary
        }

        func clear() {
            lock.lock()
            entries.removeAll(keepingCapacity: false)
            order.removeAll(keepingCapacity: false)
            computeCount = 0
            lock.unlock()
        }

        var debugComputeCount: Int {
            lock.lock()
            defer { lock.unlock() }
            return computeCount
        }
    }

    private static let cache = TurnChangesCacheBox()

    /// Clears the bounded per-turn changes cache (intended for tests or session teardown).
    public static func clearCache() {
        cache.clear()
    }

    /// Exposes cache miss computation count for deterministic regression tests.
    package static var cacheComputeCountForTesting: Int {
        cache.debugComputeCount
    }

    /// Cached counterpart to `collect(from:)` so SwiftUI `body` passes do not
    /// re-parse edit patches or re-diff unchanged historical turns.
    public static func collectCached(from turn: CanonicalTurn) -> TurnChangesSummary {
        guard turn.message.role == .assistant else { return TurnChangesSummary() }
        let relevantTools = collectRelevantEditWriteTools(from: turn)
        guard !relevantTools.isEmpty else { return TurnChangesSummary() }
        return cache.getOrCompute(turnId: turn.id, tools: relevantTools) {
            collect(fromRelevantTools: relevantTools)
        }
    }

    /// Collects deduplicated per-file `+added -removed` summaries across all successful edit/write
    /// tool calls in a `CanonicalTurn`.
    public static func collect(from turn: CanonicalTurn) -> TurnChangesSummary {
        guard turn.message.role == .assistant else { return TurnChangesSummary() }
        let relevantTools = collectRelevantEditWriteTools(from: turn)
        guard !relevantTools.isEmpty else { return TurnChangesSummary() }
        return collect(fromRelevantTools: relevantTools)
    }

    private static func collectRelevantEditWriteTools(from turn: CanonicalTurn) -> [MessageToolCall] {
        collectTools(from: turn).filter { tool in
            guard tool.isError != true && tool.status != .error else { return false }
            let lower = tool.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return editToolNames.contains(lower) || writeToolNames.contains(lower)
        }
    }

    private static func collect(fromRelevantTools tools: [MessageToolCall]) -> TurnChangesSummary {
        var byPath: [String: Int] = [:]
        var files: [TurnChangedFile] = []

        func indexForPath(_ filePath: String) -> Int {
            if let existing = byPath[filePath] { return existing }
            let idx = files.count
            byPath[filePath] = idx
            files.append(TurnChangedFile(path: filePath, added: 0, removed: 0, hunks: []))
            return idx
        }

        for tool in tools {
            let lower = tool.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

            if editToolNames.contains(lower) {
                let hunks = extractEditHunks(from: tool.input, idPrefix: tool.id)
                for hunk in hunks {
                    guard let path = hunk.filePath, !path.isEmpty else { continue }
                    let stats = lineChangeCounts(oldStr: hunk.oldStr, newStr: hunk.newStr)
                    guard stats.added > 0 || stats.removed > 0 else { continue }
                    let idx = indexForPath(path)
                    files[idx].added += stats.added
                    files[idx].removed += stats.removed
                    files[idx].hunks.append(hunk)
                }
                continue
            }

            if writeToolNames.contains(lower), let dict = tool.input?.objectValue {
                guard let path = readFirstString(dict, keys: filePathKeys) else { continue }
                let content = readFirstRawString(dict, keys: contentKeys) ?? ""
                let lineCount = splitLines(content).count
                guard lineCount > 0 else { continue }
                let idx = indexForPath(path)
                files[idx].added += lineCount
                files[idx].hunks.append(
                    TurnEditHunk(
                        id: "\(tool.id):write",
                        filePath: path,
                        oldStr: "",
                        newStr: content,
                        startLine: 1
                    )
                )
            }
        }

        let nonEmpty = files.filter { $0.added > 0 || $0.removed > 0 }
        let totalAdded = nonEmpty.reduce(0) { $0 + $1.added }
        let totalRemoved = nonEmpty.reduce(0) { $0 + $1.removed }
        return TurnChangesSummary(files: nonEmpty, totalAdded: totalAdded, totalRemoved: totalRemoved)
    }

    /// Formats a changed file path relative to `workspaceRoot` when contained inside it.
    public static func relativeDisplayPath(_ filePath: String, workspaceRoot: String?) -> (rel: String, dir: String, base: String) {
        let normFile = filePath.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: .whitespacesAndNewlines)
        var normRoot = workspaceRoot?.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        while normRoot.count > 1 && normRoot.hasSuffix("/") {
            normRoot.removeLast()
        }
        let rel: String
        if !normRoot.isEmpty, normFile.hasPrefix(normRoot + "/") {
            rel = String(normFile.dropFirst(normRoot.count + 1))
        } else {
            rel = normFile
        }
        if let slash = rel.lastIndex(of: "/") {
            return (
                rel: rel,
                dir: String(rel[..<slash]),
                base: String(rel[rel.index(after: slash)...])
            )
        }
        return (rel: rel, dir: "", base: rel)
    }

    /// Produces bounded diff preview lines for an inline edit hunk (safe for mobile ScrollView).
    public static func previewLines(for hunk: TurnEditHunk, maxLines: Int = 80) -> [TurnDiffPreviewLine] {
        let oldLines = splitLines(hunk.oldStr ?? "")
        let newLines = splitLines(hunk.newStr ?? "")

        // Compute common prefix & suffix so focused edits show crisp context + removals + additions.
        var prefix = 0
        while prefix < oldLines.count && prefix < newLines.count && oldLines[prefix] == newLines[prefix] {
            prefix += 1
        }
        var oldEnd = oldLines.count
        var newEnd = newLines.count
        while oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] == newLines[newEnd - 1] {
            oldEnd -= 1
            newEnd -= 1
        }

        var out: [TurnDiffPreviewLine] = []
        var nextId = 0
        func push(_ kind: TurnDiffPreviewLine.Kind, _ text: String) {
            guard out.count < maxLines else { return }
            out.append(TurnDiffPreviewLine(id: nextId, kind: kind, text: text))
            nextId += 1
        }

        let contextStart = max(0, prefix - 2)
        for i in contextStart..<prefix {
            push(.context, oldLines[i])
        }
        for i in prefix..<oldEnd {
            push(.remove, oldLines[i])
        }
        for i in prefix..<newEnd {
            push(.add, newLines[i])
        }
        let trailingEnd = min(oldLines.count, oldEnd + 2)
        for i in oldEnd..<trailingEnd {
            push(.context, oldLines[i])
        }
        return out
    }

    /// Parses Codex `*** Begin Patch` payloads into file-scoped old/new hunks.
    public static func parseApplyPatchHunks(_ patchText: String, idPrefix: String = "patch") -> [TurnEditHunk] {
        var hunks: [TurnEditHunk] = []
        var currentPath: String?
        var oldBuf: [String] = []
        var newBuf: [String] = []
        var touched = false

        func flush() {
            if let path = currentPath, touched {
                hunks.append(
                    TurnEditHunk(
                        id: "\(idPrefix):patch-\(hunks.count)",
                        filePath: path,
                        oldStr: oldBuf.joined(separator: "\n"),
                        newStr: newBuf.joined(separator: "\n")
                    )
                )
            }
            oldBuf.removeAll(keepingCapacity: true)
            newBuf.removeAll(keepingCapacity: true)
            touched = false
        }

        let normalized = patchText.replacingOccurrences(of: "\r\n", with: "\n")
        for rawLine in normalized.split(separator: "\n", omittingEmptySubsequences: false) {
            let line = String(rawLine)
            if line.hasPrefix("*** Add File: ") || line.hasPrefix("*** Update File: ") || line.hasPrefix("*** Delete File: ") {
                flush()
                if let range = line.range(of: ": ") {
                    let path = String(line[range.upperBound...]).trimmingCharacters(in: .whitespaces)
                    currentPath = path.isEmpty ? nil : path
                }
                continue
            }
            if line.hasPrefix("*** Move to: ") {
                let moved = String(line.dropFirst("*** Move to: ".count)).trimmingCharacters(in: .whitespaces)
                if !moved.isEmpty {
                    if let prev = currentPath {
                        for idx in hunks.indices where hunks[idx].filePath == prev {
                            hunks[idx].filePath = moved
                        }
                    }
                    currentPath = moved
                }
                continue
            }
            if line.hasPrefix("***") || line.hasPrefix("@@") {
                flush()
                continue
            }
            guard currentPath != nil else { continue }
            if line.hasPrefix("+") {
                newBuf.append(String(line.dropFirst()))
                touched = true
            } else if line.hasPrefix("-") {
                oldBuf.append(String(line.dropFirst()))
                touched = true
            } else if line.hasPrefix(" ") {
                let ctx = String(line.dropFirst())
                oldBuf.append(ctx)
                newBuf.append(ctx)
            }
        }
        flush()
        return hunks
    }

    // MARK: - Internal Helpers

    private static func collectTools(from turn: CanonicalTurn) -> [MessageToolCall] {
        var out: [MessageToolCall] = []
        var seen = Set<String>()
        for seg in turn.segments {
            if case .steps(_, let group) = seg {
                for item in group.items {
                    if case .tool(_, let call) = item, seen.insert(call.id).inserted {
                        out.append(call)
                    }
                }
            }
        }
        for call in turn.message.tools ?? [] where seen.insert(call.id).inserted {
            out.append(call)
        }
        return out
    }

    private static func extractEditHunks(from input: AnyJSON?, idPrefix: String) -> [TurnEditHunk] {
        guard let input else { return [] }
        if let patch = findPatchString(in: input) {
            return parseApplyPatchHunks(patch, idPrefix: idPrefix)
        }
        guard let dict = input.objectValue else { return [] }
        let parentPath = readFirstString(dict, keys: filePathKeys)

        let list: [AnyJSON]? = {
            if case .array(let edits) = dict["edits"] { return edits }
            if case .array(let chunks) = dict["ReplacementChunks"] { return chunks }
            return nil
        }()

        if let list {
            var hunks: [TurnEditHunk] = []
            for (idx, item) in list.enumerated() {
                guard let obj = item.objectValue else { continue }
                if let hunk = readSingleHunk(obj, id: "\(idPrefix):e-\(idx)", fallbackPath: parentPath) {
                    hunks.append(hunk)
                }
            }
            if !hunks.isEmpty { return hunks }
        }

        if let single = readSingleHunk(dict, id: "\(idPrefix):single", fallbackPath: parentPath) {
            return [single]
        }
        return []
    }

    private static func findPatchString(in input: AnyJSON) -> String? {
        switch input {
        case .string(let str):
            return str.contains("*** Begin Patch") ? str : nil
        case .object(let dict):
            for val in dict.values {
                if case .string(let str) = val, str.contains("*** Begin Patch") {
                    return str
                }
            }
            return nil
        default:
            return nil
        }
    }

    private static func readSingleHunk(
        _ dict: [String: AnyJSON],
        id: String,
        fallbackPath: String?
    ) -> TurnEditHunk? {
        let oldStr = dict["old_string"]?.stringValue
            ?? dict["oldText"]?.stringValue
            ?? dict["TargetContent"]?.stringValue
        let newStr = dict["new_string"]?.stringValue
            ?? dict["newText"]?.stringValue
            ?? dict["ReplacementContent"]?.stringValue
        guard oldStr != nil || newStr != nil else { return nil }
        let path = readFirstString(dict, keys: filePathKeys) ?? fallbackPath
        let startLine: Int? = {
            switch dict["StartLine"] ?? dict["startLine"] {
            case .int(let n) where n >= 1 && n <= Int64(Int.max):
                return Int(n)
            case .double(let num) where num.isFinite && num >= 1 && num < Double(Int.max):
                return Int(num)
            default:
                return nil
            }
        }()
        return TurnEditHunk(id: id, filePath: path, oldStr: oldStr, newStr: newStr, startLine: startLine)
    }

    private static func readFirstString(_ dict: [String: AnyJSON], keys: [String]) -> String? {
        for key in keys {
            if let val = dict[key]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                !val.isEmpty
            {
                return val
            }
        }
        return nil
    }

    private static func readFirstRawString(_ dict: [String: AnyJSON], keys: [String]) -> String? {
        for key in keys {
            if let val = dict[key]?.stringValue, !val.isEmpty {
                return val
            }
        }
        return nil
    }

    private static func splitLines(_ text: String) -> [String] {
        guard !text.isEmpty else { return [] }
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n")
        var lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        if lines.last == "" && lines.count > 1 {
            lines.removeLast()
        }
        return lines
    }

    private static func lineChangeCounts(oldStr: String?, newStr: String?) -> (added: Int, removed: Int) {
        let oldLines = splitLines(oldStr ?? "")
        let newLines = splitLines(newStr ?? "")
        if oldLines == newLines { return (0, 0) }

        var prefix = 0
        while prefix < oldLines.count && prefix < newLines.count && oldLines[prefix] == newLines[prefix] {
            prefix += 1
        }
        var oldEnd = oldLines.count
        var newEnd = newLines.count
        while oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] == newLines[newEnd - 1] {
            oldEnd -= 1
            newEnd -= 1
        }
        return (added: max(0, newEnd - prefix), removed: max(0, oldEnd - prefix))
    }
}
