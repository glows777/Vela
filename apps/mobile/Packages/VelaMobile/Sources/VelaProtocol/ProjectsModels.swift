import Foundation

// MARK: - Projects Wire Models (Generated Wire Types + Identifiable Extensions)

public typealias ProjectsRpcMethod = GeneratedProtocol.ProjectsRpcMethod
public typealias ProjectRole = GeneratedProtocol.ProjectRole
public typealias ProjectEngineId = GeneratedProtocol.ProjectEngineId
public typealias ProjectEngineTarget = GeneratedProtocol.ProjectEngineTarget
public typealias ProjectEngineDefaults = GeneratedProtocol.ProjectEngineDefaults
public typealias ProjectRepo = GeneratedProtocol.ProjectRepo
public typealias ProjectMainSessionRecord = GeneratedProtocol.ProjectMainSessionRecord
public typealias ProjectRecord = GeneratedProtocol.ProjectRecord
public typealias ProjectThreadStatus = GeneratedProtocol.ProjectThreadStatus
public typealias ProjectThreadTodoStatus = GeneratedProtocol.ProjectThreadTodoStatus
public typealias ProjectThreadTodoItem = GeneratedProtocol.ProjectThreadTodoItem
public typealias ProjectThreadTodoSummary = GeneratedProtocol.ProjectThreadTodoSummary
public typealias ProjectThreadOrigin = GeneratedProtocol.ProjectThreadOrigin
public typealias ProjectThreadRef = GeneratedProtocol.ProjectThreadRef
public typealias ProjectAttachedOutputKind = GeneratedProtocol.ProjectAttachedOutputKind
public typealias ProjectAttachedOutput = GeneratedProtocol.ProjectAttachedOutput
public typealias ProjectDecisionOption = GeneratedProtocol.ProjectDecisionOption
public typealias ProjectDecisionPrompt = GeneratedProtocol.ProjectDecisionPrompt
public typealias ProjectDecisionResolution = GeneratedProtocol.ProjectDecisionResolution
public typealias ProjectDecisionSelection = GeneratedProtocol.ProjectDecisionSelection
public typealias ProjectQuotedMessageSnapshot = GeneratedProtocol.ProjectQuotedMessageSnapshot
public typealias ProjectMessageAuthor = GeneratedProtocol.ProjectMessageAuthor
public typealias ProjectMessage = GeneratedProtocol.ProjectMessage
public typealias ProjectTurnPhase = GeneratedProtocol.ProjectTurnPhase
public typealias ProjectTurnStatus = GeneratedProtocol.ProjectTurnStatus
public typealias PrActivityEventKind = GeneratedProtocol.PrActivityEventKind
public typealias ProjectSubscriptionSummary = GeneratedProtocol.ProjectSubscriptionSummary
public typealias ProjectThreadProposalItemStatus = GeneratedProtocol.ProjectThreadProposalItemStatus
public typealias ProjectThreadProposalItem = GeneratedProtocol.ProjectThreadProposalItem
public typealias ProjectThreadProposalStatus = GeneratedProtocol.ProjectThreadProposalStatus
public typealias ProjectThreadProposal = GeneratedProtocol.ProjectThreadProposal
public typealias ProjectMemoryLayer = GeneratedProtocol.ProjectMemoryLayer
public typealias ProjectMemoryType = GeneratedProtocol.ProjectMemoryType
public typealias ProjectMemoryEntry = GeneratedProtocol.ProjectMemoryEntry
public typealias ProjectMemoryFileKind = GeneratedProtocol.ProjectMemoryFileKind
public typealias ProjectMemoryFileSummary = GeneratedProtocol.ProjectMemoryFileSummary
public typealias ProjectMemoryFileDetail = GeneratedProtocol.ProjectMemoryFileDetail
public typealias ProjectLibraryNodeKind = GeneratedProtocol.ProjectLibraryNodeKind
public typealias ProjectLibraryFileCategory = GeneratedProtocol.ProjectLibraryFileCategory
public typealias ProjectLibraryFileTypeFilter = GeneratedProtocol.ProjectLibraryFileTypeFilter
public typealias ProjectLibrarySortField = GeneratedProtocol.ProjectLibrarySortField
public typealias ProjectLibrarySortDirection = GeneratedProtocol.ProjectLibrarySortDirection
public typealias ProjectLibraryNode = GeneratedProtocol.ProjectLibraryNode
public typealias ProjectLibraryTreeResult = GeneratedProtocol.ProjectLibraryTreeResult
public typealias ProjectLibraryReadSource = GeneratedProtocol.ProjectLibraryReadSource
public typealias ProjectLibraryEncoding = GeneratedProtocol.ProjectLibraryEncoding
public typealias ProjectLibraryReadFileResult = GeneratedProtocol.ProjectLibraryReadFileResult
public typealias ProjectRoutineTrigger = GeneratedProtocol.ProjectRoutineTrigger
public typealias ProjectRoutineTarget = GeneratedProtocol.ProjectRoutineTarget
public typealias ProjectRoutineRunStatus = GeneratedProtocol.ProjectRoutineRunStatus
public typealias ProjectRoutineTriggerKind = GeneratedProtocol.ProjectRoutineTriggerKind
public typealias ProjectRoutine = GeneratedProtocol.ProjectRoutine
public typealias ProjectRoutineRunRecord = GeneratedProtocol.ProjectRoutineRunRecord
public typealias ProjectRoutinesListResult = GeneratedProtocol.ProjectRoutinesListResult
public typealias ProjectNotificationKind = GeneratedProtocol.ProjectNotificationKind
public typealias ProjectNotificationItem = GeneratedProtocol.ProjectNotificationItem
public typealias ProjectNotificationEvent = GeneratedProtocol.ProjectNotificationEvent
public typealias ProjectP2PGrant = GeneratedProtocol.ProjectP2PGrant
public typealias ProjectP2PMessageMode = GeneratedProtocol.ProjectP2PMessageMode
public typealias ProjectP2PApprovalDecision = GeneratedProtocol.ProjectP2PApprovalDecision
public typealias ProjectP2PApprovalStatus = GeneratedProtocol.ProjectP2PApprovalStatus
public typealias ProjectP2PApprovalRequest = GeneratedProtocol.ProjectP2PApprovalRequest
public typealias ProjectP2PDeliveryStatus = GeneratedProtocol.ProjectP2PDeliveryStatus
public typealias ProjectP2PDeliveryReceipt = GeneratedProtocol.ProjectP2PDeliveryReceipt
public typealias ProjectP2PResolveApprovalResult = GeneratedProtocol.ProjectP2PResolveApprovalResult
public typealias ProjectInfoResult = GeneratedProtocol.ProjectInfoResult
public typealias ProjectThreadsWithProposalsResult = GeneratedProtocol.ProjectThreadsWithProposalsResult
public typealias ProjectReadThreadTerminalSummary = GeneratedProtocol.ProjectReadThreadTerminalSummary
public typealias ProjectReadThreadResult = GeneratedProtocol.ProjectReadThreadResult
public typealias ProjectSteerThreadResult = GeneratedProtocol.ProjectSteerThreadResult
public typealias ProjectThreadApproval = GeneratedProtocol.ProjectThreadApproval
public typealias ProjectResolveApprovalVia = GeneratedProtocol.ProjectResolveApprovalVia
public typealias ProjectResolveApprovalResult = GeneratedProtocol.ProjectResolveApprovalResult
public typealias ProjectBootstrapLinkedFolder = GeneratedProtocol.ProjectBootstrapLinkedFolder
public typealias ProjectBootstrapContextDirs = GeneratedProtocol.ProjectBootstrapContextDirs
public typealias ProjectLaunchBootstrapContext = GeneratedProtocol.ProjectLaunchBootstrapContext
public typealias ProjectWorktreeSetupResult = GeneratedProtocol.ProjectWorktreeSetupResult
public typealias ProjectCreatedWorktreeResult = GeneratedProtocol.ProjectCreatedWorktreeResult
public typealias ProjectLaunchMainResult = GeneratedProtocol.ProjectLaunchMainResult
public typealias ProjectLaunchWorkerThreadResult = GeneratedProtocol.ProjectLaunchWorkerThreadResult
public typealias ProjectTerminalSessionIdentity = GeneratedProtocol.ProjectTerminalSessionIdentity
public typealias ProjectAdoptTerminalResult = GeneratedProtocol.ProjectAdoptTerminalResult
public typealias ProjectHandoffMainResult = GeneratedProtocol.ProjectHandoffMainResult
public typealias ProjectStartProposedThreadResult = GeneratedProtocol.ProjectStartProposedThreadResult
public typealias ProjectStartAllProposedThreadFailure = GeneratedProtocol.ProjectStartAllProposedThreadFailure
public typealias ProjectStartAllProposedThreadsResult = GeneratedProtocol.ProjectStartAllProposedThreadsResult
public typealias ProjectSleepThreadMode = GeneratedProtocol.ProjectSleepThreadMode
public typealias ProjectSleepThreadResult = GeneratedProtocol.ProjectSleepThreadResult
public typealias ProjectWakeThreadMode = GeneratedProtocol.ProjectWakeThreadMode
public typealias ProjectWakeThreadResult = GeneratedProtocol.ProjectWakeThreadResult
public typealias ProjectInstructionsReadResult = GeneratedProtocol.ProjectInstructionsReadResult
public typealias ProjectInstructionsWriteResult = GeneratedProtocol.ProjectInstructionsWriteResult
public typealias ProjectDeletedPreservedWorktree = GeneratedProtocol.ProjectDeletedPreservedWorktree
public typealias ProjectDeletedResult = GeneratedProtocol.ProjectDeletedResult
public typealias ProjectCleanupWorktreeResult = GeneratedProtocol.ProjectCleanupWorktreeResult
public typealias ProjectActiveWorkProjection = GeneratedProtocol.ProjectActiveWorkProjection
public typealias ProjectCleanableLandedWorktreeItem = GeneratedProtocol.ProjectCleanableLandedWorktreeItem
public typealias ProjectInspectCleanableLandedWorktreesResult = GeneratedProtocol.ProjectInspectCleanableLandedWorktreesResult
public typealias ProjectCleanedLandedWorktreeItem = GeneratedProtocol.ProjectCleanedLandedWorktreeItem
public typealias ProjectSkippedLandedWorktreeItem = GeneratedProtocol.ProjectSkippedLandedWorktreeItem
public typealias ProjectErroredLandedWorktreeItem = GeneratedProtocol.ProjectErroredLandedWorktreeItem
public typealias ProjectCleanupLandedWorktreesResult = GeneratedProtocol.ProjectCleanupLandedWorktreesResult
public typealias ProjectMemoryDreamSummary = GeneratedProtocol.ProjectMemoryDreamSummary
public typealias ProjectFlushCoordinatorAction = GeneratedProtocol.ProjectFlushCoordinatorAction
public typealias ProjectFlushMemoryCompactResult = GeneratedProtocol.ProjectFlushMemoryCompactResult
public typealias ProjectRemovedResult = GeneratedProtocol.ProjectRemovedResult
public typealias ProjectRevokedResult = GeneratedProtocol.ProjectRevokedResult
public typealias ProjectMessagesPageResult = GeneratedProtocol.ProjectMessagesPageResult
public typealias ProjectMessageDeliveryMode = GeneratedProtocol.ProjectMessageDeliveryMode
public typealias ProjectMessageDeliveryOutcome = GeneratedProtocol.ProjectMessageDeliveryOutcome
public typealias ProjectTargetQueuePauseReason = GeneratedProtocol.ProjectTargetQueuePauseReason
public typealias ProjectQueuedMessageSummary = GeneratedProtocol.ProjectQueuedMessageSummary
public typealias ProjectTargetQueueState = GeneratedProtocol.ProjectTargetQueueState
public typealias ProjectStopTurnResult = GeneratedProtocol.ProjectStopTurnResult
public typealias ProjectPromoteQueuedResult = GeneratedProtocol.ProjectPromoteQueuedResult
public typealias ProjectCancelQueuedResult = GeneratedProtocol.ProjectCancelQueuedResult
public typealias ProjectRewindPoint = GeneratedProtocol.ProjectRewindPoint
public typealias ProjectRewindInfo = GeneratedProtocol.ProjectRewindInfo
public typealias ProjectRewindResult = GeneratedProtocol.ProjectRewindResult
public typealias ProjectSendMessageResult = GeneratedProtocol.ProjectSendMessageResult
public typealias ProjectSubmitDecisionResult = GeneratedProtocol.ProjectSubmitDecisionResult
public typealias ProjectSubscriptionsListResult = GeneratedProtocol.ProjectSubscriptionsListResult
public typealias ProjectPresenceViewResult = GeneratedProtocol.ProjectPresenceViewResult
public typealias ProjectReconcileMainStatus = GeneratedProtocol.ProjectReconcileMainStatus
public typealias ProjectBridgeEvent = GeneratedProtocol.ProjectBridgeEvent
public typealias ProjectEngineTargetPatch = GeneratedProtocol.ProjectEngineTargetPatch
public typealias ProjectEngineDefaultsPatch = GeneratedProtocol.ProjectEngineDefaultsPatch
public typealias ProjectUpdatePatch = GeneratedProtocol.ProjectUpdatePatch
public typealias ProjectStartProposedOverrides = GeneratedProtocol.ProjectStartProposedOverrides
public typealias ProjectRoutineUpsertInput = GeneratedProtocol.ProjectRoutineUpsertInput
public typealias ProjectPresenceViewKind = GeneratedProtocol.ProjectPresenceViewKind
public typealias ProjectsScopeRequest = GeneratedProtocol.ProjectsScopeRequest

