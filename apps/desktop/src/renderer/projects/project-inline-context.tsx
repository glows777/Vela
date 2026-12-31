/**
 * React context and pure renderer for H1 host-projected `CanonicalDisplaySegment[]`
 * containing Projects `project_inline` segments (`thread_pill`,
 * `propose_threads_card`, and `p2p_approval_card`).
 *
 * Strictly consumes host-projected segments — ZERO duplicate regex parsing.
 */

import { createContext, useContext } from 'react'
import type { CanonicalThreadPillInline } from '../../shared/display-projection/project-inline.ts'
import type {
  CanonicalDisplaySegment,
  CanonicalProjectInline,
} from '../../shared/display-projection/types.ts'
import type {
  LibraryLinkedFolder,
  P2PApprovalDecision,
  P2PApprovalRequest,
  ProjectAttachedOutput,
  ProjectThreadProposal,
  ProjectThreadRef,
  ProjectThreadStatus,
} from '../../shared/projects.ts'
import { P2PApprovalCard } from './p2p-approval-card.tsx'
import type { ProjectSidebarStatusMark } from './projects-store.ts'
import { ProposeThreadsCard } from './propose-threads-card.tsx'
import { ThreadInlinePill } from './thread-inline-pill.tsx'

export type ProjectCardCallbacks = {
  onOpenThread: (threadId: string) => void
  onStartProposalItem: (proposalId: string, itemId: string) => Promise<void>
  onDismissProposalItem: (proposalId: string, itemId: string) => Promise<void>
  onStartAllProposal: (proposalId: string) => Promise<void>
  onResolveP2P: (
    approvalId: string,
    decision: P2PApprovalDecision,
  ) => Promise<void>
}

export type ProjectInlineContextValue = ProjectCardCallbacks & {
  projectSlug: string
  projectName: string
  isRemote?: boolean
  projectNameBySlug: ReadonlyMap<string, string>
  defaultThreadEngine: string
  activeThreadId: string | null
  threadsById: ReadonlyMap<string, ProjectThreadRef>
  effectiveStatusById: ReadonlyMap<string, ProjectThreadStatus>
  statusMarkById?: ReadonlyMap<string, ProjectSidebarStatusMark | null>
  proposalsById: ReadonlyMap<string, ProjectThreadProposal>
  p2pById: ReadonlyMap<string, P2PApprovalRequest>
  libraryRootPath?: string
  linkedFolders?: readonly LibraryLinkedFolder[]
  onOpenArtifact?: (
    output: ProjectAttachedOutput,
    sourceThreadId?: string,
  ) => void
}

export const ProjectInlineContext =
  createContext<ProjectInlineContextValue | null>(null)

export function useProjectInlineContext(): ProjectInlineContextValue | null {
  return useContext(ProjectInlineContext)
}

export const ProjectThreadPillSentinelsContext = createContext<ReadonlyMap<
  string,
  CanonicalThreadPillInline
> | null>(null)

export function useProjectThreadPillSentinels(): ReadonlyMap<
  string,
  CanonicalThreadPillInline
> | null {
  return useContext(ProjectThreadPillSentinelsContext)
}

export type InlineCardIdSets = {
  inlineProposalIds: ReadonlySet<string>
  inlineP2PIds: ReadonlySet<string>
}

export function collectInlineCardIds(
  turns?: readonly { displaySegments?: readonly CanonicalDisplaySegment[] }[],
): InlineCardIdSets {
  const inlineProposalIds = new Set<string>()
  const inlineP2PIds = new Set<string>()
  for (const turn of turns ?? []) {
    for (const seg of turn.displaySegments ?? []) {
      if (seg.kind !== 'project_inline') continue
      if (seg.inline.kind === 'propose_threads_card') {
        inlineProposalIds.add(seg.inline.proposalId)
      } else if (seg.inline.kind === 'p2p_approval_card') {
        inlineP2PIds.add(seg.inline.requestId)
      }
    }
  }
  return { inlineProposalIds, inlineP2PIds }
}

