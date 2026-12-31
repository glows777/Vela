/**
 * Pure TypeScript wire-aligned types for the host-canonical display-segment
 * projector (`apps/desktop/src/shared/display-projection/`).
 *
 * Strictly zero `node:*`, `electron`, `bun:*`, DOM, React, or runtime `zod`
 * imports so Desktop main, preload, renderer, Mobile Bridge, and future
 * standalone sidecars share one immutable contract.
 */

export type CanonicalDisplayArtifactKind =
  | 'html'
  | 'svg'
  | 'jsx'
  | 'tsx'
  | 'mermaid'
  | 'markdown'
  | 'image'
  | 'pdf'
  | 'spreadsheet'
  | 'document'
  | 'presentation'
  | 'archive'
  | 'open-artifacts'
  | 'mcp-app'
  | 'code'

type CanonicalDisplayMdxMode = 'mdx' | 'fenced'

export type CanonicalDisplayArtifactCard = {
  artifactId: string
  kind: CanonicalDisplayArtifactKind
  title: string
  language?: string
  lineCount: number
  byteLength: number
  isStreaming?: boolean
  previewRef?: string
  sourcePath?: string
  url?: string
  inlineSource?: string
  inlineSourceTruncated?: boolean
  mcpServer?: string
  mcpTool?: string
  resourceUri?: string
}

export type CanonicalProjectProposalStatus =
  | 'pending'
  | 'started'
  | 'dismissed'
  | 'partial'

export type CanonicalProjectThreadProposalItemStatus =
  | 'pending'
  | 'started'
  | 'dismissed'

export type CanonicalProjectThreadProposalItem = {
  itemId: string
  title: string
  description?: string
  prompt: string
  engine?: string
  repoId?: string
  branch?: string
  status?: CanonicalProjectThreadProposalItemStatus
  threadId?: string
}

export type CanonicalProjectP2PMode = 'notify' | 'ask'

export type CanonicalProjectP2PApprovalStatus =
  | 'pending'
  | 'allowed_once'
  | 'always_allowed'
  | 'denied'
  | 'expired'

export type CanonicalProjectInline =
  | {
      kind: 'thread_pill'
      threadId: string
      label?: string
      status?: string
      raw: string
    }
  | {
      kind: 'propose_threads_card'
      proposalId: string
      projectSlug?: string
      title?: string
      status?: CanonicalProjectProposalStatus
      items: CanonicalProjectThreadProposalItem[]
    }
  | {
      kind: 'p2p_approval_card'
      requestId: string
      fromProject: string
      toProject: string
      mode: CanonicalProjectP2PMode
      messageBody: string
      correlationId?: string
      hop?: number
      status?: CanonicalProjectP2PApprovalStatus
    }

export type CanonicalDisplaySegment =
  | {
      kind: 'prose'
      id: string
      markdown: string
      hasMath?: boolean
    }
  | {
      kind: 'code'
      id: string
      lang: string
      code: string
      isClosed: boolean
    }
  | {
      kind: 'mdx'
      id: string
      source: string
      mode: CanonicalDisplayMdxMode
      isClosed: boolean
    }
  | {
      kind: 'artifact_card'
      id: string
      card: CanonicalDisplayArtifactCard
    }
  | {
      kind: 'project_inline'
      id: string
      inline: CanonicalProjectInline
    }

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
