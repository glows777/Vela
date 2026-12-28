import Foundation

// MARK: - Projects v2 Forwarded & Runtime-Injected User Message Classifier (`projects-forwarded.ts`)

public enum ProjectForwardedWakeState: String, Sendable, Equatable {
    case waitingHuman = "waiting_human"
    case completed = "completed"
    case failed = "failed"
}

public enum ProjectForwardedRoutineTriggerKind: String, Sendable, Equatable {
    case cron
    case webhook
    case manual
}

public enum ProjectForwardedKind: String, Sendable, Equatable {
    case threadUpdate = "thread_update"
    case crossProject = "cross_project"
    case mainHandoff = "main_handoff"
    case routineTrigger = "routine_trigger"
    case forwardedPrompt = "forwarded_prompt"
}

public struct ParsedProjectForwardedMessage: Sendable, Equatable {
    public var kind: ProjectForwardedKind
    public var count: Int
    public var threadTitle: String?
    public var threadId: String?
    public var routineName: String?
    public var state: ProjectForwardedWakeState?
    public var mode: String?
    public var fromName: String?
    public var fromSlug: String?
    public var projectName: String?
    public var projectSlug: String?
    public var triggerKind: ProjectForwardedRoutineTriggerKind?
    public var body: String

    public init(
        kind: ProjectForwardedKind,
        count: Int = 1,
        threadTitle: String? = nil,
        threadId: String? = nil,
        routineName: String? = nil,
        state: ProjectForwardedWakeState? = nil,
        mode: String? = nil,
        fromName: String? = nil,
        fromSlug: String? = nil,
        projectName: String? = nil,
        projectSlug: String? = nil,
        triggerKind: ProjectForwardedRoutineTriggerKind? = nil,
        body: String
    ) {
        self.kind = kind
        self.count = count
        self.threadTitle = threadTitle
        self.threadId = threadId
        self.routineName = routineName
        self.state = state
        self.mode = mode
        self.fromName = fromName
        self.fromSlug = fromSlug
        self.projectName = projectName
        self.projectSlug = projectSlug
        self.triggerKind = triggerKind
        self.body = body
    }
}

public enum ProjectForwardedParser {
    private static let threadUpdateHeaderRegex = try! NSRegularExpression(
        pattern: #"^\[Project Thread Update(?:\s*·\s*(\d+)\s+updates?\s+coalesced)?\]$"#
    )
    private static let crossProjectHeaderRegex = try! NSRegularExpression(
        pattern: #"^\[Cross-Project Message\s*·\s*(notify|ask)\s*·\s*from\s+(.+)\s+\(([a-z0-9][a-z0-9-]*)\)\]$"#
    )
    private static let mainHandoffHeaderRegex = try! NSRegularExpression(
        pattern: #"^# Project Main Coordinator Handoff — (.+) \(`([a-z0-9][a-z0-9-]*)`\)$"#
    )
    private static let routineHeaderRegex = try! NSRegularExpression(
        pattern: #"^\[Routine:\s+(.+)\s+\((cron|webhook|manual)\)\]$"#
    )
    private static let routineNoOutputFooter =
        "If nothing requires action or reporting, reply with exactly: (no output)"

    private static func capture(_ match: NSTextCheckingResult, at index: Int, in line: String) -> String? {
        guard index < match.numberOfRanges else { return nil }
        let range = match.range(at: index)
        guard range.location != NSNotFound, let swiftRange = Range(range, in: line) else {
            return nil
        }
        return String(line[swiftRange])
    }

