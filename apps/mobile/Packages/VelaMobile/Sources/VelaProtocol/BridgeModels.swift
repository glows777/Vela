import Foundation

// MARK: - Host Bridge Protocol Models (Generated Wire Types + Swift Extensions)

public typealias BridgeHealthResponse = GeneratedProtocol.BridgeHealthResponse
public typealias BridgeInfo = GeneratedProtocol.BridgeInfo
public typealias BridgeNotificationSettings = GeneratedProtocol.BridgeNotificationSettings
public typealias BridgeRequestScope = GeneratedProtocol.BridgeRequestScope
public typealias BridgeErrorCode = GeneratedProtocol.BridgeErrorCode
public typealias BridgeTestNotificationTarget = GeneratedProtocol.BridgeTestNotificationTarget
public typealias BridgeTestNotificationError = GeneratedProtocol.BridgeTestNotificationError
public typealias BridgeTestNotificationResult = GeneratedProtocol.BridgeTestNotificationResult

public extension BridgeNotificationSettings {
    static let defaults = BridgeNotificationSettings(
        barkEnabled: false,
        barkUrl: nil,
        barkGroup: "Vela",
        larkEnabled: false,
        larkWebhookUrl: nil,
        notifyOnBlocked: true,
        notifyOnTurnComplete: true
    )
}

/// Forward-compatible error payload preserving open `code: String` with typed `canonicalCode`.
public struct BridgeErrorPayload: Codable, Sendable, Equatable {
    public var code: String
    public var message: String
    public var status: Int?
    public var conflictCode: String?
    public var p2pCode: String?
    public var reason: String?

    public var canonicalCode: BridgeErrorCode? {
        BridgeErrorCode(rawValue: code)
    }

    public var isConflict: Bool {
        status == 409 || conflictCode == "approval_conflict"
    }

    public init(
        code: String,
        message: String,
        status: Int? = nil,
        conflictCode: String? = nil,
        p2pCode: String? = nil,
        reason: String? = nil
    ) {
        self.code = code
        self.message = message
        self.status = status
        self.conflictCode = conflictCode
        self.p2pCode = p2pCode
        self.reason = reason
    }
}

public enum BridgeNotificationChannel: String, Codable, Sendable, Equatable {
    case bark
    case lark
    case all
}

/// Patch value for nullable string settings (`omit` leaves unchanged, `clear` sends `null`, `set` sends value).
public enum BridgeNullablePatch<Value: Codable & Sendable & Equatable>: Sendable, Equatable {
    case omit
    case set(Value)
    case clear
}

public struct BridgeNotificationSettingsPatch: Encodable, Sendable, Equatable {
    public var barkEnabled: Bool?
    public var barkUrl: BridgeNullablePatch<String>
    public var barkGroup: BridgeNullablePatch<String>
    public var larkEnabled: Bool?
    public var larkWebhookUrl: BridgeNullablePatch<String>
    public var notifyOnBlocked: Bool?
    public var notifyOnTurnComplete: Bool?

    public init(
        barkEnabled: Bool? = nil,
        barkUrl: BridgeNullablePatch<String> = .omit,
        barkGroup: BridgeNullablePatch<String> = .omit,
        larkEnabled: Bool? = nil,
        larkWebhookUrl: BridgeNullablePatch<String> = .omit,
        notifyOnBlocked: Bool? = nil,
        notifyOnTurnComplete: Bool? = nil
    ) {
        self.barkEnabled = barkEnabled
        self.barkUrl = barkUrl
        self.barkGroup = barkGroup
        self.larkEnabled = larkEnabled
        self.larkWebhookUrl = larkWebhookUrl
        self.notifyOnBlocked = notifyOnBlocked
        self.notifyOnTurnComplete = notifyOnTurnComplete
    }

    enum CodingKeys: String, CodingKey {
        case barkEnabled
        case barkUrl
        case barkGroup
        case larkEnabled
        case larkWebhookUrl
        case notifyOnBlocked
        case notifyOnTurnComplete
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(barkEnabled, forKey: .barkEnabled)
        try encodeNullable(barkUrl, forKey: .barkUrl, in: &container)
        try encodeNullable(barkGroup, forKey: .barkGroup, in: &container)
        try container.encodeIfPresent(larkEnabled, forKey: .larkEnabled)
        try encodeNullable(larkWebhookUrl, forKey: .larkWebhookUrl, in: &container)
        try container.encodeIfPresent(notifyOnBlocked, forKey: .notifyOnBlocked)
        try container.encodeIfPresent(notifyOnTurnComplete, forKey: .notifyOnTurnComplete)
    }

    private func encodeNullable(
        _ field: BridgeNullablePatch<String>,
        forKey key: CodingKeys,
        in container: inout KeyedEncodingContainer<CodingKeys>
    ) throws {
        switch field {
        case .omit:
            break
        case .set(let value):
            try container.encode(value, forKey: key)
        case .clear:
            try container.encodeNil(forKey: key)
        }
    }
}

