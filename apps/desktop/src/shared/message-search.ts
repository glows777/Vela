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

export type WorkspaceActivityInput = {
  cwd: string
  query: string
  titleMatches: string[]
  /** Search the sidebar Quick chats group (unpinned chats with no workspace folder). */
  quick?: boolean
}
export type WorkspaceActivity = {
  sessionId: string
  messageId: string
  createdAt: string
  preview: string
}
export type MessageSearchRequest =
  | { method: 'workspaceActivity'; input: WorkspaceActivityInput }
  | { method: 'searchMessages'; input: MessageSearchInput }
  | { method: 'openMessage'; input: MessageTarget }
