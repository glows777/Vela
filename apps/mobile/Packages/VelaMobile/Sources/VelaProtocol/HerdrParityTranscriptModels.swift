import Foundation

private extension AnyJSON {
    var boolValue: Bool? {
        if case .bool(let value) = self { return value }
        return nil
    }

    var doubleValue: Double? {
        switch self {
        case .int(let value): return Double(value)
        case .double(let value): return value
        default: return nil
        }
    }

    var arrayValue: [AnyJSON]? {
        if case .array(let value) = self { return value }
        return nil
    }
}

// MARK: - Structured AskUserQuestion / ask_question / ask Transcript Card Models & Parser

public struct HerdrAskCardOption: Sendable, Equatable, Identifiable {
    public var id: String { label }
    public let label: String
    public let displayLabel: String
    public let recommended: Bool
    public let description: String?

    public init(label: String, displayLabel: String, recommended: Bool, description: String? = nil) {
        self.label = label
        self.displayLabel = displayLabel
        self.recommended = recommended
        self.description = description
    }
}

public struct HerdrAskCardQuestion: Sendable, Equatable {
    public let question: String
    public let header: String?
    public let options: [HerdrAskCardOption]
    public let multiSelect: Bool
    public let isSecret: Bool

    public init(
        question: String,
        header: String? = nil,
        options: [HerdrAskCardOption],
        multiSelect: Bool,
        isSecret: Bool = false
    ) {
        self.question = question
        self.header = header
        self.options = options
        self.multiSelect = multiSelect
        self.isSecret = isSecret
    }
}

public struct HerdrAskCardQuestionRow: Sendable, Equatable, Identifiable {
    public var id: String { question.question }
    public let question: HerdrAskCardQuestion
    public let selected: [String]
    public let custom: String

    public init(question: HerdrAskCardQuestion, selected: [String], custom: String) {
        self.question = question
        self.selected = selected
        self.custom = custom
    }
}

public enum HerdrAskCardState: String, Sendable, Equatable {
    case waiting
    case answered
    case unanswered
    case dismissed
}

public struct HerdrAskCardData: Sendable, Equatable, Identifiable {
    public let id: String
    public let toolName: String
    public let state: HerdrAskCardState
    public let rows: [HerdrAskCardQuestionRow]
    public let errorText: String?

    public init(
        id: String,
        toolName: String,
        state: HerdrAskCardState,
        rows: [HerdrAskCardQuestionRow],
        errorText: String? = nil
    ) {
        self.id = id
        self.toolName = toolName
        self.state = state
        self.rows = rows
        self.errorText = errorText
    }
}

public enum HerdrAskCardParser {
    public static let toolNames: Set<String> = [
        "AskUserQuestion",
        "ask_user_question",
        "ask_question",
        "ask",
    ]

    public static func isAskQuestionToolName(_ name: String) -> Bool {
        toolNames.contains(name)
    }

    public static func splitRecommendedLabel(_ raw: String) -> (displayLabel: String, recommended: Bool) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let range = trimmed.range(
            of: #"\s*\(recommended\)\s*$"#,
            options: [.regularExpression, .caseInsensitive]
        ) else {
            return (trimmed, false)
        }
        let stripped = trimmed[..<range.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
        if stripped.isEmpty {
            return (trimmed, false)
        }
        return (stripped, true)
    }

    public static func parseQuestions(from input: AnyJSON?) -> [HerdrAskCardQuestion] {
        guard let input else { return [] }
        if let str = input.stringValue {
            let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
            guard (trimmed.hasPrefix("{") || trimmed.hasPrefix("[")),
                let data = trimmed.data(using: .utf8),
                let decoded = try? JSONDecoder().decode(AnyJSON.self, from: data)
            else { return [] }
            return parseQuestions(from: decoded)
        }
        if let arr = input.arrayValue {
            return arr.compactMap(normalizeQuestionEntry)
        }
        guard let obj = input.objectValue else { return [] }
        if let list = obj["questions"]?.arrayValue, !list.isEmpty {
            return list.compactMap(normalizeQuestionEntry)
        }
        if let rawList = obj["rawInput"]?.objectValue?["questions"]?.arrayValue, !rawList.isEmpty {
            return rawList.compactMap(normalizeQuestionEntry)
        }
        if let single = normalizeQuestionEntry(input) {
            return [single]
        }
        return []
    }

