import Foundation

// MARK: - Workspace Inspector RPC Wire Models (`scope: "workspace"`)
// Exact Swift port of `apps/desktop/src/shared/workspace-inspector.ts`
// and `apps/desktop/src/main/workspace-inspector/dispatch.ts`.

public struct WorkspaceDiffOptions: Codable, Sendable, Equatable {
    public var path: String
    public var origPath: String?
    public var staged: Bool
    public var untracked: Bool?

    public init(
        path: String,
        origPath: String? = nil,
        staged: Bool,
        untracked: Bool? = nil
    ) {
        self.path = path
        self.origPath = origPath
        self.staged = staged
        self.untracked = untracked
    }
}

public enum WorkspaceStagePaths: Sendable, Equatable, Encodable {
    case all
    case paths([String])

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .all:
            try container.encode("all")
        case .paths(let list):
            try container.encode(list)
        }
    }
}

/// Locked `scope: "workspace"` RPC requests matching `dispatchWorkspaceInspectorRequest`.
public enum WorkspaceScopeRequest: Encodable, Sendable, Equatable {
    case gitStatus(target: WorkspaceInspectorTarget)
    case gitDiff(target: WorkspaceInspectorTarget, options: WorkspaceDiffOptions)
    case stage(target: WorkspaceInspectorTarget, paths: WorkspaceStagePaths)
    case unstage(target: WorkspaceInspectorTarget, paths: WorkspaceStagePaths)
    case discard(target: WorkspaceInspectorTarget, path: String, untracked: Bool? = nil)
    case commit(target: WorkspaceInspectorTarget, message: String, stageAll: Bool? = nil)
    case push(target: WorkspaceInspectorTarget)
    case gitLog(target: WorkspaceInspectorTarget, limit: Int? = nil)
    case gitCommitDetail(target: WorkspaceInspectorTarget, sha: String)
    case gitCommitDiff(target: WorkspaceInspectorTarget, sha: String, path: String)
    case listDir(target: WorkspaceInspectorTarget, dir: String? = nil)
    case searchFiles(target: WorkspaceInspectorTarget, query: String)
    case readFile(target: WorkspaceInspectorTarget, path: String)

    enum CodingKeys: String, CodingKey {
        case method
        case target
        case options
        case paths
        case path
        case untracked
        case message
        case stageAll
        case limit
        case sha
        case dir
        case query
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .gitStatus(let target):
            try container.encode("gitStatus", forKey: .method)
            try container.encode(target, forKey: .target)
        case .gitDiff(let target, let options):
            try container.encode("gitDiff", forKey: .method)
            try container.encode(target, forKey: .target)
            try container.encode(options, forKey: .options)
        case .stage(let target, let paths):
            try container.encode("stage", forKey: .method)
            try container.encode(target, forKey: .target)
            try container.encode(paths, forKey: .paths)
        case .unstage(let target, let paths):
            try container.encode("unstage", forKey: .method)
            try container.encode(target, forKey: .target)
            try container.encode(paths, forKey: .paths)
        case .discard(let target, let path, let untracked):
            try container.encode("discard", forKey: .method)
            try container.encode(target, forKey: .target)
            try container.encode(path, forKey: .path)
            try container.encodeIfPresent(untracked, forKey: .untracked)
        case .commit(let target, let message, let stageAll):
            try container.encode("commit", forKey: .method)
            try container.encode(target, forKey: .target)
            try container.encode(message, forKey: .message)
            try container.encodeIfPresent(stageAll, forKey: .stageAll)
        case .push(let target):
            try container.encode("push", forKey: .method)
            try container.encode(target, forKey: .target)
        case .gitLog(let target, let limit):
            try container.encode("gitLog", forKey: .method)
            try container.encode(target, forKey: .target)
            try container.encodeIfPresent(limit, forKey: .limit)
        case .gitCommitDetail(let target, let sha):
            try container.encode("gitCommitDetail", forKey: .method)
            try container.encode(target, forKey: .target)
            try container.encode(sha, forKey: .sha)
        case .gitCommitDiff(let target, let sha, let path):
            try container.encode("gitCommitDiff", forKey: .method)
            try container.encode(target, forKey: .target)
            try container.encode(sha, forKey: .sha)
            try container.encode(path, forKey: .path)
        case .listDir(let target, let dir):
            try container.encode("listDir", forKey: .method)
            try container.encode(target, forKey: .target)
            if let dir, !dir.isEmpty {
                try container.encode(dir, forKey: .dir)
            }
        case .searchFiles(let target, let query):
            try container.encode("searchFiles", forKey: .method)
            try container.encode(target, forKey: .target)
            try container.encode(query, forKey: .query)
        case .readFile(let target, let path):
            try container.encode("readFile", forKey: .method)
            try container.encode(target, forKey: .target)
            try container.encode(path, forKey: .path)
        }
    }
}

