export type MessageTarget = {
  sessionId: string
  messageId: string
  /** Desktop project ID (the chat ID for Lark), or null for a standalone session. */
  projectId: string | null
}

export type DesktopMessageHit = MessageTarget & {
  sessionTitle: string
  archived: boolean
  snippet: string
}
