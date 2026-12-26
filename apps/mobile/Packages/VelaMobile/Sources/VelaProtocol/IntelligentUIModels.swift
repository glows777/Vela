import Foundation

// MARK: - Vela Intelligent UI Wire Models
// Exact Swift port of `apps/desktop/src/shared/intelligent-ui/types.ts`.

public enum VelaUiLimits {
    public static let evalTimeoutMs: Int = 30
    public static let maxTimers: Int = 4
    public static let minTimerDelayMs: Int = 100
    public static let maxNodes: Int = 400
    public static let maxDepth: Int = 16
    public static let maxPropDepth: Int = 8
    public static let maxKeyLength: Int = 512
    public static let maxActionsPerDispatch: Int = 8
    public static let maxSourceBytes: Int = 128 * 1024
    public static let maxActionTextBytes: Int = 4 * 1024
    /// UTF-8 byte ceiling for one `<Markdown>` node (`content` prop + string children).
    public static let maxMarkdownBytes: Int = 8 * 1024
}

public enum VelaUiTone: String, Codable, Sendable, Equatable, CaseIterable {
    case neutral
    case muted
    case accent
    case positive
    case warning
    case danger
}

public enum VelaUiGap: String, Codable, Sendable, Equatable, CaseIterable {
    case sm
    case md
    case lg
}

/// Controlled `<Svg>` semantic color allowlist.
/// Arbitrary hex, rgb(), hsl(), CSS strings, and url() references are rejected by renderers.
public enum VelaUiSvgColor: String, Codable, Sendable, Equatable, CaseIterable {
    case none
    case ink
    case muted
    case subtle
    case surface
    case paper
    case hairline
    case accent
    case done
    case positive
    case warning
    case danger
    case chart1
    case chart2
    case chart3
    case chart4
}

/// All node types permitted in a serialized `VelaUiTree` (19 primitive slots + controlled SVG elements).
public enum VelaUiNodeType: String, Codable, Sendable, Equatable, CaseIterable {
    // Layout (4)
    case stack = "Stack"
    case row = "Row"
    case grid = "Grid"
    case divider = "Divider"

    // Information (6)
    case card = "Card"
    case heading = "Heading"
    case text = "Text"
    case markdown = "Markdown"
    case metric = "Metric"
    case badge = "Badge"

    // Data & Visualization (4)
    case table = "Table"
    case chart = "Chart"
    case diff = "Diff"
    case steps = "Steps"

    // Interaction & Decision (7 node types across 5 slots)
    case tabs = "Tabs"
    case slider = "Slider"
    case toggle = "Toggle"
    case input = "Input"
    case select = "Select"
    case choice = "Choice"
    case button = "Button"

    // Controlled conceptual diagram SVG primitives (7)
    case svg = "Svg"
    case g = "G"
    case rect = "Rect"
    case circle = "Circle"
    case line = "Line"
    case path = "Path"
    case svgText = "SvgText"

    public var isSvgElement: Bool {
        switch self {
        case .svg, .g, .rect, .circle, .line, .path, .svgText:
            return true
        default:
            return false
        }
    }
}

/// JSON-serializable prop values allowed across the sandbox/renderer boundary.
public enum VelaUiPropValue: Sendable, Equatable, Codable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case handler(String)
    case array([VelaUiPropValue])
    case object([String: VelaUiPropValue])

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let boolVal = try? container.decode(Bool.self) {
            self = .bool(boolVal)
        } else if let doubleVal = try? container.decode(Double.self) {
            self = .number(doubleVal)
        } else if let stringVal = try? container.decode(String.self) {
            self = .string(stringVal)
        } else if let arrayVal = try? container.decode([VelaUiPropValue].self) {
            self = .array(arrayVal)
        } else if let dictVal = try? container.decode([String: VelaUiPropValue].self) {
            if dictVal.count == 1, case .string(let handlerId) = dictVal["__velaHandler"] {
                self = .handler(handlerId)
            } else {
                self = .object(dictVal)
            }
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Unsupported VelaUiPropValue JSON payload"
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
        case .number(let value):
            try container.encode(value)
        case .string(let value):
            try container.encode(value)
        case .handler(let id):
            try container.encode(["__velaHandler": id])
        case .array(let items):
            try container.encode(items)
        case .object(let dict):
            try container.encode(dict)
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
        case .number(let num):
            guard num.isFinite else { return nil }
            if num.rounded(.towardZero) == num, abs(num) < 1e15 {
                return String(Int64(num))
            }
            return String(num)
        case .bool(let flag):
            return flag ? "true" : "false"
        default:
            return nil
        }
    }

    public var doubleValue: Double? {
        switch self {
        case .number(let value) where value.isFinite:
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
        if case .handler(let id) = self { return id }
        return nil
    }

    public var arrayValue: [VelaUiPropValue]? {
        if case .array(let items) = self { return items }
        return nil
    }

    public var objectValue: [String: VelaUiPropValue]? {
        if case .object(let dict) = self { return dict }
        return nil
    }
}

public enum VelaUiChild: Sendable, Equatable, Codable {
    case text(String)
    case node(VelaUiNode)

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let text = try? container.decode(String.self) {
            self = .text(text)
        } else if let node = try? container.decode(VelaUiNode.self) {
            self = .node(node)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "VelaUiChild must be either a string or a VelaUiNode"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .text(let value):
            try container.encode(value)
        case .node(let node):
            try container.encode(node)
        }
    }
}

