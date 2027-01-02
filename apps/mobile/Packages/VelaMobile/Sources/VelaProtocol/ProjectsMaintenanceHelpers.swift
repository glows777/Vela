import Foundation

// MARK: - Projects v3 Maintenance Helpers (Cross-Platform VelaProtocol)

/// Pure cross-platform state & threshold rules for Projects v3 Overview
/// maintenance: landed worktree batch cleanup (`>= 3`), `Flush Memory & Compact`,
/// and read-only `Active Work` projection.
public enum ProjectsMaintenanceHelpers {
    public static let landedWorktreeBannerThreshold = 3

    /// Counts resolved threads that still have a non-empty worktree path not yet marked cleaned.
    public static func doneUncleanedThreadCount(in threads: [ProjectThreadRef]) -> Int {
        threads.reduce(into: 0) { count, thread in
            guard thread.status == .done,
                thread.worktreeCleanedAt == nil,
                let path = thread.worktreePath?.trimmingCharacters(in: .whitespacesAndNewlines),
                !path.isEmpty
            else { return }
            count += 1
        }
    }

    /// Strict visibility gate for the landed worktrees cleanup banner (`count >= 3` and not dismissed).
    public static func shouldShowLandedWorktreeBanner(
        cleanable: ProjectInspectCleanableLandedWorktreesResult?,
        dismissed: Bool
    ) -> Bool {
        guard !dismissed, let cleanable else { return false }
        return cleanable.count >= landedWorktreeBannerThreshold
    }
}

/// Pure, `Sendable`, `Equatable` maintenance UI state container for `ProjectsSessionModel`
/// and unit tests across macOS SwiftPM and iOS.
public struct ProjectsMaintenanceState: Sendable, Equatable {
    public var cleanableBySlug: [String: ProjectInspectCleanableLandedWorktreesResult] = [:]
    public var dismissedCleanupBannerSlugs: Set<String> = []
    public var lastCleanupResultBySlug: [String: ProjectCleanupLandedWorktreesResult] = [:]
    public var lastCleanupErrorBySlug: [String: String] = [:]
    public var lastFlushResultBySlug: [String: ProjectFlushMemoryCompactResult] = [:]
    public var lastFlushErrorBySlug: [String: String] = [:]

    public init() {}

    public func shouldShowCleanupBanner(for slug: String) -> Bool {
        ProjectsMaintenanceHelpers.shouldShowLandedWorktreeBanner(
            cleanable: cleanableBySlug[slug],
            dismissed: dismissedCleanupBannerSlugs.contains(slug)
        )
    }

    public mutating func recordCleanable(_ result: ProjectInspectCleanableLandedWorktreesResult) {
        cleanableBySlug[result.projectSlug] = result
    }

    public mutating func clearCleanable(for slug: String) {
        cleanableBySlug.removeValue(forKey: slug)
    }

    public mutating func dismissCleanupBanner(for slug: String) {
        dismissedCleanupBannerSlugs.insert(slug)
    }

    public mutating func recordCleanupResult(_ result: ProjectCleanupLandedWorktreesResult) {
        lastCleanupErrorBySlug.removeValue(forKey: result.projectSlug)
        lastCleanupResultBySlug[result.projectSlug] = result
    }

    public mutating func recordCleanupError(_ message: String, for slug: String) {
        lastCleanupResultBySlug.removeValue(forKey: slug)
        lastCleanupErrorBySlug[slug] = message
    }

    public mutating func clearCleanupFeedback(for slug: String) {
        lastCleanupResultBySlug.removeValue(forKey: slug)
        lastCleanupErrorBySlug.removeValue(forKey: slug)
    }

    public mutating func recordFlushResult(_ result: ProjectFlushMemoryCompactResult) {
        lastFlushErrorBySlug.removeValue(forKey: result.projectSlug)
        lastFlushResultBySlug[result.projectSlug] = result
    }

    public mutating func recordFlushError(_ message: String, for slug: String) {
        lastFlushResultBySlug.removeValue(forKey: slug)
        lastFlushErrorBySlug[slug] = message
    }

    public mutating func clearFlushFeedback(for slug: String) {
        lastFlushResultBySlug.removeValue(forKey: slug)
        lastFlushErrorBySlug.removeValue(forKey: slug)
    }

    public mutating func clearProject(_ slug: String) {
        cleanableBySlug.removeValue(forKey: slug)
        dismissedCleanupBannerSlugs.remove(slug)
        lastCleanupResultBySlug.removeValue(forKey: slug)
        lastCleanupErrorBySlug.removeValue(forKey: slug)
        lastFlushResultBySlug.removeValue(forKey: slug)
        lastFlushErrorBySlug.removeValue(forKey: slug)
    }
}
