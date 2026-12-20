import Foundation

// MARK: - Transcript, Live Preview, Approval, Side Chat, Model Control & ChatMessage
// Matches `apps/desktop/src/shared/{herdr,herdr-model,bridge,images}.ts`.

public enum HerdrTranscriptBinding: Codable, Sendable, Equatable {
    case file(engine: String, sessionId: String, source: String)
    case velaRPC(engine: String, sessionId: String, source: String)
    case pending(engine: String, sessionId: String?, reason: String)
    case unbound(engine: String, reason: String)

    enum CodingKeys: String, CodingKey {
        case kind
        case engine
        case sessionId
        case source
        case reason
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "file":
            self = .file(
                engine: try container.decode(String.self, forKey: .engine),
                sessionId: try container.decode(String.self, forKey: .sessionId),
                source: try container.decode(String.self, forKey: .source)
            )
        case "vela-rpc":
            self = .velaRPC(
                engine: try container.decode(String.self, forKey: .engine),
                sessionId: try container.decode(String.self, forKey: .sessionId),
                source: try container.decode(String.self, forKey: .source)
            )
        case "pending":
            self = .pending(
                engine: try container.decode(String.self, forKey: .engine),
                sessionId: try container.decodeIfPresent(String.self, forKey: .sessionId),
                reason: try container.decode(String.self, forKey: .reason)
            )
        case "unbound":
            self = .unbound(
                engine: try container.decode(String.self, forKey: .engine),
                reason: try container.decode(String.self, forKey: .reason)
            )
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .kind,
                in: container,
                debugDescription: "Unknown HerdrTranscriptBinding kind '\(kind)'"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .file(let engine, let sessionId, let source):
            try container.encode("file", forKey: .kind)
            try container.encode(engine, forKey: .engine)
            try container.encode(sessionId, forKey: .sessionId)
            try container.encode(source, forKey: .source)
        case .velaRPC(let engine, let sessionId, let source):
            try container.encode("vela-rpc", forKey: .kind)
            try container.encode(engine, forKey: .engine)
            try container.encode(sessionId, forKey: .sessionId)
            try container.encode(source, forKey: .source)
        case .pending(let engine, let sessionId, let reason):
            try container.encode("pending", forKey: .kind)
            try container.encode(engine, forKey: .engine)
            try container.encodeIfPresent(sessionId, forKey: .sessionId)
            try container.encode(reason, forKey: .reason)
        case .unbound(let engine, let reason):
            try container.encode("unbound", forKey: .kind)
            try container.encode(engine, forKey: .engine)
            try container.encode(reason, forKey: .reason)
        }
    }
}

public struct HerdrTranscriptCandidate: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(engine):\(sessionId):\(path)" }
    public var engine: String
    public var sessionId: String
    public var path: String
    public var title: String?
    public var updatedAtMs: Double?

    public init(
        engine: String,
        sessionId: String,
        path: String,
        title: String? = nil,
        updatedAtMs: Double? = nil
    ) {
        self.engine = engine
        self.sessionId = sessionId
        self.path = path
        self.title = title
        self.updatedAtMs = updatedAtMs
    }
}

public struct HerdrContextUsage: Codable, Sendable, Equatable {
    public var usedTokens: Int
    public var maxTokens: Int?
    public var percent: Double?

    public init(usedTokens: Int, maxTokens: Int?, percent: Double?) {
        self.usedTokens = usedTokens
        self.maxTokens = maxTokens
        self.percent = percent
    }
}

public enum HerdrSlashCommandSource: String, Codable, Sendable, Equatable {
    case builtin
    case skill
    case prompt
}

public struct HerdrSlashCommand: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(source.rawValue):\(name)" }
    public var name: String
    public var description: String
    public var source: HerdrSlashCommandSource
    public var opensTerminal: Bool?

    public init(
        name: String,
        description: String,
        source: HerdrSlashCommandSource,
        opensTerminal: Bool? = nil
    ) {
        self.name = name
        self.description = description
        self.source = source
        self.opensTerminal = opensTerminal
    }
}

public enum HerdrLivePreviewPhase: String, Codable, Sendable, Equatable {
    case streaming
    case settling
}

public struct HerdrLivePreview: Codable, Sendable, Equatable {
    public var terminal: String
    public var engine: String
    public var text: String?
    public var thinking: String?
    public var phase: HerdrLivePreviewPhase
    public var baseTotalLines: Int
    public var baseLastMessageId: String?
    public var turn: Int
    public var updatedAt: Int64

    public init(
        terminal: String,
        engine: String,
        text: String?,
        thinking: String? = nil,
        phase: HerdrLivePreviewPhase,
        baseTotalLines: Int,
        baseLastMessageId: String?,
        turn: Int,
        updatedAt: Int64
    ) {
        self.terminal = terminal
        self.engine = engine
        self.text = text
        self.thinking = thinking
        self.phase = phase
        self.baseTotalLines = baseTotalLines
        self.baseLastMessageId = baseLastMessageId
        self.turn = turn
        self.updatedAt = updatedAt
    }
}

public struct HerdrTranscriptState<Message: Codable & Sendable>: Codable, Sendable {
    public var terminal: String
    public var binding: HerdrTranscriptBinding
    public var messages: [Message]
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

public enum HerdrApprovalKind: String, Codable, Sendable, Equatable {
    case permission
    case question
    case auth
}

public enum HerdrApprovalMode: String, Codable, Sendable, Equatable {
    case numbered
    case confirm
    case textInput = "text-input"
    case inlineTerminal = "inline-terminal"
}

public struct HerdrApprovalOption: Codable, Sendable, Equatable {
    public var label: String
    public var keys: [String]
    public var primary: Bool?

