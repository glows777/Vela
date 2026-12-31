#if os(iOS)
import Foundation
import SwiftUI
import UIKit
import VelaProtocol

public enum WorkspaceInspectorTab: String, CaseIterable, Sendable, Identifiable {
    case changes
    case commits
    case files

    public var id: String { rawValue }
}

/// `@MainActor @Observable` controller driving the concentric Workspace Inspector sheet
/// (`Changes`, `Commits`, `Files`) with monotonic generation guards across terminal switches.
@MainActor
@Observable
public final class WorkspaceInspectorController {
    public private(set) var targetAddress: String
    private var targetGuard = GenerationGuard()

    // Changes
    public private(set) var gitStatus: WorkspaceGitStatus?
    public private(set) var isLoadingStatus = false
    public private(set) var statusError: String?
    public private(set) var mutatingAction: String?
    public var commitMessage = ""
    public private(set) var isCommitting = false
    public private(set) var commitFeedback: String?
    public private(set) var commitError: String?

    // Commits
    public private(set) var commitLog: WorkspaceCommitLog?
    public private(set) var isLoadingLog = false
    public private(set) var logError: String?
    public private(set) var isPushing = false
    public private(set) var pushFeedback: String?
    public private(set) var pushError: String?

    // Files
    public private(set) var currentDir = ""
    public private(set) var dirListing: WorkspaceDirListing?
    public var fileSearchQuery = ""
    public private(set) var searchResult: WorkspaceFileSearchResult?
    public private(set) var isLoadingFiles = false
    public private(set) var filesError: String?

    private let onDirtyCountChanged: (Int) -> Void

    public init(
        address: String,
        onDirtyCountChanged: @escaping (Int) -> Void
    ) {
        self.targetAddress = address
        self.onDirtyCountChanged = onDirtyCountChanged
    }

    public var target: WorkspaceInspectorTarget {
        .herdr(address: targetAddress)
    }

    public var stagedFiles: [WorkspaceChangedFile] {
        (gitStatus?.files ?? []).filter(\.staged)
    }

    public var unstagedFiles: [WorkspaceChangedFile] {
        (gitStatus?.files ?? []).filter { !$0.staged }
    }

    public var dirtyCount: Int {
        WorkspaceInspectorHelpers.dirtyFileCount(in: gitStatus)
    }

    public var dirtyStatusMap: [String: WorkspaceFileStatusCode] {
        WorkspaceInspectorHelpers.dirtyStatusByPath(in: gitStatus)
    }

    public func switchTarget(to newAddress: String) {
        guard newAddress != targetAddress else { return }
        targetGuard.invalidate()
        targetAddress = newAddress
        gitStatus = nil
        isLoadingStatus = false
        statusError = nil
        mutatingAction = nil
        commitMessage = ""
        isCommitting = false
        commitFeedback = nil
        commitError = nil
        commitLog = nil
        isLoadingLog = false
        logError = nil
        isPushing = false
        pushFeedback = nil
        pushError = nil
        currentDir = ""
        dirListing = nil
        fileSearchQuery = ""
        searchResult = nil
        isLoadingFiles = false
        filesError = nil
    }

    private func isCurrent(_ token: GenerationGuard.Token, _ address: String) -> Bool {
        targetGuard.isCurrent(token) && address == targetAddress
    }

    private func runGuarded(
        busy: ReferenceWritableKeyPath<WorkspaceInspectorController, Bool>? = nil,
        error errorKeyPath: ReferenceWritableKeyPath<WorkspaceInspectorController, String?>,
        clearErrorFirst: Bool = false,
        operation: (WorkspaceInspectorTarget, GenerationGuard.Token, String) async throws -> Void
    ) async {
        let gen = targetGuard.current
        let addr = targetAddress
        if let busy { self[keyPath: busy] = true }
        if clearErrorFirst { self[keyPath: errorKeyPath] = nil }
        defer { if let busy, isCurrent(gen, addr) { self[keyPath: busy] = false } }
        do {
            try await operation(.herdr(address: addr), gen, addr)
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(gen, addr) else { return }
            self[keyPath: errorKeyPath] = error.localizedDescription
        }
    }

    private func applyStatus(_ status: WorkspaceGitStatus) {
        gitStatus = status
        statusError = status.error
        onDirtyCountChanged(WorkspaceInspectorHelpers.dirtyFileCount(in: status))
    }

    // MARK: - Changes Actions

