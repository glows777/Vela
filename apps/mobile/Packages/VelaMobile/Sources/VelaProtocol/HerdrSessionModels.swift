import Foundation

// MARK: - Transcript, Canonical Turn, Live Preview, Approval, Side Chat & Model Control (Generated Wire Types + Extensions)

public typealias HerdrTranscriptBinding = GeneratedProtocol.HerdrTranscriptBinding
public typealias HerdrTranscriptCandidate = GeneratedProtocol.HerdrTranscriptCandidate
public typealias HerdrContextUsage = GeneratedProtocol.HerdrContextUsage
public typealias HerdrSlashCommandSource = GeneratedProtocol.HerdrSlashCommandSource
public typealias HerdrSlashCommand = GeneratedProtocol.HerdrSlashCommand
public typealias HerdrLocalizedSummary = GeneratedProtocol.HerdrLocalizedSummary
public typealias HerdrReplySuggestionsState = GeneratedProtocol.HerdrReplySuggestionsState
public typealias HerdrStepSummaryUpdate = GeneratedProtocol.HerdrStepSummaryUpdate
public typealias HerdrStepSummariesResult = GeneratedProtocol.HerdrStepSummariesResult
public typealias SkillSuggestionStatus = GeneratedProtocol.SkillSuggestionStatus
public typealias SkillSuggestionAction = GeneratedProtocol.SkillSuggestionAction
public typealias SkillSuggestionRecord = GeneratedProtocol.SkillSuggestionRecord
public typealias SkillExtractionSnapshot = GeneratedProtocol.SkillExtractionSnapshot
public typealias SkillSuggestionUpdate = GeneratedProtocol.SkillSuggestionUpdate
public typealias SkillSuggestionActionResult = GeneratedProtocol.SkillSuggestionActionResult
public typealias HerdrLivePreviewPhase = GeneratedProtocol.HerdrLivePreviewPhase
public typealias HerdrLivePreviewSource = GeneratedProtocol.HerdrLivePreviewSource
public typealias HerdrLivePreview = GeneratedProtocol.HerdrLivePreview
public typealias HerdrTranscriptState<Message> = GeneratedProtocol.HerdrTranscriptState
public typealias CanonicalStepItem = GeneratedProtocol.CanonicalStepItem
public typealias CanonicalTurnStepGroup = GeneratedProtocol.CanonicalTurnStepGroup
public typealias CanonicalTurnSegment = GeneratedProtocol.CanonicalTurnSegment
public typealias CanonicalDisplayArtifactKind = GeneratedProtocol.CanonicalDisplayArtifactKind
public typealias CanonicalDisplayMdxMode = GeneratedProtocol.CanonicalDisplayMdxMode
public typealias CanonicalDisplayArtifactCard = GeneratedProtocol.CanonicalDisplayArtifactCard
public typealias CanonicalProjectProposalStatus = GeneratedProtocol.CanonicalProjectProposalStatus
public typealias CanonicalProjectThreadProposalItemStatus = GeneratedProtocol.CanonicalProjectThreadProposalItemStatus
public typealias CanonicalProjectThreadProposalItem = GeneratedProtocol.CanonicalProjectThreadProposalItem
public typealias CanonicalProjectP2PMode = GeneratedProtocol.CanonicalProjectP2PMode
public typealias CanonicalProjectP2PApprovalStatus = GeneratedProtocol.CanonicalProjectP2PApprovalStatus
public typealias CanonicalProjectInline = GeneratedProtocol.CanonicalProjectInline
public typealias CanonicalDisplaySegment = GeneratedProtocol.CanonicalDisplaySegment
public typealias CanonicalTurn = GeneratedProtocol.CanonicalTurn
public typealias CanonicalLiveTurn = GeneratedProtocol.CanonicalLiveTurn
public typealias CanonicalAskCardState = GeneratedProtocol.CanonicalAskCardState
public typealias CanonicalAskCardOption = GeneratedProtocol.CanonicalAskCardOption
public typealias CanonicalAskCardQuestion = GeneratedProtocol.CanonicalAskCardQuestion
public typealias CanonicalAskCardQuestionRow = GeneratedProtocol.CanonicalAskCardQuestionRow
public typealias CanonicalAskCard = GeneratedProtocol.CanonicalAskCard
public typealias CanonicalTurnDiffLineKind = GeneratedProtocol.CanonicalTurnDiffLineKind
public typealias CanonicalTurnDiffLine = GeneratedProtocol.CanonicalTurnDiffLine
public typealias CanonicalTurnEditHunk = GeneratedProtocol.CanonicalTurnEditHunk
public typealias CanonicalTurnChangedFile = GeneratedProtocol.CanonicalTurnChangedFile
public typealias CanonicalTurnChangesSummary = GeneratedProtocol.CanonicalTurnChangesSummary
public typealias CanonicalSystemNotice = GeneratedProtocol.CanonicalSystemNotice

