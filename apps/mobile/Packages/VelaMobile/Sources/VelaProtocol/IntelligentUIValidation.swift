import Foundation

// MARK: - Strict Swift-Side Boundary Validators
// Exact Swift port of `apps/desktop/src/main/intelligent-ui/validate.ts`.
// MDX detection, fence splitting, and streaming holdback live exclusively on the host
// projector (`CanonicalDisplaySegment`); Swift only validates JavaScriptCore VNode trees
// and user-gesture host actions across the sandbox boundary.

public struct VelaUiValidationError: Error, LocalizedError, Sendable, Equatable {
    public let code: VelaUiErrorCode
    public let message: String

    public init(code: VelaUiErrorCode, message: String) {
        self.code = code
        self.message = message
    }

    public var errorDescription: String? { message }

    public var uiError: VelaUiError {
        VelaUiError(code: code, message: message)
    }
}

private let forbiddenUiPropKeys: Set<String> = [
    "style",
    "className",
    "class",
    "dangerouslySetInnerHTML",
    "innerHTML",
    "outerHTML",
    "srcDoc",
    "srcdoc",
    "href",
    "__proto__",
    "constructor",
    "prototype",
]

private let forbiddenNestedKeys: Set<String> = [
    "__proto__",
    "constructor",
    "prototype",
]

private func isEventPropKey(_ key: String) -> Bool {
    guard key.count >= 3, key.hasPrefix("on") else { return false }
    let third = key[key.index(key.startIndex, offsetBy: 2)]
    return third >= "A" && third <= "Z"
}

private func validatePropValue(_ value: VelaUiPropValue, depth: Int) throws -> VelaUiPropValue {
    if depth > VelaUiLimits.maxPropDepth {
        throw VelaUiValidationError(
            code: .securityError,
            message: "SecurityError: Prop nesting exceeded maximum depth."
        )
    }
    if let id = value.handlerId {
        guard !id.isEmpty else {
            throw VelaUiValidationError(
                code: .securityError,
                message: "SecurityError: Empty handler reference in UI props."
            )
        }
        return .handler(id)
    }
    switch value {
    case .null, .bool, .int, .string:
        return value
    case .double(let num):
        guard num.isFinite else {
            throw VelaUiValidationError(
                code: .securityError,
                message: "SecurityError: Non-finite number in UI props."
            )
        }
        return value
    case .array(let items):
        return .array(try items.map { try validatePropValue($0, depth: depth + 1) })
    case .object(let dict):
        var clean: [String: VelaUiPropValue] = [:]
        clean.reserveCapacity(dict.count)
        for (key, nested) in dict {
            if forbiddenNestedKeys.contains(key) {
                throw VelaUiValidationError(
                    code: .securityError,
                    message: "SecurityError: Forbidden property key \"\(key)\" in UI props."
                )
            }
            clean[key] = try validatePropValue(nested, depth: depth + 1)
        }
        return .object(clean)
    }
}

/// Caps one `<Markdown>` node at `maxMarkdownBytes` UTF-8 bytes across its `content`
/// prop and string children so large documents never ride the VNode bridge.
private func assertMarkdownWithinBudget(_ node: VelaUiNode) throws {
    var bytes = 0
    if case .string(let content) = node.props["content"] {
        bytes += content.utf8.count
    }
    for child in node.children {
        if case .text(let text) = child {
            bytes += text.utf8.count
        }
    }
    guard bytes <= VelaUiLimits.maxMarkdownBytes else {
        throw VelaUiValidationError(
            code: .nodeLimit,
            message: "<Markdown> content exceeded \(VelaUiLimits.maxMarkdownBytes) UTF-8 bytes (\(bytes))."
        )
    }
}

