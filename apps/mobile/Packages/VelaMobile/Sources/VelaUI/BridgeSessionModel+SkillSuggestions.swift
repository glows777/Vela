import Foundation
import VelaProtocol

/// Cross-platform pure state container for per-terminal `afterturn` skill
/// suggestions, generation-guarded snapshot loading, fail-loud load errors,
/// and accepted-card hiding.
public struct SkillSuggestionStore: Sendable, Equatable {
    public private(set) var byTerminal: [String: [SkillSuggestionRecord]] = [:]
    public private(set) var loadErrorByTerminal: [String: String] = [:]
    public private(set) var hiddenAcceptedIds: Set<String> = []
    private var loadGuard = KeyedGenerationGuard<String>()

    public init() {}

    /// Visible inline suggestions for `terminal`: pending cards plus accepted
    /// confirmations not yet hidden locally via the quiet close (`×`) button.
    public func visibleSuggestions(for terminal: String) -> [SkillSuggestionRecord] {
        (byTerminal[terminal] ?? []).filter { record in
            switch record.status {
            case .pending:
                return true
            case .accepted:
                return !hiddenAcceptedIds.contains(record.id)
            case .dismissed, .analyzing:
                return false
            }
        }
    }

    public func loadError(for terminal: String) -> String? {
        loadErrorByTerminal[terminal]
    }

    public mutating func hideAccepted(id: String) {
        hiddenAcceptedIds.insert(id)
    }

    @discardableResult
    public mutating func beginLoad(for terminal: String) -> GenerationGuard.Token {
        loadErrorByTerminal.removeValue(forKey: terminal)
        return loadGuard.next(for: terminal)
    }

    public func isLoadCurrent(_ token: GenerationGuard.Token, for terminal: String) -> Bool {
        loadGuard.isCurrent(token, for: terminal)
    }

    public mutating func invalidateLoad(for terminal: String) {
        loadGuard.invalidate(for: terminal)
    }

    @discardableResult
    public mutating func setLoadError(
        _ message: String?,
        for terminal: String,
        loadToken: GenerationGuard.Token? = nil
    ) -> Bool {
        if let loadToken, !loadGuard.isCurrent(loadToken, for: terminal) {
            return false
        }
        if let message, !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            loadErrorByTerminal[terminal] = message
        } else {
            loadErrorByTerminal.removeValue(forKey: terminal)
        }
        return true
    }

    public mutating func reset(for terminal: String? = nil) {
        if let terminal {
            loadGuard.invalidate(for: terminal)
            byTerminal.removeValue(forKey: terminal)
            loadErrorByTerminal.removeValue(forKey: terminal)
            return
        }
        loadGuard.removeAll()
        byTerminal.removeAll()
        loadErrorByTerminal.removeAll()
        hiddenAcceptedIds.removeAll()
    }

    /// Upserts a live `.skillSuggestion` push update for its exact terminal address.
    public mutating func applyUpdate(_ update: SkillSuggestionUpdate) {
        let terminal = update.terminal
        let incoming = update.suggestion
        loadErrorByTerminal.removeValue(forKey: terminal)
        if incoming.status != .accepted {
            hiddenAcceptedIds.remove(incoming.id)
        }
        var list = (byTerminal[terminal] ?? []).filter { $0.id != incoming.id }
        list.append(incoming)
        list.sort(by: Self.sortOrder)
        byTerminal[terminal] = list
    }

    /// Merges a fetched `SkillExtractionSnapshot` with any fresher live push events,
    /// discarding stale responses when `loadToken` is no longer current.
    @discardableResult
    public mutating func applySnapshot(
        _ snapshot: SkillExtractionSnapshot,
        expectedTerminal: String? = nil,
        loadToken: GenerationGuard.Token? = nil
    ) -> Bool {
        let terminal = snapshot.terminal
        if let expectedTerminal, terminal != expectedTerminal {
            return false
        }
        if let loadToken, !loadGuard.isCurrent(loadToken, for: terminal) {
            return false
        }
        loadErrorByTerminal.removeValue(forKey: terminal)
        var byId: [String: SkillSuggestionRecord] = [:]
        for record in snapshot.suggestions {
            byId[record.id] = record
        }
        for existing in byTerminal[terminal] ?? [] {
            if let fetched = byId[existing.id] {
                if existing.updatedAt > fetched.updatedAt {
                    byId[existing.id] = existing
                }
            } else {
                byId[existing.id] = existing
            }
        }
        let merged = byId.values.sorted(by: Self.sortOrder)
        if merged.isEmpty {
            byTerminal.removeValue(forKey: terminal)
        } else {
            byTerminal[terminal] = merged
        }
        return true
    }

    private static func sortOrder(
        _ lhs: SkillSuggestionRecord,
        _ rhs: SkillSuggestionRecord
    ) -> Bool {
        if lhs.updatedAt != rhs.updatedAt {
            return lhs.updatedAt > rhs.updatedAt
        }
        if lhs.createdAt != rhs.createdAt {
            return lhs.createdAt > rhs.createdAt
        }
        return lhs.id < rhs.id
    }
}

