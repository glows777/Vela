import Foundation

// MARK: - Core Herdr Snapshot & Layout Models (Generated Wire Types + Extensions)

public enum HerdrLabels {
    public static let appDoc = "herdr-app"
    public static let space = "herdr.space"
    public static let tab = "herdr.tab"
    public static let seen = "herdr.seen"
    public static let pinned = "herdr.pinned"
    public static let guiLaunch = "vela.gui"
    public static let session = "vela.session"
    public static let title = "vela.title"
    public static let project = "vela.project"
    public static let projectId = "vela.project.id"
    public static let projectRole = "vela.role"
    public static let projectThread = "vela.thread"
    public static let projectReadOnly = "vela.readonly"
    public static let maxPutBytes = 8 * 1024 * 1024
}

public typealias HerdrConnectionState = GeneratedProtocol.HerdrConnectionState
public typealias HerdrStatus = GeneratedProtocol.HerdrStatus
public typealias HerdrForeground = GeneratedProtocol.HerdrForeground
public typealias HerdrFirstMessage = GeneratedProtocol.HerdrFirstMessage
public typealias HerdrTerminal = GeneratedProtocol.HerdrTerminal
public typealias HerdrMachine = GeneratedProtocol.HerdrMachine
public typealias HerdrTabPane = GeneratedProtocol.HerdrTabPane
public typealias HerdrTab = GeneratedProtocol.HerdrTab
public typealias HerdrSpace = GeneratedProtocol.HerdrSpace
public typealias HerdrAppDoc = GeneratedProtocol.HerdrAppDoc
public typealias HerdrTemplate = GeneratedProtocol.HerdrTemplate
public typealias HerdrSnapshot = GeneratedProtocol.HerdrSnapshot
public typealias HerdrSettings = GeneratedProtocol.HerdrSettings
public typealias HerdrSidebarTerminalKind = GeneratedProtocol.HerdrSidebarTerminalKind
public typealias HerdrSidebarAgentTone = GeneratedProtocol.HerdrSidebarAgentTone
public typealias HerdrSidebarStatusMarkKind = GeneratedProtocol.HerdrSidebarStatusMarkKind
public typealias HerdrSidebarTabPane = GeneratedProtocol.HerdrSidebarTabPane
public typealias HerdrSidebarTree = GeneratedProtocol.HerdrSidebarTree
public typealias HerdrSidebarTreeItem = GeneratedProtocol.HerdrSidebarTreeItem
public typealias HerdrSidebarTreeSpace = GeneratedProtocol.HerdrSidebarTreeSpace
public typealias HerdrSidebarTreeMachineGroup = GeneratedProtocol.HerdrSidebarTreeMachineGroup

extension HerdrSidebarTabPane: Identifiable {
    public var id: String { address }
}

extension HerdrSidebarTreeItem: Identifiable {
    public var id: String { terminal.address }
}

extension HerdrSidebarTreeSpace: Identifiable {
    public var id: String { key }
}

extension HerdrSidebarTreeMachineGroup: Identifiable {
    public var id: String { machine ?? "__local__" }
    public var displayName: String { machine ?? "This computer" }
}

extension HerdrTerminal: Identifiable {
    public var id: String { address }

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

    /// Returns the `vela.project` slug when this terminal belongs to a Vela Project.
    public var projectSlug: String? {
        guard let raw = labels[HerdrLabels.project]?.trimmingCharacters(in: .whitespacesAndNewlines),
            !raw.isEmpty
        else { return nil }
        return raw
    }

    /// Returns true when this terminal is managed by a Vela Project (`vela.project` label set)
    /// and must stay hidden from standalone `AGENTS` lists.
    public var isProjectTerminal: Bool {
        projectSlug != nil
    }
}

extension HerdrMachine: Identifiable {
    public var isOnline: Bool {
        state == "connected" || state == "online" || state == "ready"
    }
}

extension HerdrTab: Identifiable {}
extension HerdrSpace: Identifiable {}

extension HerdrTemplate: Identifiable {
    public var id: String { name }
}

public extension HerdrSettings {
    static let defaults = HerdrSettings(
        suppressWhenHerdrFrontmost: true,
        bypassPermissionsByDefault: true,
        notifyOnTurnComplete: true,
        mutedTerminals: [],
        mutedSpaces: []
    )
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
