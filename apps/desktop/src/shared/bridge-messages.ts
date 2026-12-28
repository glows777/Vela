/** Serializable message, tool call, and reply block types shared across Herdr & Projects v2. */

import type { OutputImage, ToolOutputBlock } from './images.ts'
import type { McpAppToolResult } from './mcp-apps.ts'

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
  background?: boolean
  durationMs?: number
  status: 'pending' | 'running' | 'done' | 'error'
}

/** Indexed within one assistant step. */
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

export type Message = {
  images?: UserImage[]
  id: string
  runId?: string
  blocks?: ReplyBlock[]
  sessionId: string
  role: 'user' | 'assistant' | 'system'
  text: string
  createdAt: string
  senderName?: string
  postedByApp?: boolean
  clientMessageId?: string
  clientMessageIds?: string[]
  nativePart?: { runId: string; final: boolean; messageIds?: string[] }
  /** Persisted reasoning summary for assistant turns when recorded. */
  thinking?: string
  /** Persisted tool invocations rendered as collapsible rows. */
  tools?: MessageToolCall[]
  /** Persisted turn duration in milliseconds for completed external turns. */
  durationMs?: number
  sourceMessageId?: string
  sourceRunId?: string
}

export type DisplayMessage = Message & {
  parts?: Message[]
  mergedMessageIds?: string[]
}