#if os(iOS)
extension BridgeSessionModel {
    public func visibleSkillSuggestions(for terminal: String) -> [SkillSuggestionRecord] {
        skillSuggestions.visibleSuggestions(for: terminal)
    }

    public func skillSuggestionLoadError(for terminal: String) -> String? {
        skillSuggestions.loadError(for: terminal)
    }

    public func hideAcceptedSkillSuggestion(id: String) {
        skillSuggestions.hideAccepted(id: id)
    }

    public func resetSkillSuggestions(for terminal: String? = nil) {
        skillSuggestions.reset(for: terminal)
    }

    public func invalidateSkillSuggestionLoad(for terminal: String) {
        skillSuggestions.invalidateLoad(for: terminal)
    }

    public func applySkillSuggestionUpdate(_ update: SkillSuggestionUpdate) {
        skillSuggestions.applyUpdate(update)
    }

    /// Loads persisted skill suggestions for `terminal`, discarding stale responses after
    /// terminal switches, cancellation, or unpair/disconnect resets, and surfacing real
    /// transport/host errors with a retry path.
    public func loadSkillSuggestions(for terminal: String) async {
        guard !terminal.isEmpty, credentials != nil else { return }
        let token = skillSuggestions.beginLoad(for: terminal)
        do {
            let snapshot = try await getSkillSuggestions(terminal: terminal)
            guard !Task.isCancelled, credentials != nil else { return }
            _ = skillSuggestions.applySnapshot(
                snapshot,
                expectedTerminal: terminal,
                loadToken: token
            )
        } catch is CancellationError {
            return
        } catch let error as BridgeClientError where error.isUnsupportedMethodError {
            return
        } catch {
            guard !Task.isCancelled, credentials != nil else { return }
            _ = skillSuggestions.setLoadError(
                error.localizedDescription,
                for: terminal,
                loadToken: token
            )
        }
    }

    public func performAcceptSkillSuggestion(
        terminal: String,
        id: String
    ) async throws -> SkillSuggestionActionResult {
        let result = try await acceptSkillSuggestion(terminal: terminal, id: id)
        if let updated = result.suggestion {
            skillSuggestions.applyUpdate(
                SkillSuggestionUpdate(terminal: terminal, suggestion: updated)
            )
        }
        return result
    }

    public func performDismissSkillSuggestion(
        terminal: String,
        id: String
    ) async throws -> SkillSuggestionActionResult {
        let result = try await dismissSkillSuggestion(terminal: terminal, id: id)
        if let updated = result.suggestion {
            skillSuggestions.applyUpdate(
                SkillSuggestionUpdate(terminal: terminal, suggestion: updated)
            )
        }
        return result
    }
}
#endif