    public func loadGitStatus(session: BridgeSessionModel) async {
        await runGuarded(busy: \.isLoadingStatus, error: \.statusError) { target, gen, addr in
            let status = try await session.workspaceGitStatus(target: target)
            guard isCurrent(gen, addr) else { return }
            applyStatus(status)
        }
    }

    public func stage(paths: WorkspaceStagePaths, label: String, session: BridgeSessionModel) async {
        await mutateStatus(label: label, haptic: { UIImpactFeedbackGenerator(style: .light).impactOccurred() }) { target in
            try await session.workspaceStage(target: target, paths: paths)
        }
    }

    public func unstage(paths: WorkspaceStagePaths, label: String, session: BridgeSessionModel) async {
        await mutateStatus(label: label, haptic: { UIImpactFeedbackGenerator(style: .light).impactOccurred() }) { target in
            try await session.workspaceUnstage(target: target, paths: paths)
        }
    }

    public func discard(file: WorkspaceChangedFile, session: BridgeSessionModel) async {
        await mutateStatus(label: file.path, clearCommitFeedback: false, haptic: {
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
        }) { target in
            try await session.workspaceDiscard(target: target, path: file.path, untracked: file.status == .untracked)
        }
    }

    private func mutateStatus(
        label: String,
        clearCommitFeedback: Bool = true,
        haptic: @escaping () -> Void,
        operation: (WorkspaceInspectorTarget) async throws -> WorkspaceGitStatus
    ) async {
        let gen = targetGuard.current
        let addr = targetAddress
        mutatingAction = label
        if clearCommitFeedback { commitFeedback = nil }
        defer { if isCurrent(gen, addr) { mutatingAction = nil } }
        await runGuarded(error: \.statusError, clearErrorFirst: true) { target, gen, addr in
            let updated = try await operation(target)
            guard isCurrent(gen, addr) else { return }
            applyStatus(updated)
            haptic()
        }
    }

    public func commit(stageAll: Bool, session: BridgeSessionModel) async {
        let submittedRaw = commitMessage
        let trimmed = submittedRaw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !isCommitting else { return }
        commitFeedback = nil
        await runGuarded(busy: \.isCommitting, error: \.commitError, clearErrorFirst: true) { target, gen, addr in
            let result = try await session.workspaceCommit(target: target, message: trimmed, stageAll: stageAll ? true : nil)
            guard isCurrent(gen, addr) else { return }
            if commitMessage == submittedRaw || commitMessage.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed {
                commitMessage = ""
            }
            let shortSha = String(result.sha.prefix(7))
            commitFeedback = VelaL10n.tr("Committed \(shortSha)")
            applyStatus(result.status)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            await loadGitLog(session: session)
        }
    }

    // MARK: - Commits Actions

    public func loadGitLog(session: BridgeSessionModel) async {
        await runGuarded(busy: \.isLoadingLog, error: \.logError, clearErrorFirst: true) { target, gen, addr in
            let log = try await session.workspaceGitLog(target: target, limit: 50)
            guard isCurrent(gen, addr) else { return }
            commitLog = log
        }
    }

    public func push(session: BridgeSessionModel) async {
        guard !isPushing else { return }
        pushFeedback = nil
        await runGuarded(busy: \.isPushing, error: \.pushError, clearErrorFirst: true) { target, gen, addr in
            let result = try await session.workspacePush(target: target)
            guard isCurrent(gen, addr) else { return }
            pushFeedback = result.summary.isEmpty ? VelaL10n.tr("Pushed to remote.") : result.summary
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            await loadGitStatus(session: session)
            await loadGitLog(session: session)
        }
    }

    // MARK: - Files Actions

    public func loadDirectory(_ dir: String, session: BridgeSessionModel) async {
        currentDir = dir
        await runGuarded(busy: \.isLoadingFiles, error: \.filesError, clearErrorFirst: true) { target, gen, addr in
            let listing = try await session.workspaceListDir(target: target, dir: dir.isEmpty ? nil : dir)
            guard isCurrent(gen, addr), currentDir == dir else { return }
            dirListing = listing
        }
    }

    public func runFileSearch(session: BridgeSessionModel) async {
        let query = fileSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else {
            searchResult = nil
            return
        }
        await runGuarded(busy: \.isLoadingFiles, error: \.filesError, clearErrorFirst: true) { target, gen, addr in
            let res = try await session.workspaceSearchFiles(target: target, query: query)
            guard isCurrent(gen, addr), fileSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines) == query else { return }
            searchResult = res
        }
    }
}
#endif
