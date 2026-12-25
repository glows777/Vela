/**
 * Serializable Herdr checkpoint, rewind, diff-preview, rewind-and-resend,
 * and live session branching DTOs shared across Electron processes.
 * Kept strictly leaf-level (zero runtime `zod` or `herdr.ts` imports).
 */

import type { HerdrQueueAttachmentInput } from './herdr-queue.ts'
import type { LineDiffRow } from './line-diff.ts'

export type HerdrRewindMode = 'both' | 'conversation' | 'code'

export type HerdrRewindCheckpointSource =
  | 'git-shadow'
  | 'claude-file-history'
  | 'transcript-patch'

export type HerdrRewindFileStatus = 'modified' | 'added' | 'deleted'

export type HerdrRewindPoint = {
  id: string
  text: string
  time?: string
  canRestoreCode: boolean
  modes: HerdrRewindMode[]
  checkpointSource?: HerdrRewindCheckpointSource
}

export type HerdrRewindInfo = {
  supported: boolean
  reason?: string
  agent?: string
  canRestoreConversation: boolean
  canRestoreCode: boolean
  points: HerdrRewindPoint[]
}

export type HerdrRewindFilePreview = {
  path: string
  status: HerdrRewindFileStatus
  added: number
  removed: number
  binary?: boolean
  truncated?: boolean
  rows: LineDiffRow[]
}

export type HerdrRewindPreview = {
  available: boolean
  source?: HerdrRewindCheckpointSource
  filesChanged: number
  insertions: number
  deletions: number
  files: HerdrRewindFilePreview[]
  truncatedFiles?: boolean
  error?: string
}

export type HerdrRewindInput = {
  terminal: string
  messageId: string
  mode: HerdrRewindMode
}

export type HerdrRewindErrorCode =
  | 'terminal_not_found'
  | 'remote_unsupported'
  | 'unsupported_agent'
  | 'agent_busy'
  | 'no_transcript'
  | 'message_not_found'
  | 'no_checkpoint'
  | 'unsafe_path'
  | 'patch_conflict'
  | 'rewind_failed'

export type HerdrRewindResultOf<TTerminal> =
  | {
      ok: true
      mode: HerdrRewindMode
      terminal: TTerminal
      replacedTerminal?: string
      sessionId?: string
      text: string
      filesChanged: number
    }
  | {
      ok: false
      code: HerdrRewindErrorCode
      message: string
    }

export type HerdrRewindForResendInput = {
  terminal: string
  messageId: string
  text: string
  stopIfWorking?: boolean
  attachments?: HerdrQueueAttachmentInput[]
}

type HerdrRewindForResendErrorCode = HerdrRewindErrorCode | 'send_failed'

export type HerdrRewindForResendResultOf<TTerminal> =
  | {
      ok: true
      terminal: TTerminal
      replacedTerminal?: string
      sessionId?: string
      rewound: boolean
      sent: boolean
      text: string
      uploadedPaths?: string[]
    }
  | {
      ok: false
      code: HerdrRewindForResendErrorCode
      rewound: boolean
      terminal?: TTerminal
      text?: string
      message: string
    }

type HerdrBranchMode = 'after' | 'before'

export type HerdrBranchInput = {
  terminal: string
  messageId?: string
  mode?: HerdrBranchMode
}

export type HerdrBranchErrorCode =
  | 'terminal_not_found'
  | 'remote_unsupported'
  | 'unsupported_agent'
  | 'no_transcript'
  | 'message_not_found'
  | 'branch_failed'

export type HerdrBranchResultOf<TTerminal> =
  | {
      ok: true
      terminal: TTerminal
      sessionId?: string
      text?: string
    }
  | {
      ok: false
      code: HerdrBranchErrorCode
      message: string
    }

export type HerdrRewindRequest =
  | { method: 'listRewindPoints'; terminal: string }
  | { method: 'previewRewind'; terminal: string; messageId: string }
  | { method: 'executeRewind'; input: HerdrRewindInput }
  | { method: 'rewindForResend'; input: HerdrRewindForResendInput }
  | { method: 'branchSession'; input: HerdrBranchInput }

export interface HerdrRewindBridge<TTerminal> {
  listRewindPoints?(terminal: string): Promise<HerdrRewindInfo>
  previewRewind?(
    terminal: string,
    messageId: string,
  ): Promise<HerdrRewindPreview>
  executeRewind?(
    input: HerdrRewindInput,
  ): Promise<HerdrRewindResultOf<TTerminal>>
  rewindForResend?(
    input: HerdrRewindForResendInput,
  ): Promise<HerdrRewindForResendResultOf<TTerminal>>
  branchSession?(
    input: HerdrBranchInput,
  ): Promise<HerdrBranchResultOf<TTerminal>>
}
