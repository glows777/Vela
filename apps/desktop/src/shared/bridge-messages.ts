/** Serializable message, attachment, reply block, and submission bridge types. */

import type { EngineChoice } from './engine.ts'
import type { OutputImage, ToolOutputBlock } from './images.ts'
import type { McpAppToolResult } from './mcp-apps.ts'
import type { ComposerAttachment } from './owner-bridge.ts'

export type MessageToolMcpApp = {
  server: string
  tool: string
  resourceUri: string
  prefersBorder?: boolean
  toolResult?: McpAppToolResult
}

export type MessageToolCall = {
  id: string
  name: string
  input?: unknown
  output?: string
  resultBlocks?: ToolOutputBlock[]
  mcpApp?: MessageToolMcpApp
  isError?: boolean
  durationMs?: number
  status: 'pending' | 'running' | 'done' | 'error'
}

/** Indexed within one assistant step. Execution events update calls by ID. */
export type ReplyBlock =
  | {
      type: 'text' | 'thinking'
      text: string
      index?: number
      commentary?: boolean
    }
  | { type: 'tool'; id: string; index?: number }
  | { type: 'image'; image: OutputImage; index: number }

export type UserImage =
  | { source: 'original' | 'retained'; name: string }
  | { source: 'draft'; name: string; preview: string }

export type UserImageRequest = {
  sessionId: string
  messageId: string
  index: number
  thumbnail?: true
}

export type Message = {
  images?: UserImage[]
  id: string
  runId?: string
  blocks?: ReplyBlock[]
  sessionId: string
  role: 'user' | 'assistant' | 'system'
  text: string
  createdAt: string
  /** Who wrote it in a Lark group; absent in a Local session. */
  senderName?: string
  /** True when the bot posted a prompt from this desktop app into Lark. */
  postedByApp?: boolean
  clientMessageId?: string
  /** Every persisted client token merged into this user message, in input order. */
  clientMessageIds?: string[]
  nativePart?: { runId: string; final: boolean; messageIds?: string[] }
  /** Persisted reasoning summary for assistant turns when recorded. */
  thinking?: string
  /** Persisted tool invocations rendered as collapsible rows. */
  tools?: MessageToolCall[]
  /** Persisted turn duration in milliseconds for completed external turns. */
  durationMs?: number
  /**
   * Persisted assistant message a Lark history row was delivered as, when the row carries a
   * delivery receipt. The live commit and the history row match on this ID, never on text.
   */
  sourceMessageId?: string
  /** Run that produced the linked assistant message. */
  sourceRunId?: string
}

/**
 * A group message from this app: the bot posts it in the group, signed with the
 * `Vela app` constant, so Lark records it as the bot's own message.
 */
export type LarkSubmit =
  | {
      chatId: string
      sessionId: string
      text: string
      attachments?: ComposerAttachment[]
      clientMessageId?: string
    }
  | {
      chatId: string
      newTopic: { title: string; engine?: EngineChoice }
      text: string
      attachments?: ComposerAttachment[]
      clientMessageId?: string
    }

export type SubmitReceipt = {
  /** `posted`: delivered/accepted. `uncertain`: it may be. `not-sent`: nothing was posted. */
  outcome: 'posted' | 'uncertain' | 'not-sent'
  sessionId?: string
  messageId?: string
  topic?: { rootId: string; threadId: string }
  /** Why a submission did not finish: a plain `posted` carries none. */
  error?: string
}