public typealias HerdrAskCardState = CanonicalAskCardState
public typealias HerdrAskCardOption = CanonicalAskCardOption
public typealias HerdrAskCardQuestion = CanonicalAskCardQuestion
public typealias HerdrAskCardQuestionRow = CanonicalAskCardQuestionRow
public typealias HerdrAskCardData = CanonicalAskCard
public typealias TurnEditHunk = CanonicalTurnEditHunk
public typealias TurnChangedFile = CanonicalTurnChangedFile
public typealias TurnChangesSummary = CanonicalTurnChangesSummary
public typealias TurnDiffPreviewLine = CanonicalTurnDiffLine

extension HerdrTranscriptCandidate: Identifiable {
    public var id: String { "\(engine):\(sessionId):\(path)" }
}

extension HerdrSlashCommand: Identifiable {
    public var id: String { "\(source.rawValue):\(name)" }
}

extension CanonicalStepItem: Identifiable {
    public var id: String {
        switch self {
        case .thought(let id, _), .commentary(let id, _), .tool(let id, _):
            id
        }
    }
}

extension CanonicalTurnSegment: Identifiable {
    public var id: String {
        switch self {
        case .steps(let id, _), .markdown(let id, _), .image(let id, _):
            id
        }
    }
}

extension CanonicalDisplaySegment: Identifiable {
    public var id: String {
        switch self {
        case .prose(let id, _, _),
             .code(let id, _, _, _),
             .mdx(let id, _, _, _),
             .artifactCard(let id, _),
             .projectInline(let id, _):
            id
        }
    }
}

extension CanonicalDisplayArtifactCard: Identifiable {
    public var id: String { artifactId }
}

extension CanonicalAskCard: Identifiable {}
extension CanonicalAskCardOption: Identifiable {
    public var id: String { label }
}
extension CanonicalAskCardQuestionRow: Identifiable {
    public var id: String { question.question }
}
extension CanonicalTurnEditHunk: Identifiable {}
extension CanonicalTurnChangedFile: Identifiable {
    public var id: String { path }
}
public extension CanonicalTurnChangesSummary {
    var isEmpty: Bool { files.isEmpty }
}

extension CanonicalTurn: Identifiable {}

public enum CanonicalTurnRenderSegment: Sendable, Equatable, Identifiable {
    case steps(id: String, group: CanonicalTurnStepGroup)
    case prose(id: String, markdown: String, hasMath: Bool? = nil)
    case code(id: String, lang: String, code: String, isClosed: Bool)
    case intelligentUi(id: String, source: String, isClosed: Bool, mode: VelaUiCompileMode = .fenced)
    case artifactCard(id: String, card: CanonicalArtifactCard)
    case projectInline(id: String, inline: CanonicalProjectInline)
    case image(id: String, image: OutputImage)

    public var id: String {
        switch self {
        case .steps(let id, _),
             .prose(let id, _, _),
             .code(let id, _, _, _),
             .intelligentUi(let id, _, _, _),
             .artifactCard(let id, _),
             .projectInline(let id, _),
             .image(let id, _):
            id
        }
    }

    public static func fromHostSegment(_ segment: CanonicalDisplaySegment) -> CanonicalTurnRenderSegment {
        switch segment {
        case .prose(let id, let markdown, let hasMath):
            return .prose(id: id, markdown: markdown, hasMath: hasMath)
        case .code(let id, let lang, let code, let isClosed):
            return .code(id: id, lang: lang, code: code, isClosed: isClosed)
        case .mdx(let id, let source, let mode, let isClosed):
            return .intelligentUi(
                id: id,
                source: source,
                isClosed: isClosed,
                mode: mode == .mdx ? .mdx : .fenced
            )
        case .artifactCard(let id, let wireCard):
            return .artifactCard(id: id, card: CanonicalArtifactCard(from: wireCard))
        case .projectInline(let id, let inline):
            return .projectInline(id: id, inline: inline)
        }
    }
}

