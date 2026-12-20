import Foundation

// MARK: - Workspace Inspector Models
// Matches `apps/desktop/src/shared/workspace-inspector.ts`.

public enum WorkspaceInspectorTarget: Codable, Sendable, Equatable {
    case herdr(address: String)
    case session(sessionId: String)

    enum CodingKeys: String, CodingKey {
        case kind, address, sessionId
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "herdr":
            self = .herdr(address: try container.decode(String.self, forKey: .address))
        case "session":
            self = .session(sessionId: try container.decode(String.self, forKey: .sessionId))
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .kind,
                in: container,
                debugDescription: "Unknown WorkspaceInspectorTarget kind '\(kind)'"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .herdr(let address):
            try container.encode("herdr", forKey: .kind)
            try container.encode(address, forKey: .address)
        case .session(let sessionId):
            try container.encode("session", forKey: .kind)
            try container.encode(sessionId, forKey: .sessionId)
        }
    }
}

public enum WorkspaceFileStatusCode: String, Codable, Sendable, Equatable {
    case modified = "M"
    case added = "A"
    case deleted = "D"
    case renamed = "R"
    case copied = "C"
    case unmerged = "U"
    case untracked = "?"
}

public struct WorkspaceChangedFile: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(staged ? "S" : "U"):\(path)" }
    public var path: String
    public var origPath: String?
    public var status: WorkspaceFileStatusCode
    public var staged: Bool
    public var additions: Int?
    public var deletions: Int?
    public var binary: Bool

    public init(
        path: String,
        origPath: String? = nil,
        status: WorkspaceFileStatusCode,
        staged: Bool,
        additions: Int?,
        deletions: Int?,
        binary: Bool
    ) {
        self.path = path
        self.origPath = origPath
        self.status = status
        self.staged = staged
        self.additions = additions
        self.deletions = deletions
        self.binary = binary
    }
}

public struct WorkspaceGitStatus: Codable, Sendable, Equatable {
    public var isRepo: Bool
    public var branch: String
    public var upstream: String?
    public var ahead: Int
    public var behind: Int
    public var files: [WorkspaceChangedFile]
    public var totalAdditions: Int
    public var totalDeletions: Int
    public var error: String?

    public init(
        isRepo: Bool,
        branch: String,
        upstream: String? = nil,
        ahead: Int,
        behind: Int,
        files: [WorkspaceChangedFile],
        totalAdditions: Int,
        totalDeletions: Int,
        error: String? = nil
    ) {
        self.isRepo = isRepo
        self.branch = branch
        self.upstream = upstream
        self.ahead = ahead
        self.behind = behind
        self.files = files
        self.totalAdditions = totalAdditions
        self.totalDeletions = totalDeletions
        self.error = error
    }
}

public struct WorkspaceDiffPatch: Codable, Sendable, Equatable {
    public var path: String
    public var text: String
    public var binary: Bool
    public var truncated: Bool

    public init(path: String, text: String, binary: Bool, truncated: Bool) {
        self.path = path
        self.text = text
        self.binary = binary
        self.truncated = truncated
    }
}

public struct WorkspaceCommitSummary: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { sha }
    public var sha: String
    public var shortSha: String
    public var subject: String
    public var body: String?
    public var author: String
    public var relativeTime: String
    public var unpushed: Bool

    public init(
        sha: String,
        shortSha: String,
        subject: String,
        body: String? = nil,
        author: String,
        relativeTime: String,
        unpushed: Bool
    ) {
        self.sha = sha
        self.shortSha = shortSha
        self.subject = subject
        self.body = body
        self.author = author
        self.relativeTime = relativeTime
        self.unpushed = unpushed
    }
}

public struct WorkspaceCommitFile: Codable, Sendable, Equatable, Identifiable {
    public var id: String { path }
    public var path: String
    public var status: WorkspaceFileStatusCode
    public var additions: Int?
    public var deletions: Int?
    public var binary: Bool

    public init(
        path: String,
        status: WorkspaceFileStatusCode,
        additions: Int?,
        deletions: Int?,
        binary: Bool
    ) {
        self.path = path
        self.status = status
        self.additions = additions
        self.deletions = deletions
        self.binary = binary
    }
}

public struct WorkspaceCommitDetail: Codable, Sendable, Equatable {
    public var commit: WorkspaceCommitSummary
    public var files: [WorkspaceCommitFile]

    public init(commit: WorkspaceCommitSummary, files: [WorkspaceCommitFile]) {
        self.commit = commit
        self.files = files
    }
}

public struct WorkspaceCommitLog: Codable, Sendable, Equatable {
    public var isRepo: Bool
    public var branch: String
    public var ahead: Int
    public var behind: Int
    public var commits: [WorkspaceCommitSummary]

    public init(
        isRepo: Bool,
        branch: String,
        ahead: Int,
        behind: Int,
        commits: [WorkspaceCommitSummary]
    ) {
        self.isRepo = isRepo
        self.branch = branch
        self.ahead = ahead
        self.behind = behind
        self.commits = commits
    }
}

public struct WorkspaceFileEntry: Codable, Sendable, Equatable, Identifiable {
    public enum Kind: String, Codable, Sendable, Equatable {
        case dir
        case file
    }

    public var id: String { path }
    public var name: String
    public var path: String
    public var kind: Kind
    public var size: Int?

    public init(name: String, path: String, kind: Kind, size: Int? = nil) {
        self.name = name
        self.path = path
        self.kind = kind
        self.size = size
    }
}

public struct WorkspaceDirListing: Codable, Sendable, Equatable {
    public var rootName: String
    public var dir: String
    public var entries: [WorkspaceFileEntry]
    public var truncated: Bool

    public init(rootName: String, dir: String, entries: [WorkspaceFileEntry], truncated: Bool) {
        self.rootName = rootName
        self.dir = dir
        self.entries = entries
        self.truncated = truncated
    }
}

public struct WorkspaceFileSearchResult: Codable, Sendable, Equatable {
    public var rootName: String
    public var entries: [WorkspaceFileEntry]
    public var truncated: Bool

    public init(rootName: String, entries: [WorkspaceFileEntry], truncated: Bool) {
        self.rootName = rootName
        self.entries = entries
        self.truncated = truncated
    }
}

public struct WorkspaceFilePreview: Codable, Sendable, Equatable {
    public var path: String
    public var content: String
    public var size: Int
    public var binary: Bool
    public var truncated: Bool
    public var lineCount: Int

    public init(
        path: String,
        content: String,
        size: Int,
        binary: Bool,
        truncated: Bool,
        lineCount: Int
    ) {
        self.path = path
        self.content = content
        self.size = size
        self.binary = binary
        self.truncated = truncated
        self.lineCount = lineCount
    }
}

public struct WorkspaceCommitResult: Codable, Sendable, Equatable {
    public var sha: String
    public var status: WorkspaceGitStatus

    public init(sha: String, status: WorkspaceGitStatus) {
        self.sha = sha
        self.status = status
    }
}

public struct WorkspacePushResult: Codable, Sendable, Equatable {
    public var summary: String

    public init(summary: String) {
        self.summary = summary
    }
}
