import Foundation

// MARK: - Usage Wire Models (Generated Wire Types + Conformances)

public typealias UsageActivityDay = GeneratedProtocol.UsageActivityDay
public typealias UsageCostStatus = GeneratedProtocol.UsageCostStatus
public typealias UsageDailyBucket = GeneratedProtocol.UsageDailyBucket
public typealias UsageDailyEngineSlice = GeneratedProtocol.UsageDailyEngineSlice
public typealias UsageEngine = GeneratedProtocol.UsageEngine
public typealias UsageEngineBreakdown = GeneratedProtocol.UsageEngineBreakdown
public typealias UsageFilterOptions = GeneratedProtocol.UsageFilterOptions
public typealias UsageHourlyBucket = GeneratedProtocol.UsageHourlyBucket
public typealias UsageMachineBreakdown = GeneratedProtocol.UsageMachineBreakdown
public typealias UsageModelBreakdown = GeneratedProtocol.UsageModelBreakdown
public typealias UsagePeriod = GeneratedProtocol.UsagePeriod
public typealias UsagePreferences = GeneratedProtocol.UsagePreferences
public typealias UsageProjectBreakdown = GeneratedProtocol.UsageProjectBreakdown
public typealias UsageQuotaCard = GeneratedProtocol.UsageQuotaCard
public typealias UsageQuotaEngine = GeneratedProtocol.UsageQuotaEngine
public typealias UsageQuotaSource = GeneratedProtocol.UsageQuotaSource
public typealias UsageQuotaWindow = GeneratedProtocol.UsageQuotaWindow
public typealias UsageQuotasResponse = GeneratedProtocol.UsageQuotasResponse
public typealias UsageQuotasResult = UsageQuotasResponse
public typealias UsageRefreshResult = GeneratedProtocol.UsageRefreshResult
public typealias UsageRemoteHostMeta = GeneratedProtocol.UsageRemoteHostMeta
public typealias UsageRemoteSyncStatus = GeneratedProtocol.UsageRemoteSyncStatus
public typealias UsageRpcMethod = GeneratedProtocol.UsageRpcMethod
public typealias UsageStatsResponse = GeneratedProtocol.UsageStatsResponse
public typealias UsageStats = UsageStatsResponse
public typealias UsageSummary = GeneratedProtocol.UsageSummary
public typealias UsageSyncMeta = GeneratedProtocol.UsageSyncMeta

extension UsagePeriod: CaseIterable, Identifiable {
    public static var allCases: [UsagePeriod] {
        [.day, .week, .month, .year, .all]
    }

    public var id: String { rawValue }
}

extension UsageEngine: CaseIterable, Identifiable {
    public static var allCases: [UsageEngine] {
        [.claude, .codex, .agy, .pi, .vela, .aux]
    }

    /// Primary interactive agent engines configurable for flat-rate subscription pricing.
    public static var trackedEngines: [UsageEngine] {
        [.claude, .codex, .agy, .vela, .pi]
    }

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .claude: "Claude Code"
        case .codex: "Codex"
        case .agy: "Antigravity"
        case .pi: "pi"
        case .vela: "Vela"
        case .aux: "Auxiliary"
        }
    }
}

extension UsageDailyBucket: Identifiable {
    public var id: String { date }
}

extension UsageHourlyBucket: Identifiable {
    public var id: Int { hour }
}

extension UsageActivityDay: Identifiable {
    public var id: String { date }
}

extension UsageEngineBreakdown: Identifiable {
    public var id: String { engine.rawValue }
}

extension UsageProjectBreakdown: Identifiable {
    public var id: String { projectSlug }
}

extension UsageMachineBreakdown: Identifiable {
    public var id: String { host }
}

extension UsageModelBreakdown: Identifiable {
    public var id: String { "\(engine.rawValue)::\(model)" }

    /// Auxiliary utility-model usage recorded under the `aux` engine bucket.
    public var isAux: Bool {
        engine == .aux
    }
}

extension UsageQuotaCard: Identifiable {
    public var id: String { engine.rawValue }
}

extension UsageQuotaWindow: Identifiable {}

extension UsageRemoteHostMeta: Identifiable {
    public var id: String { host }
}

// MARK: - Usage Scope RPC Wire Requests (`scope: "usage"`)
// Generated directly from `apps/desktop/src/shared/protocol/usage-contract.ts`
// along with `BridgeRPCClientHost` typed RPC methods (`UsageProtocol.generated.swift`).

public typealias UsageScopeRequest = GeneratedProtocol.UsageScopeRequest

public extension BridgeClient {
    /// Default timeout for `usage.getStats`, allowing headroom for first-run local indexing.
    static let usageStatsTimeoutSeconds: Double = 30

    /// Default timeout for `usage.refresh`, allowing headroom for local + remote SSH scans.
    static let usageRefreshTimeoutSeconds: Double = 45
}
