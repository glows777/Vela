import Foundation

// MARK: - Core Herdr Snapshot & Layout Models
// Matches `apps/desktop/src/shared/herdr.ts` and `apps/desktop/src/shared/herdr-machines.ts`.

public enum HerdrLabels {
    public static let appDoc = "herdr-app"
    public static let space = "herdr.space"
    public static let tab = "herdr.tab"
    public static let seen = "herdr.seen"
    public static let pinned = "herdr.pinned"
    public static let guiLaunch = "vela.gui"
    public static let title = "vela.title"
    public static let maxPutBytes = 8 * 1024 * 1024
}

public enum HerdrConnectionState: String, Codable, Sendable, Equatable {
    case connected
    case disconnected
    case unavailable
    case disabled
}

public struct HerdrStatus: Codable, Sendable, Equatable {
    public var state: String
    public var app: String?
    public var title: String?
    public var msg: String?
    public var kind: String?
    public var progress: Double?

    public init(
        state: String,
        app: String? = nil,
        title: String? = nil,
        msg: String? = nil,
        kind: String? = nil,
        progress: Double? = nil
    ) {
        self.state = state
        self.app = app
        self.title = title
        self.msg = msg
        self.kind = kind
        self.progress = progress
    }
}

public struct HerdrForeground: Codable, Sendable, Equatable {
    public var pid: Int
    public var name: String
    public var argv: [String]
    public var cwd: String

    public init(pid: Int, name: String, argv: [String], cwd: String) {
        self.pid = pid
        self.name = name
        self.argv = argv
        self.cwd = cwd
    }
}

public struct HerdrFirstMessage: Codable, Sendable, Equatable {
    public var sent: Bool
    public var reason: String?
    public var started: Bool?
    public var turn: Int?

    public init(
        sent: Bool,
        reason: String? = nil,
        started: Bool? = nil,
        turn: Int? = nil
    ) {
        self.sent = sent
        self.reason = reason
        self.started = started
        self.turn = turn
    }
}

public struct HerdrTerminal: Codable, Sendable, Equatable, Identifiable {
    public var id: String { address }

    public var address: String
    public var machine: String?
    public var engine: String?
    public var name: String?
    public var title: String
    public var labels: [String: String]
    public var argv: [String]
    public var cwd: String
    public var state: String
    public var createdMs: Int64
    public var finishedMs: Int64?
    public var pid: Int?
    public var parent: String?
    public var cols: Int
    public var rows: Int
    public var keep: Bool
    public var reason: String?
    public var exitCode: Int?
    public var signal: Int?
    public var turn: Int
    public var reported: Bool
    public var status: HerdrStatus?
    public var statusMs: Int64?
    public var records: [String: HerdrStatus]
    public var foreground: HerdrForeground?
    public var firstMessage: HerdrFirstMessage?
    public var template: String?
    public var identity: String

    enum CodingKeys: String, CodingKey {
        case address
        case machine
        case engine
        case name
        case title
        case labels
        case argv
        case cwd
        case state
        case createdMs = "created_ms"
        case finishedMs = "finished_ms"
        case pid
        case parent
        case cols
        case rows
        case keep
        case reason
        case exitCode = "exit_code"
        case signal
        case turn
        case reported
        case status
        case statusMs = "status_ms"
        case records
        case foreground
        case firstMessage = "first_message"
        case template
        case identity
    }

    public init(
        address: String,
        machine: String? = nil,
        engine: String? = nil,
        name: String? = nil,
        title: String,
        labels: [String: String] = [:],
        argv: [String] = [],
        cwd: String = "",
        state: String = "live",
        createdMs: Int64 = 0,
        finishedMs: Int64? = nil,
        pid: Int? = nil,
        parent: String? = nil,
        cols: Int = 80,
        rows: Int = 24,
        keep: Bool = false,
        reason: String? = nil,
        exitCode: Int? = nil,
        signal: Int? = nil,
        turn: Int = 0,
        reported: Bool = false,
        status: HerdrStatus? = nil,
        statusMs: Int64? = nil,
        records: [String: HerdrStatus] = [:],
        foreground: HerdrForeground? = nil,
        firstMessage: HerdrFirstMessage? = nil,
        template: String? = nil,
        identity: String = ""
    ) {
        self.address = address
        self.machine = machine
        self.engine = engine
        self.name = name
        self.title = title
        self.labels = labels
        self.argv = argv
        self.cwd = cwd
        self.state = state
        self.createdMs = createdMs
        self.finishedMs = finishedMs
        self.pid = pid
        self.parent = parent
        self.cols = cols
        self.rows = rows
        self.keep = keep
        self.reason = reason
        self.exitCode = exitCode
        self.signal = signal
        self.turn = turn
        self.reported = reported
        self.status = status
        self.statusMs = statusMs
        self.records = records
        self.foreground = foreground
        self.firstMessage = firstMessage
        self.template = template
        self.identity = identity
    }

