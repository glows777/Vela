/**
 * Serializable types and bridge/request extensions for Herdr per-pane Scheduled Send
 * and Archived Chats. Kept import-free so `shared/herdr.ts` can re-export cleanly
 * with zero circular dependencies.
 */

import type {
  HerdrSearchPermBridge,
  HerdrSearchPermRequest,
} from './herdr-search-perm.ts'
import type {
  HerdrWorktreeBridge,
  HerdrWorktreeRequest,
} from './herdr-worktree.ts'

export type * from './herdr-search-perm.ts'
export type * from './herdr-worktree.ts'

export type HerdrScheduledSend = {
  terminal: string
  text: string
  /** Target epoch timestamp in milliseconds when the prompt should fire. */
  sendAt: number
  /** Creation epoch timestamp in milliseconds. */
  createdAt: number
  /** Optional last delivery error when an attempt failed. */
  lastError?: string
}

export type HerdrSetScheduledSendInput = {
  terminal: string
  text: string
  sendAt: number
}

export type HerdrArchivedChat = {
  id: string
  title: string
  engine: string
  machine: string | null
  cwd: string
  spaceId?: string
  spaceName?: string
  sessionId?: string
  transcriptPath?: string
  terminalAddress: string
  archivedAt: number
  canReopen: boolean
}

export type HerdrExtrasRequest =
  | { method: 'setScheduledSend'; input: HerdrSetScheduledSendInput }
  | { method: 'cancelScheduledSend'; terminal: string }
  | { method: 'sendScheduledNow'; terminal: string }
  | { method: 'archiveTerminal'; terminal: string }
  | { method: 'listArchivedChats' }
  | { method: 'getArchivedTranscript'; archiveId: string }
  | { method: 'loadEarlierArchivedTranscript'; archiveId: string }
  | { method: 'reopenArchivedChat'; archiveId: string }
  | { method: 'forgetArchivedChat'; archiveId: string }
  | HerdrSearchPermRequest
  | HerdrWorktreeRequest

export interface HerdrExtrasBridge<
  TTranscript = unknown,
  TResume = unknown,
  TTerminal = unknown,
> extends HerdrSearchPermBridge<TTerminal>,
    HerdrWorktreeBridge {
  setScheduledSend?(
    input: HerdrSetScheduledSendInput,
  ): Promise<HerdrScheduledSend>
  cancelScheduledSend?(terminal: string): Promise<boolean>
  sendScheduledNow?(terminal: string): Promise<boolean>
  archiveTerminal?(terminal: string): Promise<HerdrArchivedChat>
  listArchivedChats?(): Promise<HerdrArchivedChat[]>
  getArchivedTranscript?(archiveId: string): Promise<TTranscript>
  loadEarlierArchivedTranscript?(archiveId: string): Promise<TTranscript>
  reopenArchivedChat?(archiveId: string): Promise<TResume>
  forgetArchivedChat?(archiveId: string): Promise<boolean>
}
