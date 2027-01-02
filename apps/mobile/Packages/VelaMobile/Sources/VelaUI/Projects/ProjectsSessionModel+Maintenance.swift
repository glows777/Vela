#if os(iOS)
import Foundation
import VelaProtocol

// MARK: - Overview Landed Worktree Cleanup, Flush Memory & Compact, and Active Work

extension ProjectsSessionModel {
    public func activeWork(for slug: String) -> ProjectActiveWorkProjection? {
        liveState.infoBySlug[slug]?.activeWork
    }

    public func cleanableLandedWorktrees(for slug: String) -> ProjectInspectCleanableLandedWorktreesResult? {
        maintenanceState.cleanableBySlug[slug]
    }

    public func shouldShowLandedWorktreeBanner(for slug: String) -> Bool {
        maintenanceState.shouldShowCleanupBanner(for: slug)
    }

    public func isCleaningLandedWorktrees(for slug: String) -> Bool {
        cleaningLandedWorktreeSlugs.contains(slug)
    }

    public func isFlushingMemory(for slug: String) -> Bool {
        flushingMemorySlugs.contains(slug)
    }

    public func dismissLandedWorktreeBanner(for slug: String) {
        maintenanceState.dismissCleanupBanner(for: slug)
    }

    public func clearCleanupFeedback(for slug: String) {
        maintenanceState.clearCleanupFeedback(for: slug)
    }

    public func clearFlushFeedback(for slug: String) {
        maintenanceState.clearFlushFeedback(for: slug)
    }

    /// Inspects cleanable landed worktrees for `slug` when `>= 3` done threads still carry uncleaned worktrees.
    public func refreshCleanableLandedWorktrees(slug: String) async {
        guard let session, session.connectionStatus.isConnected else { return }
        let candidateCount = ProjectsMaintenanceHelpers.doneUncleanedThreadCount(in: threads(for: slug))
        guard candidateCount >= ProjectsMaintenanceHelpers.landedWorktreeBannerThreshold else {
            maintenanceState.clearCleanable(for: slug)
            return
        }
        do {
            let result = try await session.inspectCleanableLandedWorktrees(slug: slug)
            maintenanceState.recordCleanable(result)
        } catch is CancellationError {
            return
        } catch {
            maintenanceState.clearCleanable(for: slug)
        }
    }

    /// Batch-cleans clean, landed worktrees for `slug`, refreshes project info, and re-inspects remaining count.
    @discardableResult
    public func cleanupLandedWorktrees(slug: String) async -> ProjectCleanupLandedWorktreesResult? {
        guard let session, session.connectionStatus.isConnected else { return nil }
        guard !cleaningLandedWorktreeSlugs.contains(slug) else { return nil }
        cleaningLandedWorktreeSlugs.insert(slug)
        maintenanceState.clearCleanupFeedback(for: slug)
        defer { cleaningLandedWorktreeSlugs.remove(slug) }

        do {
            let result = try await session.cleanupLandedWorktrees(slug: slug)
            maintenanceState.recordCleanupResult(result)
            await refreshProjectInfo(slug: slug)
            if let refreshed = try? await session.inspectCleanableLandedWorktrees(slug: slug) {
                maintenanceState.recordCleanable(refreshed)
            } else {
                maintenanceState.clearCleanable(for: slug)
            }
            return result
        } catch is CancellationError {
            return nil
        } catch {
            maintenanceState.recordCleanupError(error.localizedDescription, for: slug)
            return nil
        }
    }

    /// Runs deterministic `/channel_private/` memory compaction (`runMemoryDream`) and safely notifies
    /// the live Coordinator when requested.
    @discardableResult
    public func flushMemoryAndCompact(
        slug: String,
        requestCoordinatorFlush: Bool = true
    ) async -> ProjectFlushMemoryCompactResult? {
        guard let session, session.connectionStatus.isConnected else { return nil }
        guard !flushingMemorySlugs.contains(slug) else { return nil }
        flushingMemorySlugs.insert(slug)
        maintenanceState.clearFlushFeedback(for: slug)
        defer { flushingMemorySlugs.remove(slug) }

        do {
            let result = try await session.flushMemoryAndCompact(
                slug: slug,
                requestCoordinatorFlush: requestCoordinatorFlush
            )
            maintenanceState.recordFlushResult(result)
            await refreshProjectInfo(slug: slug)
            return result
        } catch is CancellationError {
            return nil
        } catch {
            maintenanceState.recordFlushError(error.localizedDescription, for: slug)
            return nil
        }
    }
}
#endif
