/**
 * Shared serializable IPC contract for Vela Projects (`window.vela.projects`).
 *
 * Strictly free of runtime `zod`, Node, Electron, and Bun imports so preload,
 * renderer, and main share one clean boundary.
 */

import type { Message } from './bridge-messages.ts'
import type { HerdrRewindPreview } from './herdr-rewind.ts'
import type { HerdrWorktreeInspection } from './herdr-worktree.ts'
import type {
  LibraryTreeResult,
  P2PApprovalRequest,
  P2PDeliveryReceipt,
  P2PGrant,
  ProjectCancelQueuedResult,
  ProjectMemoryFileSummary,
  ProjectMessage,
  ProjectMessageDeliveryOutcome,
  ProjectNotificationEvent,
  ProjectPromoteQueuedResult,
  ProjectQueuedMessageSummary,
  ProjectRecord,
  ProjectRewindInfo,
  ProjectRewindResult,
  ProjectRoutineRunRecord,
  ProjectStopTurnResult,
  ProjectSubscriptionSummary,
  ProjectTargetQueueState,
  ProjectThreadProposal,
  ProjectThreadRef,
  ProjectThreadTodoSummary,
  ProjectTurnStatus,
} from './projects.ts'
import { PROJECTS_METHODS, PROJECTS_REQUEST } from './protocol/methods.ts'
import type { ProjectsContractRequest } from './protocol/projects-contract.ts'

export { PROJECTS_METHODS, PROJECTS_REQUEST }

/** IPC channel pushing sanitized live `ProjectRuntime` state events to main windows. */
export const PROJECTS_EVENT = 'vela:projects:event'

type WithOptionalHostId<T> = T extends unknown ? T & { hostId?: string } : never

export type ProjectsRequest = WithOptionalHostId<ProjectsContractRequest>

type ProjectInfoSnapshot = {
  project: ProjectRecord
  instructions: string
  threads: ProjectThreadRef[]
  pendingProposals: ProjectThreadProposal[]
  pendingP2PApprovals: P2PApprovalRequest[]
  p2pGrants: P2PGrant[]
  memoryFiles?: ProjectMemoryFileSummary[]
  memoryOverviewError?: string
  libraryTree?: LibraryTreeResult
  libraryOverviewError?: string
}

type ProjectInstructionsReadResult = {
  projectSlug: string
  content: string
}

type ProjectInstructionsWriteResult = {
  projectSlug: string
  saved: true
  length: number
}

type ProjectThreadReadView = {
  projectSlug: string
  thread: ProjectThreadRef
  terminal: {
    address: string
    state: string
    status?: { state?: string; msg?: string }
    turn: number
    exitCode?: number | null
    signal?: string | null
  } | null
  todo: ProjectThreadTodoSummary | null
  messages: Message[]
  screen?: string
}

type ProjectThreadSteerResult = {
  projectSlug: string
  threadId: string
  terminalAddress: string
  sent: true
  wokeThread: boolean
}

type ProjectMessagesPageResult = {
  projectSlug: string
  target: string
  messages: ProjectMessage[]
  hasMore: boolean
  turnStatus?: ProjectTurnStatus | null
  queue?: ProjectTargetQueueState | null
}

export type ProjectSendMessageResult = {
  projectSlug: string
  target: string
  message?: ProjectMessage
  delivery?: ProjectMessageDeliveryOutcome
  queuedItem?: ProjectQueuedMessageSummary
}

type ProjectSubscriptionsListResult = {
  projectSlug: string
  subscriptions: ProjectSubscriptionSummary[]
}

type ProjectPresenceViewResult = {
  projectSlug: string
  ok: boolean
}

/**
 * Secret-free, JSON-serializable subset of `ProjectRuntimeEvent` pushed over
 * `PROJECTS_EVENT` to Desktop renderer windows.
 */
