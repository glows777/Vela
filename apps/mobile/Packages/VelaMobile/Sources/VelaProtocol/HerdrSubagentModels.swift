import Foundation

// MARK: - Subagent Live Pill Extraction & ANSI Stripping
// Pure Swift counterpart to `apps/desktop/src/renderer/herdr/herdr-subagent-pill.tsx`.

public struct HerdrSubagentItem: Sendable, Equatable, Identifiable {
    public enum Status: String, Sendable, Equatable {
        case running
        case done
        case error
    }

    public var id: String
    public var title: String
    public var agentKind: String
    public var status: Status
    public var prompt: String
    public var output: String
    public var startedAtMs: Int64?
    public var durationMs: Double?
    public var childTerminalAddress: String?

    public init(
        id: String,
        title: String,
        agentKind: String = "",
        status: Status,
        prompt: String = "",
        output: String = "",
        startedAtMs: Int64? = nil,
        durationMs: Double? = nil,
        childTerminalAddress: String? = nil
    ) {
        self.id = id
        self.title = title
        self.agentKind = agentKind
        self.status = status
        self.prompt = prompt
        self.output = output
        self.startedAtMs = startedAtMs
        self.durationMs = durationMs
        self.childTerminalAddress = childTerminalAddress
    }
}

public enum HerdrSubagentExtractor {
    public static let maxDisplayedSubagents = 12

    private static let subagentToolNames: Set<String> = [
        "task",
        "agent",
        "invoke_subagent",
        "spawn_agent",
        "spawn_subagent",
        "subagent",
        "delegate",
        "dispatch_agent",
        "run_subagent",
    ]

    private static let ansiRegex = try! NSRegularExpression(
        pattern: #"\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[()][A-Za-z0-9]|[=>M78])|\x18"#
    )

    /// Strips terminal ANSI escape sequences (CSI/OSC/charset) from child terminal `readScreen` text.
    public static func stripAnsi(_ text: String) -> String {
        guard text.contains("\u{001B}") || text.contains("\u{0018}") else { return text }
        let ns = text as NSString
        return ansiRegex.stringByReplacingMatches(
            in: text,
            range: NSRange(location: 0, length: ns.length),
            withTemplate: ""
        )
    }

    /// Extracts active and recent subagents from transcript tool calls and child `HerdrTerminal`s
    /// whose `parent == parentAddress`.
    public static func extract(
        from turns: [CanonicalTurn],
        isWorking: Bool,
        snapshot: HerdrSnapshot?,
        parentAddress: String
    ) -> [HerdrSubagentItem] {
        var items: [HerdrSubagentItem] = []
        var seenIds = Set<String>()
        let isoFormatter = ISO8601DateFormatter()
        isoFormatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let fallbackIso = ISO8601DateFormatter()

        for turn in turns where turn.message.role == .assistant {
            let startedAtMs: Int64? = {
                let raw = turn.message.createdAt
                if let date = isoFormatter.date(from: raw) ?? fallbackIso.date(from: raw) {
                    return Int64(date.timeIntervalSince1970 * 1000)
                }
                return nil
            }()

            for tool in collectTools(from: turn) {
                guard isSubagentToolCall(name: tool.name) else { continue }
                let id = "tool:\(tool.id)"
                guard seenIds.insert(id).inserted else { continue }

                let prompt = readInputString(
                    tool.input,
                    keys: ["prompt", "task", "instructions", "message", "query"]
                )
                let agentKind = readInputString(
                    tool.input,
                    keys: ["subagent_type", "agent", "agent_type", "role", "model"]
                )
                let title = deriveTitle(tool: tool, prompt: prompt)
                let status: HerdrSubagentItem.Status
                if tool.status == .running || tool.status == .pending {
                    status = isWorking ? .running : .done
                } else if tool.status == .error || tool.isError == true {
                    status = .error
                } else {
                    status = .done
                }
                items.append(
                    HerdrSubagentItem(
                        id: id,
                        title: title,
                        agentKind: agentKind,
                        status: status,
                        prompt: prompt,
                        output: extractOutputText(from: tool),
                        startedAtMs: startedAtMs,
                        durationMs: tool.durationMs
                    )
                )
            }
        }

        let childTerminals = (snapshot?.terminals ?? []).filter { $0.parent == parentAddress }
        for child in childTerminals {
            let id = "term:\(child.address)"
            guard seenIds.insert(id).inserted else { continue }
            let status: HerdrSubagentItem.Status
            if child.isLive && child.status?.state == "working" {
                status = .running
            } else if !child.isLive && (child.exitCode ?? 0) != 0 {
                status = .error
            } else {
                status = .done
            }
            let title = HerdrSidebarQueries.displayTitle(for: child, in: snapshot)
            let engineKind = child.normalizedEngine ?? child.engine ?? ""
            items.append(
                HerdrSubagentItem(
                    id: id,
                    title: title,
                    agentKind: engineKind,
                    status: status,
                    startedAtMs: child.statusMs ?? child.createdMs,
                    childTerminalAddress: child.address
                )
            )
        }

        if items.count <= maxDisplayedSubagents {
            return items
        }
        let running = items.filter { $0.status == .running }
        let nonRunning = items.filter { $0.status != .running }
        let keepRecent = max(0, maxDisplayedSubagents - running.count)
        return Array(nonRunning.suffix(keepRecent)) + running
    }