    /// Returns whether this terminal is currently live (matching Desktop `terminal.state === 'live'`).
    public var isLive: Bool {
        state == "live" && finishedMs == nil
    }

    /// Returns whether the terminal is actively waiting for user approval or input.
    public var isBlocked: Bool {
        isLive && status?.state == "blocked"
    }

    /// Returns whether the terminal requires urgent user attention (`blocked` or `error`).
    public var needsAttention: Bool {
        guard isLive, let statusState = status?.state else { return false }
        return statusState == "blocked" || statusState == "error"
    }

    /// Returns the normalized canonical engine identifier (`claude`, `codex`, `pi`, `agy`, `vela`, etc.).
    public var normalizedEngine: String? {
        HerdrEngine.normalize(engine ?? status?.app ?? foreground?.name)
    }
}

public struct HerdrMachine: Codable, Sendable, Equatable, Identifiable {
    public var name: String
    public var target: String
    public var id: String
    public var host: String
    public var version: String
    public var state: String
    public var session: String?
    public var temporary: Bool
    public var via: Bool
    public var sinceMs: Int64?
    public var why: String?
    public var keepsRunningAfterLogout: Bool?
    public var logoutLingerUser: String?

    enum CodingKeys: String, CodingKey {
        case name
        case target
        case id
        case host
        case version
        case state
        case session
        case temporary
        case via
        case sinceMs = "since_ms"
        case why
        case keepsRunningAfterLogout = "keeps_running_after_logout"
        case logoutLingerUser = "logout_linger_user"
    }

    public init(
        name: String,
        target: String,
        id: String,
        host: String,
        version: String,
        state: String,
        session: String? = nil,
        temporary: Bool = false,
        via: Bool = false,
        sinceMs: Int64? = nil,
        why: String? = nil,
        keepsRunningAfterLogout: Bool? = nil,
        logoutLingerUser: String? = nil
    ) {
        self.name = name
        self.target = target
        self.id = id
        self.host = host
        self.version = version
        self.state = state
        self.session = session
        self.temporary = temporary
        self.via = via
        self.sinceMs = sinceMs
        self.why = why
        self.keepsRunningAfterLogout = keepsRunningAfterLogout
        self.logoutLingerUser = logoutLingerUser
    }

    public var isOnline: Bool {
        state == "connected" || state == "online" || state == "ready"
    }
}

public struct HerdrTabPane: Codable, Sendable, Equatable {
    public var paneId: String
    public var title: String?

    public init(paneId: String, title: String? = nil) {
        self.paneId = paneId
        self.title = title
    }
}

public struct HerdrTab: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String
    public var terminals: [String]
    public var panes: [String: HerdrTabPane]?

    public init(
        id: String,
        name: String,
        terminals: [String],
        panes: [String: HerdrTabPane]? = nil
    ) {
        self.id = id
        self.name = name
        self.terminals = terminals
        self.panes = panes
    }
}

public struct HerdrSpace: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String
    public var folder: String?
    public var tabs: [HerdrTab]

    public init(id: String, name: String, folder: String? = nil, tabs: [HerdrTab] = []) {
        self.id = id
        self.name = name
        self.folder = folder
        self.tabs = tabs
    }
}

public struct HerdrAppDoc: Codable, Sendable, Equatable {
    public var machine: String?
    public var version: Int
    public var spaces: [HerdrSpace]

    public init(machine: String? = nil, version: Int, spaces: [HerdrSpace]) {
        self.machine = machine
        self.version = version
        self.spaces = spaces
    }
}