type ProjectsBridgeEventPayload =
  | { type: 'started'; owner: string; acquiredAt: number }
  | { type: 'disposed' }
  | { type: 'project_created'; project: ProjectRecord }
  | { type: 'project_updated'; project: ProjectRecord }
  | { type: 'project_deleted'; slug: string }
  | {
      type: 'main_launched'
      projectSlug: string
      threadId: string
      terminalAddress: string
    }
  | {
      type: 'main_handed_off'
      projectSlug: string
      previousTerminalAddress: string | null
      terminalAddress: string
      threadId: string
    }
  | {
      type: 'thread_launched'
      projectSlug: string
      thread: ProjectThreadRef
    }
  | {
      type: 'thread_adopted'
      projectSlug: string
      thread: ProjectThreadRef
    }
  | {
      type: 'reconciled'
      projectSlugs: string[]
      changedProjectSlugs: string[]
    }
  | { type: 'reconcile_error'; message: string }
  | { type: 'routine_run'; record: ProjectRoutineRunRecord }
  | { type: 'project_notification'; notification: ProjectNotificationEvent }
  | {
      type: 'project_message_appended'
      projectSlug: string
      target: string
      message: ProjectMessage
    }
  | {
      type: 'project_subscriptions_changed'
      projectSlug: string
      subscriptions: ProjectSubscriptionSummary[]
    }
  | {
      type: 'project_turn_state_changed'
      projectSlug: string
      target: string
      status: ProjectTurnStatus
    }
  | {
      type: 'project_queue_changed'
      projectSlug: string
      target: string
      queue: ProjectTargetQueueState
    }
  | {
      type: 'project_messages_replaced'
      projectSlug: string
      target: string
      messages: ProjectMessage[]
      hasMore: boolean
    }
  | { type: 'proposal_created'; proposal: ProjectThreadProposal }
  | { type: 'proposal_updated'; proposal: ProjectThreadProposal }
  | { type: 'thread_resolved'; projectSlug: string; thread: ProjectThreadRef }
  | { type: 'thread_reopened'; projectSlug: string; thread: ProjectThreadRef }
  | {
      type: 'thread_worktree_cleaned'
      projectSlug: string
      thread: ProjectThreadRef
    }
  | {
      type: 'approval_resolved'
      projectSlug: string
      threadId: string
      resolvedVersion: number
      promptFingerprint: string
    }
  | {
      type: 'thread_slept'
      projectSlug: string
      threadId: string
      terminalAddress: string
      mode: 'sleep_service' | 'zero_pty'
    }
  | {
      type: 'thread_woken'
      projectSlug: string
      threadId?: string
      terminalAddress?: string
      mode?: string
    }
  | { type: 'p2p_approval_requested'; request: P2PApprovalRequest }
  | {
      type: 'p2p_approval_resolved'
      request: P2PApprovalRequest
      grant?: P2PGrant
    }
  | { type: 'p2p_message_delivered'; receipt: P2PDeliveryReceipt }
  | { type: 'p2p_grants_revoked'; projectSlug: string; removedGrants: number }
  | {
      type: 'thread_todo_updated'
      projectSlug: string
      threadId: string
      terminalAddress: string
      todo: ProjectThreadTodoSummary | null
    }
  | {
      type: 'navigate_project'
      projectSlug: string
      threadId?: string
    }

export type ProjectsBridgeEvent = WithOptionalHostId<ProjectsBridgeEventPayload>

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never

type ProjectsMethodParams<M extends ProjectsRequest['method']> =
  DistributiveOmit<Extract<ProjectsRequest, { method: M }>, 'method'>

type IsAllOptional<T> = Record<string, never> extends T ? true : false

type ProjectsMethodFn<M extends ProjectsRequest['method'], R = unknown> =
  IsAllOptional<ProjectsMethodParams<M>> extends true
    ? (params?: ProjectsMethodParams<M>) => Promise<R>
    : (params: ProjectsMethodParams<M>) => Promise<R>

export type ProjectCleanupWorktreeResult =
  | {
      cleaned: true
      projectSlug: string
      thread: ProjectThreadRef
      worktreePath: string
      alreadyMissing: boolean
      branchDeleted: boolean
      deletedBranch: string | null
    }
  | {
      cleaned: false
      projectSlug: string
      thread: ProjectThreadRef
      reason:
        | 'no_worktree'
        | 'unmanaged_worktree'
        | 'in_use'
        | 'thread_not_done'
        | 'dirty'
        | 'unmerged'
        | 'inspect_failed'
        | 'remove_failed'
      inspection?: HerdrWorktreeInspection
      error?: string
    }

