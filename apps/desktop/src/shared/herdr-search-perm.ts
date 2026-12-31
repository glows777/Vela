/**
 * Serializable types and bridge/request extensions for Herdr Cross-Host
 * Transcript Full-Text Search (`In Agent Chats`) and Live Permission Tier
 * inspection/switching (`Ask` <-> `Bypass`).
 * Kept import-free so `shared/herdr-extras.ts` and `shared/herdr.ts` can
 * re-export cleanly with zero circular dependencies.
 */

export type HerdrTranscriptSearchInput = {
  /** Case-insensitive full-text query (1..200 chars). */
  query: string
  /** Maximum number of matching chats to return (1..60, default 20). */
  limit?: number
  /** Include recently finished terminals alongside live ones (default true). */
  includeFinished?: boolean
}

export type HerdrTranscriptSearchAnchor = {
  messageId?: string
  byteOffset?: number
  /** Compact verbatim excerpt around the hit used to disambiguate duplicate query terms. */
  excerpt?: string
}

export type HerdrTranscriptSearchHit = {
  terminal: string
  engine: string
  machine: string | null
  title: string
  workspace?: string
  snippet: string
  role: 'user' | 'assistant'
  live: boolean
  /** Last activity epoch timestamp in milliseconds (`Int64` in Swift). */
  updatedAt: number
  /** Optional hit location anchor for backward paging and exact `⌘F` landing. */
  anchor?: HerdrTranscriptSearchAnchor
}

export type HerdrTranscriptSearchResult = {
  query: string
  hits: HerdrTranscriptSearchHit[]
  truncated: boolean
}

export type HerdrPermissionTier = 'ask' | 'bypass'

export type HerdrObservedPermissionTier = 'ask' | 'bypass' | 'auto'

type HerdrPermissionSource = 'label' | 'argv' | 'transcript' | 'default'

type HerdrPermissionSwitchMechanism =
  | 'live_label'
  | 'restart_resume'
  | 'unsupported'

export type HerdrPermissionState = {
  terminal: string
  engine: string
  supported: boolean
  tier: HerdrObservedPermissionTier
  source: HerdrPermissionSource
  switchMechanism: HerdrPermissionSwitchMechanism
  canSwitch: boolean
  reason?: string
}

export type HerdrSetPermissionModeInput = {
  terminal: string
  tier: HerdrPermissionTier
}

type HerdrSetPermissionModeErrorCode =
  | 'unsupported'
  | 'busy'
  | 'blocked'
  | 'not_found'
  | 'no_session'
  | 'failed'

export type HerdrSetPermissionModeResult<TTerminal = unknown> =
  | {
      ok: true
      tier: HerdrPermissionTier
      appliedVia: 'live_label' | 'restart_resume'
      terminal: TTerminal
      restarted: boolean
    }
  | {
      ok: false
      code: HerdrSetPermissionModeErrorCode
      message: string
    }

export interface HerdrSearchPermBridge<TTerminal = unknown> {
  searchTranscripts?(
    input: HerdrTranscriptSearchInput,
  ): Promise<HerdrTranscriptSearchResult>
  getPermissionState?(terminal: string): Promise<HerdrPermissionState | null>
  setPermissionMode?(
    input: HerdrSetPermissionModeInput,
  ): Promise<HerdrSetPermissionModeResult<TTerminal>>
}
