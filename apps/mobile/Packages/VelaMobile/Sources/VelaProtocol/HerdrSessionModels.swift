import Foundation

// MARK: - Transcript, Canonical Turn, Live Preview, Approval, Side Chat & Model Control (Generated Wire Types + Extensions)

public typealias HerdrTranscriptBinding = GeneratedProtocol.HerdrTranscriptBinding
public typealias HerdrTranscriptCandidate = GeneratedProtocol.HerdrTranscriptCandidate
public typealias HerdrContextUsage = GeneratedProtocol.HerdrContextUsage
public typealias HerdrSlashCommandSource = GeneratedProtocol.HerdrSlashCommandSource
public typealias HerdrSlashCommand = GeneratedProtocol.HerdrSlashCommand
public typealias HerdrLivePreviewPhase = GeneratedProtocol.HerdrLivePreviewPhase
public typealias HerdrLivePreview = GeneratedProtocol.HerdrLivePreview
public typealias HerdrGeneratedTranscriptState = GeneratedProtocol.HerdrTranscriptState
public typealias CanonicalStepItem = GeneratedProtocol.CanonicalStepItem
public typealias CanonicalTurnStepGroup = GeneratedProtocol.CanonicalTurnStepGroup
public typealias CanonicalTurnSegment = GeneratedProtocol.CanonicalTurnSegment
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

extension CanonicalTurn: Identifiable {}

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
        error: String? = nil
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