export interface ProjectsRpcBridge {
  info: ProjectsMethodFn<'info', ProjectInfoSnapshot>
  listProjects: ProjectsMethodFn<'listProjects', ProjectRecord[]>
  createProject: ProjectsMethodFn<'createProject', ProjectRecord>
  updateProject: ProjectsMethodFn<'updateProject', ProjectRecord>
  archiveProject: ProjectsMethodFn<'archiveProject', ProjectRecord>
  unarchiveProject: ProjectsMethodFn<'unarchiveProject', ProjectRecord>
  deleteProject: ProjectsMethodFn<
    'deleteProject',
    {
      deleted: boolean
      removedWorktrees?: string[]
      preservedWorktrees?: Array<{
        worktreePath: string
        branch?: string
        reason:
          | 'dirty'
          | 'unmerged'
          | 'in_use'
          | 'unmanaged_worktree'
          | 'inspect_failed'
          | 'remove_failed'
      }>
    }
  >
  launchMain: ProjectsMethodFn<'launchMain'>
  threads: ProjectsMethodFn<'threads'>
  propose: ProjectsMethodFn<'propose', ProjectThreadProposal>
  startProposedThread: ProjectsMethodFn<'startProposedThread'>
  dismissProposedThread: ProjectsMethodFn<'dismissProposedThread'>
  startAllProposedThreads: ProjectsMethodFn<'startAllProposedThreads'>
  spawn: ProjectsMethodFn<'spawn'>
  read: ProjectsMethodFn<'read', ProjectThreadReadView>
  steer: ProjectsMethodFn<'steer', ProjectThreadSteerResult>
  resolve: ProjectsMethodFn<'resolve'>
  reopen: ProjectsMethodFn<'reopen', ProjectThreadRef>
  cleanupWorktree: ProjectsMethodFn<
    'cleanupWorktree',
    ProjectCleanupWorktreeResult
  >
  getApproval: ProjectsMethodFn<'getApproval'>
  resolveApproval: ProjectsMethodFn<'resolveApproval'>
  adoptTerminal: ProjectsMethodFn<'adoptTerminal'>
  sleepThread: ProjectsMethodFn<'sleepThread'>
  wakeThread: ProjectsMethodFn<'wakeThread'>
  memory: ProjectsMethodFn<'memory'>
  library: ProjectsMethodFn<'library'>
  message: ProjectsMethodFn<'message'>
  routines: ProjectsMethodFn<'routines'>
  handoff: ProjectsMethodFn<'handoff'>
  instructions: ProjectsMethodFn<
    'instructions',
    ProjectInstructionsReadResult | ProjectInstructionsWriteResult
  >
  listMessages: ProjectsMethodFn<'listMessages', ProjectMessagesPageResult>
  sendMessage: ProjectsMethodFn<'sendMessage', ProjectSendMessageResult>
  stopTurn: ProjectsMethodFn<'stopTurn', ProjectStopTurnResult>
  promoteQueuedMessage: ProjectsMethodFn<
    'promoteQueuedMessage',
    ProjectPromoteQueuedResult
  >
  cancelQueuedMessage: ProjectsMethodFn<
    'cancelQueuedMessage',
    ProjectCancelQueuedResult
  >
  listRewindPoints: ProjectsMethodFn<'listRewindPoints', ProjectRewindInfo>
  previewRewind: ProjectsMethodFn<'previewRewind', HerdrRewindPreview>
  rewindMessage: ProjectsMethodFn<'rewindMessage', ProjectRewindResult>
  listSubscriptions: ProjectsMethodFn<
    'listSubscriptions',
    ProjectSubscriptionsListResult
  >
  setPresenceView: ProjectsMethodFn<
    'setPresenceView',
    ProjectPresenceViewResult
  >
}

export interface ProjectsBridge extends ProjectsRpcBridge {
  onEvent(listener: (event: ProjectsBridgeEvent) => void): () => void
}
