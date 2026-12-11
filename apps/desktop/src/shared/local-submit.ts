import type { ComposerAttachment } from './owner-bridge.ts'
export type LocalSubmit = {
  expectedLeafId?: string | null
  worktree?: boolean
  projectId?: string | null
  sessionId?: string
  cwd?: string
  driver?: string
  model?: string
  thinkingLevel?: string
  text: string
  images?: { type: 'image'; data: string; mimeType: string }[]
  attachments?: ComposerAttachment[]
  clientMessageId?: string
}
