/**
 * v0.9 Runtime event contracts:
 *
 * 1. `RuntimeEvent` — durable state-transition events persisted to `vela.db` `events` table
 *    with a monotonic `seq` cursor so disconnected clients (CLI / Desktop / Lark) can catch up
 *    via `afterSeq`.
 * 2. `StreamDeltaEvent` — high-frequency in-memory streaming frames broadcast to live
 *    subscribers without touching SQLite; reconnecting clients read the active in-memory buffer.
 */

import type { VelaMessage } from '../shared/messages.ts'
import type { AgentErrorKind, ProviderUsage } from '../shared/provider-types.ts'

import type { SessionState } from './domain-types.ts'

export type RunEndStatus =
  | 'completed'
  | 'stopped'
  | 'failed'
  | 'waiting_human'
  | 'interrupted'

export type RuntimeEventPayload =
  | { type: 'branch_changed'; navigation: boolean }
  | {
      type: 'run_started'
      runId: string
      trigger:
        | 'user'
        | 'channel'
        | 'timer'
        | 'webhook'
        | 'approval'
        | 'job'
        | 'handoff'
        | 'session'
      inboxEventIds?: string[]
    }
  | {
      type: 'message_committed'
      runId: string
      messageId: string
      message: VelaMessage
      /** Compact receipt metadata. Read the persisted message for full tool records. */
      details?: {
        nativePart?: { final: boolean }
        clientMessageIds?: string[]
        attachments?: { name: string }[]
        tools?: { id: string; name: string; status?: string }[]
      }
      usage?: ProviderUsage
      customType?: string
      display?: boolean
    }
  | {
      type: 'tool_started'
      runId: string
      toolCallId: string
      toolName: string
      input: unknown
    }
  | {
      type: 'tool_finished'
      runId: string
      toolCallId: string
      toolName: string
      isError: boolean
      durationMs?: number
      details?: unknown
      result?: unknown
    }
  | {
      type: 'approval_requested'
      runId: string
      approvalId: string
      toolCallId: string
      toolName: string
      summary: string
      input: unknown
    }
  | {
      type: 'approval_resolved'
      runId?: string
      approvalId: string
      decision: 'approved' | 'denied' | 'cancelled'
      optionId?: string
      reason?: string
      decidedBy?: string
    }
  | {
      type: 'auto_retry_start'
      runId: string
      attempt: number
      maxAttempts: number
      delayMs: number
      errorMessage: string
    }
  | {
      type: 'auto_retry_end'
      runId: string
      attempt: number
      success: boolean
      finalError?: string
    }
  | {
      type: 'compaction_started'
      runId?: string
      reason: 'manual' | 'threshold' | 'overflow'
    }
  | {
      type: 'compaction_finished'
      runId?: string
      reason: 'manual' | 'threshold' | 'overflow'
      tokensBefore: number
      tokensAfter: number
      messages: number
    }
  | {
      type: 'compaction_failed'
      runId?: string
      reason: 'manual' | 'threshold' | 'overflow'
      aborted: boolean
      willRetry: boolean
      errorMessage: string
    }
  | {
      type: 'notify'
      runId?: string
      level: 'info' | 'warning' | 'error'
      message: string
    }
  | {
      type: 'audit'
      runId?: string
      toolName: string
      path: string
    }
  | {
      type: 'run_finished'
      runId: string
      status: RunEndStatus
      silent?: boolean
      replyPending?: boolean
      error?: string
      errorKind?: AgentErrorKind
      errorHint?: string
    }
  | {
      type: 'thread_updated'
      threadSessionId: string
      reason:
        | 'created'
        | 'renamed'
        | 'archived'
        | 'reopened'
        | 'deleted'
        | 'state_changed'
      state?: SessionState
      archived?: boolean
      name?: string | null
      waitingReason?: string | null
    }
  | {
      type: 'session_reset'
    }

/** Persisted Runtime event carrying a strictly monotonic `seq` cursor. */
export type RuntimeEvent = RuntimeEventPayload & {
  seq: number
  sessionId: string
  projectId: string | null
  timestamp: string
}

