import Foundation

// MARK: - Structured ChatMessage Models (`apps/desktop/src/shared/{bridge,images}.ts`)

public enum OutputImageRef: Codable, Sendable, Equatable {
    case message(messageId: String, part: Int, callId: String?, item: Int?)
    case native(messageId: String, callId: String, item: Int)
    case event(seq: Int, runId: String, callId: String, item: Int)
    case delivered(messageId: String, blobId: String, proof: String)

    enum CodingKeys: String, CodingKey {
        case kind, messageId, part, callId, item, seq, runId, blobId, proof
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "message":
            self = .message(
                messageId: try container.decode(String.self, forKey: .messageId),
                part: try container.decode(Int.self, forKey: .part),
                callId: try container.decodeIfPresent(String.self, forKey: .callId),
                item: try container.decodeIfPresent(Int.self, forKey: .item)
            )
        case "native":
            self = .native(
                messageId: try container.decode(String.self, forKey: .messageId),
                callId: try container.decode(String.self, forKey: .callId),
                item: try container.decode(Int.self, forKey: .item)
            )
        case "event":
            self = .event(
                seq: try container.decode(Int.self, forKey: .seq),
                runId: try container.decode(String.self, forKey: .runId),
                callId: try container.decode(String.self, forKey: .callId),
                item: try container.decode(Int.self, forKey: .item)
            )
        case "delivered":
            self = .delivered(
                messageId: try container.decode(String.self, forKey: .messageId),
                blobId: try container.decode(String.self, forKey: .blobId),
                proof: try container.decode(String.self, forKey: .proof)
            )
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .kind,
                in: container,
                debugDescription: "Unknown OutputImageRef kind '\(kind)'"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .message(let messageId, let part, let callId, let item):
            try container.encode("message", forKey: .kind)
            try container.encode(messageId, forKey: .messageId)
            try container.encode(part, forKey: .part)
            try container.encodeIfPresent(callId, forKey: .callId)
            try container.encodeIfPresent(item, forKey: .item)
        case .native(let messageId, let callId, let item):
            try container.encode("native", forKey: .kind)
            try container.encode(messageId, forKey: .messageId)
            try container.encode(callId, forKey: .callId)
            try container.encode(item, forKey: .item)
        case .event(let seq, let runId, let callId, let item):
            try container.encode("event", forKey: .kind)
            try container.encode(seq, forKey: .seq)
            try container.encode(runId, forKey: .runId)
            try container.encode(callId, forKey: .callId)
            try container.encode(item, forKey: .item)
        case .delivered(let messageId, let blobId, let proof):
            try container.encode("delivered", forKey: .kind)
            try container.encode(messageId, forKey: .messageId)
            try container.encode(blobId, forKey: .blobId)
            try container.encode(proof, forKey: .proof)
        }
    }
}

public struct OutputImage: Codable, Sendable, Equatable {
    public var name: String
    public var ref: OutputImageRef?
    public var width: Int?
    public var height: Int?

    public init(name: String, ref: OutputImageRef? = nil, width: Int? = nil, height: Int? = nil) {
        self.name = name
        self.ref = ref
        self.width = width
        self.height = height
    }
}

public enum ToolOutputBlock: Codable, Sendable, Equatable {
    case text(index: Int, text: String)
    case image(index: Int, image: OutputImage)

    enum CodingKeys: String, CodingKey {
        case type, index, text, image
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        let index = try container.decode(Int.self, forKey: .index)
        switch type {
        case "text":
            self = .text(index: index, text: try container.decode(String.self, forKey: .text))
        case "image":
            self = .image(index: index, image: try container.decode(OutputImage.self, forKey: .image))
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .type,
                in: container,
                debugDescription: "Unknown ToolOutputBlock type '\(type)'"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .text(let index, let text):
            try container.encode("text", forKey: .type)
            try container.encode(index, forKey: .index)
            try container.encode(text, forKey: .text)
        case .image(let index, let image):
            try container.encode("image", forKey: .type)
            try container.encode(index, forKey: .index)
            try container.encode(image, forKey: .image)
        }
    }
}

public struct MessageToolCall: Codable, Sendable, Equatable, Identifiable {
    public enum Status: String, Codable, Sendable, Equatable {
        case pending
        case running
        case done
        case error
    }

    public var id: String
    public var name: String
    public var input: AnyJSON?
    public var output: String?
    public var resultBlocks: [ToolOutputBlock]?
    public var isError: Bool?
    public var durationMs: Double?
    public var status: Status

    public init(
        id: String,
        name: String,
        input: AnyJSON? = nil,
        output: String? = nil,
        resultBlocks: [ToolOutputBlock]? = nil,
        isError: Bool? = nil,
        durationMs: Double? = nil,
        status: Status
    ) {
        self.id = id
        self.name = name
        self.input = input
        self.output = output
        self.resultBlocks = resultBlocks
        self.isError = isError
        self.durationMs = durationMs
        self.status = status
    }
}

public enum ReplyBlock: Codable, Sendable, Equatable {
    case text(text: String, index: Int?, commentary: Bool?)
    case thinking(text: String, index: Int?, commentary: Bool?)
    case tool(id: String, index: Int?)
    case image(image: OutputImage, index: Int)

