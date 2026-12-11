export type MessageTarget = {
  sessionId: string
  messageId: string
  /** Desktop project ID (the chat ID for Lark), or null for a standalone session. */
  projectId: string | null
  sessionTitle?: string
}

export type DesktopMessageHit = MessageTarget & {
  sessionTitle: string
  archived: boolean
  snippet: string
}

export type MessageSearchInput = { query: string; projectId?: string }

export type MessageSearchRequest =
  | { method: 'searchMessages'; input: MessageSearchInput }
  | { method: 'openMessage'; input: MessageTarget }
