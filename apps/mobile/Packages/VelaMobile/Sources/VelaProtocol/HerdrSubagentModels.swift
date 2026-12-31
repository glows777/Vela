import Foundation

// MARK: - Thin Live Subagent Overlay (Host-Projected `HerdrTranscriptState.subagents`)
// Transcript tool-call subagent extraction, title derivation, sidechain tool counting,
// copy-log formatting, and ANSI stripping all run once on Desktop Host
// (`apps/desktop/src/shared/herdr-subagent-projection.ts`).

public typealias HerdrSubagentStatus = GeneratedProtocol.HerdrSubagentStatus
public typealias HerdrSubagentItem = GeneratedProtocol.HerdrSubagentItem

extension HerdrSubagentItem: Identifiable {
    public typealias Status = HerdrSubagentStatus
}

public enum HerdrSubagentProjection {
    public static let maxDisplayedSubagents = 12

    /// Overlays live `activeSubagents` keep-alive entries and child `HerdrTerminal`s onto
    /// Host-projected `transcript.subagents` in O(K) time (no full-transcript rescanning).
    public static func resolveLiveSubagents(
        transcriptSubagents: [HerdrSubagentItem],
        isWorking: Bool,
        snapshot: HerdrSnapshot?,
        parentAddress: String,
        activeSubagents: HerdrActiveSubagentsState? = nil
    ) -> [HerdrSubagentItem] {
        let activeEntries = activeSubagents?.entries
            ?? snapshot?.activeSubagents?[parentAddress]?.entries
            ?? []
        var activeByCallId: [String: HerdrActiveSubagentEntry] = [:]
        for entry in activeEntries {
            if let callId = entry.callId, !callId.isEmpty {
                activeByCallId[callId] = entry
            }
        }

        var items: [HerdrSubagentItem] = []
        items.reserveCapacity(transcriptSubagents.count + activeEntries.count)
        var seenIds = Set<String>()
        var matchedActiveIds = Set<String>()

        for base in transcriptSubagents {
            guard seenIds.insert(base.id).inserted else { continue }
            var item = base
            let activeMatch = base.toolUseId.flatMap { activeByCallId[$0] }
            if let activeMatch {
                matchedActiveIds.insert(activeMatch.id)
                item.background = true
                item.status = .running
                if activeMatch.launchedAtMs > 0 { item.startedAtMs = activeMatch.launchedAtMs }
            } else if item.status == .running && item.background != true && !isWorking {
                item.status = .done
            }
            items.append(item)
        }

        for entry in activeEntries where !matchedActiveIds.contains(entry.id) {
            let id = entry.callId.map { "tool:\($0)" } ?? "active:\(entry.id)"
            guard seenIds.insert(id).inserted else { continue }
            let rawTitle = (entry.kind == .claudeTeammate ? entry.name : nil)
                ?? entry.description
                ?? entry.name
                ?? entry.agentId
            let title = rawTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "Subagent"
            let kindLabel: String = switch entry.kind {
            case .claudeTeammate: "teammate"
            case .claudeBg: "background"
            case .pi: "pi"
            case .agy: "agy"
            case .codex: "codex"
            }
            items.append(
                HerdrSubagentItem(
                    id: id,
                    toolUseId: entry.callId,
                    title: title.isEmpty ? "Subagent" : title,
                    agentKind: kindLabel,
                    status: .running,
                    background: true,
                    prompt: "",
                    output: "",
                    startedAtMs: entry.launchedAtMs > 0 ? entry.launchedAtMs : nil
                )
            )
        }

        for child in snapshot?.terminals ?? [] where child.parent == parentAddress {
            let id = "term:\(child.address)"
            guard seenIds.insert(id).inserted else { continue }
            let status: HerdrSubagentStatus = if child.isLive && child.status?.state == "working" {
                .running
            } else if !child.isLive && (child.exitCode ?? 0) != 0 {
                .error
            } else {
                .done
            }
            items.append(
                HerdrSubagentItem(
                    id: id,
                    title: HerdrSidebarQueries.displayTitle(for: child, in: snapshot),
                    agentKind: child.normalizedEngine ?? child.engine ?? "",
                    status: status,
                    prompt: "",
                    output: "",
                    startedAtMs: child.statusMs ?? child.createdMs,
                    childTerminalAddress: child.address
                )
            )
        }

        guard items.count > maxDisplayedSubagents else { return items }
        let running = items.filter { $0.status == .running }
        let nonRunning = items.filter { $0.status != .running }
        let keepRecent = max(0, maxDisplayedSubagents - running.count)
        return Array(nonRunning.suffix(keepRecent)) + running
    }
}
