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
    private var generation: UInt64 = 0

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
        generation &+= 1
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

    private func isCurrent(_ gen: UInt64, _ address: String) -> Bool {
        gen == generation && address == targetAddress
    }

    private func applyStatus(_ status: WorkspaceGitStatus) {
        gitStatus = status
        statusError = status.error
        onDirtyCountChanged(WorkspaceInspectorHelpers.dirtyFileCount(in: status))
    }

    // MARK: - Changes Actions

    public func loadGitStatus(session: BridgeSessionModel) async {
        let gen = generation
        let addr = targetAddress
        isLoadingStatus = true
        defer { if isCurrent(gen, addr) { isLoadingStatus = false } }
        do {
            let status = try await session.workspaceGitStatus(target: .herdr(address: addr))
            guard isCurrent(gen, addr) else { return }
            applyStatus(status)
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(gen, addr) else { return }
            statusError = error.localizedDescription
        }
    }

    public func stage(paths: WorkspaceStagePaths, label: String, session: BridgeSessionModel) async {
        let gen = generation
        let addr = targetAddress
        mutatingAction = label
        statusError = nil
        commitFeedback = nil
        defer { if isCurrent(gen, addr) { mutatingAction = nil } }
        do {
            let updated = try await session.workspaceStage(target: .herdr(address: addr), paths: paths)
            guard isCurrent(gen, addr) else { return }
            applyStatus(updated)
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(gen, addr) else { return }
            statusError = error.localizedDescription
        }
    }

    public func unstage(paths: WorkspaceStagePaths, label: String, session: BridgeSessionModel) async {
        let gen = generation
        let addr = targetAddress
        mutatingAction = label
        statusError = nil
        commitFeedback = nil
        defer { if isCurrent(gen, addr) { mutatingAction = nil } }
        do {
            let updated = try await session.workspaceUnstage(target: .herdr(address: addr), paths: paths)
            guard isCurrent(gen, addr) else { return }
            applyStatus(updated)
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(gen, addr) else { return }
            statusError = error.localizedDescription
        }
    }

    public func discard(file: WorkspaceChangedFile, session: BridgeSessionModel) async {
        let gen = generation
        let addr = targetAddress
        mutatingAction = file.path
        statusError = nil
        defer { if isCurrent(gen, addr) { mutatingAction = nil } }
        do {
            let updated = try await session.workspaceDiscard(
                target: .herdr(address: addr),
                path: file.path,
                untracked: file.status == .untracked
            )
            guard isCurrent(gen, addr) else { return }
            applyStatus(updated)
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(gen, addr) else { return }
            statusError = error.localizedDescription
        }
    }

    public func commit(stageAll: Bool, session: BridgeSessionModel) async {
        let gen = generation
        let addr = targetAddress
        let submittedRaw = commitMessage
        let trimmed = submittedRaw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !isCommitting else { return }
        isCommitting = true
        commitError = nil
        commitFeedback = nil
        defer { if isCurrent(gen, addr) { isCommitting = false } }
        do {
            let result = try await session.workspaceCommit(
                target: .herdr(address: addr),
                message: trimmed,
                stageAll: stageAll ? true : nil
            )
            guard isCurrent(gen, addr) else { return }
            if commitMessage == submittedRaw
                || commitMessage.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed
            {
                commitMessage = ""
            }
            let shortSha = String(result.sha.prefix(7))
            commitFeedback = VelaL10n.tr("Committed \(shortSha)")
            applyStatus(result.status)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            await loadGitLog(session: session)
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(gen, addr) else { return }
            commitError = error.localizedDescription
        }
    }

    // MARK: - Commits Actions

    public func loadGitLog(session: BridgeSessionModel) async {
        let gen = generation
        let addr = targetAddress
        isLoadingLog = true
        logError = nil
        defer { if isCurrent(gen, addr) { isLoadingLog = false } }
        do {
            let log = try await session.workspaceGitLog(target: .herdr(address: addr), limit: 50)
            guard isCurrent(gen, addr) else { return }
            commitLog = log
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(gen, addr) else { return }
            logError = error.localizedDescription
        }
    }

    public func push(session: BridgeSessionModel) async {
        let gen = generation
        let addr = targetAddress
        guard !isPushing else { return }
        isPushing = true
        pushError = nil
        pushFeedback = nil
        defer { if isCurrent(gen, addr) { isPushing = false } }
        do {
            let result = try await session.workspacePush(target: .herdr(address: addr))
            guard isCurrent(gen, addr) else { return }
            pushFeedback = result.summary.isEmpty ? VelaL10n.tr("Pushed to remote.") : result.summary
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            await loadGitStatus(session: session)
            await loadGitLog(session: session)
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(gen, addr) else { return }
            pushError = error.localizedDescription
        }
    }

    // MARK: - Files Actions

    public func loadDirectory(_ dir: String, session: BridgeSessionModel) async {
        let gen = generation
        let addr = targetAddress
        currentDir = dir
        isLoadingFiles = true
        filesError = nil
        defer { if isCurrent(gen, addr) { isLoadingFiles = false } }
        do {
            let listing = try await session.workspaceListDir(
                target: .herdr(address: addr),
                dir: dir.isEmpty ? nil : dir
            )
            guard isCurrent(gen, addr), currentDir == dir else { return }
            dirListing = listing
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(gen, addr) else { return }
            filesError = error.localizedDescription
        }
    }

    public func runFileSearch(session: BridgeSessionModel) async {
        let gen = generation
        let addr = targetAddress
        let query = fileSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else {
            searchResult = nil
            return
        }
        isLoadingFiles = true
        filesError = nil
        defer { if isCurrent(gen, addr) { isLoadingFiles = false } }
        do {
            let res = try await session.workspaceSearchFiles(target: .herdr(address: addr), query: query)
            guard isCurrent(gen, addr), fileSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines) == query else {
                return
            }
            searchResult = res
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(gen, addr) else { return }
            filesError = error.localizedDescription
        }
    }
}
#endif