/// Locked `scope: "bridge"` RPC requests.
public enum BridgeScopeRequest: Encodable, Sendable, Equatable {
    case getBridgeInfo
    case getNotificationSettings
    case saveNotificationSettings(patch: BridgeNotificationSettingsPatch)
    case testNotification(channel: BridgeNotificationChannel? = nil)

    enum CodingKeys: String, CodingKey {
        case method
        case patch
        case channel
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .getBridgeInfo:
            try container.encode("getBridgeInfo", forKey: .method)
        case .getNotificationSettings:
            try container.encode("getNotificationSettings", forKey: .method)
        case .saveNotificationSettings(let patch):
            try container.encode("saveNotificationSettings", forKey: .method)
            try container.encode(patch, forKey: .patch)
        case .testNotification(let channel):
            try container.encode("testNotification", forKey: .method)
            try container.encodeIfPresent(channel, forKey: .channel)
        }
    }
}

/// Locked `scope: "ui"` RPC requests matching `apps/desktop/src/bridge/intelligent-ui.ts`.
public enum UIScopeRequest: Encodable, Sendable, Equatable {
    case compile(
        source: String,
        streaming: Bool = false,
        includeRuntime: Bool = false,
        mode: VelaUiCompileMode = .fenced,
        ptySoftWrap: Bool = false
    )

    enum CodingKeys: String, CodingKey {
        case method
        case source
        case streaming
        case includeRuntime
        case mode
        case ptySoftWrap
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .compile(let source, let streaming, let includeRuntime, let mode, let ptySoftWrap):
            try container.encode("compile", forKey: .method)
            try container.encode(source, forKey: .source)
            try container.encode(streaming, forKey: .streaming)
            if includeRuntime {
                try container.encode(true, forKey: .includeRuntime)
            }
            if mode != .fenced {
                try container.encode(mode, forKey: .mode)
            }
            if ptySoftWrap {
                try container.encode(true, forKey: .ptySoftWrap)
            }
        }
    }
}

public typealias HerdrAttachMode = GeneratedProtocol.HerdrAttachMode

/// JSON-only attach events (binary PTY `data` frames are excluded from JSON Schema codegen).
public enum HerdrAttachEvent: Codable, Sendable, Equatable {
    case resize(cols: Int, rows: Int)
    case closed(reason: [String: AnyJSON]?)
    case mode(mode: HerdrAttachMode, cols: Int?, rows: Int?)

    enum CodingKeys: String, CodingKey {
        case type, cols, rows, reason, mode
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        switch type {
        case "resize":
            self = .resize(
                cols: try container.decode(Int.self, forKey: .cols),
                rows: try container.decode(Int.self, forKey: .rows)
            )
        case "closed":
            self = .closed(reason: try container.decodeIfPresent([String: AnyJSON].self, forKey: .reason))
        case "mode":
            self = .mode(
                mode: try container.decode(HerdrAttachMode.self, forKey: .mode),
                cols: try container.decodeIfPresent(Int.self, forKey: .cols),
                rows: try container.decodeIfPresent(Int.self, forKey: .rows)
            )
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .type,
                in: container,
                debugDescription: "Unknown HerdrAttachEvent type '\(type)'"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .resize(let cols, let rows):
            try container.encode("resize", forKey: .type)
            try container.encode(cols, forKey: .cols)
            try container.encode(rows, forKey: .rows)
        case .closed(let reason):
            try container.encode("closed", forKey: .type)
            try container.encode(reason, forKey: .reason)
        case .mode(let mode, let cols, let rows):
            try container.encode("mode", forKey: .type)
            try container.encode(mode, forKey: .mode)
            try container.encodeIfPresent(cols, forKey: .cols)
            try container.encodeIfPresent(rows, forKey: .rows)
        }
    }
}

/// JSON-only attach control payloads (binary PTY `write` frames travel on binary WS frames).
public enum HerdrAttachControl: Encodable, Sendable, Equatable {
    case write(streamId: String, data: String, automatic: Bool = false)
    case resize(streamId: String, cols: Int, rows: Int)
    case focus(streamId: String, focused: Bool)
    case ack(streamId: String, bytes: Int)

    enum CodingKeys: String, CodingKey {
        case type, streamId, data, automatic, cols, rows, focused, bytes
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .write(let streamId, let data, let automatic):
            try container.encode("write", forKey: .type)
            try container.encode(streamId, forKey: .streamId)
            try container.encode(data, forKey: .data)
            if automatic { try container.encode(true, forKey: .automatic) }
        case .resize(let streamId, let cols, let rows):
            try container.encode("resize", forKey: .type)
            try container.encode(streamId, forKey: .streamId)
            try container.encode(cols, forKey: .cols)
            try container.encode(rows, forKey: .rows)
        case .focus(let streamId, let focused):
            try container.encode("focus", forKey: .type)
            try container.encode(streamId, forKey: .streamId)
            try container.encode(focused, forKey: .focused)
        case .ack(let streamId, let bytes):
            try container.encode("ack", forKey: .type)
            try container.encode(streamId, forKey: .streamId)
            try container.encode(bytes, forKey: .bytes)
        }
    }
}
