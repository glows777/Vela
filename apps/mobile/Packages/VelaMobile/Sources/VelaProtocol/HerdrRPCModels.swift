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

/// Locked `scope: "herdr"` RPC requests matching `apps/desktop/src/shared/herdr.ts`.
public enum HerdrScopeRequest: Encodable, Sendable, Equatable {
    case getSnapshot
    case reconnect
    case run(input: HerdrRunInput)
    case launchAgent(intent: HerdrLaunchAgentIntent)
    case kill(terminal: String)
    case rm(terminal: String)
    case restartTerminal(terminal: String)
    case rename(terminal: String, title: String)
    case markSeen(terminal: String, again: Bool? = nil)
    case markUnread(terminal: String)
    case setPinned(terminal: String, pinned: Bool)
    case send(terminal: String, text: String, opts: HerdrSendOptions? = nil)
    case put(terminal: String, name: String, dataBase64: String)
    case readAttachmentImage(terminal: String, path: String, thumbnail: Bool? = nil)
    case interrupt(terminal: String, timeout: Int? = nil)
    case attach(streamId: String, opts: HerdrAttachOptions)
    case detach(streamId: String)
    case setActiveTerminal(terminal: String?)
    case getTranscript(terminal: String, watch: Bool = true)
    case getSubagentTranscript(input: HerdrSubagentTranscriptInput)
    case unwatchTranscript(terminal: String)
    case loadEarlierTranscript(terminal: String)
    case listTranscriptCandidates(terminal: String)
    case bindTranscript(terminal: String, sessionId: String, path: String)
    case getApproval(terminal: String, probeUnreported: Bool? = nil)
    case resolveApproval(input: HerdrResolveApprovalInput)
    case getModelControl(terminal: String, refresh: Bool = false)
    case applyModelChange(input: HerdrModelChangeInput)
    case listCommands(terminal: String)
    case getReplySuggestions(terminal: String)
    case getStepSummaries(terminal: String, keys: [String])
    case readScreen(terminal: String, styled: Bool? = nil)
    case resumeTerminal(terminal: String)
    case sleepTerminal(terminal: String)
    case wakeTerminal(terminal: String)
    case reconnectDisconnected(terminal: String)
    case enqueueMessage(input: HerdrEnqueueMessageInput)
    case steerMessage(input: HerdrSteerMessageInput)
    case sendQueuedNow(input: HerdrSendQueuedNowInput)
    case takeQueuedMessage(input: HerdrQueueItemInput)
    case removeQueuedMessage(input: HerdrQueueItemInput)
    case clearQueue(terminal: String)
    case listRewindPoints(terminal: String)
    case previewRewind(terminal: String, messageId: String)
    case executeRewind(input: HerdrRewindInput)
    case branchSession(input: HerdrBranchInput)
    case setScheduledSend(input: HerdrSetScheduledSendInput)
    case cancelScheduledSend(terminal: String)
    case sendScheduledNow(terminal: String)
    case snoozeTerminal(input: HerdrSnoozeTerminalInput)
    case resumeSnoozedNow(terminal: String)
    case cancelSnooze(terminal: String)
    case archiveTerminal(terminal: String)
    case listArchivedChats
    case getArchivedTranscript(archiveId: String)
    case loadEarlierArchivedTranscript(archiveId: String)
    case reopenArchivedChat(archiveId: String)
    case forgetArchivedChat(archiveId: String)
    case searchTranscripts(input: HerdrTranscriptSearchInput)
    case askSideChat(input: HerdrSideChatAskInput)
    case cancelSideChat(input: HerdrSideChatCancelInput)
    case closeSideChat(input: HerdrSideChatCloseInput)
    case machineConnect(machine: String)
    case machineAdd(input: HerdrMachineAddInput)
    case machineRename(input: HerdrMachineRenameInput)
    case machineRm(machine: String)
    case getSettings
    case saveSettings(patch: HerdrSettingsPatch)
    case getWorktreePrStatus(input: HerdrGetWorktreePrStatusInput)

