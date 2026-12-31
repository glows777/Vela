/**
 * Pure TypeScript wire-aligned types for the host-canonical display-segment
 * projector (`apps/desktop/src/shared/display-projection/`).
 *
 * Single source of truth: wire DTO types are inferred via `import type` from
 * `shared/protocol/canonical-models.ts` (zero runtime `zod`, Node, Electron, or React).
 */

import type { CANONICAL_PROTOCOL_MODELS } from '../protocol/canonical-models.ts'
import type { InferModelMap } from '../protocol/contract.ts'

type M = InferModelMap<typeof CANONICAL_PROTOCOL_MODELS>

export type CanonicalDisplayArtifactKind = M['CanonicalDisplayArtifactKind']
export type CanonicalDisplayArtifactCard = M['CanonicalDisplayArtifactCard']
export type CanonicalProjectProposalStatus = M['CanonicalProjectProposalStatus']
export type CanonicalProjectThreadProposalItemStatus =
  M['CanonicalProjectThreadProposalItemStatus']
export type CanonicalProjectThreadProposalItem =
  M['CanonicalProjectThreadProposalItem']
export type CanonicalProjectP2PMode = M['CanonicalProjectP2PMode']
export type CanonicalProjectP2PApprovalStatus =
  M['CanonicalProjectP2PApprovalStatus']
export type CanonicalProjectInline = M['CanonicalProjectInline']
export type CanonicalDisplaySegment = M['CanonicalDisplaySegment']

export type UserTurnNormalizationResult = {
  wireText: string
  displayText: string
  plainSummary: string
}

export type DisplayProjectionOptions = {
  baseId: string
  streaming?: boolean
  maxInlineSourceBytes?: number
  maxPreviewChars?: number
  workspaceCwd?: string
  projectCards?: readonly CanonicalProjectInline[]
}

export type DisplayProjectionResult = {
  displaySegments: CanonicalDisplaySegment[]
  plainPreview: string
}