/// Single serialized virtual UI node with a stable structural reconciliation key.
public struct VelaUiNode: Codable, Sendable, Equatable, Identifiable {
    public var id: String { key }
    public var key: String
    public var type: String
    public var props: [String: VelaUiPropValue]
    public var children: [VelaUiChild]

    public var nodeType: VelaUiNodeType? {
        VelaUiNodeType(rawValue: type)
    }

    public init(
        key: String,
        type: String,
        props: [String: VelaUiPropValue] = [:],
        children: [VelaUiChild] = []
    ) {
        self.key = key
        self.type = type
        self.props = props
        self.children = children
    }

    public init(
        key: String,
        nodeType: VelaUiNodeType,
        props: [String: VelaUiPropValue] = [:],
        children: [VelaUiChild] = []
    ) {
        self.init(key: key, type: nodeType.rawValue, props: props, children: children)
    }

    /// Joins direct text children into a plain string for text-bearing primitives.
    public var textContent: String {
        children.compactMap { child in
            if case .text(let str) = child { return str }
            return nil
        }.joined()
    }

    public var childNodes: [VelaUiNode] {
        children.compactMap { child in
            if case .node(let node) = child { return node }
            return nil
        }
    }
}

/// Complete JSON UI tree emitted by the sandbox runtime for a render pass.
public struct VelaUiTree: Codable, Sendable, Equatable {
    public var version: Int
    public var root: VelaUiNode?
    public var nodeCount: Int
    public var maxDepth: Int

    public init(
        version: Int = 1,
        root: VelaUiNode?,
        nodeCount: Int = 0,
        maxDepth: Int = 0
    ) {
        self.version = version
        self.root = root
        self.nodeCount = nodeCount
        self.maxDepth = maxDepth
    }
}

public enum VelaUiActionType: String, Codable, Sendable, Equatable {
    case sendToAgent
    case copyText
}

/// Explicit user-gesture host actions emitted by sandbox event handlers.
public struct VelaUiAction: Codable, Sendable, Equatable {
    public var type: String
    public var text: String

    public var actionType: VelaUiActionType? {
        VelaUiActionType(rawValue: type)
    }

    public init(type: String, text: String) {
        self.type = type
        self.text = text
    }

    public init(actionType: VelaUiActionType, text: String) {
        self.type = actionType.rawValue
        self.text = text
    }
}

public enum VelaUiErrorCode: String, Codable, Sendable, Equatable {
    case disabled
    case compileError = "compile_error"
    case securityError = "security_error"
    case timeout
    case memoryLimit = "memory_limit"
    case nodeLimit = "node_limit"
    case depthLimit = "depth_limit"
    case runtimeError = "runtime_error"
    case workerCrashed = "worker_crashed"
    case instanceNotFound = "instance_not_found"
}

public struct VelaUiError: Codable, Sendable, Equatable {
    public var code: VelaUiErrorCode
    public var message: String
    public var line: Int?
    public var column: Int?

    public init(
        code: VelaUiErrorCode,
        message: String,
        line: Int? = nil,
        column: Int? = nil
    ) {
        self.code = code
        self.message = message
        self.line = line
        self.column = column
    }
}

public enum VelaUiRenderStatus: String, Codable, Sendable, Equatable {
    case pending
    case ready
    case error
    case disabled
}

public struct VelaUiRenderResult: Codable, Sendable, Equatable {
    public var instanceId: String
    public var status: VelaUiRenderStatus
    public var tree: VelaUiTree?
    public var stale: Bool?
    public var error: VelaUiError?
    public var actions: [VelaUiAction]?
    public var autoClosedCount: Int?
    public var compileMs: Double?
    public var evalMs: Double?

    public init(
        instanceId: String,
        status: VelaUiRenderStatus,
        tree: VelaUiTree? = nil,
        stale: Bool? = nil,
        error: VelaUiError? = nil,
        actions: [VelaUiAction]? = nil,
        autoClosedCount: Int? = nil,
        compileMs: Double? = nil,
        evalMs: Double? = nil
    ) {
        self.instanceId = instanceId
        self.status = status
        self.tree = tree
        self.stale = stale
        self.error = error
        self.actions = actions
        self.autoClosedCount = autoClosedCount
        self.compileMs = compileMs
        self.evalMs = evalMs
    }
}

public enum VelaUiCompileMode: String, Codable, Sendable, Equatable, CaseIterable {
    case fenced
    case mdx
}

public enum VelaUiCompileStatus: String, Codable, Sendable, Equatable {
    case pending
    case ok
    case error
}

/// Wire response returned by Host Bridge `ui.compile`.
public struct VelaUiCompileResult: Codable, Sendable, Equatable {
    public var status: VelaUiCompileStatus
    public var code: String?
    public var error: VelaUiError?
    public var autoClosedCount: Int
    public var compileMs: Double
    public var cached: Bool?
    public var hash: String?
    public var runtimeSource: String?

    public init(
        status: VelaUiCompileStatus,
        code: String? = nil,
        error: VelaUiError? = nil,
        autoClosedCount: Int = 0,
        compileMs: Double = 0,
        cached: Bool? = nil,
        hash: String? = nil,
        runtimeSource: String? = nil
    ) {
        self.status = status
        self.code = code
        self.error = error
        self.autoClosedCount = autoClosedCount
        self.compileMs = compileMs
        self.cached = cached
        self.hash = hash
        self.runtimeSource = runtimeSource
    }
}
