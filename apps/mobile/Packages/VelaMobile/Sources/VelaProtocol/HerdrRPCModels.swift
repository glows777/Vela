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
    case interrupt(terminal: String, timeout: Int? = nil)
    case attach(streamId: String, opts: HerdrAttachOptions)
    case detach(streamId: String)
    case setActiveTerminal(terminal: String?)

    enum CodingKeys: String, CodingKey {
        case method
        case input
        case terminal
        case title
        case again
        case pinned
        case timeout
        case streamId
        case opts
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
        }
    }
}
