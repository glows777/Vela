import Foundation

// MARK: - Herdr Scope RPC Payloads & Launch Builders (Generated Wire Types + Extensions)

public typealias HerdrTerminalSize = GeneratedProtocol.HerdrTerminalSize
public typealias HerdrRunInput = GeneratedProtocol.HerdrRunInput
public typealias HerdrLaunchAgentIntent = GeneratedProtocol.HerdrLaunchAgentIntent
public typealias HerdrAttachOptions = GeneratedProtocol.HerdrAttachOptions
public typealias HerdrAttachInfo = GeneratedProtocol.HerdrAttachInfo
public typealias HerdrInterruptResult = GeneratedProtocol.HerdrInterruptResult
public typealias HerdrRestartTerminalErrorCode = GeneratedProtocol.HerdrRestartTerminalErrorCode
public typealias HerdrRestartTerminalResult = GeneratedProtocol.HerdrRestartTerminalResult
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
public typealias HerdrMachineAddInput = GeneratedProtocol.HerdrMachineAddInput
public typealias HerdrMachineRenameInput = GeneratedProtocol.HerdrMachineRenameInput
public typealias HerdrSpaceRenameInput = GeneratedProtocol.HerdrSpaceRenameInput
public typealias HerdrSettingsPatch = GeneratedProtocol.HerdrSettingsPatch
public typealias HerdrGetWorktreePrStatusInput = GeneratedProtocol.HerdrGetWorktreePrStatusInput
public typealias HerdrWorktreePrStatus = GeneratedProtocol.HerdrWorktreePrStatus
public typealias HerdrWorktreePrInfo = GeneratedProtocol.HerdrWorktreePrInfo
public typealias HerdrWorktreeCiState = GeneratedProtocol.HerdrWorktreeCiState
public typealias HerdrWorktreePrState = GeneratedProtocol.HerdrWorktreePrState
public typealias HerdrWorktreePrReason = GeneratedProtocol.HerdrWorktreePrReason
public typealias HerdrWorktreeInspection = GeneratedProtocol.HerdrWorktreeInspection
public typealias HerdrQueueAttachmentInput = GeneratedProtocol.HerdrQueueAttachmentInput
public typealias HerdrQueueAttachmentMeta = GeneratedProtocol.HerdrQueueAttachmentMeta
public typealias HerdrQueueItemInput = GeneratedProtocol.HerdrQueueItemInput
public typealias HerdrQueuePauseReason = GeneratedProtocol.HerdrQueuePauseReason
public typealias HerdrQueuedItemSummary = GeneratedProtocol.HerdrQueuedItemSummary
public typealias HerdrTerminalQueueState = GeneratedProtocol.HerdrTerminalQueueState
public typealias HerdrTakenQueuedItem = GeneratedProtocol.HerdrTakenQueuedItem
public typealias HerdrEnqueueMessageInput = GeneratedProtocol.HerdrEnqueueMessageInput
public typealias HerdrSteerMessageInput = GeneratedProtocol.HerdrSteerMessageInput
public typealias HerdrSteerMessageResult = GeneratedProtocol.HerdrSteerMessageResult
public typealias HerdrSendQueuedNowInput = GeneratedProtocol.HerdrSendQueuedNowInput
public typealias HerdrSendQueuedNowResult = GeneratedProtocol.HerdrSendQueuedNowResult

/// Locked `scope: "herdr"` RPC requests (generated from `herdr-contract.ts`).
public typealias HerdrScopeRequest = GeneratedProtocol.HerdrScopeRequest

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