// MARK: - Unified Diff Parser (`inspector-diff-viewer.tsx` parity)

public enum WorkspaceDiffLineKind: Sendable, Equatable {
    case add
    case del
    case hunk
    case meta
    case ctx
}

public struct WorkspaceParsedDiffRow: Sendable, Equatable, Identifiable {
    public var id: String
    public var kind: WorkspaceDiffLineKind
    public var oldLine: Int?
    public var newLine: Int?
    public var text: String

    public init(
        id: String,
        kind: WorkspaceDiffLineKind,
        oldLine: Int?,
        newLine: Int?,
        text: String
    ) {
        self.id = id
        self.kind = kind
        self.oldLine = oldLine
        self.newLine = newLine
        self.text = text
    }
}

public enum WorkspaceUnifiedDiffParser {
    private static let hunkHeaderRegex = try! NSRegularExpression(
        pattern: #"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@"#
    )

    private static let metaPrefixes: [String] = [
        "diff ", "index ", "--- ", "+++ ",
        "new file mode", "deleted file mode",
        "old mode", "new mode",
        "rename from ", "rename to ",
        "similarity index ", "Binary files ", "\\ ",
    ]

    private static func isMetaLine(_ line: String) -> Bool {
        metaPrefixes.contains { line.hasPrefix($0) }
    }

    public static func parse(_ text: String) -> [WorkspaceParsedDiffRow] {
        guard !text.isEmpty else { return [] }
        var lines = text.components(separatedBy: "\n")
        if lines.last == "" {
            lines.removeLast()
        }
        var rows: [WorkspaceParsedDiffRow] = []
        rows.reserveCapacity(lines.count)
        var oldCursor: Int?
        var newCursor: Int?
        var inHunk = false

        for (index, line) in lines.enumerated() {
            var kind: WorkspaceDiffLineKind = .ctx
            var oldLine: Int?
            var newLine: Int?

            let nsLine = line as NSString
            if let hunk = hunkHeaderRegex.firstMatch(in: line, range: NSRange(location: 0, length: nsLine.length)),
                hunk.range(at: 1).location != NSNotFound,
                hunk.range(at: 2).location != NSNotFound
            {
                kind = .hunk
                inHunk = true
                oldCursor = Int(nsLine.substring(with: hunk.range(at: 1)))
                newCursor = Int(nsLine.substring(with: hunk.range(at: 2)))
            } else if line.hasPrefix("diff --git ") {
                kind = .meta
                inHunk = false
                oldCursor = nil
                newCursor = nil
            } else if !inHunk {
                kind = isMetaLine(line) ? .meta : .ctx
            } else if line.hasPrefix("\\ ") {
                kind = .meta
            } else if line.hasPrefix("+") {
                kind = .add
                if let cursor = newCursor {
                    newLine = cursor
                    newCursor = cursor + 1
                }
            } else if line.hasPrefix("-") {
                kind = .del
                if let cursor = oldCursor {
                    oldLine = cursor
                    oldCursor = cursor + 1
                }
            } else {
                kind = .ctx
                if let cursor = oldCursor {
                    oldLine = cursor
                    oldCursor = cursor + 1
                }
                if let cursor = newCursor {
                    newLine = cursor
                    newCursor = cursor + 1
                }
            }

            rows.append(
                WorkspaceParsedDiffRow(
                    id: "\(index):\(oldLine ?? -1):\(newLine ?? -1)",
                    kind: kind,
                    oldLine: oldLine,
                    newLine: newLine,
                    text: line
                )
            )
        }
        return rows
    }
}

// MARK: - Inspector & Machine Diagnostic Helpers (`files-helpers.ts` & `herdr-machines-section.tsx`)

public struct WorkspaceBreadcrumb: Sendable, Equatable, Identifiable {
    public var id: String { path }
    public var label: String
    public var path: String

    public init(label: String, path: String) {
        self.label = label
        self.path = path
    }
}