    private static func collectTools(from turn: CanonicalTurn) -> [MessageToolCall] {
        var out: [MessageToolCall] = []
        var seen = Set<String>()
        for seg in turn.segments {
            if case .steps(_, let group) = seg {
                for item in group.items {
                    if case .tool(_, let call) = item, seen.insert(call.id).inserted {
                        out.append(call)
                    }
                }
            }
        }
        for call in turn.message.tools ?? [] where seen.insert(call.id).inserted {
            out.append(call)
        }
        return out
    }

    private static func isSubagentToolCall(name: String) -> Bool {
        var lower = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let colon = lower.lastIndex(of: ":") {
            lower = String(lower[lower.index(after: colon)...])
        }
        if let range = lower.range(of: "__", options: .backwards) {
            lower = String(lower[range.upperBound...])
        }
        if let dot = lower.lastIndex(of: ".") {
            lower = String(lower[lower.index(after: dot)...])
        }
        return subagentToolNames.contains(lower)
    }

    private static func readInputString(_ input: AnyJSON?, keys: [String]) -> String {
        guard let input else { return "" }
        switch input {
        case .string(let str):
            return str.trimmingCharacters(in: .whitespacesAndNewlines)
        case .object(let dict):
            for key in keys {
                if let val = dict[key]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                    !val.isEmpty
                {
                    return val
                }
            }
            return ""
        default:
            return ""
        }
    }

    private static func extractOutputText(from tool: MessageToolCall) -> String {
        if let out = tool.output?.trimmingCharacters(in: .whitespacesAndNewlines), !out.isEmpty {
            return out
        }
        var parts: [String] = []
        for block in tool.resultBlocks ?? [] {
            if case .text(_, let text) = block {
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    parts.append(trimmed)
                }
            }
        }
        return parts.joined(separator: "\n\n")
    }

    private static func deriveTitle(tool: MessageToolCall, prompt: String) -> String {
        let direct = readInputString(tool.input, keys: ["description", "title", "name", "label", "summary"])
        if !direct.isEmpty {
            let singleLine = direct.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            return singleLine.count > 72 ? String(singleLine.prefix(71)) + "…" : singleLine
        }
        if !prompt.isEmpty {
            let firstLine = prompt.split(whereSeparator: \.isNewline).first
                .map { String($0).trimmingCharacters(in: .whitespaces) } ?? ""
            if !firstLine.isEmpty {
                return firstLine.count > 72 ? String(firstLine.prefix(71)) + "…" : firstLine
            }
        }
        let cleaned = tool.name.replacingOccurrences(of: "_", with: " ").trimmingCharacters(in: .whitespaces)
        return cleaned.isEmpty ? "Subagent" : cleaned
    }
}