    public static func extractClaudeStyleAnswers(
        result: String,
        questions: [String]
    ) -> [String: String] {
        guard !result.isEmpty, !questions.isEmpty else { return [:] }
        let tails = [
            "\". You can now continue",
            "\". Read the answers",
            "\". They also wrote",
            "\". Call ",
        ]
        var out: [String: String] = [:]
        var searchStart = result.startIndex

        for idx in questions.indices {
            let q = questions[idx]
            let key = "\"\(q)\"=\""
            guard let keyRange = result.range(of: key, range: searchStart..<result.endIndex) else {
                continue
            }
            let valueStart = keyRange.upperBound
            let rest = String(result[valueStart...])
            var bestEndOffset: Int?

            func consider(_ sep: String) {
                if let r = rest.range(of: sep) {
                    let off = rest.distance(from: rest.startIndex, to: r.lowerBound)
                    if bestEndOffset == nil || off < bestEndOffset! {
                        bestEndOffset = off
                    }
                }
            }

            consider("\" selected preview:")
            consider("\" notes: ")
            if idx + 1 < questions.count {
                for nextIdx in (idx + 1)..<questions.count {
                    consider("\", \"\(questions[nextIdx])\"=")
                }
            }
            for tail in tails {
                consider(tail)
            }
            if bestEndOffset == nil, let lastQuote = rest.lastIndex(of: "\"") {
                bestEndOffset = rest.distance(from: rest.startIndex, to: lastQuote)
            }
            guard let endOff = bestEndOffset else { continue }
            let endIdx = rest.index(rest.startIndex, offsetBy: endOff)
            out[q] = String(rest[..<endIdx])
            searchStart = result.index(valueStart, offsetBy: endOff)
        }
        return out
    }

    public static func parse(_ call: MessageToolCall) -> HerdrAskCardData? {
        guard isAskQuestionToolName(call.name) else { return nil }
        let questions = parseQuestions(from: call.input)
        guard !questions.isEmpty else { return nil }

        let emptyRows = questions.map {
            HerdrAskCardQuestionRow(question: $0, selected: [], custom: "")
        }

        if call.status == .error || call.isError == true {
            let rawErr = call.output?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let errText = (!rawErr.isEmpty && !isUnansweredOutput(rawErr)) ? rawErr : nil
            return HerdrAskCardData(
                id: call.id,
                toolName: call.name,
                state: .dismissed,
                rows: emptyRows,
                errorText: errText
            )
        }

        if call.status == .pending || call.status == .running {
            return HerdrAskCardData(
                id: call.id,
                toolName: call.name,
                state: .waiting,
                rows: emptyRows
            )
        }

        let rawOutput = call.output?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if rawOutput.isEmpty || isUnansweredOutput(rawOutput) {
            return HerdrAskCardData(
                id: call.id,
                toolName: call.name,
                state: .unanswered,
                rows: emptyRows
            )
        }

        if let jsonParsed = parseJsonAskOutput(rawOutput, questions: questions) {
            let rows = questions.map { q -> HerdrAskCardQuestionRow in
                let matched = matchAnswer(
                    question: q,
                    rawAnswer: jsonParsed.answers[q.question] ?? ""
                )
                return HerdrAskCardQuestionRow(
                    question: q,
                    selected: matched.selected,
                    custom: matched.custom
                )
            }
            let hasAny = rows.contains { !$0.selected.isEmpty || !$0.custom.isEmpty }
            return HerdrAskCardData(
                id: call.id,
                toolName: call.name,
                state: (jsonParsed.skipped || !hasAny) ? .unanswered : .answered,
                rows: rows
            )
        }

        let claudeAnswers = extractClaudeStyleAnswers(
            result: rawOutput,
            questions: questions.map(\.question)
        )
        if !claudeAnswers.isEmpty {
            let rows = questions.map { q -> HerdrAskCardQuestionRow in
                let matched = matchAnswer(
                    question: q,
                    rawAnswer: claudeAnswers[q.question] ?? ""
                )
                return HerdrAskCardQuestionRow(
                    question: q,
                    selected: matched.selected,
                    custom: matched.custom
                )
            }
            return HerdrAskCardData(
                id: call.id,
                toolName: call.name,
                state: .answered,
                rows: rows
            )
        }

        if questions.count == 1, !rawOutput.contains("\n") {
            let cleaned = rawOutput.replacingOccurrences(
                of: #"^answer\s*:\s*"#,
                with: "",
                options: [.regularExpression, .caseInsensitive]
            ).trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleaned.isEmpty {
                let matched = matchAnswer(question: questions[0], rawAnswer: cleaned)
                return HerdrAskCardData(
                    id: call.id,
                    toolName: call.name,
                    state: .answered,
                    rows: [
                        HerdrAskCardQuestionRow(
                            question: questions[0],
                            selected: matched.selected,
                            custom: matched.custom
                        )
                    ]
                )
            }
        }

        return nil
    }

    private static func isUnansweredOutput(_ text: String) -> Bool {
        text.range(
            of: #"^(?:the\s+user\s+did\s+not\s+answer\b|user\s+(?:declined|cancel+ed|dismissed|skipped)\b|dismissed\b|skipped\b|no\s+answer\s+provided\b)"#,
            options: [.regularExpression, .caseInsensitive]
        ) != nil
    }