public struct HerdrTemplate: Codable, Sendable, Equatable, Identifiable {
    public var id: String { name }
    public var name: String
    public var description: String
    public var command: String
    public var error: String?

    public init(name: String, description: String, command: String, error: String? = nil) {
        self.name = name
        self.description = description
        self.command = command
        self.error = error
    }
}

public struct HerdrSnapshot: Codable, Sendable, Equatable {
    public var connection: HerdrConnectionState
    public var socketPath: String?
    public var version: String?
    public var coreName: String?
    public var features: [String]
    public var terminals: [HerdrTerminal]
    public var machines: [HerdrMachine]
    public var docs: [String: HerdrAppDoc]
    public var templates: [HerdrTemplate]
    public var herdrAppAvailable: Bool
    public var sessionTitles: [String: String]
    public var error: String?

    public init(
        connection: HerdrConnectionState,
        socketPath: String? = nil,
        version: String? = nil,
        coreName: String? = nil,
        features: [String] = [],
        terminals: [HerdrTerminal] = [],
        machines: [HerdrMachine] = [],
        docs: [String: HerdrAppDoc] = [:],
        templates: [HerdrTemplate] = [],
        herdrAppAvailable: Bool = false,
        sessionTitles: [String: String] = [:],
        error: String? = nil
    ) {
        self.connection = connection
        self.socketPath = socketPath
        self.version = version
        self.coreName = coreName
        self.features = features
        self.terminals = terminals
        self.machines = machines
        self.docs = docs
        self.templates = templates
        self.herdrAppAvailable = herdrAppAvailable
        self.sessionTitles = sessionTitles
        self.error = error
    }
}

public struct HerdrSettings: Codable, Sendable, Equatable {
    public var suppressWhenHerdrFrontmost: Bool
    public var bypassPermissionsByDefault: Bool
    public var notifyOnTurnComplete: Bool
    public var mutedTerminals: [String]
    public var mutedSpaces: [String]

    public static let defaults = HerdrSettings(
        suppressWhenHerdrFrontmost: true,
        bypassPermissionsByDefault: true,
        notifyOnTurnComplete: true,
        mutedTerminals: [],
        mutedSpaces: []
    )

    public init(
        suppressWhenHerdrFrontmost: Bool,
        bypassPermissionsByDefault: Bool,
        notifyOnTurnComplete: Bool,
        mutedTerminals: [String],
        mutedSpaces: [String]
    ) {
        self.suppressWhenHerdrFrontmost = suppressWhenHerdrFrontmost
        self.bypassPermissionsByDefault = bypassPermissionsByDefault
        self.notifyOnTurnComplete = notifyOnTurnComplete
        self.mutedTerminals = mutedTerminals
        self.mutedSpaces = mutedSpaces
    }
}

// MARK: - Engine Normalization Helper

/// Engine canonicalization matching `normalizeHerdrEngine` in `apps/desktop/src/shared/herdr.ts`.
public enum HerdrEngine {
    private static let aliases: [String: String] = [
        "claude-code": "claude",
        "antigravity": "agy",
        "kimi-code": "kimi",
        "qwen-code": "qwen",
        "grok-build": "grok",
        "command-code": "cmd",
        "commandcode": "cmd",
    ]

    public static func normalize(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let slashNormalized = trimmed.replacingOccurrences(of: "\\", with: "/")
        let base = slashNormalized.split(separator: "/", omittingEmptySubsequences: false).last.map(String.init) ?? slashNormalized
        var stripped = base
        while stripped.hasPrefix("-") {
            stripped.removeFirst()
        }
        let lower = stripped.lowercased()
        let extensions = [".exe", ".cmd", ".js", ".mjs", ".cjs"]
        var clean = lower
        for ext in extensions where clean.hasSuffix(ext) {
            clean.removeLast(ext.count)
            break
        }
        guard !clean.isEmpty else { return nil }
        return aliases[clean] ?? clean
    }

    public static func machinePrefix(of address: String) -> String? {
        guard let slash = address.firstIndex(of: "/"), slash > address.startIndex else {
            return nil
        }
        return String(address[..<slash])
    }
}