extension ProjectRecord: Identifiable {}
extension ProjectRepo: Identifiable {}
extension ProjectMainSessionRecord: Identifiable {}
extension ProjectThreadRef: Identifiable {}
extension ProjectThreadProposal: Identifiable {}
extension ProjectThreadProposalItem: Identifiable {}
extension ProjectRoutine: Identifiable {}
extension ProjectRoutineRunRecord: Identifiable {}
extension ProjectNotificationEvent: Identifiable {}
extension ProjectP2PApprovalRequest: Identifiable {}
extension ProjectMessage: Identifiable {}
extension ProjectDecisionPrompt: Identifiable {}
extension ProjectDecisionOption: Identifiable {
    public var id: String { key }
}
extension ProjectQueuedMessageSummary: Identifiable {}

extension ProjectRewindPoint: Identifiable {
    public var id: String { projectMessageId }
}

extension ProjectSubscriptionSummary: Identifiable {
    public var id: String {
        switch self {
        case .pr(let id, _, _, _, _, _, _, _, _, _, _, _, _, _):
            return id
        case .url(let id, _, _, _, _, _, _, _, _, _):
            return id
        }
    }

    public var projectSlug: String {
        switch self {
        case .pr(_, let projectSlug, _, _, _, _, _, _, _, _, _, _, _, _):
            return projectSlug
        case .url(_, let projectSlug, _, _, _, _, _, _, _, _):
            return projectSlug
        }
    }

    public var threadId: String {
        switch self {
        case .pr(_, _, let threadId, _, _, _, _, _, _, _, _, _, _, _):
            return threadId
        case .url(_, _, let threadId, _, _, _, _, _, _, _):
            return threadId
        }
    }
}

extension ProjectP2PGrant: Identifiable {
    public var id: String { key }
}

extension ProjectLibraryNode: Identifiable {
    public var id: String { path }
}

extension ProjectMemoryFileSummary: Identifiable, Hashable {
    public var id: String { "\(layer.rawValue):\(filename)" }

    public func hash(into hasher: inout Hasher) {
        hasher.combine(layer)
        hasher.combine(filename)
        hasher.combine(kind)
        hasher.combine(updatedAt)
    }
}