public extension CanonicalTurn {
    /// Clean host-projected display text (e.g. stripped of single-turn UI contracts on user turns),
    /// gracefully falling back to `message.text` for legacy/offline turns.
    var resolvedDisplayText: String {
        displayText ?? message.text
    }

    /// Renders directly from host-projected `displaySegments` interleaved with `.steps` and `.image`,
    /// or gracefully falls back to plain prose for legacy/offline turns without duplicating host lexers.
    var renderSegments: [CanonicalTurnRenderSegment] {
        renderSegments(isStreaming: false)
    }

    /// Deduplicated tool calls collected from `segments` step groups and `message.tools`.
    var allToolCalls: [MessageToolCall] {
        var out: [MessageToolCall] = []
        var seen = Set<String>()
        for seg in segments {
            if case .steps(_, let group) = seg {
                for item in group.items {
                    if case .tool(_, let call) = item, seen.insert(call.id).inserted {
                        out.append(call)
                    }
                }
            }
        }
        for call in message.tools ?? [] where seen.insert(call.id).inserted {
            out.append(call)
        }
        return out
    }

    func renderSegments(isStreaming: Bool) -> [CanonicalTurnRenderSegment] {
        _ = isStreaming
        if let hostDisplaySegments = displaySegments {
            return interleaveHostDisplaySegments(hostDisplaySegments)
        }

        // Graceful degradation when `displaySegments` is absent (e.g. legacy or offline turns):
        // preserve steps, images, and plain markdown prose without running regex lexers.
        var result: [CanonicalTurnRenderSegment] = []
        for segment in segments {
            switch segment {
            case .steps(let segId, let group):
                result.append(.steps(id: segId, group: group))
            case .image(let segId, let image):
                result.append(.image(id: segId, image: image))
            case .markdown(let segId, let text):
                guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
                result.append(.prose(id: segId, markdown: text, hasMath: nil))
            }
        }
        if result.isEmpty {
            let fallbackText = resolvedDisplayText
            if !fallbackText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                result.append(.prose(id: "\(id):prose:0", markdown: fallbackText, hasMath: nil))
            }
        }
        return result
    }

    private func interleaveHostDisplaySegments(
        _ hostSegments: [CanonicalDisplaySegment]
    ) -> [CanonicalTurnRenderSegment] {
        var result: [CanonicalTurnRenderSegment] = []
        var consumed = Array(repeating: false, count: hostSegments.count)

        for segment in segments {
            switch segment {
            case .steps(let segId, let group):
                result.append(.steps(id: segId, group: group))
            case .image(let segId, let image):
                result.append(.image(id: segId, image: image))
            case .markdown(let segId, _):
                let directPrefix = "\(segId):"
                let oaPrefix = "oa:\(segId):"
                for idx in hostSegments.indices where !consumed[idx] {
                    let seg = hostSegments[idx]
                    if seg.id.hasPrefix(directPrefix) || seg.id.hasPrefix(oaPrefix) {
                        consumed[idx] = true
                        result.append(.fromHostSegment(seg))
                    }
                }
            }
        }

        for idx in hostSegments.indices where !consumed[idx] {
            result.append(.fromHostSegment(hostSegments[idx]))
        }
        return result
    }
}

public extension HerdrLivePreview {
    /// Renders directly from host-projected `displaySegments` when present, or falls back
    /// to plain prose without duplicating host MDX or code-fence lexers.
    var renderSegments: [CanonicalTurnRenderSegment] {
        if let hostSegments = displaySegments {
            return hostSegments.map { .fromHostSegment($0) }
        }
        guard let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return []
        }
        return [.prose(id: "live:\(terminal):\(turn):prose:0", markdown: text, hasMath: nil)]
    }
}

public extension CanonicalTurnStepGroup {
    var isRunning: Bool { runningCount > 0 }
    var hasError: Bool { errorCount > 0 }
}

