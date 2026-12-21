import Foundation

// MARK: - Herdr Scope RPC Payloads & Launch Builders (Generated Wire Types + Extensions)

public typealias HerdrTerminalSize = GeneratedProtocol.HerdrTerminalSize
public typealias HerdrRunInput = GeneratedProtocol.HerdrRunInput
public typealias HerdrLaunchAgentIntent = GeneratedProtocol.HerdrLaunchAgentIntent
public typealias HerdrAttachOptions = GeneratedProtocol.HerdrAttachOptions
public typealias HerdrAttachInfo = GeneratedProtocol.HerdrAttachInfo
public typealias HerdrInterruptResult = GeneratedProtocol.HerdrInterruptResult
public typealias HerdrSendOptions = GeneratedProtocol.HerdrSendOptions
public typealias HerdrSendResult = GeneratedProtocol.HerdrSendResult
public typealias HerdrPutResult = GeneratedProtocol.HerdrPutResult
public typealias HerdrApprovalAction = GeneratedProtocol.HerdrApprovalAction
public typealias HerdrResolveApprovalInput = GeneratedProtocol.HerdrResolveApprovalInput
public typealias HerdrResolveApprovalResult = GeneratedProtocol.HerdrResolveApprovalResult
public typealias HerdrModelChange = GeneratedProtocol.HerdrModelChange
public typealias HerdrModelChangeInput = GeneratedProtocol.HerdrModelChangeInput
public typealias HerdrModelChangeErrorCode = GeneratedProtocol.HerdrModelChangeErrorCode
public typealias HerdrModelChangeResult = GeneratedProtocol.HerdrModelChangeResult
public typealias HerdrSideChatAskInput = GeneratedProtocol.HerdrSideChatAskInput
public typealias HerdrSideChatCancelInput = GeneratedProtocol.HerdrSideChatCancelInput
public typealias HerdrSideChatCloseInput = GeneratedProtocol.HerdrSideChatCloseInput

public extension HerdrLaunchAgentIntent {
    private static let bypassPermissionEngines: Set<String> = ["claude", "codex", "agy"]
    static let templatePrefix = "template:"

    /// Returns true for built-in engines supporting launch-time permission bypass flags (`claude`, `codex`, `agy`).
    static func supportsBypassPermissions(agent: String) -> Bool {
        bypassPermissionEngines.contains(agent)
    }

    static func bypassFlagDescription(for agent: String) -> String? {
        switch agent {
        case "claude", "agy":
            return "--dangerously-skip-permissions"
        case "codex":
            return "--dangerously-bypass-approvals-and-sandbox"
        default:
            return nil
        }
    }
}

public extension HerdrRunInput {
    private static let doubleDashPromptEngines: Set<String> = ["claude", "codex", "pi"]
    private static let bypassPermissionEngines: Set<String> = ["claude", "codex", "agy"]
    static let templatePrefix = "template:"

    /// Returns true for built-in engines supporting launch-time permission bypass flags (`claude`, `codex`, `agy`).
    static func supportsBypassPermissions(agent: String) -> Bool {
        bypassPermissionEngines.contains(agent)
    }

    static func bypassFlagDescription(for agent: String) -> String? {
        switch agent {
        case "claude", "agy":
            return "--dangerously-skip-permissions"
        case "codex":
            return "--dangerously-bypass-approvals-and-sandbox"
        default:
            return nil
        }
    }