    public init(label: String, keys: [String], primary: Bool? = nil) {
        self.label = label
        self.keys = keys
        self.primary = primary
    }
}

public struct HerdrParsedApproval: Codable, Sendable, Equatable {
    public var kind: HerdrApprovalKind
    public var mode: HerdrApprovalMode
    public var title: String
    public var screen: String
    public var options: [HerdrApprovalOption]?

    public init(
        kind: HerdrApprovalKind,
        mode: HerdrApprovalMode,
        title: String,
        screen: String,
        options: [HerdrApprovalOption]? = nil
    ) {
        self.kind = kind
        self.mode = mode
        self.title = title
        self.screen = screen
        self.options = options
    }
}

public struct HerdrApprovalSnapshot: Codable, Sendable, Equatable {
    public var address: String
    public var foregroundPid: Int?
    public var turn: Int
    public var statusKind: HerdrApprovalKind?
    public var parsed: HerdrParsedApproval
    public var observedAtMs: Int64

    public init(
        address: String,
        foregroundPid: Int?,
        turn: Int,
        statusKind: HerdrApprovalKind?,
        parsed: HerdrParsedApproval,
        observedAtMs: Int64
    ) {
        self.address = address
        self.foregroundPid = foregroundPid
        self.turn = turn
        self.statusKind = statusKind
        self.parsed = parsed
        self.observedAtMs = observedAtMs
    }
}

// MARK: - Side Chat (/btw)

public enum HerdrSideChatVia: String, Codable, Sendable, Equatable {
    case fork
    case native
    case summary
}

public enum HerdrSideChatErrorCode: String, Codable, Sendable, Equatable {
    case unsupported = "side_question_unsupported"
    case noConversation = "side_question_no_conversation"
    case busy = "side_question_busy"
    case invalid = "side_question_invalid"
    case gone = "side_question_gone"
    case cancelled = "side_question_cancelled"
    case timeout = "side_question_timeout"
    case failed = "side_question_failed"
}

public enum HerdrSideChatAskResult: Codable, Sendable, Equatable {
    case ok(answer: String, via: HerdrSideChatVia, thread: String?)
    case error(code: HerdrSideChatErrorCode, message: String)

    enum CodingKeys: String, CodingKey {
        case ok
        case answer
        case via
        case thread
        case code
        case message
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let ok = try container.decode(Bool.self, forKey: .ok)
        if ok {
            self = .ok(
                answer: try container.decode(String.self, forKey: .answer),
                via: try container.decode(HerdrSideChatVia.self, forKey: .via),
                thread: try container.decodeIfPresent(String.self, forKey: .thread)
            )
        } else {
            self = .error(
                code: try container.decode(HerdrSideChatErrorCode.self, forKey: .code),
                message: try container.decode(String.self, forKey: .message)
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .ok(let answer, let via, let thread):
            try container.encode(true, forKey: .ok)
            try container.encode(answer, forKey: .answer)
            try container.encode(via, forKey: .via)
            try container.encode(thread, forKey: .thread)
        case .error(let code, let message):
            try container.encode(false, forKey: .ok)
            try container.encode(code, forKey: .code)
            try container.encode(message, forKey: .message)
        }
    }
}

// MARK: - Model / Effort / Mode Control

public enum HerdrModelVia: String, Codable, Sendable, Equatable {
    case claude
    case agy
    case pi
    case codex
    case vela
}

public enum HerdrControlCapability: String, Codable, Sendable, Equatable {
    case live
    case terminalOnly = "terminal_only"
    case unsupported
}

public struct HerdrModelChoice: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var label: String
    public var efforts: [String]?
    public var defaultEffort: String?

    public init(id: String, label: String, efforts: [String]? = nil, defaultEffort: String? = nil) {
        self.id = id
        self.label = label
        self.efforts = efforts
        self.defaultEffort = defaultEffort
    }
}

public struct HerdrModeChoice: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var label: String

    public init(id: String, label: String) {
        self.id = id
        self.label = label
    }
}

public struct HerdrModelState: Codable, Sendable, Equatable {
    public struct Capabilities: Codable, Sendable, Equatable {
        public var model: HerdrControlCapability
        public var effort: HerdrControlCapability
        public var mode: HerdrControlCapability

        public init(
            model: HerdrControlCapability,
            effort: HerdrControlCapability,
            mode: HerdrControlCapability
        ) {
            self.model = model
            self.effort = effort
            self.mode = mode
        }
    }

    public struct CurrentSelection: Codable, Sendable, Equatable {
        public var model: String?
        public var effort: String?
        public var mode: String?

        public init(model: String?, effort: String?, mode: String?) {
            self.model = model
            self.effort = effort
            self.mode = mode
        }
    }

    public var terminal: String
    public var via: HerdrModelVia
    public var binding: String
    public var capabilities: Capabilities
    public var models: [HerdrModelChoice]
    public var efforts: [String]
    public var defaultEffort: String?
    public var modes: [HerdrModeChoice]
    public var current: CurrentSelection
    public var persistsDefault: Bool?
    public var terminalHint: String?
    public var error: String?

    public init(
        terminal: String,
        via: HerdrModelVia,
        binding: String,
        capabilities: Capabilities,
        models: [HerdrModelChoice],
        efforts: [String],
        defaultEffort: String? = nil,
        modes: [HerdrModeChoice],
        current: CurrentSelection,
        persistsDefault: Bool? = nil,
        terminalHint: String? = nil,
        error: String? = nil
    ) {
        self.terminal = terminal
        self.via = via
        self.binding = binding
        self.capabilities = capabilities
        self.models = models
        self.efforts = efforts
        self.defaultEffort = defaultEffort
        self.modes = modes
        self.current = current
        self.persistsDefault = persistsDefault
        self.terminalHint = terminalHint
        self.error = error
    }
}