public struct SafeMachineCommands: Sendable, Equatable {
    public var loginCmd: String
    public var lingerCmd: String

    public init(loginCmd: String, lingerCmd: String) {
        self.loginCmd = loginCmd
        self.lingerCmd = lingerCmd
    }
}

public enum WorkspaceInspectorHelpers {
    private static let safeMachineTokenRegex = try! NSRegularExpression(pattern: #"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$"#)
    private static let safePosixUserRegex = try! NSRegularExpression(pattern: #"^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$"#)

    public static func dirtyFileCount(in status: WorkspaceGitStatus?) -> Int {
        guard let status, status.isRepo else { return 0 }
        return Set(status.files.map(\.path)).count
    }

    public static func dirtyStatusByPath(in status: WorkspaceGitStatus?) -> [String: WorkspaceFileStatusCode] {
        guard let status, status.isRepo else { return [:] }
        var map: [String: WorkspaceFileStatusCode] = [:]
        for file in status.files where map[file.path] == nil || !file.staged {
            map[file.path] = file.status
        }
        return map
    }

    public static func dirHasDirtyDescendant(
        dirPath: String,
        dirtyStatusMap: [String: WorkspaceFileStatusCode]
    ) -> Bool {
        guard !dirtyStatusMap.isEmpty else { return false }
        let prefix = dirPath.hasSuffix("/") ? dirPath : "\(dirPath)/"
        return dirtyStatusMap.keys.contains { $0.hasPrefix(prefix) }
    }

    public static func sortEntries(_ entries: [WorkspaceFileEntry]) -> [WorkspaceFileEntry] {
        entries.sorted { a, b in
            if a.kind != b.kind {
                return a.kind == .dir
            }
            return a.name.localizedStandardCompare(b.name) == .orderedAscending
        }
    }

    public static func breadcrumbs(for dir: String, rootName: String) -> [WorkspaceBreadcrumb] {
        var crumbs = [WorkspaceBreadcrumb(label: rootName.isEmpty ? "Workspace" : rootName, path: "")]
        let parts = dir.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        var acc = ""
        for part in parts {
            acc = acc.isEmpty ? part : "\(acc)/\(part)"
            crumbs.append(WorkspaceBreadcrumb(label: part, path: acc))
        }
        return crumbs
    }

    public static func formatByteSize(_ bytes: Int) -> String {
        if bytes >= 1024 * 1024 {
            return String(format: "%.1f MB", Double(bytes) / (1024.0 * 1024.0))
        }
        if bytes >= 1024 {
            return String(format: "%.1f KB", Double(bytes) / 1024.0)
        }
        return "\(bytes) B"
    }

    /// Formats a repo-relative file path as an `@<path> ` mention token for the Chat composer.
    public static func formatFileMention(_ relPath: String) -> String {
        let trimmed = relPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        return "@\(trimmed) "
    }

    /// Appends a file mention token cleanly into an existing chat draft without colliding words.
    public static func insertingMention(_ mention: String, into draft: String) -> String {
        guard !mention.isEmpty else { return draft }
        if draft.isEmpty { return mention }
        let needsSpace = !(draft.last?.isWhitespace ?? true)
        return needsSpace ? "\(draft) \(mention)" : "\(draft)\(mention)"
    }

    /// Builds copyable CLI hints with strict allowlist sanitization against remote command injection.
    /// Matches Desktop `buildSafeMachineCommands` (`herdr-machines-section.tsx`).
    public static func buildSafeMachineCommands(
        machineName: String,
        logoutLingerUser: String?
    ) -> SafeMachineCommands {
        let safeName = matches(safeMachineTokenRegex, machineName) ? machineName : "<machine>"
        let rawUser = logoutLingerUser?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let safeUser = matches(safePosixUserRegex, rawUser) ? rawUser : "<user>"
        return SafeMachineCommands(
            loginCmd: "hc machine login \(safeName)",
            lingerCmd: "sudo loginctl enable-linger -- \(safeUser)"
        )
    }

    public static func isValidMachineName(_ name: String) -> Bool {
        matches(safeMachineTokenRegex, name.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    private static func matches(_ regex: NSRegularExpression, _ value: String) -> Bool {
        guard !value.isEmpty else { return false }
        let ns = value as NSString
        return regex.firstMatch(in: value, range: NSRange(location: 0, length: ns.length)) != nil
    }
}
