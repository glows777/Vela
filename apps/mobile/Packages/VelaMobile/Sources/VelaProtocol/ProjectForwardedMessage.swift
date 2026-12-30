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
    case coordinatorRelay = "coordinator_relay"
    case projectWake = "project_wake"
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
    public var wakeReason: String?
    public var eventKind: String?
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
        wakeReason: String? = nil,
        eventKind: String? = nil,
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
        self.wakeReason = wakeReason
        self.eventKind = eventKind
        self.body = body
    }
}

public enum ProjectForwardedParser {
    private static let threadUpdatePrefix = "[Project Thread Update"
    private static let crossProjectPrefix = "[Cross-Project Message"
    private static let mainHandoffPrefix = "# Project Main Coordinator Handoff — "
    private static let routinePrefix = "[Routine:"
    private static let wakeContextHeader = "[Wake Context — applies to this wake turn only]"
    private static let routineNoOutputFooter =
        "If nothing requires action or reporting, reply with exactly: (no output)"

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

    private static func isDigitsOnly(_ value: String) -> Bool {
        guard !value.isEmpty else { return false }
        return value.unicodeScalars.allSatisfy { $0.value >= 48 && $0.value <= 57 }
    }

    private static func parseThreadUpdateHeader(_ firstLine: String) -> Int? {
        if firstLine == "[Project Thread Update]" {
            return 0
        }
        guard firstLine.hasPrefix(threadUpdatePrefix), firstLine.hasSuffix("]") else {
            return nil
        }
        let inner = String(firstLine.dropFirst(threadUpdatePrefix.count).dropLast())
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard inner.hasPrefix("·") else { return nil }
        let afterDot = String(inner.dropFirst()).trimmingCharacters(in: .whitespacesAndNewlines)
        let suffix: String
        if afterDot.hasSuffix("updates coalesced") {
            suffix = "updates coalesced"
        } else if afterDot.hasSuffix("update coalesced") {
            suffix = "update coalesced"
        } else {
            return nil
        }
        let beforeSuffix = String(afterDot.dropLast(suffix.count))
        guard let lastScalar = beforeSuffix.unicodeScalars.last, isAsciiWhitespace(lastScalar) else {
            return nil
        }
        let digits = beforeSuffix.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isDigitsOnly(digits), let count = Int(digits), count >= 1 else {
            return nil
        }
        return count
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

    private static func splitWakeBullet(
        _ bulletLine: String
    ) -> (left: String, state: ProjectForwardedWakeState?)? {
        let sep = " — "
        let bodyStart = bulletLine.index(bulletLine.startIndex, offsetBy: min(2, bulletLine.count))
        var searchStart = bodyStart
        var fallbackLower: String.Index?

        while searchStart < bulletLine.endIndex,
            let sepRange = bulletLine.range(of: sep, range: searchStart..<bulletLine.endIndex)
        {
            fallbackLower = sepRange.lowerBound
            let right = String(bulletLine[sepRange.upperBound...])
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if let state = parseWakeStateToken(right.components(separatedBy: " · ").first) {
                let left = String(bulletLine[bodyStart..<sepRange.lowerBound])
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                return (left, state)
            }
            searchStart = sepRange.upperBound
        }

        guard let fallbackLower else { return nil }
        let left = String(bulletLine[bodyStart..<fallbackLower])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return (left, nil)
    }

    private static func parseSingleWakeBullet(
        _ bulletLine: String
    ) -> (threadTitle: String?, threadId: String?, routineName: String?, state: ProjectForwardedWakeState?) {
        guard let split = splitWakeBullet(bulletLine) else {
            return (nil, nil, nil, nil)
        }
        let left = split.left
        let state = split.state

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

    private static func parseWakeEventMeta(
        _ line: String
    ) -> (threadId: String?, threadTitle: String?, eventKind: String?) {
        guard line.hasPrefix("--- Event ("), line.hasSuffix(") ---") else {
            return (nil, nil, nil)
        }
        let inner = String(line.dropFirst("--- Event (".count).dropLast(") ---".count))
        func extractToken(_ key: String) -> String? {
            let parts = inner.components(separatedBy: ", ")
            for part in parts where part.hasPrefix("\(key)=") {
                let value = String(part.dropFirst(key.count + 1)).trimmingCharacters(in: .whitespacesAndNewlines)
                return value.isEmpty ? nil : value
            }
            return nil
        }
        let threadId = extractToken("thread_id")
        let eventKind = extractToken("event")
        var threadTitle: String?
        let needle = "thread_title=\""
        var searchRange = inner.startIndex..<inner.endIndex
        while let range = inner.range(of: needle, range: searchRange) {
            let isAnchored = range.lowerBound == inner.startIndex
                || (inner.distance(from: inner.startIndex, to: range.lowerBound) >= 2
                    && inner[inner.index(range.lowerBound, offsetBy: -2)..<range.lowerBound] == ", ")
            if isAnchored {
                let quoteStart = inner.index(before: range.upperBound)
                var idx = range.upperBound
                var escaped = false
                while idx < inner.endIndex {
                    let ch = inner[idx]
                    if escaped {
                        escaped = false
                    } else if ch == "\\" {
                        escaped = true
                    } else if ch == "\"" {
                        let quoted = String(inner[quoteStart...idx])
                        if let data = quoted.data(using: .utf8),
                           let decoded = try? JSONDecoder().decode(String.self, from: data)
                        {
                            let trimmed = decoded.trimmingCharacters(in: .whitespacesAndNewlines)
                            if !trimmed.isEmpty { threadTitle = trimmed }
                        }
                        break
                    }
                    idx = inner.index(after: idx)
                }
                break
            }
            searchRange = range.upperBound..<inner.endIndex
        }
        return (threadId, threadTitle, eventKind)
    }

    private static func parseV3WakeContextEnvelope(
        lines: [String],
        normalized: String
    ) -> ParsedProjectForwardedMessage? {
        guard lines.first?.trimmingCharacters(in: .whitespacesAndNewlines) == wakeContextHeader else {
            return nil
        }
        var wakeReason = ""
        let limit = min(lines.count, 14)
        for idx in 1..<limit {
            let trimmed = lines[idx].trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { break }
            if trimmed.hasPrefix("wake_reason:") {
                wakeReason = String(trimmed.dropFirst("wake_reason:".count))
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                break
            }
        }
        guard !wakeReason.isEmpty, wakeReason != "user_message" else { return nil }

        let eventLines = lines
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { $0.hasPrefix("--- Event (") && $0.hasSuffix(") ---") }
        let firstMeta: (threadId: String?, threadTitle: String?, eventKind: String?) =
            eventLines.first.map(parseWakeEventMeta) ?? (threadId: nil, threadTitle: nil, eventKind: nil)

        if wakeReason == "relay" {
            return ParsedProjectForwardedMessage(
                kind: .coordinatorRelay,
                threadId: firstMeta.threadId,
                body: normalized
            )
        }
        if wakeReason == "thread_message" {
            return ParsedProjectForwardedMessage(
                kind: .threadUpdate,
                count: max(1, eventLines.count),
                threadTitle: firstMeta.threadTitle,
                threadId: firstMeta.threadId,
                body: normalized
            )
        }
        if wakeReason == "p2p_message" {
            for line in lines {
                if let p2p = parseCrossProjectHeader(line.trimmingCharacters(in: .whitespacesAndNewlines)) {
                    return ParsedProjectForwardedMessage(
                        kind: .crossProject,
                        mode: p2p.mode,
                        fromName: p2p.fromName,
                        fromSlug: p2p.fromSlug,
                        body: normalized
                    )
                }
            }
            return ParsedProjectForwardedMessage(
                kind: .projectWake,
                wakeReason: "event",
                eventKind: "p2p_message",
                body: normalized
            )
        }
        if ["event", "time_limit_wake", "quiet_wake", "catch_up_wake", "turn_unclosed_nudge", "routine"]
            .contains(wakeReason)
        {
            return ParsedProjectForwardedMessage(
                kind: .projectWake,
                wakeReason: wakeReason,
                eventKind: firstMeta.eventKind,
                body: normalized
            )
        }
        return nil
    }

    /// Parses a runtime-prefixed Projects v2/v3 forwarded/injected `role: 'user'` turn.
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

        if let v3Wake = parseV3WakeContextEnvelope(lines: lines, normalized: normalized) {
            return v3Wake
        }

        if let coalescedCount = parseThreadUpdateHeader(firstLine) {
            let bullets = lines.filter { $0.hasPrefix("- ") }
            guard !bullets.isEmpty else { return nil }
            let count = coalescedCount >= 1 ? coalescedCount : bullets.count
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
            let hasMarker = lines.contains { line in
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                return trimmed == "## Next Steps" || trimmed == "## Active work"
            }
            guard hasMarker else { return nil }
            return ParsedProjectForwardedMessage(
                kind: .mainHandoff,
                projectName: handoff.projectName,
                projectSlug: handoff.projectSlug,
                body: normalized
            )
        }

        if let routine = parseRoutineHeader(firstLine) {
            guard lines.contains(where: { $0.trimmingCharacters(in: .whitespacesAndNewlines) == routineNoOutputFooter }) else {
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
