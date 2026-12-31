/**
 * Serializable types and bridge/request extensions for Herdr Cross-Host
 * Transcript Full-Text Search (`In Agent Chats`) and Live Permission Tier
 * inspection/switching (`Ask` <-> `Bypass`).
 */

import type { InferModelMap } from './protocol/contract.ts'
import type { HERDR_SEARCH_PERM_MODELS } from './protocol/herdr-search-perm-schemas.ts'

type M = InferModelMap<typeof HERDR_SEARCH_PERM_MODELS>

export type HerdrTranscriptSearchInput = M['HerdrTranscriptSearchInput']
export type HerdrTranscriptSearchAnchor = M['HerdrTranscriptSearchAnchor']
export type HerdrTranscriptSearchHit = M['HerdrTranscriptSearchHit']
export type HerdrTranscriptSearchResult = M['HerdrTranscriptSearchResult']
export type HerdrPermissionTier = M['HerdrPermissionTier']
export type HerdrObservedPermissionTier = M['HerdrObservedPermissionTier']
export type HerdrPermissionState = M['HerdrPermissionState']
export type HerdrSetPermissionModeInput = M['HerdrSetPermissionModeInput']

export type HerdrSetPermissionModeResult<TTerminal = unknown> =
  | (Omit<
      Extract<M['HerdrSetPermissionModeResult'], { ok: true }>,
      'terminal'
    > & { terminal: TTerminal })
  | Extract<M['HerdrSetPermissionModeResult'], { ok: false }>

export interface HerdrSearchPermBridge<TTerminal = unknown> {
  searchTranscripts?(
    input: HerdrTranscriptSearchInput,
  ): Promise<HerdrTranscriptSearchResult>
  getPermissionState?(terminal: string): Promise<HerdrPermissionState | null>
  setPermissionMode?(
    input: HerdrSetPermissionModeInput,
  ): Promise<HerdrSetPermissionModeResult<TTerminal>>
}
