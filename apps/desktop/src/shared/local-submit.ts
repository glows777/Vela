import { stripUiTurnContract } from './intelligent-ui/ui-turn-contract.ts'
import type { ComposerAttachment } from './owner-bridge.ts'

export function firstMessageTitle(text: string) {
  return Array.from(stripUiTurnContract(text).replace(/\s+/g, ' ').trim())
    .slice(0, 60)
    .join('')
}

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