    private static func normalizeOption(_ raw: AnyJSON) -> HerdrAskCardOption? {
        if let str = raw.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !str.isEmpty {
            let split = splitRecommendedLabel(str)
            return HerdrAskCardOption(
                label: str,
                displayLabel: split.displayLabel,
                recommended: split.recommended
            )
        }
        guard let obj = raw.objectValue else { return nil }
        let rawLabel = obj["label"]?.stringValue
            ?? obj["title"]?.stringValue
            ?? obj["value"]?.stringValue
            ?? ""
        let label = rawLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !label.isEmpty else { return nil }
        let split = splitRecommendedLabel(label)
        let desc = obj["description"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
        return HerdrAskCardOption(
            label: label,
            displayLabel: split.displayLabel,
            recommended: split.recommended,
            description: (desc?.isEmpty == false) ? desc : nil
        )
    }

    private static func normalizeQuestionEntry(_ raw: AnyJSON) -> HerdrAskCardQuestion? {
        guard let obj = raw.objectValue else { return nil }
        let qRaw = obj["question"]?.stringValue
            ?? obj["prompt"]?.stringValue
            ?? obj["title"]?.stringValue
            ?? ""
        let question = qRaw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !question.isEmpty else { return nil }
        let rawHeader = obj["header"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawOpts = obj["options"]?.arrayValue ?? obj["choices"]?.arrayValue ?? []
        let options = rawOpts.compactMap(normalizeOption)
        let multiSelect = obj["multiSelect"]?.boolValue == true
            || obj["multi"]?.boolValue == true
            || obj["is_multi_select"]?.boolValue == true
            || obj["allowMultiple"]?.boolValue == true
        let isSecret = obj["isSecret"]?.boolValue == true || obj["secret"]?.boolValue == true
        return HerdrAskCardQuestion(
            question: question,
            header: (rawHeader?.isEmpty == false) ? rawHeader : nil,
            options: options,
            multiSelect: multiSelect,
            isSecret: isSecret
        )
    }

    private static func coerceAnswerString(_ raw: AnyJSON) -> String {
        if let s = raw.stringValue { return s.trimmingCharacters(in: .whitespacesAndNewlines) }
        if let b = raw.boolValue { return String(b) }
        if let d = raw.doubleValue { return d.rounded() == d ? String(Int(d)) : String(d) }
        if let arr = raw.arrayValue {
            return arr.map(coerceAnswerString).filter { !$0.isEmpty }.joined(separator: ", ")
        }
        guard let obj = raw.objectValue else { return "" }
        if let ans = obj["answer"]?.stringValue {
            return ans.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if let custom = obj["custom"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
            !custom.isEmpty
        {
            return custom
        }
        if let sel = obj["selected"] { return coerceAnswerString(sel) }
        if let val = obj["value"]?.stringValue {
            return val.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return ""
    }

    private static func parseJsonAskOutput(
        _ output: String,
        questions: [HerdrAskCardQuestion]
    ) -> (answers: [String: String], skipped: Bool)? {
        let stripped = output.replacingOccurrences(
            of: #"^(?:User answers:|No answer before the timeout; submitted the form's current values:|Ask interrupted by message\. Answers the user gave before it:)\s*"#,
            with: "",
            options: [.regularExpression, .caseInsensitive]
        ).trimmingCharacters(in: .whitespacesAndNewlines)
        guard stripped.hasPrefix("{"),
            let data = stripped.data(using: .utf8),
            let decoded = try? JSONDecoder().decode(AnyJSON.self, from: data),
            let root = decoded.objectValue
        else { return nil }

        let skipped = root["skipped"]?.boolValue == true
            || root["dismissed"]?.boolValue == true
            || root["cancelled"]?.boolValue == true
            || root["canceled"]?.boolValue == true
        var answers: [String: String] = [:]

        if let list = root["answers"]?.arrayValue {
            for (idx, item) in list.enumerated() {
                guard let rec = item.objectValue else { continue }
                let rawQuestion = rec["question"]?.stringValue?.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines)
                let key = (rawQuestion?.isEmpty == false ? rawQuestion : nil)
                    ?? (idx < questions.count ? questions[idx].question : "")
                let val = coerceAnswerString(item)
                if !key.isEmpty, !val.isEmpty { answers[key] = val }
            }
            return (answers, skipped)
        }

        let mapSource = root["answers"]?.objectValue ?? root
        let hasAnswersObj = root["answers"]?.objectValue != nil
        for q in questions {
            if let v = mapSource[q.question] {
                let s = coerceAnswerString(v)
                if !s.isEmpty { answers[q.question] = s }
            } else if let header = q.header, let v = mapSource[header] {
                let s = coerceAnswerString(v)
                if !s.isEmpty { answers[q.question] = s }
            }
        }
        let nonMeta = mapSource.filter {
            $0.key != "skipped" && $0.key != "dismissed" && $0.key != "cancelled" && $0.key != "canceled"
        }
        if answers.isEmpty, questions.count == 1, nonMeta.count == 1, !hasAnswersObj,
            let onlyVal = nonMeta.values.first
        {
            let s = coerceAnswerString(onlyVal)
            if !s.isEmpty { answers[questions[0].question] = s }
        }
        if answers.isEmpty && !hasAnswersObj && !skipped { return nil }
        return (answers, skipped)
    }

    private static func matchAnswer(
        question: HerdrAskCardQuestion,
        rawAnswer: String
    ) -> (selected: [String], custom: String) {
        let answer = rawAnswer.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !answer.isEmpty else { return ([], "") }

        var byExact: [String: String] = [:]
        for opt in question.options {
            byExact[opt.label] = opt.label
            byExact[opt.displayLabel] = opt.label
            byExact[opt.label.lowercased()] = opt.label
            byExact[opt.displayLabel.lowercased()] = opt.label
        }

        if !question.multiSelect {
            if let direct = byExact[answer] ?? byExact[answer.lowercased()] {
                return ([direct], "")
            }
            return ([], question.isSecret ? "••••••" : answer)
        }

        var remaining = answer
        var selectedSet = Set<String>()
        for opt in question.options.sorted(by: { $0.label.count > $1.label.count }) {
            for cand in [opt.label, opt.displayLabel] where cand.contains(",") {
                if let r = remaining.range(of: cand) {
                    selectedSet.insert(opt.label)
                    remaining.replaceSubrange(r, with: ",")
                    break
                }
            }
        }

        var customParts: [String] = []
        for rawPart in remaining.split(separator: ",", omittingEmptySubsequences: false) {
            let part = rawPart.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !part.isEmpty else { continue }
            if let hit = byExact[part] ?? byExact[part.lowercased()] {
                selectedSet.insert(hit)
            } else {
                customParts.append(part)
            }
        }

        let selected = question.options.map(\.label).filter { selectedSet.contains($0) }
        let rawCustom = customParts.joined(separator: ", ")
        let custom = (!rawCustom.isEmpty && question.isSecret) ? "••••••" : rawCustom
        return (selected, custom)
    }
}

// MARK: - System Transcript Notices (`"Context compacted"` & Command Echoes)

public struct HerdrCompactedNotice: Sendable, Equatable {
    public let id: String
    public let summary: String

    public init(id: String, summary: String) {
        self.id = id
        self.summary = summary
    }
}

public struct HerdrCommandEchoNotice: Sendable, Equatable {
    public let id: String
    public let command: String
    public let output: String
    public let isEphemeral: Bool

    public init(id: String, command: String, output: String, isEphemeral: Bool) {
        self.id = id
        self.command = command
        self.output = output
        self.isEphemeral = isEphemeral
    }
}

public enum HerdrTranscriptNoticeParser {
    public static let contextCompactedMarker = "Context compacted"
    public static let piCompactedHeader = "[Compacted earlier context]"
    public static let slashEchoPrefix = "herdr-slash-echo:"
    public static let localCmdSuffix = ":local-cmd"

    public static func parseCompacted(id: String, role: ChatMessage.Role, text: String) -> HerdrCompactedNotice? {
        guard role == .system else { return nil }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == contextCompactedMarker || trimmed == piCompactedHeader {
            return HerdrCompactedNotice(id: id, summary: "")
        }
        let codexPrefix = "\(contextCompactedMarker)\n\n"
        if trimmed.hasPrefix(codexPrefix) {
            let summary = String(trimmed.dropFirst(codexPrefix.count))
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return HerdrCompactedNotice(id: id, summary: summary)
        }
        let piPrefix = "\(piCompactedHeader)\n\n"
        if trimmed.hasPrefix(piPrefix) {
            let summary = String(trimmed.dropFirst(piPrefix.count))
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return HerdrCompactedNotice(id: id, summary: summary)
        }
        return nil
    }

    public static func parseCommandEcho(id: String, role: ChatMessage.Role, text: String) -> HerdrCommandEchoNotice? {
        let isEphemeral = id.hasPrefix(slashEchoPrefix)
        let isLocalCmd = id.hasSuffix(localCmdSuffix)
        guard role == .system, isEphemeral || isLocalCmd else { return nil }
        let parts = text.components(separatedBy: "\n\n")
        let command = (parts.first ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !command.isEmpty else { return nil }
        let output = parts.count > 1
            ? parts.dropFirst().joined(separator: "\n\n").trimmingCharacters(in: .newlines)
            : ""
        return HerdrCommandEchoNotice(
            id: id,
            command: command,
            output: output,
            isEphemeral: isEphemeral
        )
    }
}