public extension HerdrLocalizedSummary {
    /// Selects `zh` vs `en` matching `locale`, falling back to the non-empty sibling.
    func localizedText(for locale: Locale = .current) -> String? {
        let isChinese = locale.language.languageCode?.identifier.lowercased().hasPrefix("zh") == true
            || locale.identifier.lowercased().hasPrefix("zh")
        let preferred = (isChinese ? zh : en).trimmingCharacters(in: .whitespacesAndNewlines)
        if !preferred.isEmpty { return preferred }
        let fallback = (isChinese ? en : zh).trimmingCharacters(in: .whitespacesAndNewlines)
        return fallback.isEmpty ? nil : fallback
    }
}

// MARK: - Approvals

public typealias HerdrApprovalKind = GeneratedProtocol.HerdrApprovalKind
public typealias HerdrApprovalMode = GeneratedProtocol.HerdrApprovalMode
public typealias HerdrApprovalContext = GeneratedProtocol.HerdrApprovalContext
public typealias HerdrApprovalSubmit = GeneratedProtocol.HerdrApprovalSubmit
public typealias HerdrApprovalOption = GeneratedProtocol.HerdrApprovalOption
public typealias HerdrParsedApproval = GeneratedProtocol.HerdrParsedApproval
public typealias HerdrApprovalSnapshot = GeneratedProtocol.HerdrApprovalSnapshot
public typealias HerdrArbitratedState = GeneratedProtocol.HerdrArbitratedState
public typealias HerdrWatchSubagentInput = GeneratedProtocol.HerdrWatchSubagentInput
public typealias HerdrSubagentDetailState = GeneratedProtocol.HerdrSubagentDetailState
public typealias HerdrInteractionState = GeneratedProtocol.HerdrInteractionState

// MARK: - Wave A/B/C Parity Wire Typealiases (Rewind, Branch, Scheduled Send, Archive, Sleep, Search)

