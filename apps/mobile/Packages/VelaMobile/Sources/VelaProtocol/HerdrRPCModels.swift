import Foundation

// MARK: - Herdr Scope RPC Payloads & Launch Builders
// Matches `apps/desktop/src/shared/herdr.ts` (`HerdrRequest`, `HerdrRunInput`, `HerdrAttachOptions`).

public struct HerdrTerminalSize: Codable, Sendable, Equatable {
    public var cols: Int
    public var rows: Int

    public init(cols: Int, rows: Int) {
        self.cols = cols
        self.rows = rows
    }
}

public struct HerdrRunInput: Codable, Sendable, Equatable {
    public var argv: [String]?
    public var line: String?
    public var cwd: String?
    public var env: [String: String]?
    public var labels: [String: String]?
    public var name: String?
    public var on: String?
    public var parent: String?
    public var keep: Bool?
    public var outliveParent: Bool?
    public var noNotify: Bool?
    public var rm: Bool?
    public var size: HerdrTerminalSize?
    public var spaceId: String?
    public var bypassPermissions: Bool?

    public init(
        argv: [String]? = nil,
        line: String? = nil,
        cwd: String? = nil,
        env: [String: String]? = nil,
        labels: [String: String]? = nil,
        name: String? = nil,
        on: String? = nil,
        parent: String? = nil,
        keep: Bool? = true,
        outliveParent: Bool? = nil,
        noNotify: Bool? = nil,
        rm: Bool? = nil,
        size: HerdrTerminalSize? = nil,
        spaceId: String? = nil,
        bypassPermissions: Bool? = nil
    ) {
        self.argv = argv
        self.line = line
        self.cwd = cwd
        self.env = env
        self.labels = labels
        self.name = name
        self.on = on
        self.parent = parent
        self.keep = keep
        self.outliveParent = outliveParent
        self.noNotify = noNotify
        self.rm = rm
        self.size = size
        self.spaceId = spaceId
        self.bypassPermissions = bypassPermissions
    }

    private static let doubleDashPromptEngines: Set<String> = ["claude", "codex", "pi"]
    private static let bypassPermissionEngines: Set<String> = ["claude", "codex", "agy"]
    public static let templatePrefix = "template:"

    /// Returns true for built-in engines supporting launch-time permission bypass flags (`claude`, `codex`, `agy`).
    public static func supportsBypassPermissions(agent: String) -> Bool {
        bypassPermissionEngines.contains(agent)
    }

