#if os(iOS)
import Foundation
import VelaProtocol

// MARK: - Stateful Intelligent UI Compiler Cache & Usage Transport Conformance
// Stateless Workspace Inspector, Bridge Notifications, Herdr Machine/Settings, and
// Usage RPCs are generated onto `BridgeRPCClientHost` in `VelaProtocol/Generated/`.

extension BridgeSessionModel {
    // MARK: Intelligent UI Host Compiler (`scope: "ui"`)

    public func compileIntelligentUi(
        source: String,
        streaming: Bool = false,
        mode: VelaUiCompileMode = .fenced,
        ptySoftWrap: Bool = false
    ) async throws -> VelaUiCompileResult {
        let includeRuntime = cachedIntelligentUiRuntime == nil
        let result = try await client.compileIntelligentUi(
            source: source,
            streaming: streaming,
            includeRuntime: includeRuntime,
            mode: mode,
            ptySoftWrap: ptySoftWrap
        )
        if let runtime = result.runtimeSource, !runtime.isEmpty {
            cachedIntelligentUiRuntime = runtime
        }
        return result
    }
}

extension BridgeSessionModel: UsageRPCTransport {
    public var isUsageTransportConnected: Bool {
        connectionStatus.isConnected
    }
}
#endif
