/**
 * Shared serializable IPC contract for Vela Projects (`window.vela.projects`).
 *
 * Strictly free of runtime `zod`, Node, Electron, and Bun imports so preload,
 * renderer, and main share one clean boundary.
 */

import type { Message } from './bridge-messages.ts'
import type { HerdrRewindPreview } from './herdr-rewind.ts'
import type {
  P2PApprovalRequest,
  P2PGrant,
  ProjectCancelQueuedResult,
  ProjectMessage,
  ProjectPromoteQueuedResult,
  ProjectRecord,
  ProjectRewindInfo,
  ProjectRewindResult,
  ProjectStopTurnResult,
  ProjectThreadRef,
  ProjectThreadTodoSummary,
} from './projects.ts'
import type { InferModelMap } from './protocol/contract.ts'
import { PROJECTS_METHODS, PROJECTS_REQUEST } from './protocol/methods.ts'
import type { ProjectsContractRequest } from './protocol/projects-contract.ts'
import type { PROJECTS_PROTOCOL_MODELS } from './protocol/projects-wire-results.ts'

export { PROJECTS_METHODS, PROJECTS_REQUEST }

/** IPC channel pushing sanitized live `ProjectRuntime` state events to main windows. */
export const PROJECTS_EVENT = 'vela:projects:event'

type WithOptionalHostId<T> = T extends unknown ? T & { hostId?: string } : never

export type ProjectsRequest = WithOptionalHostId<ProjectsContractRequest>

type M = InferModelMap<typeof PROJECTS_PROTOCOL_MODELS>

type ProjectInfoSnapshot = Omit<
  M['ProjectInfoResult'],
  'project' | 'p2pGrants'
> & {
  project: ProjectRecord
  p2pGrants: P2PGrant[]
}

type ProjectInstructionsReadResult = M['ProjectInstructionsReadResult']

type ProjectInstructionsWriteResult = Omit<
  M['ProjectInstructionsWriteResult'],
  'saved'
> & {
  saved: true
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

type ProjectThreadSteerResult = Omit<M['ProjectSteerThreadResult'], 'sent'> & {
  sent: true
}

type ProjectMessagesPageResult = Omit<
  M['ProjectMessagesPageResult'],
  'messages'
> & {
  messages: ProjectMessage[]
}

export type ProjectSendMessageResult = Omit<
  M['ProjectSendMessageResult'],
  'message'
> & {
  message?: ProjectMessage
}

export type ProjectSubmitDecisionResult = Omit<
  M['ProjectSubmitDecisionResult'],
  'message' | 'replyMessage'
> & {
  message: ProjectMessage
  replyMessage: ProjectMessage
}

type ProjectSubscriptionsListResult = M['ProjectSubscriptionsListResult']
type ProjectPresenceViewResult = M['ProjectPresenceViewResult']
export type ProjectCleanupWorktreeResult = M['ProjectCleanupWorktreeResult']
export type ProjectActiveWorkProjection = M['ProjectActiveWorkProjection']
export type ProjectInspectCleanableLandedWorktreesResult =
  M['ProjectInspectCleanableLandedWorktreesResult']
export type ProjectCleanupLandedWorktreesResult =
  M['ProjectCleanupLandedWorktreesResult']
export type ProjectFlushCoordinatorAction = M['ProjectFlushCoordinatorAction']
export type ProjectFlushMemoryCompactResult =
  M['ProjectFlushMemoryCompactResult']

/**
 * Secret-free, JSON-serializable subset of `ProjectRuntimeEvent` pushed over
 * `PROJECTS_EVENT` to Desktop renderer windows.
 */
type ProjectsBridgeEventPayload =
  | Exclude<
      M['ProjectBridgeEvent'],
      {
        type:
          | 'project_created'
          | 'project_updated'
          | 'main_launched'
          | 'main_handed_off'
          | 'project_message_appended'
          | 'project_messages_replaced'
          | 'p2p_approval_resolved'
          | 'thread_slept'
          | 'thread_woken'
          | 'project_reconciled'
      }
    >
  | { type: 'started'; owner: string; acquiredAt: number }
  | { type: 'disposed' }
  | { type: 'project_created'; project: ProjectRecord }
  | { type: 'project_updated'; project: ProjectRecord }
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
      type: 'reconciled'
      projectSlugs: string[]
      changedProjectSlugs: string[]
    }
  | { type: 'reconcile_error'; message: string }
  | {
      type: 'project_message_appended'
      projectSlug: string
      target: string
      message: ProjectMessage
    }
  | {
      type: 'project_messages_replaced'
      projectSlug: string
      target: string
      messages: ProjectMessage[]
      hasMore: boolean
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
  | {
      type: 'p2p_approval_resolved'
      request: P2PApprovalRequest
      grant?: P2PGrant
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

export interface ProjectsRpcBridge {
  info: ProjectsMethodFn<'info', ProjectInfoSnapshot>
  listProjects: ProjectsMethodFn<'listProjects', ProjectRecord[]>
  createProject: ProjectsMethodFn<'createProject', ProjectRecord>
  updateProject: ProjectsMethodFn<'updateProject', ProjectRecord>
  archiveProject: ProjectsMethodFn<'archiveProject', ProjectRecord>
  unarchiveProject: ProjectsMethodFn<'unarchiveProject', ProjectRecord>
  deleteProject: ProjectsMethodFn<'deleteProject', M['ProjectDeletedResult']>
  launchMain: ProjectsMethodFn<'launchMain'>
  threads: ProjectsMethodFn<'threads'>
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
  inspectCleanableLandedWorktrees: ProjectsMethodFn<
    'inspectCleanableLandedWorktrees',
    ProjectInspectCleanableLandedWorktreesResult
  >
  cleanupLandedWorktrees: ProjectsMethodFn<
    'cleanupLandedWorktrees',
    ProjectCleanupLandedWorktreesResult
  >
  flushMemoryAndCompact: ProjectsMethodFn<
    'flushMemoryAndCompact',
    ProjectFlushMemoryCompactResult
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
  submitProjectDecision: ProjectsMethodFn<
    'submitProjectDecision',
    ProjectSubmitDecisionResult
  >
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