export function hasProjectInlineSegment(
  segments?: readonly CanonicalDisplaySegment[],
): boolean {
  return Boolean(segments?.some((seg) => seg.kind === 'project_inline'))
}

function hydrateProposalFromSegment(
  inline: Extract<CanonicalProjectInline, { kind: 'propose_threads_card' }>,
  ctx: ProjectInlineContextValue,
): ProjectThreadProposal {
  const live = ctx.proposalsById.get(inline.proposalId)
  if (live) return live
  return {
    id: inline.proposalId,
    projectSlug: inline.projectSlug ?? ctx.projectSlug,
    ...(inline.title ? { summary: inline.title } : {}),
    status:
      inline.status === 'dismissed'
        ? 'dismissed'
        : inline.status === 'started'
          ? 'resolved'
          : 'pending',
    items: inline.items.map((item) => ({
      id: item.itemId,
      title: item.title,
      ...(item.description ? { description: item.description } : {}),
      prompt: item.prompt,
      ...(item.repoId ? { repoId: item.repoId } : {}),
      ...(item.branch ? { branchName: item.branch } : {}),
      ...(item.engine
        ? {
            engine: {
              engine: item.engine as ProjectThreadRef['engine'],
            },
          }
        : {}),
      status: item.status ?? 'pending',
      ...(item.threadId ? { threadId: item.threadId } : {}),
    })),
    createdAt: 0,
    updatedAt: 0,
  }
}

function hydrateP2PFromSegment(
  inline: Extract<CanonicalProjectInline, { kind: 'p2p_approval_card' }>,
  ctx: ProjectInlineContextValue,
): P2PApprovalRequest {
  const live = ctx.p2pById.get(inline.requestId)
  if (live) return live
  return {
    id: inline.requestId,
    fromProjectSlug: inline.fromProject,
    toProjectSlug: inline.toProject,
    mode: inline.mode,
    body: inline.messageBody,
    correlationId: inline.correlationId ?? inline.requestId,
    hop: inline.hop ?? 1,
    status: inline.status ?? 'pending',
    createdAt: 0,
  }
}

export function ProjectInlineSegment({
  inline,
}: {
  inline: CanonicalProjectInline
}) {
  const ctx = useProjectInlineContext()
  if (!ctx) return null

  if (inline.kind === 'thread_pill') {
    const thread = ctx.threadsById.get(inline.threadId)
    const effectiveStatus =
      ctx.effectiveStatusById.get(inline.threadId) ??
      thread?.status ??
      inline.status
    const liveMark = ctx.statusMarkById?.get(inline.threadId)
    const resolvedMark =
      liveMark ??
      (effectiveStatus === 'done' || effectiveStatus === 'ready_for_review'
        ? 'done'
        : undefined)
    return (
      <ThreadInlinePill
        threadId={inline.threadId}
        label={inline.label || thread?.title || inline.threadId}
        status={effectiveStatus}
        statusMark={resolvedMark}
        active={ctx.activeThreadId === inline.threadId}
        onOpen={ctx.onOpenThread}
      />
    )
  }

  if (inline.kind === 'propose_threads_card') {
    const proposal = hydrateProposalFromSegment(inline, ctx)
    return (
      <ProposeThreadsCard
        proposal={proposal}
        defaultEngine={ctx.defaultThreadEngine}
        onStartItem={ctx.onStartProposalItem}
        onDismissItem={ctx.onDismissProposalItem}
        onStartAll={ctx.onStartAllProposal}
        onOpenThread={ctx.onOpenThread}
      />
    )
  }

  const req = hydrateP2PFromSegment(inline, ctx)
  return (
    <P2PApprovalCard
      request={req}
      fromName={
        ctx.projectNameBySlug.get(req.fromProjectSlug) ?? req.fromProjectSlug
      }
      toName={ctx.projectNameBySlug.get(req.toProjectSlug) ?? req.toProjectSlug}
      onResolve={ctx.onResolveP2P}
    />
  )
}