    /// Mirrors Desktop `buildHerdrRunInput` in `apps/desktop/src/renderer/herdr/new-agent-dialog.tsx`.
    static func buildAgentLaunch(
        machine: String?,
        agent: String,
        folder: String,
        name: String = "",
        firstMessage: String = "",
        spaceId: String? = nil,
        bypassPermissions: Bool? = nil
    ) -> HerdrRunInput {
        let isTemplate = agent.hasPrefix(templatePrefix)
        let command = isTemplate ? String(agent.dropFirst(templatePrefix.count)) : agent
        let trimmedMessage = firstMessage.trimmingCharacters(in: .whitespacesAndNewlines)

        let argv: [String]
        if command == "zsh" || trimmedMessage.isEmpty {
            argv = [command]
        } else if isTemplate {
            argv = [command, trimmedMessage]
        } else if command == "agy" {
            argv = ["agy", "--prompt-interactive=\(trimmedMessage)"]
        } else if doubleDashPromptEngines.contains(command) {
            argv = [command, "--", trimmedMessage]
        } else if command == "vela" {
            if trimmedMessage.hasPrefix("-") && trimmedMessage.count > 1 {
                argv = ["vela", "--", trimmedMessage]
            } else {
                argv = ["vela", trimmedMessage]
            }
        } else {
            argv = [command, trimmedMessage]
        }

        let trimmedMachine = machine?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedMachine =
            (trimmedMachine == nil || trimmedMachine == "" || trimmedMachine == HerdrSpaceSelection.localMachineValue)
            ? nil : trimmedMachine
        let trimmedFolder = folder.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSpace = spaceId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedSpace =
            (trimmedSpace != nil && !trimmedSpace!.isEmpty && !trimmedSpace!.hasPrefix("folder:"))
            ? trimmedSpace : nil

        return HerdrRunInput(
            argv: argv,
            cwd: trimmedFolder.isEmpty ? nil : trimmedFolder,
            name: trimmedName.isEmpty ? nil : trimmedName,
            on: resolvedMachine,
            keep: true,
            spaceId: resolvedSpace,
            bypassPermissions: supportsBypassPermissions(agent: agent) ? bypassPermissions : nil
        )
    }

    /// Mirrors Desktop `buildNewSpaceShellInput` in `herdr-drawer-terminal-tabs.tsx`.
    static func buildSpaceShell(
        machine: String?,
        cwd: String?,
        realSpaceId: String?
    ) -> HerdrRunInput {
        let trimmedCwd = cwd?.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSpace = realSpaceId?.trimmingCharacters(in: .whitespacesAndNewlines)
        return HerdrRunInput(
            argv: ["zsh"],
            cwd: (trimmedCwd?.isEmpty == false) ? trimmedCwd : nil,
            on: (machine?.isEmpty == false) ? machine : nil,
            keep: true,
            spaceId: (trimmedSpace?.isEmpty == false) ? trimmedSpace : nil
        )
    }
}

public extension HerdrModelChange {
    var kindName: String {
        switch self {
        case .model: "model"
        case .effort: "effort"
        case .mode: "mode"
        }
    }

    var value: String {
        switch self {
        case .model(let v), .effort(let v), .mode(let v): v
        }
    }
}

public extension HerdrModelChangeErrorCode {
    var isRetryable: Bool {
        self != .unsupported
    }
}

/// Locked `scope: "herdr"` RPC requests matching `apps/desktop/src/shared/herdr.ts`.
public enum HerdrScopeRequest: Encodable, Sendable, Equatable {
    case getSnapshot
    case reconnect
    case run(input: HerdrRunInput)
    case launchAgent(intent: HerdrLaunchAgentIntent)
    case kill(terminal: String)
    case rm(terminal: String)
    case rename(terminal: String, title: String)
    case markSeen(terminal: String, again: Bool? = nil)
    case markUnread(terminal: String)
    case setPinned(terminal: String, pinned: Bool)
    case send(terminal: String, text: String, opts: HerdrSendOptions? = nil)
    case put(terminal: String, name: String, dataBase64: String)
    case interrupt(terminal: String, timeout: Int? = nil)
    case attach(streamId: String, opts: HerdrAttachOptions)
    case detach(streamId: String)
    case setActiveTerminal(terminal: String?)
    case getTranscript(terminal: String, watch: Bool = true)
    case unwatchTranscript(terminal: String)
    case loadEarlierTranscript(terminal: String)
    case listTranscriptCandidates(terminal: String)
    case bindTranscript(terminal: String, sessionId: String, path: String)
    case getApproval(terminal: String)
    case resolveApproval(input: HerdrResolveApprovalInput)
    case getModelControl(terminal: String, refresh: Bool = false)
    case applyModelChange(input: HerdrModelChangeInput)
    case listCommands(terminal: String)
    case askSideChat(input: HerdrSideChatAskInput)
    case cancelSideChat(input: HerdrSideChatCancelInput)
    case closeSideChat(input: HerdrSideChatCloseInput)

