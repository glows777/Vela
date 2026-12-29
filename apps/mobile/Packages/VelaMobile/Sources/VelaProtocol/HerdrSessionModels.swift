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
public typealias HerdrLivePreviewPhase = GeneratedProtocol.HerdrLivePreviewPhase
public typealias HerdrLivePreviewSource = GeneratedProtocol.HerdrLivePreviewSource
public typealias HerdrLivePreview = GeneratedProtocol.HerdrLivePreview
public typealias HerdrGeneratedTranscriptState = GeneratedProtocol.HerdrTranscriptState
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

    func renderSegments(
        isStreaming: Bool,
        mcpAppsByToolId: [String: McpAppToolMetadata] = [:]
    ) -> [CanonicalTurnRenderSegment] {
        _ = isStreaming
        if let hostDisplaySegments = displaySegments {
            return interleaveHostDisplaySegments(hostDisplaySegments)
        }

        // Legacy/offline fallback when the host did not attach `displaySegments`:
        // preserve steps, images, and raw markdown prose without duplicating MDX/fence lexers.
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
        for card in ArtifactSessionExtractor.extractTurnArtifacts(from: self, mcpAppsByToolId: mcpAppsByToolId) {
            result.append(.artifactCard(id: card.artifactId, card: card))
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

public struct HerdrTranscriptState<Message: Codable & Sendable>: Codable, Sendable {
    public var terminal: String
    public var binding: HerdrTranscriptBinding
    public var messages: [Message]
    public var canonicalTurns: [CanonicalTurn]?
    public var liveTurn: CanonicalLiveTurn?
    public var model: String?
    public var sessionTitle: String?
    public var effort: String?
    public var permissionMode: String?
    public var contextUsage: HerdrContextUsage?
    public var hasEarlier: Bool
    public var totalLines: Int
    public var backgroundRefresh: Bool?
    public var error: String?
    /// Best-effort SEP-1865 MCP App metadata extracted from wire `tools[].mcpApp` fields
    /// without mutating generated `HerdrProtocol.generated.swift`.
    public var mcpAppsByToolId: [String: McpAppToolMetadata]

    private enum CodingKeys: String, CodingKey {
        case terminal
        case binding
        case messages
        case canonicalTurns
        case liveTurn
        case model
        case sessionTitle
        case effort
        case permissionMode
        case contextUsage
        case hasEarlier
        case totalLines
        case backgroundRefresh
        case error
    }

    private struct RawToolMcpProbe: Decodable {
        let id: String?
        let mcpApp: McpAppToolMetadata?
    }

    private struct RawMessageToolsProbe: Decodable {
        let tools: [RawToolMcpProbe]?
    }

    private struct RawStepItemProbe: Decodable {
        let tool: RawToolMcpProbe?
    }

    private struct RawStepGroupProbe: Decodable {
        let items: [RawStepItemProbe]?
    }

    private struct RawSegmentProbe: Decodable {
        let group: RawStepGroupProbe?
    }

    private struct RawCanonicalTurnProbe: Decodable {
        let message: RawMessageToolsProbe?
        let segments: [RawSegmentProbe]?
    }

    public init(
        terminal: String,
        binding: HerdrTranscriptBinding,
        messages: [Message],
        canonicalTurns: [CanonicalTurn]? = nil,
        liveTurn: CanonicalLiveTurn? = nil,
        model: String? = nil,
        sessionTitle: String? = nil,
        effort: String? = nil,
        permissionMode: String? = nil,
        contextUsage: HerdrContextUsage? = nil,
        hasEarlier: Bool = false,
        totalLines: Int = 0,
        backgroundRefresh: Bool? = nil,
        error: String? = nil,
        mcpAppsByToolId: [String: McpAppToolMetadata] = [:]
    ) {
        self.terminal = terminal
        self.binding = binding
        self.messages = messages
        self.canonicalTurns = canonicalTurns
        self.liveTurn = liveTurn
        self.model = model
        self.sessionTitle = sessionTitle
        self.effort = effort
        self.permissionMode = permissionMode
        self.contextUsage = contextUsage
        self.hasEarlier = hasEarlier
        self.totalLines = totalLines
        self.backgroundRefresh = backgroundRefresh
        self.error = error
        self.mcpAppsByToolId = mcpAppsByToolId
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.terminal = try container.decode(String.self, forKey: .terminal)
        self.binding = try container.decode(HerdrTranscriptBinding.self, forKey: .binding)
        self.messages = try container.decode([Message].self, forKey: .messages)
        self.canonicalTurns = try container.decodeIfPresent([CanonicalTurn].self, forKey: .canonicalTurns)
        self.liveTurn = try container.decodeIfPresent(CanonicalLiveTurn.self, forKey: .liveTurn)
        self.model = try container.decodeIfPresent(String.self, forKey: .model)
        self.sessionTitle = try container.decodeIfPresent(String.self, forKey: .sessionTitle)
        self.effort = try container.decodeIfPresent(String.self, forKey: .effort)
        self.permissionMode = try container.decodeIfPresent(String.self, forKey: .permissionMode)
        self.contextUsage = try container.decodeIfPresent(HerdrContextUsage.self, forKey: .contextUsage)
        self.hasEarlier = try container.decodeIfPresent(Bool.self, forKey: .hasEarlier) ?? false
        self.totalLines = try container.decodeIfPresent(Int.self, forKey: .totalLines) ?? 0
        self.backgroundRefresh = try container.decodeIfPresent(Bool.self, forKey: .backgroundRefresh)
        self.error = try container.decodeIfPresent(String.self, forKey: .error)

        var discoveredMcpApps: [String: McpAppToolMetadata] = [:]
        if let rawMsgs = try? container.decodeIfPresent([RawMessageToolsProbe].self, forKey: .messages) {
            for msg in rawMsgs {
                for tool in msg.tools ?? [] {
                    if let id = tool.id, let meta = tool.mcpApp {
                        discoveredMcpApps[id] = meta
                    }
                }
            }
        }
        if let rawTurns = try? container.decodeIfPresent([RawCanonicalTurnProbe].self, forKey: .canonicalTurns) {
            for turn in rawTurns {
                for tool in turn.message?.tools ?? [] {
                    if let id = tool.id, let meta = tool.mcpApp {
                        discoveredMcpApps[id] = meta
                    }
                }
                for seg in turn.segments ?? [] {
                    for item in seg.group?.items ?? [] {
                        if let tool = item.tool, let id = tool.id, let meta = tool.mcpApp {
                            discoveredMcpApps[id] = meta
                        }
                    }
                }
            }
        }
        self.mcpAppsByToolId = discoveredMcpApps
    }
}

extension HerdrTranscriptState: Equatable where Message: Equatable {}

// MARK: - Approvals

public typealias HerdrApprovalKind = GeneratedProtocol.HerdrApprovalKind
public typealias HerdrApprovalMode = GeneratedProtocol.HerdrApprovalMode
public typealias HerdrApprovalContext = GeneratedProtocol.HerdrApprovalContext
public typealias HerdrApprovalSubmit = GeneratedProtocol.HerdrApprovalSubmit
public typealias HerdrApprovalOption = GeneratedProtocol.HerdrApprovalOption
public typealias HerdrParsedApproval = GeneratedProtocol.HerdrParsedApproval
public typealias HerdrApprovalSnapshot = GeneratedProtocol.HerdrApprovalSnapshot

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
