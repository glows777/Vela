import Foundation

// MARK: - Host Bridge Protocol Models (Locked §3.1 Contract)

public struct BridgeHealthResponse: Codable, Sendable, Equatable {
    public var ok: Bool
    public var bridgeVersion: String
    public var serverId: String
    public var serverName: String
    public var coreVersion: String?
    public var coreName: String?
    public var connection: HerdrConnectionState

    public init(
        ok: Bool,
        bridgeVersion: String,
        serverId: String,
        serverName: String,
        coreVersion: String? = nil,
        coreName: String? = nil,
        connection: HerdrConnectionState
    ) {
        self.ok = ok
        self.bridgeVersion = bridgeVersion
        self.serverId = serverId
        self.serverName = serverName
        self.coreVersion = coreVersion
        self.coreName = coreName
        self.connection = connection
    }
}

public struct BridgeInfo: Codable, Sendable, Equatable {
    public var bridgeVersion: String
    public var serverId: String
    public var serverName: String
    public var coreVersion: String?
    public var coreName: String?
    public var connection: HerdrConnectionState
    public var velaDaemonConnected: Bool?
    public var connectedClients: Int?
    public var uptimeMs: Int64?

    public init(
        bridgeVersion: String,
        serverId: String,
        serverName: String,
        coreVersion: String? = nil,
        coreName: String? = nil,
        connection: HerdrConnectionState,
        velaDaemonConnected: Bool? = nil,
        connectedClients: Int? = nil,
        uptimeMs: Int64? = nil
    ) {
        self.bridgeVersion = bridgeVersion
        self.serverId = serverId
        self.serverName = serverName
        self.coreVersion = coreVersion
        self.coreName = coreName
        self.connection = connection
        self.velaDaemonConnected = velaDaemonConnected
        self.connectedClients = connectedClients
        self.uptimeMs = uptimeMs
    }
}

public struct BridgeNotificationSettings: Codable, Sendable, Equatable {
    public var barkEnabled: Bool
    public var barkUrl: String?
    public var barkGroup: String?
    public var larkEnabled: Bool
    public var larkWebhookUrl: String?
    public var notifyOnBlocked: Bool
    public var notifyOnTurnComplete: Bool

    public static let defaults = BridgeNotificationSettings(
        barkEnabled: false,
        barkUrl: nil,
        barkGroup: "Vela",
        larkEnabled: false,
        larkWebhookUrl: nil,
        notifyOnBlocked: true,
        notifyOnTurnComplete: true
    )

    public init(
        barkEnabled: Bool,
        barkUrl: String? = nil,
        barkGroup: String? = nil,
        larkEnabled: Bool,
        larkWebhookUrl: String? = nil,
        notifyOnBlocked: Bool = true,
        notifyOnTurnComplete: Bool = true
    ) {
        self.barkEnabled = barkEnabled
        self.barkUrl = barkUrl
        self.barkGroup = barkGroup
        self.larkEnabled = larkEnabled
        self.larkWebhookUrl = larkWebhookUrl
        self.notifyOnBlocked = notifyOnBlocked
        self.notifyOnTurnComplete = notifyOnTurnComplete
    }
}

public enum BridgeRequestScope: String, Codable, Sendable, Equatable {
    case herdr
    case workspace
    case bridge
}

public struct BridgeErrorPayload: Codable, Sendable, Equatable {
    public var code: String
    public var message: String

    public init(code: String, message: String) {
        self.code = code
        self.message = message
    }
}

public enum HerdrAttachMode: String, Codable, Sendable, Equatable {
    case observe
    case interactive
}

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
