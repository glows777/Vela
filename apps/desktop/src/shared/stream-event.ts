export type StreamEvent =
  | { type: 'run_started'; sessionId: string; runId: string; reset?: boolean }
  /**
   * The host finished replaying a running run's buffered deltas when a window attached mid-run.
   * Everything after it is live. The reducer uses it to drop replayed text the session has already
   * committed, which text alone cannot distinguish from a fresh step that repeats those words.
   */
  | { type: 'replay_end'; sessionId: string; runId: string }
  | {
      type: 'text_delta'
      contentIndex?: number
      sessionId: string
      runId: string
      delta: string
      commentary?: true
      /** Per-session stream cursor of this frame. */
      seq?: number
      /** Available when this step committed while the frame was queued. */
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
      /**
       * Highest per-session delta cursor this commit covers, when the host could derive it.
       * Text/thinking/tool frames at or below it arrived after the commit and are replays.
       */
      deltaSeq?: number
    }
  | {
      type: 'run_finished'
      sessionId: string
      runId: string
      suspended?: boolean
    }