public typealias HerdrReadResult = GeneratedProtocol.HerdrReadResult
public typealias HerdrKeysResult = GeneratedProtocol.HerdrKeysResult
public typealias HerdrSleepState = GeneratedProtocol.HerdrSleepState
public typealias HerdrSleepTerminalResult = GeneratedProtocol.HerdrSleepTerminalResult
public typealias HerdrWakeTerminalResult = GeneratedProtocol.HerdrWakeTerminalResult
public typealias HerdrResumeTerminalResult = GeneratedProtocol.HerdrResumeTerminalResult
public typealias HerdrDisconnectedInfo = GeneratedProtocol.HerdrDisconnectedInfo
public typealias HerdrReconnectDisconnectedMode = GeneratedProtocol.HerdrReconnectDisconnectedMode
public typealias HerdrReconnectDisconnectedResult = GeneratedProtocol.HerdrReconnectDisconnectedResult
public typealias HerdrScheduledSend = GeneratedProtocol.HerdrScheduledSend
public typealias HerdrSetScheduledSendInput = GeneratedProtocol.HerdrSetScheduledSendInput
public typealias HerdrArchivedChatSource = GeneratedProtocol.HerdrArchivedChatSource
public typealias HerdrArchivedChat = GeneratedProtocol.HerdrArchivedChat
public typealias HerdrRewindMode = GeneratedProtocol.HerdrRewindMode
public typealias HerdrRewindCheckpointSource = GeneratedProtocol.HerdrRewindCheckpointSource
public typealias HerdrRewindFileStatus = GeneratedProtocol.HerdrRewindFileStatus
public typealias HerdrLineDiffOp = GeneratedProtocol.HerdrLineDiffOp
public typealias HerdrLineDiffRow = GeneratedProtocol.HerdrLineDiffRow
public typealias HerdrRewindFilePreview = GeneratedProtocol.HerdrRewindFilePreview
public typealias HerdrRewindPoint = GeneratedProtocol.HerdrRewindPoint
public typealias HerdrRewindInfo = GeneratedProtocol.HerdrRewindInfo
public typealias HerdrRewindPreview = GeneratedProtocol.HerdrRewindPreview
public typealias HerdrRewindInput = GeneratedProtocol.HerdrRewindInput
public typealias HerdrRewindErrorCode = GeneratedProtocol.HerdrRewindErrorCode
public typealias HerdrRewindResult = GeneratedProtocol.HerdrRewindResult
public typealias HerdrBranchMode = GeneratedProtocol.HerdrBranchMode
public typealias HerdrBranchInput = GeneratedProtocol.HerdrBranchInput
public typealias HerdrBranchErrorCode = GeneratedProtocol.HerdrBranchErrorCode
public typealias HerdrBranchResult = GeneratedProtocol.HerdrBranchResult
public typealias HerdrTranscriptSearchRole = GeneratedProtocol.HerdrTranscriptSearchRole
public typealias HerdrTranscriptSearchInput = GeneratedProtocol.HerdrTranscriptSearchInput
public typealias HerdrTranscriptSearchHit = GeneratedProtocol.HerdrTranscriptSearchHit
public typealias HerdrTranscriptSearchResult = GeneratedProtocol.HerdrTranscriptSearchResult
public typealias HerdrSnoozeReason = GeneratedProtocol.HerdrSnoozeReason
public typealias HerdrUsageLimitWindow = GeneratedProtocol.HerdrUsageLimitWindow
public typealias HerdrSnoozeState = GeneratedProtocol.HerdrSnoozeState
public typealias HerdrSnoozeTerminalInput = GeneratedProtocol.HerdrSnoozeTerminalInput
public typealias HerdrOngoingGoalStatus = GeneratedProtocol.HerdrOngoingGoalStatus
public typealias HerdrOngoingGoalCheck = GeneratedProtocol.HerdrOngoingGoalCheck
public typealias HerdrOngoingGoal = GeneratedProtocol.HerdrOngoingGoal
public typealias HerdrOngoingLoop = GeneratedProtocol.HerdrOngoingLoop
public typealias HerdrOngoingState = GeneratedProtocol.HerdrOngoingState
public typealias HerdrActiveSubagentKind = GeneratedProtocol.HerdrActiveSubagentKind
public typealias HerdrActiveSubagentEntry = GeneratedProtocol.HerdrActiveSubagentEntry
public typealias HerdrActiveSubagentsState = GeneratedProtocol.HerdrActiveSubagentsState
public typealias HerdrSubagentTranscriptStatus = GeneratedProtocol.HerdrSubagentTranscriptStatus
public typealias HerdrSubagentTranscriptInput = GeneratedProtocol.HerdrSubagentTranscriptInput
public typealias HerdrSubagentTranscriptResult = GeneratedProtocol.HerdrSubagentTranscriptResult

extension HerdrActiveSubagentEntry: Identifiable {}

extension HerdrArchivedChat: Identifiable {}
extension HerdrSnoozeState: Identifiable {
    public var id: String { terminal }
}
extension HerdrRewindPoint: Identifiable {}
extension HerdrRewindFilePreview: Identifiable {
    public var id: String { path }
}
extension HerdrTranscriptSearchHit: Identifiable {
    public var id: String { "\(terminal)::\(role.rawValue)::\(updatedAt)::\(snippet.prefix(32))" }
}

// MARK: - Side Chat (/btw)

public typealias HerdrSideChatVia = GeneratedProtocol.HerdrSideChatVia
public typealias HerdrSideChatErrorCode = GeneratedProtocol.HerdrSideChatErrorCode
public typealias HerdrSideChatAskResult = GeneratedProtocol.HerdrSideChatAskResult

// MARK: - Model / Effort / Mode Control

public typealias HerdrModelVia = GeneratedProtocol.HerdrModelVia
public typealias HerdrControlCapability = GeneratedProtocol.HerdrControlCapability
public typealias HerdrModelChoice = GeneratedProtocol.HerdrModelChoice
public typealias HerdrModeChoice = GeneratedProtocol.HerdrModeChoice
public typealias HerdrModelState = GeneratedProtocol.HerdrModelState

extension HerdrModelChoice: Identifiable {}
extension HerdrModeChoice: Identifiable {}

public extension HerdrModelState {
    typealias Capabilities = GeneratedProtocol.HerdrModelCapabilities
    typealias CurrentSelection = GeneratedProtocol.HerdrModelCurrentSelection
}
