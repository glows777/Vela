import Foundation

// MARK: - Workspace Inspector Models (Generated Wire Types + Identifiable Extensions)

public typealias WorkspaceInspectorTarget = GeneratedProtocol.WorkspaceInspectorTarget
public typealias WorkspaceFileStatusCode = GeneratedProtocol.WorkspaceFileStatusCode
public typealias WorkspaceChangedFile = GeneratedProtocol.WorkspaceChangedFile
public typealias WorkspaceGitStatus = GeneratedProtocol.WorkspaceGitStatus
public typealias WorkspaceDiffPatch = GeneratedProtocol.WorkspaceDiffPatch
public typealias WorkspaceCommitSummary = GeneratedProtocol.WorkspaceCommitSummary
public typealias WorkspaceCommitFile = GeneratedProtocol.WorkspaceCommitFile
public typealias WorkspaceCommitDetail = GeneratedProtocol.WorkspaceCommitDetail
public typealias WorkspaceCommitLog = GeneratedProtocol.WorkspaceCommitLog
public typealias WorkspaceFileEntry = GeneratedProtocol.WorkspaceFileEntry
public typealias WorkspaceDirListing = GeneratedProtocol.WorkspaceDirListing
public typealias WorkspaceFileSearchResult = GeneratedProtocol.WorkspaceFileSearchResult
public typealias WorkspaceFilePreview = GeneratedProtocol.WorkspaceFilePreview
public typealias WorkspaceCommitResult = GeneratedProtocol.WorkspaceCommitResult
public typealias WorkspacePushResult = GeneratedProtocol.WorkspacePushResult
public typealias WorkspaceDiffOptions = GeneratedProtocol.WorkspaceDiffOptions
public typealias WorkspaceBranchDiffOptions = GeneratedProtocol.WorkspaceBranchDiffOptions
public typealias WorkspaceBranchDiffFile = GeneratedProtocol.WorkspaceBranchDiffFile
public typealias WorkspaceBranchDiff = GeneratedProtocol.WorkspaceBranchDiff
public typealias WorkspaceStagePaths = GeneratedProtocol.WorkspaceStagePaths
public typealias WorkspaceScopeRequest = GeneratedProtocol.WorkspaceScopeRequest

extension WorkspaceChangedFile: Identifiable {
    public var id: String { "\(staged ? "S" : "U"):\(path)" }
}

extension WorkspaceCommitSummary: Hashable, Identifiable {
    public var id: String { sha }

    public func hash(into hasher: inout Hasher) {
        hasher.combine(sha)
        hasher.combine(shortSha)
        hasher.combine(subject)
        hasher.combine(body)
        hasher.combine(author)
        hasher.combine(relativeTime)
        hasher.combine(unpushed)
    }
}

extension WorkspaceCommitFile: Identifiable {
    public var id: String { path }
}

extension WorkspaceFileEntry: Identifiable {
    public typealias Kind = GeneratedProtocol.WorkspaceFileEntryKind
    public var id: String { path }
}
