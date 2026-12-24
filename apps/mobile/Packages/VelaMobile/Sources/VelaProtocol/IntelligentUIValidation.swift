import Foundation

// MARK: - Strict Swift-Side Boundary Validators & Markdown `vela-ui` Fence Splitter
// Exact Swift port of `apps/desktop/src/main/intelligent-ui/validate.ts`.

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
    switch value {
    case .null, .bool, .string:
        return value
    case .number(let num):
        guard num.isFinite else {
            throw VelaUiValidationError(
                code: .securityError,
                message: "SecurityError: Non-finite number in UI props."
            )
        }
        return value
    case .handler(let id):
        guard !id.isEmpty else {
            throw VelaUiValidationError(
                code: .securityError,
                message: "SecurityError: Empty handler reference in UI props."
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
            guard case .handler(let id) = value, !id.isEmpty else {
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

// MARK: - Assistant Markdown `vela-ui` Fence Splitter

public enum VelaUiMarkdownPart: Sendable, Equatable {
    case markdown(String)
    case intelligentUi(source: String, isClosed: Bool, mode: VelaUiCompileMode = .fenced)
}

/// Splits assistant Markdown into either a single full-message `.mdx` interactive view
/// (when `hasVelaMdxSignal(text)` matches) or interleaved `.markdown` and historical
/// `.fenced` `vela-ui` blocks, respecting outer non-`vela-ui` fences and streaming blocks.
public enum VelaUiFenceSplitter {
    private struct ActiveFence {
        let marker: Character
        let count: Int
        let isVelaUi: Bool
    }

    private struct LineSlice {
        let content: Substring
        let lineBreak: Substring
    }

    public static func split(_ text: String, isStreaming: Bool = false) -> [VelaUiMarkdownPart] {
        guard !text.isEmpty else { return [] }
        if hasVelaMdxSignal(text) {
            return [.intelligentUi(source: text, isClosed: true, mode: .mdx)]
        }
        guard text.contains("```") || text.contains("~~~") else {
            if isStreaming {
                let masked = maskStreamingPreMdxText(text)
                return masked.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? [] : [.markdown(masked)]
            }
            return [.markdown(text)]
        }

        let lines = splitPreservingLineEndings(text)
        var parts: [VelaUiMarkdownPart] = []
        var markdownBuffer = ""
        var uiBuffer = ""
        var activeFence: ActiveFence? = nil
        var sawAnyUiBlock = false

        func flushMarkdown() {
            guard !markdownBuffer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                markdownBuffer = ""
                return
            }
            parts.append(.markdown(markdownBuffer))
            markdownBuffer = ""
        }

        for slice in lines {
            if let fence = activeFence {
                if isClosingFence(slice.content, marker: fence.marker, minCount: fence.count) {
                    if fence.isVelaUi {
                        parts.append(.intelligentUi(source: trimTrailingSingleNewline(uiBuffer), isClosed: true, mode: .fenced))
                        uiBuffer = ""
                    } else {
                        markdownBuffer.append(contentsOf: slice.content)
                        markdownBuffer.append(contentsOf: slice.lineBreak)
                    }
                    activeFence = nil
                } else if fence.isVelaUi {
                    uiBuffer.append(contentsOf: slice.content)
                    uiBuffer.append(contentsOf: slice.lineBreak)
                } else {
                    markdownBuffer.append(contentsOf: slice.content)
                    markdownBuffer.append(contentsOf: slice.lineBreak)
                }
                continue
            }

            if let opening = parseOpeningFence(slice.content) {
                if opening.isVelaUi {
                    sawAnyUiBlock = true
                    flushMarkdown()
                    activeFence = opening
                    uiBuffer = ""
                } else {
                    activeFence = opening
                    markdownBuffer.append(contentsOf: slice.content)
                    markdownBuffer.append(contentsOf: slice.lineBreak)
                }
            } else {
                markdownBuffer.append(contentsOf: slice.content)
                markdownBuffer.append(contentsOf: slice.lineBreak)
            }
        }

        if let fence = activeFence, fence.isVelaUi {
            parts.append(.intelligentUi(source: trimTrailingSingleNewline(uiBuffer), isClosed: false, mode: .fenced))
        } else {
            flushMarkdown()
        }

        if !sawAnyUiBlock {
            if isStreaming {
                let masked = maskStreamingPreMdxText(text)
                return masked.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? [] : [.markdown(masked)]
            }
            return text.isEmpty ? [] : [.markdown(text)]
        }
        return parts
    }

    private static func splitPreservingLineEndings(_ text: String) -> [LineSlice] {
        var slices: [LineSlice] = []
        var lineStart = text.startIndex
        var idx = text.startIndex

        while idx < text.endIndex {
            let ch = text[idx]
            if ch == "\r\n" || ch == "\n" || ch == "\r" {
                let nextIdx = text.index(after: idx)
                slices.append(LineSlice(content: text[lineStart..<idx], lineBreak: text[idx..<nextIdx]))
                idx = nextIdx
                lineStart = idx
            } else {
                idx = text.index(after: idx)
            }
        }

        if lineStart < text.endIndex {
            slices.append(LineSlice(content: text[lineStart..<text.endIndex], lineBreak: text[text.endIndex..<text.endIndex]))
        }
        return slices
    }

    private static func parseOpeningFence(_ line: Substring) -> ActiveFence? {
        var idx = line.startIndex
        var leadingSpaces = 0
        while idx < line.endIndex, line[idx] == " " {
            leadingSpaces += 1
            if leadingSpaces > 3 { return nil }
            idx = line.index(after: idx)
        }
        guard idx < line.endIndex else { return nil }
        let marker = line[idx]
        guard marker == "`" || marker == "~" else { return nil }

        var count = 0
        while idx < line.endIndex, line[idx] == marker {
            count += 1
            idx = line.index(after: idx)
        }
        guard count >= 3 else { return nil }

        let info = line[idx...].trimmingCharacters(in: .whitespaces)
        if marker == "`", info.contains("`") {
            return nil
        }

        let firstToken = info.split(whereSeparator: \.isWhitespace).first.map(String.init)?.lowercased() ?? ""
        return ActiveFence(marker: marker, count: count, isVelaUi: firstToken == "vela-ui")
    }

    private static func isClosingFence(_ line: Substring, marker: Character, minCount: Int) -> Bool {
        var idx = line.startIndex
        var leadingSpaces = 0
        while idx < line.endIndex, line[idx] == " " {
            leadingSpaces += 1
            if leadingSpaces > 3 { return false }
            idx = line.index(after: idx)
        }
        var count = 0
        while idx < line.endIndex, line[idx] == marker {
            count += 1
            idx = line.index(after: idx)
        }
        guard count >= minCount else { return false }
        while idx < line.endIndex {
            if line[idx] != " " && line[idx] != "\t" {
                return false
            }
            idx = line.index(after: idx)
        }
        return true
    }

    private static func trimTrailingSingleNewline(_ raw: String) -> String {
        // Swift treats CRLF (`\r\n`) as a single extended grapheme cluster (`Character`),
        // so `dropLast()` removes the entire CRLF, LF, or CR without eating source characters.
        if raw.hasSuffix("\r\n") || raw.hasSuffix("\n") || raw.hasSuffix("\r") {
            return String(raw.dropLast())
        }
        return raw
    }
}
