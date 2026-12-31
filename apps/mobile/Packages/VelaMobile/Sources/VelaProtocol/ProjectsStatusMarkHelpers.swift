import Foundation

// MARK: - Unified Pack A Status Mark Aggregation for Projects (Desktop & iOS Parity)

/// Strictly single right-side Pack A status indicator for each Project row in root navigation.
public enum ProjectRowIndicator: Sendable, Equatable {
    case blocked(waitingCount: Int)
    case working
    case thinking
    case idle

    public var statusMarkState: HerdrStatusMarkState? {
        switch self {
        case .blocked: .blocked
        case .working: .working
        case .thinking: .thinking
        case .idle: nil
        }
    }

    public var waitingCount: Int {
        if case .blocked(let count) = self { return count }
        return 0
    }
}

public extension ProjectsHelpers {
    private static func statusMarkRank(_ mark: HerdrSidebarStatusMarkKind?) -> Int {
        switch mark {
        case .blocked: 3
        case .working: 2
        case .thinking: 1
        case .done, .none: 0
        }
    }

    static func mergeProjectStatusMark(
        _ lhs: HerdrSidebarStatusMarkKind?,
        _ rhs: HerdrSidebarStatusMarkKind?
    ) -> HerdrSidebarStatusMarkKind? {
        let normalizedLhs: HerdrSidebarStatusMarkKind? = (lhs == .done) ? nil : lhs
        let normalizedRhs: HerdrSidebarStatusMarkKind? = (rhs == .done) ? nil : rhs
        if normalizedLhs == nil { return normalizedRhs }
        if normalizedRhs == nil { return normalizedLhs }
        return statusMarkRank(normalizedRhs) > statusMarkRank(normalizedLhs)
            ? normalizedRhs
            : normalizedLhs
    }

    /// Resolves a single Project thread's Pack A status mark using the same host-projected
    /// `HerdrSidebarQueries.statusMark` taxonomy as standalone `AGENTS` rows. Intentionally
    /// suppresses `.done` because Projects `Messages` mode does not bump `herdr.seen` and
    /// silent background wakes increment `terminal.turn`.
    static func threadStatusMark(
        for thread: ProjectThreadRef,
        snapshot: HerdrSnapshot?
    ) -> HerdrSidebarStatusMarkKind? {
        guard thread.status != .done else { return nil }
        if let live = snapshot?.terminals.first(where: { $0.address == thread.terminalAddress }),
            live.isLive
        {
            if let raw = HerdrSidebarQueries.statusMark(for: live, in: snapshot),
                raw == .blocked || raw == .working || raw == .thinking
            {
                return raw
            }
            switch effectiveThreadStatus(for: thread, snapshot: snapshot) {
            case .waitingHuman:
                return .blocked
            case .working:
                return .thinking
            case .readyForReview, .done:
                return nil
            }
        }
        switch thread.status {
        case .waitingHuman:
            return .blocked
        case .working:
            return .thinking
        case .readyForReview, .done:
            return nil
        }
    }

    static func projectRowIndicator(
        threads: [ProjectThreadRef],
        mainTerminal: HerdrTerminal?,
        snapshot: HerdrSnapshot?,
        waitingCount: Int,
        pendingP2PCount: Int = 0
    ) -> ProjectRowIndicator {
        let totalWaiting = max(waitingCount, pendingP2PCount)
        if totalWaiting > 0 {
            return .blocked(waitingCount: totalWaiting)
        }
        var best: HerdrSidebarStatusMarkKind?
        for thread in threads {
            best = mergeProjectStatusMark(best, threadStatusMark(for: thread, snapshot: snapshot))
            if best == .blocked {
                return .blocked(waitingCount: max(totalWaiting, 1))
            }
        }
        if let mainTerminal, mainTerminal.isLive,
            let mainMark = HerdrSidebarQueries.statusMark(for: mainTerminal, in: snapshot),
            mainMark != .done
        {
            best = mergeProjectStatusMark(best, mainMark)
        }
        switch best {
        case .blocked:
            return .blocked(waitingCount: max(totalWaiting, 1))
        case .working:
            return .working
        case .thinking:
            return .thinking
        case .done, .none:
            return .idle
        }
    }
}