    enum CodingKeys: String, CodingKey {
        case type, text, index, commentary, id, image
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        switch type {
        case "text":
            self = .text(
                text: try container.decode(String.self, forKey: .text),
                index: try container.decodeIfPresent(Int.self, forKey: .index),
                commentary: try container.decodeIfPresent(Bool.self, forKey: .commentary)
            )
        case "thinking":
            self = .thinking(
                text: try container.decode(String.self, forKey: .text),
                index: try container.decodeIfPresent(Int.self, forKey: .index),
                commentary: try container.decodeIfPresent(Bool.self, forKey: .commentary)
            )
        case "tool":
            self = .tool(
                id: try container.decode(String.self, forKey: .id),
                index: try container.decodeIfPresent(Int.self, forKey: .index)
            )
        case "image":
            self = .image(
                image: try container.decode(OutputImage.self, forKey: .image),
                index: try container.decode(Int.self, forKey: .index)
            )
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .type,
                in: container,
                debugDescription: "Unknown ReplyBlock type '\(type)'"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .text(let text, let index, let commentary):
            try container.encode("text", forKey: .type)
            try container.encode(text, forKey: .text)
            try container.encodeIfPresent(index, forKey: .index)
            try container.encodeIfPresent(commentary, forKey: .commentary)
        case .thinking(let text, let index, let commentary):
            try container.encode("thinking", forKey: .type)
            try container.encode(text, forKey: .text)
            try container.encodeIfPresent(index, forKey: .index)
            try container.encodeIfPresent(commentary, forKey: .commentary)
        case .tool(let id, let index):
            try container.encode("tool", forKey: .type)
            try container.encode(id, forKey: .id)
            try container.encodeIfPresent(index, forKey: .index)
        case .image(let image, let index):
            try container.encode("image", forKey: .type)
            try container.encode(image, forKey: .image)
            try container.encode(index, forKey: .index)
        }
    }
}

public enum UserImage: Codable, Sendable, Equatable {
    case original(name: String)
    case retained(name: String)
    case draft(name: String, preview: String)

    enum CodingKeys: String, CodingKey {
        case source, name, preview
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let source = try container.decode(String.self, forKey: .source)
        let name = try container.decode(String.self, forKey: .name)
        switch source {
        case "original":
            self = .original(name: name)
        case "retained":
            self = .retained(name: name)
        case "draft":
            self = .draft(name: name, preview: try container.decode(String.self, forKey: .preview))
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .source,
                in: container,
                debugDescription: "Unknown UserImage source '\(source)'"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .original(let name):
            try container.encode("original", forKey: .source)
            try container.encode(name, forKey: .name)
        case .retained(let name):
            try container.encode("retained", forKey: .source)
            try container.encode(name, forKey: .name)
        case .draft(let name, let preview):
            try container.encode("draft", forKey: .source)
            try container.encode(name, forKey: .name)
            try container.encode(preview, forKey: .preview)
        }
    }
}

public struct ChatMessage: Codable, Sendable, Equatable, Identifiable {
    public enum Role: String, Codable, Sendable, Equatable {
        case user
        case assistant
        case system
    }

    public struct NativePart: Codable, Sendable, Equatable {
        public var runId: String
        public var final: Bool
        public var messageIds: [String]?

        public init(runId: String, final: Bool, messageIds: [String]? = nil) {
            self.runId = runId
            self.final = final
            self.messageIds = messageIds
        }
    }

    public var images: [UserImage]?
    public var id: String
    public var runId: String?
    public var blocks: [ReplyBlock]?
    public var sessionId: String
    public var role: Role
    public var text: String
    public var createdAt: String
    public var senderName: String?
    public var postedByApp: Bool?
    public var clientMessageId: String?
    public var clientMessageIds: [String]?
    public var nativePart: NativePart?
    public var thinking: String?
    public var tools: [MessageToolCall]?
    public var durationMs: Double?
    public var sourceMessageId: String?
    public var sourceRunId: String?

    public init(
        id: String,
        sessionId: String,
        role: Role,
        text: String,
        createdAt: String,
        images: [UserImage]? = nil,
        runId: String? = nil,
        blocks: [ReplyBlock]? = nil,
        senderName: String? = nil,
        postedByApp: Bool? = nil,
        clientMessageId: String? = nil,
        clientMessageIds: [String]? = nil,
        nativePart: NativePart? = nil,
        thinking: String? = nil,
        tools: [MessageToolCall]? = nil,
        durationMs: Double? = nil,
        sourceMessageId: String? = nil,
        sourceRunId: String? = nil
    ) {
        self.images = images
        self.id = id
        self.runId = runId
        self.blocks = blocks
        self.sessionId = sessionId
        self.role = role
        self.text = text
        self.createdAt = createdAt
        self.senderName = senderName
        self.postedByApp = postedByApp
        self.clientMessageId = clientMessageId
        self.clientMessageIds = clientMessageIds
        self.nativePart = nativePart
        self.thinking = thinking
        self.tools = tools
        self.durationMs = durationMs
        self.sourceMessageId = sourceMessageId
        self.sourceRunId = sourceRunId
    }
}
