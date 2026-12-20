import Foundation

// MARK: - Herdr Machine Management & Settings Patch Models
// Exact Swift port of `apps/desktop/src/main/herdr/machine-ipc.ts`
// and `apps/desktop/src/main/herdr/ipc-validate.ts`.

public struct HerdrMachineAddInput: Codable, Sendable, Equatable {
    public var target: String?
    public var via: String?
    public var name: String?
    public var session: String?
    public var temporary: Bool?

    public init(
        target: String? = nil,
        via: String? = nil,
        name: String? = nil,
        session: String? = nil,
        temporary: Bool? = nil
    ) {
        self.target = target
        self.via = via
        self.name = name
        self.session = session
        self.temporary = temporary
    }
}

public struct HerdrMachineRenameInput: Codable, Sendable, Equatable {
    public var machine: String
    public var newName: String

    public init(machine: String, newName: String) {
        self.machine = machine
        self.newName = newName
    }
}

public struct HerdrSettingsPatch: Encodable, Sendable, Equatable {
    public var suppressWhenHerdrFrontmost: Bool?
    public var bypassPermissionsByDefault: Bool?
    public var notifyOnTurnComplete: Bool?
    public var mutedTerminals: [String]?
    public var mutedSpaces: [String]?

    public init(
        suppressWhenHerdrFrontmost: Bool? = nil,
        bypassPermissionsByDefault: Bool? = nil,
        notifyOnTurnComplete: Bool? = nil,
        mutedTerminals: [String]? = nil,
        mutedSpaces: [String]? = nil
    ) {
        self.suppressWhenHerdrFrontmost = suppressWhenHerdrFrontmost
        self.bypassPermissionsByDefault = bypassPermissionsByDefault
        self.notifyOnTurnComplete = notifyOnTurnComplete
        self.mutedTerminals = mutedTerminals
        self.mutedSpaces = mutedSpaces
    }
}
