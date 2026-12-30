import Foundation

// MARK: - Projects Forwarded & Runtime-Injected User Message Classifier (`projects-forwarded.ts`)

public enum ProjectForwardedRoutineTriggerKind: String, Sendable, Equatable {
    case cron
    case webhook
    case manual
}

public enum ProjectForwardedKind: String, Sendable, Equatable {
    case crossProject = "cross_project"
    case mainHandoff = "main_handoff"
    case routineTrigger = "routine_trigger"
    case forwardedPrompt = "forwarded_prompt"
}

public struct ParsedProjectForwardedMessage: Sendable, Equatable {
    public var kind: ProjectForwardedKind
    public var routineName: String?
    public var mode: String?
    public var fromName: String?
    public var fromSlug: String?
    public var projectName: String?
    public var projectSlug: String?
    public var triggerKind: ProjectForwardedRoutineTriggerKind?
    public var body: String

    public init(
        kind: ProjectForwardedKind,
        routineName: String? = nil,
        mode: String? = nil,
        fromName: String? = nil,
        fromSlug: String? = nil,
        projectName: String? = nil,
        projectSlug: String? = nil,
        triggerKind: ProjectForwardedRoutineTriggerKind? = nil,
        body: String
    ) {
        self.kind = kind
        self.routineName = routineName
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
    private static let crossProjectPrefix = "[Cross-Project Message"
    private static let mainHandoffPrefix = "# Project Main Coordinator Handoff — "
    private static let routinePrefix = "[Routine:"
    private static let routineV3SilentMarker = #"no_reply_needed({ reason: "nothing_to_add" })"#

    private static func isAsciiWhitespace(_ scalar: UnicodeScalar) -> Bool {
        scalar == " " || scalar == "\t" || scalar == "\n" || scalar == "\r" || scalar == "\u{000C}"
    }

    private static func isValidSlug(_ value: String) -> Bool {
        guard !value.isEmpty else { return false }
        for (idx, scalar) in value.unicodeScalars.enumerated() {
            let isLower = scalar.value >= 97 && scalar.value <= 122
            let isDigit = scalar.value >= 48 && scalar.value <= 57
            let isHyphen = scalar.value == 45
            if idx == 0 ? (!isLower && !isDigit) : (!isLower && !isDigit && !isHyphen) {
                return false
            }
        }
        return true
    }

    private static func parseCrossProjectHeader(
        _ firstLine: String
    ) -> (mode: String, fromName: String, fromSlug: String)? {
        guard firstLine.hasPrefix(crossProjectPrefix), firstLine.hasSuffix(")]") else {
            return nil
        }
        let restAfterPrefix = String(firstLine.dropFirst(crossProjectPrefix.count).dropLast())
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard restAfterPrefix.hasPrefix("·") else { return nil }
        let afterFirstDot = String(restAfterPrefix.dropFirst())
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard let secondDotIdx = afterFirstDot.firstIndex(of: "·") else { return nil }
        let mode = String(afterFirstDot[..<secondDotIdx]).trimmingCharacters(in: .whitespacesAndNewlines)
        guard mode == "notify" || mode == "ask" else { return nil }

        let fromSegment = String(afterFirstDot[afterFirstDot.index(after: secondDotIdx)...])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard fromSegment.hasPrefix("from") else { return nil }
        let afterFrom = fromSegment.dropFirst(4)
        guard let firstAfterFrom = afterFrom.unicodeScalars.first, isAsciiWhitespace(firstAfterFrom) else {
            return nil
        }
        let nameAndSlug = String(afterFrom).trimmingCharacters(in: .whitespacesAndNewlines)
        guard let openParenIdx = nameAndSlug.lastIndex(of: "("), openParenIdx > nameAndSlug.startIndex else {
            return nil
        }
        let beforeParen = nameAndSlug[..<openParenIdx]
        guard let charBeforeParen = beforeParen.unicodeScalars.last, isAsciiWhitespace(charBeforeParen) else {
            return nil
        }
        let fromName = String(beforeParen).trimmingCharacters(in: .whitespacesAndNewlines)
        let slugStart = nameAndSlug.index(after: openParenIdx)
        let slugEnd = nameAndSlug.index(before: nameAndSlug.endIndex)
        guard slugStart < slugEnd else { return nil }
        let fromSlug = String(nameAndSlug[slugStart..<slugEnd])
        guard !fromName.isEmpty, isValidSlug(fromSlug) else { return nil }
        return (mode, fromName, fromSlug)
    }

    private static func parseMainHandoffHeader(
        _ firstLine: String
    ) -> (projectName: String, projectSlug: String)? {
        guard firstLine.hasPrefix(mainHandoffPrefix), firstLine.hasSuffix("`)") else {
            return nil
        }
        let marker = " (`"
        guard let markerRange = firstLine.range(of: marker, options: .backwards) else {
            return nil
        }
        let nameStart = firstLine.index(firstLine.startIndex, offsetBy: mainHandoffPrefix.count)
        guard nameStart <= markerRange.lowerBound else { return nil }
        let projectName = String(firstLine[nameStart..<markerRange.lowerBound])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let slugEnd = firstLine.index(firstLine.endIndex, offsetBy: -2)
        guard markerRange.upperBound < slugEnd else { return nil }
        let projectSlug = String(firstLine[markerRange.upperBound..<slugEnd])
        guard !projectName.isEmpty, isValidSlug(projectSlug) else { return nil }
        return (projectName, projectSlug)
    }

    private static func parseRoutineHeader(
        _ firstLine: String
    ) -> (routineName: String, triggerKind: ProjectForwardedRoutineTriggerKind)? {
        guard firstLine.hasPrefix(routinePrefix), firstLine.hasSuffix(")]") else {
            return nil
        }
        let afterPrefix = firstLine.dropFirst(routinePrefix.count)
        guard let firstScalar = afterPrefix.unicodeScalars.first, isAsciiWhitespace(firstScalar) else {
            return nil
        }
        let inner = String(afterPrefix.dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
        guard let openParenIdx = inner.lastIndex(of: "("), openParenIdx > inner.startIndex else {
            return nil
        }
        let beforeParen = inner[..<openParenIdx]
        guard let charBeforeParen = beforeParen.unicodeScalars.last, isAsciiWhitespace(charBeforeParen) else {
            return nil
        }
        let routineName = String(beforeParen).trimmingCharacters(in: .whitespacesAndNewlines)
        let triggerStart = inner.index(after: openParenIdx)
        let triggerEnd = inner.index(before: inner.endIndex)
        guard triggerStart < triggerEnd else { return nil }
        let rawTrigger = String(inner[triggerStart..<triggerEnd])
        guard !routineName.isEmpty, let triggerKind = ProjectForwardedRoutineTriggerKind(rawValue: rawTrigger) else {
            return nil
        }
        return (routineName, triggerKind)
    }

    /// Parses a runtime-prefixed Projects forwarded/injected `role: 'user'` turn.
    /// Uses strictly linear `O(N)` header parsing mirroring `projects-forwarded.ts`.
    public static func parse(_ rawText: String) -> ParsedProjectForwardedMessage? {
        let normalized = rawText
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalized.isEmpty else { return nil }
        let lines = normalized.components(separatedBy: "\n")
        let firstLine = lines.first?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !firstLine.isEmpty else { return nil }

        if let p2p = parseCrossProjectHeader(firstLine) {
            let secondLine = lines.count > 1 ? lines[1].trimmingCharacters(in: .whitespacesAndNewlines) : ""
            guard secondLine.hasPrefix("correlationId: ") else { return nil }
            return ParsedProjectForwardedMessage(
                kind: .crossProject,
                mode: p2p.mode,
                fromName: p2p.fromName,
                fromSlug: p2p.fromSlug,
                body: normalized
            )
        }

        if let handoff = parseMainHandoffHeader(firstLine) {
            guard lines.contains(where: { $0.trimmingCharacters(in: .whitespacesAndNewlines) == "## Next Steps" }) else {
                return nil
            }
            return ParsedProjectForwardedMessage(
                kind: .mainHandoff,
                projectName: handoff.projectName,
                projectSlug: handoff.projectSlug,
                body: normalized
            )
        }

        if let routine = parseRoutineHeader(firstLine) {
            guard lines.contains(where: { $0.contains(routineV3SilentMarker) }) else {
                return nil
            }
            return ParsedProjectForwardedMessage(
                kind: .routineTrigger,
                routineName: routine.routineName,
                triggerKind: routine.triggerKind,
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