    enum CodingKeys: String, CodingKey {
        case method
        case input
        case intent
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
        case thumbnail
        case refresh
        case probeUnreported
        case styled
        case messageId
        case archiveId
        case keys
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
        case .restartTerminal(let terminal):
            try container.encode("restartTerminal", forKey: .method)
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
        case .readAttachmentImage(let terminal, let path, let thumbnail):
            try container.encode("readAttachmentImage", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
            try container.encode(path, forKey: .path)
            try container.encodeIfPresent(thumbnail, forKey: .thumbnail)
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
        case .getSubagentTranscript(let input):
            try container.encode("getSubagentTranscript", forKey: .method)
            try container.encode(input, forKey: .input)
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
        case .getApproval(let terminal, let probeUnreported):
            try container.encode("getApproval", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
            try container.encodeIfPresent(probeUnreported, forKey: .probeUnreported)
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
        case .getReplySuggestions(let terminal):
            try container.encode("getReplySuggestions", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .getStepSummaries(let terminal, let keys):
            try container.encode("getStepSummaries", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
            try container.encode(keys, forKey: .keys)
        case .readScreen(let terminal, let styled):
            try container.encode("readScreen", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
            try container.encodeIfPresent(styled, forKey: .styled)
        case .resumeTerminal(let terminal):
            try container.encode("resumeTerminal", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .sleepTerminal(let terminal):
            try container.encode("sleepTerminal", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .wakeTerminal(let terminal):
            try container.encode("wakeTerminal", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .reconnectDisconnected(let terminal):
            try container.encode("reconnectDisconnected", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .enqueueMessage(let input):
            try container.encode("enqueueMessage", forKey: .method)
            try container.encode(input, forKey: .input)
        case .steerMessage(let input):
            try container.encode("steerMessage", forKey: .method)
            try container.encode(input, forKey: .input)
        case .sendQueuedNow(let input):
            try container.encode("sendQueuedNow", forKey: .method)
            try container.encode(input, forKey: .input)
        case .takeQueuedMessage(let input):
            try container.encode("takeQueuedMessage", forKey: .method)
            try container.encode(input, forKey: .input)
        case .removeQueuedMessage(let input):
            try container.encode("removeQueuedMessage", forKey: .method)
            try container.encode(input, forKey: .input)
        case .clearQueue(let terminal):
            try container.encode("clearQueue", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .listRewindPoints(let terminal):
            try container.encode("listRewindPoints", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .previewRewind(let terminal, let messageId):
            try container.encode("previewRewind", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
            try container.encode(messageId, forKey: .messageId)
        case .executeRewind(let input):
            try container.encode("executeRewind", forKey: .method)
            try container.encode(input, forKey: .input)
        case .branchSession(let input):
            try container.encode("branchSession", forKey: .method)
            try container.encode(input, forKey: .input)
        case .setScheduledSend(let input):
            try container.encode("setScheduledSend", forKey: .method)
            try container.encode(input, forKey: .input)
        case .cancelScheduledSend(let terminal):
            try container.encode("cancelScheduledSend", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .sendScheduledNow(let terminal):
            try container.encode("sendScheduledNow", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .snoozeTerminal(let input):
            try container.encode("snoozeTerminal", forKey: .method)
            try container.encode(input, forKey: .input)
        case .resumeSnoozedNow(let terminal):
            try container.encode("resumeSnoozedNow", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .cancelSnooze(let terminal):
            try container.encode("cancelSnooze", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .archiveTerminal(let terminal):
            try container.encode("archiveTerminal", forKey: .method)
            try container.encode(terminal, forKey: .terminal)
        case .listArchivedChats:
            try container.encode("listArchivedChats", forKey: .method)
        case .getArchivedTranscript(let archiveId):
            try container.encode("getArchivedTranscript", forKey: .method)
            try container.encode(archiveId, forKey: .archiveId)
        case .loadEarlierArchivedTranscript(let archiveId):
            try container.encode("loadEarlierArchivedTranscript", forKey: .method)
            try container.encode(archiveId, forKey: .archiveId)
        case .reopenArchivedChat(let archiveId):
            try container.encode("reopenArchivedChat", forKey: .method)
            try container.encode(archiveId, forKey: .archiveId)
        case .forgetArchivedChat(let archiveId):
            try container.encode("forgetArchivedChat", forKey: .method)
            try container.encode(archiveId, forKey: .archiveId)
        case .searchTranscripts(let input):
            try container.encode("searchTranscripts", forKey: .method)
            try container.encode(input, forKey: .input)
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
        case .getWorktreePrStatus(let input):
            try container.encode("getWorktreePrStatus", forKey: .method)
            try container.encode(input, forKey: .input)
        }
    }
}
