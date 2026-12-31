import Foundation

/// Type-erased `Sendable` JSON value shared across untyped bridge wire fields (tool inputs,
/// terminal close reasons) and Intelligent UI sandbox props (`VelaUiPropValue`).
public enum AnyJSON: Sendable, Equatable, Codable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case array([AnyJSON])
    case object([String: AnyJSON])

    /// Wire key identifying an Intelligent UI event handler reference (`{"__velaHandler": "<id>"}`).
    public static let handlerSentinelKey = "__velaHandler"

    /// Convenience factory matching numeric JS prop payloads (`Double`).
    public static func number(_ value: Double) -> AnyJSON {
        .double(value)
    }

    /// Convenience factory for serialized Intelligent UI event handler references.
    public static func handler(_ id: String) -> AnyJSON {
        .object([handlerSentinelKey: .string(id)])
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([String: AnyJSON].self) {
            self = .object(value)
        } else if let value = try? container.decode(Int64.self) {
            self = .int(value)
        } else if let value = try? container.decode(Double.self) {
            self = .double(value)
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode([AnyJSON].self) {
            self = .array(value)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Unsupported JSON value"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null:
            try container.encodeNil()
        case .bool(let value):
            try container.encode(value)
        case .int(let value):
            try container.encode(value)
        case .double(let value):
            try container.encode(value)
        case .string(let value):
            try container.encode(value)
        case .array(let value):
            try container.encode(value)
        case .object(let value):
            try container.encode(value)
        }
    }

    public var stringValue: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    public var displayString: String? {
        switch self {
        case .string(let value):
            return value
        case .int(let value):
            return String(value)
        case .double(let num):
            guard num.isFinite else { return nil }
            if num.rounded(.towardZero) == num, abs(num) < 1e15 {
                return String(Int64(num))
            }
            return String(num)
        case .bool(let flag):
            return flag ? "true" : "false"
        case .null, .array, .object:
            return nil
        }
    }

    public var doubleValue: Double? {
        switch self {
        case .int(let value):
            return Double(value)
        case .double(let value) where value.isFinite:
            return value
        case .string(let str):
            guard let parsed = Double(str.trimmingCharacters(in: .whitespacesAndNewlines)), parsed.isFinite else {
                return nil
            }
            return parsed
        default:
            return nil
        }
    }

    public var intValue: Int? {
        if case .int(let value) = self {
            return Int(exactly: value)
        }
        guard let value = doubleValue, value.isFinite else { return nil }
        let truncated = value.rounded(.towardZero)
        guard truncated >= -9_007_199_254_740_991.0, truncated <= 9_007_199_254_740_991.0 else {
            return nil
        }
        return Int(truncated)
    }

    public var boolValue: Bool? {
        if case .bool(let value) = self { return value }
        return nil
    }

    public var handlerId: String? {
        guard case .object(let dict) = self,
            dict.count == 1,
            case .string(let id) = dict[Self.handlerSentinelKey]
        else {
            return nil
        }
        return id
    }

    public var arrayValue: [AnyJSON]? {
        if case .array(let value) = self { return value }
        return nil
    }

    public var objectValue: [String: AnyJSON]? {
        if case .object(let value) = self { return value }
        return nil
    }
}
