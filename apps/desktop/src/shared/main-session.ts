export interface MainSessionPreflight {
  sessionId: string
  projectId: string
  channel: 'local' | 'lark'
  fingerprint: string
  isFresh: boolean
  hasActiveWork: boolean
  activeRunId: string | null
  queuedInputs: number
  pendingApprovals: number
  runningJobs: number
  pendingFollowups: number
}

export interface MainSessionRestartResult {
  restarted: boolean
  sessionId: string
  resetAt?: string
  droppedInboxCount: number
  droppedInboxIds: string[]
  heldInboxCount: number
  heldInboxIds: string[]
}

export interface PreviousMainBranch {
  tipId: string
  label: string | null
  messageCount: number
  firstAt: string
  lastAt: string
  preview: string
  isRecordedTip: boolean
}

export interface PreviousMainConversation {
  rootId: string
  firstAt: string
  lastAt: string
  resetAt: string | null
  messageCount: number
  preview: string
  recordedTipId: string | null
  hasRecordedTip: boolean
  branches: PreviousMainBranch[]
}

export interface PreviousMainConversationList {
  sessionId: string
  isActiveEmpty: boolean
  latestResetAt: string | null
  conversations: PreviousMainConversation[]
}

export interface PreviousMainConversationPage<TMessage> {
  rootId: string
  tipId: string | null
  recordedTipId: string | null
  hasRecordedTip: boolean
  branches: PreviousMainBranch[]
  messages: TMessage[]
  nextCursor?: string
}

export interface ReadPreviousMainInput {
  sessionId: string
  rootId: string
  tipId?: string
  cursor?: string
  limit?: number
}

export type MainSessionRequest =
  | { method: 'mainSessionPreflight'; sessionId: string }
  | {
      method: 'restartMainSession'
      sessionId: string
      expectedFingerprint: string
    }
  | { method: 'listPreviousMainConversations'; sessionId: string }
  | { method: 'readPreviousMainConversation'; input: ReadPreviousMainInput }

export interface MainSessionBridge<TMessage> {
  mainSessionPreflight(sessionId: string): Promise<MainSessionPreflight>
  restartMainSession(
    sessionId: string,
    expectedFingerprint: string,
  ): Promise<MainSessionRestartResult>
  listPreviousMainConversations(
    sessionId: string,
  ): Promise<PreviousMainConversationList>
  readPreviousMainConversation(
    input: ReadPreviousMainInput,
  ): Promise<PreviousMainConversationPage<TMessage>>
}
