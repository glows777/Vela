#if os(iOS)
import Foundation
import os
import VelaProtocol

extension ProjectsSessionModel {
    private static let prStatusLogger = Logger(
        subsystem: "si.velab.Vela",
        category: "ProjectsSessionModel"
    )

    internal func schedulePrStatusRefresh(for info: ProjectInfoResult) {
        let candidates = worktreePrCandidates(for: info)
        guard !candidates.isEmpty else { return }
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.refreshWorktreePrStatuses(candidates: candidates)
        }
        tasks.withLock { box in
            box.prRefreshTask?.cancel()
            box.prRefreshTask = task
        }
    }

    internal func refreshWorktreePrStatuses(for info: ProjectInfoResult) async {
        await refreshWorktreePrStatuses(candidates: worktreePrCandidates(for: info))
    }

    private func worktreePrCandidates(
        for info: ProjectInfoResult
    ) -> [(threadId: String, machine: String?, repoPath: String, branch: String)] {
        info.threads.compactMap { thread in
            guard let branch = thread.branch?.trimmingCharacters(in: .whitespacesAndNewlines),
                !branch.isEmpty
            else { return nil }
            let repo = info.project.repos.first(where: { $0.id == thread.repoId })
            let repoPath = thread.worktreePath ?? repo?.path ?? thread.cwd
            guard let repoPath, !repoPath.isEmpty else { return nil }
            return (thread.id, thread.machine ?? repo?.machine, repoPath, branch)
        }
    }

    private func refreshWorktreePrStatuses(
        candidates: [(threadId: String, machine: String?, repoPath: String, branch: String)]
    ) async {
        guard let session else { return }
        for item in candidates {
            guard !Task.isCancelled, session.connectionStatus.isConnected else { return }
            do {
                let status = try await session.getWorktreePrStatus(
                    machine: item.machine,
                    repoPath: item.repoPath,
                    branch: item.branch
                )
                guard !Task.isCancelled else { return }
                prStatusByThreadId[item.threadId] = status
                prStatusErrorsByThreadId.removeValue(forKey: item.threadId)
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled else { return }
                let detail = error.localizedDescription
                prStatusErrorsByThreadId[item.threadId] = detail
                Self.prStatusLogger.error(
                    "Failed to fetch worktree PR status for thread \(item.threadId, privacy: .public) (branch \(item.branch, privacy: .public)): \(detail, privacy: .public)"
                )
            }
        }
    }
}
#endif
