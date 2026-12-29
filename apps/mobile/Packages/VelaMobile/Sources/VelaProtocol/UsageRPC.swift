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
// Mirrors `apps/desktop/src/shared/protocol/usage-contract.ts` verbatim.

public enum UsageScopeRequest: Encodable, Sendable, Equatable {
    case getStats(
        period: UsagePeriod? = nil,
        date: String? = nil,
        engine: UsageEngine? = nil,
        host: String? = nil,
        model: String? = nil
    )
    case getQuotas(force: Bool? = nil)
    case refresh(includeRemote: Bool? = nil, forceRemote: Bool? = nil)
    case getPreferences
    case setIncludedEngines(includedEngines: [String: Bool])

    enum CodingKeys: String, CodingKey {
        case method
        case period
        case date
        case engine
        case host
        case model
        case force
        case includeRemote
        case forceRemote
        case includedEngines
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .getStats(let period, let date, let engine, let host, let model):
            try container.encode(UsageRpcMethod.getStats.rawValue, forKey: .method)
            try container.encodeIfPresent(period, forKey: .period)
            if let trimmedDate = date?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmedDate.isEmpty {
                try container.encode(trimmedDate, forKey: .date)
            }
            try container.encodeIfPresent(engine, forKey: .engine)
            if let trimmedHost = host?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmedHost.isEmpty {
                try container.encode(trimmedHost, forKey: .host)
            }
            if let trimmedModel = model?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmedModel.isEmpty {
                try container.encode(trimmedModel, forKey: .model)
            }
        case .getQuotas(let force):
            try container.encode(UsageRpcMethod.getQuotas.rawValue, forKey: .method)
            try container.encodeIfPresent(force, forKey: .force)
        case .refresh(let includeRemote, let forceRemote):
            try container.encode(UsageRpcMethod.refresh.rawValue, forKey: .method)
            try container.encodeIfPresent(includeRemote, forKey: .includeRemote)
            try container.encodeIfPresent(forceRemote, forKey: .forceRemote)
        case .getPreferences:
            try container.encode(UsageRpcMethod.getPreferences.rawValue, forKey: .method)
        case .setIncludedEngines(let includedEngines):
            try container.encode(UsageRpcMethod.setIncludedEngines.rawValue, forKey: .method)
            try container.encode(includedEngines, forKey: .includedEngines)
        }
    }
}

// MARK: - Strongly Typed `BridgeClient` Usage RPCs

public extension BridgeClient {
    /// Default timeout for `usage.getStats`, allowing headroom for first-run local indexing.
    static let usageStatsTimeoutSeconds: Double = 30

    /// Default timeout for `usage.refresh`, allowing headroom for local + remote SSH scans.
    static let usageRefreshTimeoutSeconds: Double = 45

    func usageGetStats(
        period: UsagePeriod? = nil,
        date: String? = nil,
        engine: UsageEngine? = nil,
        host: String? = nil,
        model: String? = nil,
        timeoutSeconds: Double? = BridgeClient.usageStatsTimeoutSeconds
    ) async throws -> UsageStatsResponse {
        try await sendRequest(
            scope: .usage,
            payload: UsageScopeRequest.getStats(
                period: period,
                date: date,
                engine: engine,
                host: host,
                model: model
            ),
            as: UsageStatsResponse.self,
            timeoutSeconds: timeoutSeconds
        )
    }

    func usageGetQuotas(
        force: Bool? = nil,
        timeoutSeconds: Double? = nil
    ) async throws -> UsageQuotasResponse {
        try await sendRequest(
            scope: .usage,
            payload: UsageScopeRequest.getQuotas(force: force),
            as: UsageQuotasResponse.self,
            timeoutSeconds: timeoutSeconds
        )
    }

    func usageRefresh(
        includeRemote: Bool? = nil,
        forceRemote: Bool? = nil,
        timeoutSeconds: Double? = BridgeClient.usageRefreshTimeoutSeconds
    ) async throws -> UsageRefreshResult {
        try await sendRequest(
            scope: .usage,
            payload: UsageScopeRequest.refresh(
                includeRemote: includeRemote,
                forceRemote: forceRemote
            ),
            as: UsageRefreshResult.self,
            timeoutSeconds: timeoutSeconds
        )
    }

    func usageGetPreferences(
        timeoutSeconds: Double? = nil
    ) async throws -> UsagePreferences {
        try await sendRequest(
            scope: .usage,
            payload: UsageScopeRequest.getPreferences,
            as: UsagePreferences.self,
            timeoutSeconds: timeoutSeconds
        )
    }

    func usageSetIncludedEngines(
        _ includedEngines: [String: Bool],
        timeoutSeconds: Double? = nil
    ) async throws -> UsagePreferences {
        try await sendRequest(
            scope: .usage,
            payload: UsageScopeRequest.setIncludedEngines(includedEngines: includedEngines),
            as: UsagePreferences.self,
            timeoutSeconds: timeoutSeconds
        )
    }
}
