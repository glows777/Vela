/** Serializable approval and side-chat interaction types for Herdr terminals. */

import type { InferModelMap } from './protocol/contract.ts'
import type { HERDR_TRANSCRIPT_MODELS } from './protocol/herdr-transcript-contract.ts'

type M = InferModelMap<typeof HERDR_TRANSCRIPT_MODELS>

export type HerdrApprovalSnapshot = M['HerdrApprovalSnapshot']
export type HerdrParsedApproval = HerdrApprovalSnapshot['parsed']
export type HerdrApprovalKind = HerdrParsedApproval['kind']
export type HerdrApprovalContext = NonNullable<HerdrParsedApproval['context']>
export type HerdrApprovalSubmit = NonNullable<HerdrParsedApproval['submit']>
export type HerdrApprovalOption = NonNullable<
  HerdrParsedApproval['options']
>[number]
export type HerdrResolveApprovalInput = M['HerdrResolveApprovalInput']
export type HerdrApprovalAction = HerdrResolveApprovalInput['action']
export type HerdrResolveApprovalResult = M['HerdrResolveApprovalResult']

export type HerdrSideChatAskInput = M['HerdrSideChatAskInput']
export type HerdrSideChatAskResult = M['HerdrSideChatAskResult']
export type HerdrSideChatVia = Extract<
  HerdrSideChatAskResult,
  { ok: true }
>['via']
export type HerdrSideChatErrorCode = Extract<
  HerdrSideChatAskResult,
  { ok: false }
>['code']
export type HerdrSideChatCancelInput = M['HerdrSideChatCancelInput']
export type HerdrSideChatCloseInput = M['HerdrSideChatCloseInput']