    private static func parseWakeStateToken(_ token: String?) -> ProjectForwardedWakeState? {
        switch token?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "waiting for human input":
            return .waitingHuman
        case "completed":
            return .completed
        case "failed":
            return .failed
        default:
            return nil
        }
    }

    private static func parseSingleWakeBullet(
        _ bulletLine: String
    ) -> (threadTitle: String?, threadId: String?, routineName: String?, state: ProjectForwardedWakeState?) {
        guard let sepRange = bulletLine.range(of: " — ") else {
            return (nil, nil, nil, nil)
        }
        let bodyStart = bulletLine.index(bulletLine.startIndex, offsetBy: min(2, bulletLine.count))
        let left = String(bulletLine[bodyStart..<sepRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
        let right = String(bulletLine[sepRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
        let firstMeta = right.components(separatedBy: " · ").first
        let state = parseWakeStateToken(firstMeta)

        if left.hasPrefix("[[thread:"), let closeRange = left.range(of: "]]") {
            let idStart = left.index(left.startIndex, offsetBy: 9)
            if idStart < closeRange.lowerBound {
                let rawId = String(left[idStart..<closeRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                let threadId = rawId.isEmpty ? nil : rawId
                let suffix = String(left[closeRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                let threadTitle: String?
                if suffix.hasPrefix("(") && suffix.hasSuffix(")") && suffix.count >= 2 {
                    let inner = String(suffix.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
                    threadTitle = inner.isEmpty ? nil : inner
                } else {
                    threadTitle = nil
                }
                return (threadTitle, threadId, nil, state)
            }
        }

        if left.hasPrefix("Routine `") && left.hasSuffix("`") && left.count > 10 {
            let rawName = String(left.dropFirst(9).dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
            return (nil, nil, rawName.isEmpty ? nil : rawName, state)
        }

        return (nil, nil, nil, state)
    }

    /// Parses a runtime-prefixed Projects v2 forwarded/injected `role: 'user'` turn.
    /// Mirrors `parseProjectForwardedMessage` in `apps/desktop/src/shared/projects-forwarded.ts`.
    public static func parse(_ rawText: String) -> ParsedProjectForwardedMessage? {
        let normalized = rawText
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalized.isEmpty else { return nil }
        let lines = normalized.components(separatedBy: "\n")
        let firstLine = lines.first?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !firstLine.isEmpty else { return nil }
        let firstRange = NSRange(location: 0, length: (firstLine as NSString).length)

        if let match = threadUpdateHeaderRegex.firstMatch(in: firstLine, range: firstRange) {
            let bullets = lines.filter { $0.hasPrefix("- ") }
            guard !bullets.isEmpty else { return nil }
            let parsedCount = capture(match, at: 1, in: firstLine).flatMap(Int.init) ?? 0
            let count = parsedCount >= 1 ? parsedCount : bullets.count
            let single = count == 1
                ? parseSingleWakeBullet(bullets[0])
                : (threadTitle: nil, threadId: nil, routineName: nil, state: nil)
            return ParsedProjectForwardedMessage(
                kind: .threadUpdate,
                count: count,
                threadTitle: single.threadTitle,
                threadId: single.threadId,
                routineName: single.routineName,
                state: single.state,
                body: normalized
            )
        }

        if let match = crossProjectHeaderRegex.firstMatch(in: firstLine, range: firstRange) {
            let secondLine = lines.count > 1 ? lines[1].trimmingCharacters(in: .whitespacesAndNewlines) : ""
            guard secondLine.hasPrefix("correlationId: ") else { return nil }
            guard let mode = capture(match, at: 1, in: firstLine),
                let fromName = capture(match, at: 2, in: firstLine)?.trimmingCharacters(in: .whitespacesAndNewlines),
                let fromSlug = capture(match, at: 3, in: firstLine)?.trimmingCharacters(in: .whitespacesAndNewlines),
                !fromName.isEmpty,
                !fromSlug.isEmpty
            else { return nil }
            return ParsedProjectForwardedMessage(
                kind: .crossProject,
                mode: mode,
                fromName: fromName,
                fromSlug: fromSlug,
                body: normalized
            )
        }

        if let match = mainHandoffHeaderRegex.firstMatch(in: firstLine, range: firstRange) {
            guard lines.contains(where: { $0.trimmingCharacters(in: .whitespacesAndNewlines) == "## Next Steps" }) else {
                return nil
            }
            guard let projectName = capture(match, at: 1, in: firstLine)?.trimmingCharacters(in: .whitespacesAndNewlines),
                let projectSlug = capture(match, at: 2, in: firstLine)?.trimmingCharacters(in: .whitespacesAndNewlines),
                !projectName.isEmpty,
                !projectSlug.isEmpty
            else { return nil }
            return ParsedProjectForwardedMessage(
                kind: .mainHandoff,
                projectName: projectName,
                projectSlug: projectSlug,
                body: normalized
            )
        }

        if let match = routineHeaderRegex.firstMatch(in: firstLine, range: firstRange) {
            guard lines.contains(where: { $0.trimmingCharacters(in: .whitespacesAndNewlines) == routineNoOutputFooter }) else {
                return nil
            }
            guard let routineName = capture(match, at: 1, in: firstLine)?.trimmingCharacters(in: .whitespacesAndNewlines),
                let rawTrigger = capture(match, at: 2, in: firstLine),
                let triggerKind = ProjectForwardedRoutineTriggerKind(rawValue: rawTrigger),
                !routineName.isEmpty
            else { return nil }
            return ParsedProjectForwardedMessage(
                kind: .routineTrigger,
                routineName: routineName,
                triggerKind: triggerKind,
                body: normalized
            )
        }

        return nil
    }

    public static func isProjectThreadTerminal(_ terminal: HerdrTerminal?) -> Bool {
        terminal?.labels[HerdrLabels.projectRole]?.trimmingCharacters(in: .whitespacesAndNewlines) == "thread"
    }

    public static func classifyLeadingThreadPrompt(_ rawText: String) -> ParsedProjectForwardedMessage? {
        if let runtime = parse(rawText) {
            return runtime
        }
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return ParsedProjectForwardedMessage(kind: .forwardedPrompt, body: trimmed)
    }
}