    public static func bypassFlagDescription(for agent: String) -> String? {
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
    public static func buildAgentLaunch(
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
    public static func buildSpaceShell(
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

public struct HerdrAttachOptions: Codable, Sendable, Equatable {
    public var terminal: String
    public var cols: Int
    public var rows: Int
    public var observe: Bool?
    public var resizeNotifications: Bool?
    public var history: Int?
    public var resumed: Bool?

    public init(
        terminal: String,
        cols: Int,
        rows: Int,
        observe: Bool? = false,
        resizeNotifications: Bool? = true,
        history: Int? = nil,
        resumed: Bool? = true
    ) {
        self.terminal = terminal
        self.cols = cols
        self.rows = rows
        self.observe = observe
        self.resizeNotifications = resizeNotifications
        self.history = history
        self.resumed = resumed
    }
}

public struct HerdrAttachInfo: Codable, Sendable, Equatable {
    public var streamId: String
    public var terminal: HerdrTerminal
    public var automaticInput: Bool
    public var resizeNotifications: Bool
    public var mode: HerdrAttachMode

    public init(
        streamId: String,
        terminal: HerdrTerminal,
        automaticInput: Bool,
        resizeNotifications: Bool,
        mode: HerdrAttachMode
    ) {
        self.streamId = streamId
        self.terminal = terminal
        self.automaticInput = automaticInput
        self.resizeNotifications = resizeNotifications
        self.mode = mode
    }
}

public struct HerdrInterruptResult: Codable, Sendable, Equatable {
    public var outcome: String
    public var key: String

    public init(outcome: String, key: String) {
        self.outcome = outcome
        self.key = key
    }
}

public struct HerdrSendOptions: Codable, Sendable, Equatable {
    public var force: Bool?
    public var `if`: String?
    public var wait: Bool?
    public var timeout: Int?

    public init(force: Bool? = nil, if condition: String? = nil, wait: Bool? = nil, timeout: Int? = nil) {
        self.force = force
        self.`if` = condition
        self.wait = wait
        self.timeout = timeout
    }
}

public struct HerdrSendResult: Codable, Sendable, Equatable {
    public var turn: Int
    public var started: Bool?
    public var status: String?

    public init(turn: Int, started: Bool? = nil, status: String? = nil) {
        self.turn = turn
        self.started = started
        self.status = status
    }
}

public struct HerdrPutResult: Codable, Sendable, Equatable {
    public var path: String
    public var bytes: Int

    public init(path: String, bytes: Int) {
        self.path = path
        self.bytes = bytes
    }
}

public enum HerdrApprovalAction: Codable, Sendable, Equatable {
    case keys([String])
    case text(String)

    enum CodingKeys: String, CodingKey {
        case kind
        case keys
        case text
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "keys":
            self = .keys(try container.decode([String].self, forKey: .keys))
        case "text":
            self = .text(try container.decode(String.self, forKey: .text))
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .kind,
                in: container,
                debugDescription: "Unknown HerdrApprovalAction kind '\(kind)'"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .keys(let keys):
            try container.encode("keys", forKey: .kind)
            try container.encode(keys, forKey: .keys)
        case .text(let text):
            try container.encode("text", forKey: .kind)
            try container.encode(text, forKey: .text)
        }
    }
}

public struct HerdrResolveApprovalInput: Codable, Sendable, Equatable {
    public var terminal: String
    public var expectedForegroundPid: Int?
    public var expectedTurn: Int
    public var action: HerdrApprovalAction

    public init(
        terminal: String,
        expectedForegroundPid: Int?,
        expectedTurn: Int,
        action: HerdrApprovalAction
    ) {
        self.terminal = terminal
        self.expectedForegroundPid = expectedForegroundPid
        self.expectedTurn = expectedTurn
        self.action = action
    }

    enum CodingKeys: String, CodingKey {
        case terminal
        case expectedForegroundPid
        case expectedTurn
        case action
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(terminal, forKey: .terminal)
        if let expectedForegroundPid {
            try container.encode(expectedForegroundPid, forKey: .expectedForegroundPid)
        } else {
            try container.encodeNil(forKey: .expectedForegroundPid)
        }
        try container.encode(expectedTurn, forKey: .expectedTurn)
        try container.encode(action, forKey: .action)
    }
}

public enum HerdrResolveApprovalResult: Codable, Sendable, Equatable {
    case ok(via: String)
    case rejected(stale: Bool, reason: String)

    enum CodingKeys: String, CodingKey {
        case ok
        case via
        case stale
        case reason
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let ok = try container.decode(Bool.self, forKey: .ok)
        if ok {
            self = .ok(via: try container.decode(String.self, forKey: .via))
        } else {
            self = .rejected(
                stale: try container.decode(Bool.self, forKey: .stale),
                reason: try container.decode(String.self, forKey: .reason)
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .ok(let via):
            try container.encode(true, forKey: .ok)
            try container.encode(via, forKey: .via)
        case .rejected(let stale, let reason):
            try container.encode(false, forKey: .ok)
            try container.encode(stale, forKey: .stale)
            try container.encode(reason, forKey: .reason)
        }
    }
}

public enum HerdrModelChange: Codable, Sendable, Equatable {
    case model(String)
    case effort(String)
    case mode(String)

    public var kindName: String {
        switch self {
        case .model: "model"
        case .effort: "effort"
        case .mode: "mode"
        }
    }

    public var value: String {
        switch self {
        case .model(let v), .effort(let v), .mode(let v): v
        }
    }

    enum CodingKeys: String, CodingKey {
        case kind
        case model
        case effort
        case mode
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "model":
            self = .model(try container.decode(String.self, forKey: .model))
        case "effort":
            self = .effort(try container.decode(String.self, forKey: .effort))
        case "mode":
            self = .mode(try container.decode(String.self, forKey: .mode))
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .kind,
                in: container,
                debugDescription: "Unknown HerdrModelChange kind '\(kind)'"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .model(let model):
            try container.encode("model", forKey: .kind)
            try container.encode(model, forKey: .model)
        case .effort(let effort):
            try container.encode("effort", forKey: .kind)
            try container.encode(effort, forKey: .effort)
        case .mode(let mode):
            try container.encode("mode", forKey: .kind)
            try container.encode(mode, forKey: .mode)
        }
    }
}

public struct HerdrModelChangeInput: Codable, Sendable, Equatable {
    public var terminal: String
    public var binding: String
    public var change: HerdrModelChange

    public init(terminal: String, binding: String, change: HerdrModelChange) {
        self.terminal = terminal
        self.binding = binding
        self.change = change
    }
}

public enum HerdrModelChangeErrorCode: String, Codable, Sendable, Equatable {
    case busy
    case blocked
    case draftPresent = "draft_present"
    case stale
    case unsupported
    case timeout
    case failed

    public var isRetryable: Bool {
        self != .unsupported
    }
}

public enum HerdrModelChangeResult: Codable, Sendable, Equatable {
    case ok(applied: Bool, state: HerdrModelState)
    case error(code: HerdrModelChangeErrorCode, message: String, state: HerdrModelState?)

    enum CodingKeys: String, CodingKey {
        case ok
        case applied
        case state
        case code
        case message
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let ok = try container.decode(Bool.self, forKey: .ok)
        if ok {
            self = .ok(
                applied: try container.decode(Bool.self, forKey: .applied),
                state: try container.decode(HerdrModelState.self, forKey: .state)
            )
        } else {
            self = .error(
                code: try container.decode(HerdrModelChangeErrorCode.self, forKey: .code),
                message: try container.decode(String.self, forKey: .message),
                state: try container.decodeIfPresent(HerdrModelState.self, forKey: .state)
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .ok(let applied, let state):
            try container.encode(true, forKey: .ok)
            try container.encode(applied, forKey: .applied)
            try container.encode(state, forKey: .state)
        case .error(let code, let message, let state):
            try container.encode(false, forKey: .ok)
            try container.encode(code, forKey: .code)
            try container.encode(message, forKey: .message)
            try container.encodeIfPresent(state, forKey: .state)
        }
    }
}

public struct HerdrSideChatAskInput: Codable, Sendable, Equatable {
    public var terminal: String
    public var question: String
    public var requestId: String
    public var thread: String?

    public init(terminal: String, question: String, requestId: String, thread: String? = nil) {
        self.terminal = terminal
        self.question = question
        self.requestId = requestId
        self.thread = thread
    }
}

public struct HerdrSideChatCancelInput: Codable, Sendable, Equatable {
    public var requestId: String

    public init(requestId: String) {
        self.requestId = requestId
    }
}

public struct HerdrSideChatCloseInput: Codable, Sendable, Equatable {
    public var thread: String

    public init(thread: String) {
        self.thread = thread
    }
}

/// Locked `scope: "herdr"` RPC requests matching `apps/desktop/src/shared/herdr.ts`.
public enum HerdrScopeRequest: Encodable, Sendable, Equatable {
    case getSnapshot
    case reconnect
    case run(input: HerdrRunInput)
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
    case machineConnect(machine: String)
    case machineAdd(input: HerdrMachineAddInput)
    case machineRename(input: HerdrMachineRenameInput)
    case machineRm(machine: String)
    case getSettings
    case saveSettings(patch: HerdrSettingsPatch)

    enum CodingKeys: String, CodingKey {
        case method
        case input
        case terminal
        case machine
        case patch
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
        case .machineConnect(let machine):
            try container.encode("machineConnect", forKey: .method)
            try container.encode(machine, forKey: .machine)
        case .machineAdd(let input):
            try container.encode("machineAdd", forKey: .method)
            try container.encode(input, forKey: .input)
        case .machineRename(let input):
            try container.encode("machineRename", forKey: .method)
            try container.encode(input, forKey: .input)
        case .machineRm(let machine):
            try container.encode("machineRm", forKey: .method)
            try container.encode(machine, forKey: .machine)
        case .getSettings:
            try container.encode("getSettings", forKey: .method)
        case .saveSettings(let patch):
            try container.encode("saveSettings", forKey: .method)
            try container.encode(patch, forKey: .patch)
        }
    }
}
