/**
 * Serializable Herdr checkpoint, rewind, diff-preview, rewind-and-resend,
 * and live session branching DTOs shared across Electron processes.
 */

import type { InferModelMap } from './protocol/contract.ts'
import type { HERDR_OPS_REWIND_MODELS } from './protocol/herdr-ops-rewind-contract.ts'

type M = InferModelMap<typeof HERDR_OPS_REWIND_MODELS>

export type HerdrRewindMode = M['HerdrRewindMode']
export type HerdrRewindCheckpointSource = M['HerdrRewindCheckpointSource']
export type HerdrRewindFileStatus = M['HerdrRewindFileStatus']
export type HerdrRewindPoint = M['HerdrRewindPoint']
export type HerdrRewindInfo = M['HerdrRewindInfo']
export type HerdrRewindFilePreview = M['HerdrRewindFilePreview']
export type HerdrRewindPreview = M['HerdrRewindPreview']
export type HerdrRewindInput = M['HerdrRewindInput']
export type HerdrRewindErrorCode = M['HerdrRewindErrorCode']
export type HerdrRewindResult = M['HerdrRewindResult']
export type HerdrRewindForResendInput = M['HerdrRewindForResendInput']
export type HerdrRewindForResendResult = M['HerdrRewindForResendResult']
export type HerdrBranchInput = M['HerdrBranchInput']
export type HerdrBranchErrorCode = M['HerdrBranchErrorCode']
export type HerdrBranchResult = M['HerdrBranchResult']

export interface HerdrRewindBridge {
  listRewindPoints?(terminal: string): Promise<HerdrRewindInfo>
  previewRewind?(
    terminal: string,
    messageId: string,
  ): Promise<HerdrRewindPreview>
  executeRewind?(input: HerdrRewindInput): Promise<HerdrRewindResult>
  rewindForResend?(
    input: HerdrRewindForResendInput,
  ): Promise<HerdrRewindForResendResult>
  branchSession?(input: HerdrBranchInput): Promise<HerdrBranchResult>
}
