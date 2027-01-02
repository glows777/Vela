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

/// Generation + per-slug sequence token guarding async `inspectCleanableLandedWorktrees`
/// responses against out-of-order completion, cleanup races, project deletion, or session reset.
public struct MaintenanceInspectToken: Sendable, Equatable {
    public let sessionGeneration: UInt64
    public let inspectSequence: UInt64

    public init(sessionGeneration: UInt64, inspectSequence: UInt64) {
        self.sessionGeneration = sessionGeneration
        self.inspectSequence = inspectSequence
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
    public private(set) var sessionGeneration: UInt64 = 0
    private var inspectSequenceBySlug: [String: UInt64] = [:]

    public init() {}

    public func shouldShowCleanupBanner(for slug: String) -> Bool {
        ProjectsMaintenanceHelpers.shouldShowLandedWorktreeBanner(
            cleanable: cleanableBySlug[slug],
            dismissed: dismissedCleanupBannerSlugs.contains(slug)
        )
    }

    public mutating func beginInspect(for slug: String) -> MaintenanceInspectToken {
        let next = (inspectSequenceBySlug[slug] ?? 0) &+ 1
        inspectSequenceBySlug[slug] = next
        return MaintenanceInspectToken(sessionGeneration: sessionGeneration, inspectSequence: next)
    }

    public mutating func invalidateInspect(for slug: String) {
        inspectSequenceBySlug[slug] = (inspectSequenceBySlug[slug] ?? 0) &+ 1
    }

    public func isCurrentInspect(_ token: MaintenanceInspectToken, for slug: String) -> Bool {
        token.sessionGeneration == sessionGeneration && inspectSequenceBySlug[slug] == token.inspectSequence
    }

    @discardableResult
    public mutating func recordCleanable(
        _ result: ProjectInspectCleanableLandedWorktreesResult,
        token: MaintenanceInspectToken? = nil
    ) -> Bool {
        if let token, !isCurrentInspect(token, for: result.projectSlug) {
            return false
        }
        cleanableBySlug[result.projectSlug] = result
        return true
    }

    @discardableResult
    public mutating func clearCleanable(
        for slug: String,
        token: MaintenanceInspectToken? = nil
    ) -> Bool {
        if let token, !isCurrentInspect(token, for: slug) {
            return false
        }
        cleanableBySlug.removeValue(forKey: slug)
        return true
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

    public mutating func apply(_ event: ProjectBridgeEvent) {
        switch event {
        case .threadWorktreeCleaned(let slug, let thread),
             .threadReopened(let slug, let thread):
            invalidateInspect(for: slug)
            pruneThreadFromCleanable(threadId: thread.id, slug: slug)
        case .projectDeleted(let slug):
            clearProject(slug)
        default:
            break
        }
    }

    private mutating func pruneThreadFromCleanable(threadId: String, slug: String) {
        guard let existing = cleanableBySlug[slug] else { return }
        let remaining = existing.items.filter { $0.threadId != threadId }
        if remaining.count == existing.items.count || remaining.isEmpty {
            cleanableBySlug.removeValue(forKey: slug)
            return
        }
        let estimatedBytes = remaining.reduce(0) { $0 + $1.estimatedBytes }
        cleanableBySlug[slug] = ProjectInspectCleanableLandedWorktreesResult(
            projectSlug: existing.projectSlug,
            count: remaining.count,
            estimatedBytes: estimatedBytes,
            items: remaining
        )
    }

    public mutating func clearProject(_ slug: String) {
        invalidateInspect(for: slug)
        cleanableBySlug.removeValue(forKey: slug)
        dismissedCleanupBannerSlugs.remove(slug)
        lastCleanupResultBySlug.removeValue(forKey: slug)
        lastCleanupErrorBySlug.removeValue(forKey: slug)
        lastFlushResultBySlug.removeValue(forKey: slug)
        lastFlushErrorBySlug.removeValue(forKey: slug)
    }

    public mutating func resetAll() {
        sessionGeneration &+= 1
        inspectSequenceBySlug = [:]
        cleanableBySlug = [:]
        dismissedCleanupBannerSlugs = []
        lastCleanupResultBySlug = [:]
        lastCleanupErrorBySlug = [:]
        lastFlushResultBySlug = [:]
        lastFlushErrorBySlug = [:]
    }
}
