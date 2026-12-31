/**
 * Serializable types and bridge/request extensions for Herdr per-pane Scheduled Send
 * and Archived Chats. Derived via type-only `z.infer` from `shared/protocol/`.
 */

import type { HerdrDisconnectedBridge } from './herdr-disconnected.ts'
import type { HerdrSearchPermBridge } from './herdr-search-perm.ts'
import type { HerdrSnoozeBridge } from './herdr-snooze-ongoing.ts'
import type { HerdrWorktreeBridge } from './herdr-worktree.ts'
import type { InferModelMap } from './protocol/contract.ts'
import type { HERDR_OPS_REWIND_MODELS } from './protocol/herdr-ops-rewind-contract.ts'

export type { HerdrDisconnectedInfo } from './herdr-disconnected.ts'
export type * from './herdr-search-perm.ts'
export type * from './herdr-snooze-ongoing.ts'
export type * from './herdr-subagent.ts'
export type * from './herdr-worktree.ts'

type M = InferModelMap<typeof HERDR_OPS_REWIND_MODELS>

export type HerdrScheduledSend = M['HerdrScheduledSend']
export type HerdrSetScheduledSendInput = M['HerdrSetScheduledSendInput']
export type HerdrArchivedChat = M['HerdrArchivedChat']

export interface HerdrExtrasBridge<
  TTranscript = unknown,
  TResume = unknown,
  TTerminal = unknown,
> extends HerdrDisconnectedBridge<TTerminal>,
    HerdrSearchPermBridge<TTerminal>,
    HerdrSnoozeBridge,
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