private func validateNode(
    _ node: VelaUiNode,
    depth: Int,
    nodeCount: inout Int,
    maxDepth: inout Int
) throws -> VelaUiNode {
    if depth > VelaUiLimits.maxDepth {
        throw VelaUiValidationError(
            code: .depthLimit,
            message: "UI tree exceeded maximum nesting depth of \(VelaUiLimits.maxDepth)."
        )
    }
    nodeCount += 1
    if nodeCount > VelaUiLimits.maxNodes {
        throw VelaUiValidationError(
            code: .nodeLimit,
            message: "UI tree exceeded maximum of \(VelaUiLimits.maxNodes) nodes."
        )
    }
    if depth > maxDepth {
        maxDepth = depth
    }

    guard !node.key.isEmpty, node.key.count <= VelaUiLimits.maxKeyLength else {
        throw VelaUiValidationError(
            code: .securityError,
            message: "SecurityError: UI node has an invalid reconciliation key."
        )
    }
    guard VelaUiNodeType(rawValue: node.type) != nil else {
        throw VelaUiValidationError(
            code: .securityError,
            message: "SecurityError: Unsupported UI component <\(node.type)>."
        )
    }

    var cleanProps: [String: VelaUiPropValue] = [:]
    cleanProps.reserveCapacity(node.props.count)
    for (key, value) in node.props {
        if forbiddenUiPropKeys.contains(key) {
            throw VelaUiValidationError(
                code: .securityError,
                message: "SecurityError: Forbidden prop \"\(key)\" on <\(node.type)>."
            )
        }
        if isEventPropKey(key) {
            guard let id = value.handlerId, !id.isEmpty else {
                throw VelaUiValidationError(
                    code: .securityError,
                    message: "SecurityError: Event prop \"\(key)\" on <\(node.type)> must be a handler reference."
                )
            }
            cleanProps[key] = .handler(id)
        } else {
            cleanProps[key] = try validatePropValue(value, depth: 0)
        }
    }

    if node.type == VelaUiNodeType.markdown.rawValue {
        try assertMarkdownWithinBudget(node)
    }

    let cleanChildren: [VelaUiChild] = try node.children.map { child in
        switch child {
        case .text(let text):
            return .text(text)
        case .node(let childNode):
            return .node(try validateNode(childNode, depth: depth + 1, nodeCount: &nodeCount, maxDepth: &maxDepth))
        }
    }

    return VelaUiNode(key: node.key, type: node.type, props: cleanProps, children: cleanChildren)
}

/// Strictly validates and reconstructs a `VelaUiTree` emitted across the sandbox boundary.
public func validateVelaUiTree(_ tree: VelaUiTree) throws -> VelaUiTree {
    guard tree.version == 1 else {
        throw VelaUiValidationError(
            code: .securityError,
            message: "SecurityError: Sandbox returned an invalid UI tree envelope."
        )
    }
    guard let root = tree.root else {
        return VelaUiTree(version: 1, root: nil, nodeCount: 0, maxDepth: 0)
    }
    var nodeCount = 0
    var maxDepth = 0
    let validatedRoot = try validateNode(root, depth: 1, nodeCount: &nodeCount, maxDepth: &maxDepth)
    return VelaUiTree(version: 1, root: validatedRoot, nodeCount: nodeCount, maxDepth: maxDepth)
}

/// Strictly validates host actions emitted by a sandbox event dispatch.
public func validateVelaUiActions(
    _ actions: [VelaUiAction]?,
    allowActions: Bool
) throws -> [VelaUiAction] {
    guard let actions, !actions.isEmpty else {
        return []
    }
    guard allowActions else {
        throw VelaUiValidationError(
            code: .securityError,
            message: "SecurityError: Host actions require explicit user interaction."
        )
    }
    guard actions.count <= VelaUiLimits.maxActionsPerDispatch else {
        throw VelaUiValidationError(
            code: .securityError,
            message: "SecurityError: Too many host actions (\(actions.count) > \(VelaUiLimits.maxActionsPerDispatch))."
        )
    }
    var clean: [VelaUiAction] = []
    clean.reserveCapacity(actions.count)
    for action in actions {
        guard let kind = action.actionType else {
            throw VelaUiValidationError(
                code: .securityError,
                message: "SecurityError: Unsupported host action \"\(action.type)\"."
            )
        }
        guard action.text.utf8.count <= VelaUiLimits.maxActionTextBytes else {
            throw VelaUiValidationError(
                code: .securityError,
                message: "SecurityError: Host action \"\(kind.rawValue)\" exceeds \(VelaUiLimits.maxActionTextBytes) bytes."
            )
        }
        clean.append(VelaUiAction(actionType: kind, text: action.text))
    }
    return clean
}
