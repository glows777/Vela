/**
 * Serializable types and bridge/request extensions for unified local + remote
 * Herdr Git worktree management, landed-commit verification, and throttled PR status.
 */

import type { InferModelMap } from './protocol/contract.ts'
import type { HERDR_WORKTREE_MODELS } from './protocol/herdr-worktree-schemas.ts'

type M = InferModelMap<typeof HERDR_WORKTREE_MODELS>

export type HerdrWorktreeEntry = M['HerdrWorktreeEntry']
export type HerdrWorktreeBranch = M['HerdrWorktreeBranch']
export type HerdrListWorktreeBranchesResult =
  M['HerdrListWorktreeBranchesResult']
export type HerdrWorktreeLandedReason = M['HerdrWorktreeLandedReason']
export type HerdrWorktreeLandedState = M['HerdrWorktreeLandedState']
export type HerdrInspectWorktreeInput = M['HerdrInspectWorktreeInput']
export type HerdrWorktreeInspection = M['HerdrWorktreeInspection']
export type HerdrRemoveWorktreeInput = M['HerdrRemoveWorktreeInput']
export type HerdrRemoveWorktreeResult = M['HerdrRemoveWorktreeResult']
export type HerdrWorktreePrState = M['HerdrWorktreePrState']
export type HerdrWorktreeCiState = M['HerdrWorktreeCiState']
export type HerdrWorktreePrInfo = M['HerdrWorktreePrInfo']
export type HerdrWorktreePrReason = M['HerdrWorktreePrReason']
export type HerdrGetWorktreePrStatusInput = M['HerdrGetWorktreePrStatusInput']
export type HerdrWorktreePrStatus = M['HerdrWorktreePrStatus']
export type HerdrLookupWorktreePrInput = M['HerdrLookupWorktreePrInput']
export type HerdrLookupWorktreePrInfo = M['HerdrLookupWorktreePrInfo']
export type HerdrLookupWorktreePrReason = M['HerdrLookupWorktreePrReason']
export type HerdrLookupWorktreePrResult = M['HerdrLookupWorktreePrResult']
export type HerdrCheckoutPrWorktreeInput = M['HerdrCheckoutPrWorktreeInput']
export type HerdrCheckoutPrWorktreeResult = M['HerdrCheckoutPrWorktreeResult']

export interface HerdrWorktreeBridge {
  listWorktreeBranches?(
    input: M['HerdrListWorktreeBranchesInput'],
  ): Promise<HerdrListWorktreeBranchesResult>
  inspectWorktree?(
    input: HerdrInspectWorktreeInput,
  ): Promise<HerdrWorktreeInspection>
  removeWorktree?(
    input: HerdrRemoveWorktreeInput,
  ): Promise<HerdrRemoveWorktreeResult>
  getWorktreePrStatus?(
    input: HerdrGetWorktreePrStatusInput,
  ): Promise<HerdrWorktreePrStatus>
  lookupWorktreePr?(
    input: HerdrLookupWorktreePrInput,
  ): Promise<HerdrLookupWorktreePrResult>
  checkoutPrWorktree?(
    input: HerdrCheckoutPrWorktreeInput,
  ): Promise<HerdrCheckoutPrWorktreeResult>
}
