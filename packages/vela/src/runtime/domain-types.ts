import type { ExecutionLocation } from '../shared/execution.ts'

export type SessionKind = 'chat' | 'hub' | 'topic' | 'work'
export type SessionState = 'idle' | 'running' | 'waiting_human' | 'stopped'

export interface SessionStatusInfo {
  session: SessionRecord
  activeRunId: string | null
  pendingApprovals: number
  runningJobs: number
  usage: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    costUsd: number
  }
}

export interface SessionRecord {
  id: string
  kind: SessionKind
  driver: string
  externalSessionId: string | null
  name: string | null
  archived: boolean
  model: string | null
  thinkingLevel: string | null
  location: ExecutionLocation | null
  /** Includes saved branches when the current position precedes the first message. */
  hasStoredEntries?: boolean
  leafMessageId: string | null
  discoveredTools: string[]
  parentSessionId: string | null
  state: SessionState
  waitingReason: string | null
  followupStreak: number
  createdAt: string
  updatedAt: string
}
