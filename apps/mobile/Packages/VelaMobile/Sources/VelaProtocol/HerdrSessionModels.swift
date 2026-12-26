import Foundation

// MARK: - Transcript, Canonical Turn, Live Preview, Approval, Side Chat & Model Control (Generated Wire Types + Extensions)

public typealias HerdrTranscriptBinding = GeneratedProtocol.HerdrTranscriptBinding
public typealias HerdrTranscriptCandidate = GeneratedProtocol.HerdrTranscriptCandidate
public typealias HerdrContextUsage = GeneratedProtocol.HerdrContextUsage
public typealias HerdrSlashCommandSource = GeneratedProtocol.HerdrSlashCommandSource
public typealias HerdrSlashCommand = GeneratedProtocol.HerdrSlashCommand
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
    case markdown(id: String, text: String)
    case intelligentUi(id: String, source: String, isClosed: Bool, mode: VelaUiCompileMode = .fenced)
    case artifactCard(id: String, card: CanonicalArtifactCard)
    case image(id: String, image: OutputImage)

    public var id: String {
        switch self {
        case .steps(let id, _),
             .markdown(let id, _),
             .intelligentUi(let id, _, _, _),
             .artifactCard(let id, _),
             .image(let id, _):
            id
        }
    }
}

public extension CanonicalTurn {
    /// Expands host-projected `.markdown` segments into full-message MDX or interleaved
    /// `.markdown`, `.intelligentUi`, and safe native `.artifactCard` segments with stable per-turn IDs.
    var renderSegments: [CanonicalTurnRenderSegment] {
        renderSegments(isStreaming: false)
    }

    func renderSegments(
        isStreaming: Bool,
        mcpAppsByToolId: [String: McpAppToolMetadata] = [:]
    ) -> [CanonicalTurnRenderSegment] {
        var result: [CanonicalTurnRenderSegment] = []
        var mdIndex = 0
        var iuiIndex = 0
        var artifactIndex = 0
        for segment in segments {
            switch segment {
            case .steps(let segId, let group):
                result.append(.steps(id: segId, group: group))
            case .image(let segId, let image):
                result.append(.image(id: segId, image: image))
            case .markdown(_, let text):
                for part in VelaUiFenceSplitter.split(text, isStreaming: isStreaming) {
                    switch part {
                    case .markdown(let md):
                        for contentPart in ArtifactContentSplitter.split(
                            md,
                            baseId: "\(id):md:\(mdIndex)",
                            isStreaming: isStreaming
                        ) {
                            switch contentPart {
                            case .markdown(let safeMd):
                                result.append(.markdown(id: "\(id):md:\(mdIndex)", text: safeMd))
                                mdIndex += 1
                            case .artifactCard(let card):
                                let cardId = "\(id):art:\(artifactIndex)"
                                artifactIndex += 1
                                result.append(.artifactCard(id: cardId, card: card))
                            }
                        }
                    case .intelligentUi(let source, let isClosed, let mode):
                        result.append(
                            .intelligentUi(
                                id: "\(id):iui:\(iuiIndex)",
                                source: source,
                                isClosed: isClosed,
                                mode: mode
                            )
                        )
                        iuiIndex += 1
                    }
                }
            }
        }

        for card in ArtifactSessionExtractor.extractTurnArtifacts(from: self, mcpAppsByToolId: mcpAppsByToolId) {
            result.append(.artifactCard(id: card.artifactId, card: card))
        }
        return result
    }
}

public extension CanonicalTurnStepGroup {
    var isRunning: Bool { runningCount > 0 }
    var hasError: Bool { errorCount > 0 }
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
public typealias HerdrApprovalOption = GeneratedProtocol.HerdrApprovalOption
public typealias HerdrParsedApproval = GeneratedProtocol.HerdrParsedApproval
public typealias HerdrApprovalSnapshot = GeneratedProtocol.HerdrApprovalSnapshot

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
