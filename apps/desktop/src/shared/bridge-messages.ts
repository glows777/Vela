/** Serializable message, tool call, and reply block types shared across Herdr & Projects. */

import type { McpAppToolResult } from './mcp-apps.ts'
import type { CANONICAL_PROTOCOL_MODELS } from './protocol/canonical-models.ts'
import type { InferModelMap } from './protocol/contract.ts'

type M = InferModelMap<typeof CANONICAL_PROTOCOL_MODELS>

export type MessageToolMcpApp = {
  server: string
  tool: string
  resourceUri: string
  prefersBorder?: boolean
  toolResult?: McpAppToolResult
}

export type MessageToolCall = M['MessageToolCall'] & {
  mcpApp?: MessageToolMcpApp
}

/** Indexed within one assistant step. */
export type ReplyBlock = M['ReplyBlock']
export type UserImage = M['UserImage']

export type Message = Omit<M['ChatMessage'], 'tools'> & {
  /** Persisted tool invocations rendered as collapsible rows. */
  tools?: MessageToolCall[]
}

export type DisplayMessage = Message & {
  parts?: Message[]
  mergedMessageIds?: string[]
}