/** A high-frequency in-memory streaming frame before the event bus stamps its cursor. */
export type StreamDeltaFrame =
  | {
      type: 'reasoning_state'
      sessionId: string
      runId: string
      active: boolean
    }
  | {
      type: 'text_delta'
      sessionId: string
      runId: string
      contentIndex: number
      delta: string
    }
  | {
      type: 'commentary_delta'
      sessionId: string
      runId: string
      contentIndex: number
      delta: string
    }
  | {
      type: 'thinking_delta'
      sessionId: string
      runId: string
      contentIndex: number
      delta: string
    }
  | {
      type: 'toolcall_end'
      sessionId: string
      runId: string
      contentIndex: number
      toolCall: { toolCallId: string; toolName: string; input: unknown }
    }
  | {
      type: 'tool_output_delta'
      sessionId: string
      runId: string
      toolCallId: string
      toolName: string
      delta: string
    }
  | {
      type: 'bash_output_delta'
      sessionId: string
      runId?: string
      bashId?: string
      delta: string
    }

/**
 * High-frequency in-memory streaming frames (never written to SQLite `events`).
 *
 * `seq` is a per-session monotonic cursor assigned by the Runtime event bus. Desktop UI
 * attachment/hydration uses `sessions.getLiveState` + `sessions.subscribeLiveState`, while CLI
 * and channel adapters subscribe directly to live `StreamDeltaEvent` frames.
 */
export type StreamDeltaEvent = StreamDeltaFrame & { seq: number }

/** In-memory channel lifecycle & external history notifications (never persisted to SQLite `events`). */
export type ChannelRuntimeEvent =
  | {
      type: 'channel_status'
      channel: string
      connected: boolean
      error?: string
      reset?: boolean
    }
  | {
      type: 'channel_history_changed'
      channel: string
      chatId: string
      sessionId?: string
    }

export type LiveTurnStatus = 'streaming' | 'waiting_human' | 'committed'

export interface LiveToolSnapshot {
  id: string
  name: string
  input?: unknown
  output?: string
  isError?: boolean
  durationMs?: number
  status: 'pending' | 'running' | 'done' | 'error'
  startedAt?: number
  details?: unknown
  result?: unknown
  finishSeq?: number
}

export type LiveReplyBlock =
  | {
      type: 'text' | 'thinking'
      text: string
      index?: number
      commentary?: boolean
    }
  | { type: 'tool'; id: string; index?: number }

export interface LiveTurnSnapshot {
  sessionId: string
  runId: string
  revision: number
  durableThroughSeq: number
  status: LiveTurnStatus
  text: string
  thinking: string
  thinkingActive: boolean
  blocks: LiveReplyBlock[]
  tools: LiveToolSnapshot[]
  lastCommittedMessageId?: string
}

export interface LiveTurnState {
  durableThroughSeq: number
  revision: number
  liveTurn: LiveTurnSnapshot | null
}

export type LiveTurnDeltaOp =
  | { kind: 'reasoning_state'; active: boolean }
  | { kind: 'thinking_delta'; contentIndex: number; delta: string }
  | {
      kind: 'text_delta'
      contentIndex: number
      delta: string
      commentary?: true
    }
  | {
      kind: 'toolcall_end'
      contentIndex: number
      toolCallId: string
      toolName: string
      input: unknown
    }
  | {
      kind: 'tool_output_delta'
      toolCallId: string
      toolName: string
      delta: string
      replace?: boolean
    }

export type LiveTurnPatch =
  | { kind: 'run_started'; runId: string; reset?: boolean }
  | { kind: 'deltas'; runId: string; ops: LiveTurnDeltaOp[] }
  | {
      kind: 'tool_started'
      runId: string
      toolCallId: string
      toolName: string
      input?: unknown
    }
  | {
      kind: 'tool_finished'
      runId: string
      toolCallId: string
      toolName: string
      isError: boolean
      durationMs?: number
      output?: string
      details?: unknown
      result?: unknown
      seq: number
    }
  | {
      kind: 'step_committed'
      runId: string
      messageId: string
      role: 'assistant'
      committedToolIds: string[]
      stepText: string
      stepThinking: string
      stepBlocks: LiveReplyBlock[]
    }
  | {
      kind: 'tool_committed'
      runId: string
      messageId: string
      toolOutputs?: { toolCallId: string; output: unknown }[]
    }
  | {
      kind: 'run_finished'
      runId: string
      status:
        | 'completed'
        | 'stopped'
        | 'failed'
        | 'waiting_human'
        | 'interrupted'
    }
  | { kind: 'reset' }

export interface LiveTurnPatchEvent {
  type: 'live_turn_patch'
  sessionId: string
  baseRevision: number
  revision: number
  durableThroughSeq: number
  patch: LiveTurnPatch
}

export type LiveTurnPatchListener = (event: LiveTurnPatchEvent) => void