    enum CodingKeys: String, CodingKey {
        case method
        case input
        case intent
        case terminal
        case title
        case again
        case pinned
        case text
        case name
        case dataBase64
        case timeout
        case streamId
        case opts
        case watch
        case sessionId
        case path
        case refresh
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .getSnapshot:
            try container.encode("getSnapshot", forKey: .method)
        case .reconnect:
            try container.encode("reconnect", forKey: .method)
        case .run(let input):
            try container.encode("run", forKey: .method)
            try container.encode(input, forKey: .input)
        case .launchAgent(let intent):
            try container.encode("launchAgent", forKey: .method)
            try container.encode(intent, forKey: .intent)
        case .kill(let terminal):
            try container.encode("kill", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .rm(let terminal):
            try container.encode("rm", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .rename(let terminal, let title):
            try container.encode("rename", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
            try container.encode(title, forKey: .title)
        case .markSeen(let terminal, let again):
            try container.encode("markSeen", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
            try container.encodeIfPresent(again, forKey: .again)
        case .markUnread(let terminal):
            try container.encode("markUnread", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .setPinned(let terminal, let pinned):
            try container.encode("setPinned", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
            try container.encode(pinned, forKey: .pinned)
        case .send(let terminal, let text, let opts):
            try container.encode("send", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
            try container.encode(text, forKey: .text)
            try container.encodeIfPresent(opts, forKey: .opts)
        case .put(let terminal, let name, let dataBase64):
            try container.encode("put", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
            try container.encode(name, forKey: .name)
            try container.encode(dataBase64, forKey: .dataBase64)
        case .interrupt(let terminal, let timeout):
            try container.encode("interrupt", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
            try container.encodeIfPresent(timeout, forKey: .timeout)
        case .attach(let streamId, let opts):
            try container.encode("attach", forKey: .method)
            try container.encode(streamId, forKey: .streamId)
            try container.encode(opts, forKey: .opts)
        case .detach(let streamId):
            try container.encode("detach", forKey: .method)
            try container.encode(streamId, forKey: .streamId)
        case .setActiveTerminal(let terminal):
            try container.encode("setActiveTerminal", forKey: .method)
            if let terminal {
                try container.encode(terminal, forKey: .terminal)
            } else {
                try container.encodeNil(forKey: .terminal)
            }
        case .getTranscript(let terminal, let watch):
            try container.encode("getTranscript", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
            try container.encode(watch, forKey: .watch)
        case .unwatchTranscript(let terminal):
            try container.encode("unwatchTranscript", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .loadEarlierTranscript(let terminal):
            try container.encode("loadEarlierTranscript", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .listTranscriptCandidates(let terminal):
            try container.encode("listTranscriptCandidates", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .bindTranscript(let terminal, let sessionId, let path):
            try container.encode("bindTranscript", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
            try container.encode(sessionId, forKey: .sessionId)
            try container.encode(path, forKey: .path)
        case .getApproval(let terminal):
            try container.encode("getApproval", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .resolveApproval(let input):
            try container.encode("resolveApproval", forKey: .method)
            try container.encode(input, forKey: .input)
        case .getModelControl(let terminal, let refresh):
            try container.encode("getModelControl", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
            if refresh {
                try container.encode(true, forKey: .refresh)
            }
        case .applyModelChange(let input):
            try container.encode("applyModelChange", forKey: .method)
            try container.encode(input, forKey: .input)
        case .listCommands(let terminal):
            try container.encode("listCommands", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .askSideChat(let input):
            try container.encode("askSideChat", forKey: .method)
            try container.encode(input, forKey: .input)
        case .cancelSideChat(let input):
            try container.encode("cancelSideChat", forKey: .method)
            try container.encode(input, forKey: .input)
        case .closeSideChat(let input):
            try container.encode("closeSideChat", forKey: .method)
            try container.encode(input, forKey: .input)
        }
    }
}
