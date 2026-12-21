type LiveTurnStatusDto = 'streaming' | 'waiting_human' | 'committed'

type LiveToolSnapshotDto = {
  id: string
  name: string
  input?: unknown
  output?: string
  isError?: boolean
  durationMs?: number
  status: 'pending' | 'running' | 'done' | 'error'
  startedAt?: number
  resultBlocks?: import('./images.ts').ToolOutputBlock[]
  mcpApp?: import('./bridge-messages.ts').MessageToolMcpApp
}

export type LiveTurnSnapshotDto = {
  sessionId: string
  runId: string
  revision: number
  durableThroughSeq: number
  status: LiveTurnStatusDto
  text: string
  thinking: string
  thinkingActive: boolean
  blocks: import('./bridge-messages.ts').ReplyBlock[]
  tools: LiveToolSnapshotDto[]
  lastCommittedMessageId?: string
}

export type LiveTurnDeltaOpDto =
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

export type LiveTurnPatchDto =
  | { kind: 'run_started'; runId: string; reset?: boolean }
  | { kind: 'deltas'; runId: string; ops: LiveTurnDeltaOpDto[] }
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
      resultBlocks?: import('./images.ts').ToolOutputBlock[]
      mcpApp?: import('./bridge-messages.ts').MessageToolMcpApp
    }
  | {
      kind: 'step_committed'
      runId: string
      messageId: string
      role: 'assistant'
      committedToolIds: string[]
      stepText: string
      stepThinking: string
      stepBlocks: import('./bridge-messages.ts').ReplyBlock[]
    }
  | {
      kind: 'tool_committed'
      runId: string
      messageId: string
      toolImages?: {
        toolCallId: string
        resultBlocks: import('./images.ts').ToolOutputBlock[]
      }[]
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

export type StreamEvent =
  | {
      type: 'live_turn_snapshot'
      sessionId: string
      revision: number
      durableThroughSeq: number
      liveTurn: LiveTurnSnapshotDto | null
    }
  | {
      type: 'live_turn_patch'
      sessionId: string
      baseRevision: number
      revision: number
      durableThroughSeq: number
      patch: LiveTurnPatchDto
    }
  | { type: 'run_started'; sessionId: string; runId: string; reset?: boolean }
  | { type: 'replay_end'; sessionId: string; runId: string }
  | {
      type: 'text_delta'
      contentIndex?: number
      sessionId: string
      runId: string
      delta: string
      commentary?: true
      seq?: number
      sourceMessageId?: string
    }
  | {
      /** Ephemeral activity only. A summary, when available, arrives as thinking_delta. */
      type: 'reasoning_state'
      sessionId: string
      runId: string
      active: boolean
      seq: number
      sourceMessageId?: string
    }
  | {
      type: 'thinking_delta'
      contentIndex?: number
      sessionId: string
      runId: string
      delta: string
      seq?: number
      sourceMessageId?: string
    }
  | {
      type: 'toolcall_end'
      sessionId: string
      runId: string
      contentIndex: number
      seq: number
      sourceMessageId?: string
      toolCallId: string
      toolName: string
      input: unknown
    }
  | {
      type: 'tool_started'
      sessionId: string
      runId: string
      toolCallId: string
      toolName: string
      input?: unknown
      /** True when replayed from prior state, so replay time must not seed `startedAt`. */
      replayed?: true
    }
  | {
      type: 'tool_output_delta'
      sessionId: string
      runId?: string
      toolCallId?: string
      toolName?: string
      delta: string
      replace?: boolean
      seq?: number
    }
  | {
      type: 'tool_finished'
      sessionId: string
      runId: string
      toolCallId: string
      toolName: string
      isError: boolean
      durationMs?: number
      /** True when replayed from prior state, so missing `durationMs` must not fall back to replay time. */
      replayed?: true
      output?: string
      resultBlocks?: import('./images.ts').ToolOutputBlock[]
      mcpApp?: import('./bridge-messages.ts').MessageToolMcpApp
    }
  | {
      type: 'message_committed'
      sessionId: string
      runId: string
      messageId: string
      role: 'user' | 'assistant' | 'tool' | 'system' | null
      toolImages?: {
        toolCallId: string
        resultBlocks: import('./images.ts').ToolOutputBlock[]
      }[]
      deltaSeq?: number
    }
  | {
      type: 'run_finished'
      sessionId: string
      runId: string
      suspended?: boolean
    }
