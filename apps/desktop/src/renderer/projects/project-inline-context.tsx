/**
 * React context and pure renderer for H1 host-projected `CanonicalDisplaySegment[]`
 * containing Projects v2 `project_inline` segments (`thread_pill`,
 * `propose_threads_card`, and `p2p_approval_card`).
 *
 * Strictly consumes host-projected segments — ZERO duplicate regex parsing.
 */

import { createContext, Fragment, useContext } from 'react'
import type {
  CanonicalDisplaySegment,
  CanonicalProjectInline,
} from '../../shared/display-projection/types.ts'
import type {
  P2PApprovalDecision,
  P2PApprovalRequest,
  ProjectThreadProposal,
  ProjectThreadRef,
  ProjectThreadStatus,
} from '../../shared/projects.ts'
import { styles as msgStyles } from '../components/message-styles.ts'
import { ReplyText } from '../components/streaming-markdown.tsx'
import { P2PApprovalCard } from './p2p-approval-card.tsx'
import {
  type ProposalStartOverrides,
  ProposeThreadsCard,
} from './propose-threads-card.tsx'
import { ThreadInlinePill } from './thread-inline-pill.tsx'

export type ProjectCardCallbacks = {
  onOpenThread: (threadId: string) => void
  onStartProposalItem: (
    proposalId: string,
    itemId: string,
    overrides?: ProposalStartOverrides,
  ) => Promise<void>
  onDismissProposalItem: (proposalId: string, itemId: string) => Promise<void>
  onStartAllProposal: (
    proposalId: string,
    overrides?: ProposalStartOverrides,
  ) => Promise<void>
  onResolveP2P: (
    approvalId: string,
    decision: P2PApprovalDecision,
  ) => Promise<void>
}

export type ProjectInlineContextValue = ProjectCardCallbacks & {
  projectSlug: string
  projectName: string
  projectNameBySlug: ReadonlyMap<string, string>
  defaultThreadEngine: string
  activeThreadId: string | null
  threadsById: ReadonlyMap<string, ProjectThreadRef>
  effectiveStatusById: ReadonlyMap<string, ProjectThreadStatus>
  proposalsById: ReadonlyMap<string, ProjectThreadProposal>
  p2pById: ReadonlyMap<string, P2PApprovalRequest>
}

export const ProjectInlineContext =
  createContext<ProjectInlineContextValue | null>(null)

export function useProjectInlineContext(): ProjectInlineContextValue | null {
  return useContext(ProjectInlineContext)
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

type RenderGroup =
  | {
      kind: 'inline_run'
      id: string
      segments: Array<
        | Extract<CanonicalDisplaySegment, { kind: 'prose' }>
        | {
            kind: 'project_inline'
            id: string
            inline: Extract<CanonicalProjectInline, { kind: 'thread_pill' }>
          }
      >
    }
  | { kind: 'block'; segment: CanonicalDisplaySegment }

function isSimpleInlineProse(markdown: string): boolean {
  return (
    !markdown.includes('\n\n') &&
    !/^\s*(?:#|>|- |\* |\d+\. |\|)/m.test(markdown)
  )
}

function expandProseParagraphs(
  segments: readonly CanonicalDisplaySegment[],
): CanonicalDisplaySegment[] {
  const out: CanonicalDisplaySegment[] = []
  for (const seg of segments) {
    if (seg.kind !== 'prose' || !seg.markdown.includes('\n\n')) {
      out.push(seg)
      continue
    }
    const parts = seg.markdown.split(/\n{2,}/)
    for (let p = 0; p < parts.length; p++) {
      const part = parts[p]!.trim()
      if (!part) continue
      out.push({
        ...seg,
        id: p === 0 ? seg.id : `${seg.id}:p${p}`,
        markdown: part,
      })
    }
  }
  return out
}

function groupDisplaySegments(
  rawSegments: readonly CanonicalDisplaySegment[],
): RenderGroup[] {
  const segments = expandProseParagraphs(rawSegments)
  const groups: RenderGroup[] = []
  let i = 0
  while (i < segments.length) {
    const seg = segments[i]!
    const isThreadPill =
      seg.kind === 'project_inline' && seg.inline.kind === 'thread_pill'
    const next = segments[i + 1]
    const nextIsPill =
      next?.kind === 'project_inline' && next.inline.kind === 'thread_pill'

    if (
      isThreadPill ||
      (seg.kind === 'prose' && nextIsPill && isSimpleInlineProse(seg.markdown))
    ) {
      const run: Extract<RenderGroup, { kind: 'inline_run' }>['segments'] = []
      while (i < segments.length) {
        const cur = segments[i]!
        if (
          cur.kind === 'project_inline' &&
          cur.inline.kind === 'thread_pill'
        ) {
          run.push({ kind: 'project_inline', id: cur.id, inline: cur.inline })
          i++
          continue
        }
        if (cur.kind === 'prose' && isSimpleInlineProse(cur.markdown)) {
          const prev = run[run.length - 1]
          // Stop before a second consecutive prose paragraph (blank line separated).
          if (prev && prev.kind === 'prose') break
          run.push(cur)
          i++
          continue
        }
        break
      }
      groups.push({ kind: 'inline_run', id: run[0]!.id, segments: run })
      continue
    }

    groups.push({ kind: 'block', segment: seg })
    i++
  }
  return groups
}

export function ProjectDisplaySegmentsView({
  segments,
  sessionId,
  runId,
  messageId,
  live = false,
}: {
  segments: readonly CanonicalDisplaySegment[]
  sessionId?: string
  runId?: string
  messageId?: string
  live?: boolean
}) {
  const ctx = useProjectInlineContext()
  if (!ctx) return null

  const groups = groupDisplaySegments(segments)

  return (
    <div className="flex flex-col gap-2.5" data-project-display-segments="true">
      {groups.map((group) => {
        if (group.kind === 'inline_run') {
          return (
            <div
              key={group.id}
              className={`${msgStyles.text} leading-[1.65]`}
              data-project-inline-run="true"
            >
              {group.segments.map((item) => {
                if (item.kind === 'project_inline') {
                  const thread = ctx.threadsById.get(item.inline.threadId)
                  const label =
                    item.inline.label || thread?.title || item.inline.threadId
                  const status =
                    ctx.effectiveStatusById.get(item.inline.threadId) ??
                    thread?.status ??
                    item.inline.status
                  return (
                    <ThreadInlinePill
                      key={item.id}
                      threadId={item.inline.threadId}
                      label={label}
                      status={status}
                      active={ctx.activeThreadId === item.inline.threadId}
                      onOpen={ctx.onOpenThread}
                    />
                  )
                }
                return (
                  <span
                    key={item.id}
                    className="inline [&>div]:inline [&>div>p]:inline"
                  >
                    <ReplyText
                      text={item.markdown}
                      live={live}
                      sessionId={sessionId}
                      runId={runId}
                      messageId={messageId}
                      blockKey={item.id}
                      allowMdx={false}
                    />
                  </span>
                )
              })}
            </div>
          )
        }

        const seg = group.segment
        switch (seg.kind) {
          case 'prose':
            return (
              <ReplyText
                key={seg.id}
                text={seg.markdown}
                live={live}
                sessionId={sessionId}
                runId={runId}
                messageId={messageId}
                blockKey={seg.id}
                allowMdx={false}
              />
            )
          case 'code': {
            const fence = `\`\`\`${seg.lang}\n${seg.code}\n\`\`\``
            return (
              <ReplyText
                key={seg.id}
                text={fence}
                live={live && !seg.isClosed}
                sessionId={sessionId}
                runId={runId}
                messageId={messageId}
                blockKey={seg.id}
                allowMdx={false}
              />
            )
          }
          case 'mdx':
            return (
              <ReplyText
                key={seg.id}
                text={seg.source}
                live={live && !seg.isClosed}
                sessionId={sessionId}
                runId={runId}
                messageId={messageId}
                blockKey={seg.id}
                allowMdx
              />
            )
          case 'project_inline': {
            const inline = seg.inline
            if (inline.kind === 'thread_pill') {
              const thread = ctx.threadsById.get(inline.threadId)
              return (
                <ThreadInlinePill
                  key={seg.id}
                  threadId={inline.threadId}
                  label={inline.label || thread?.title || inline.threadId}
                  status={
                    ctx.effectiveStatusById.get(inline.threadId) ??
                    thread?.status ??
                    inline.status
                  }
                  active={ctx.activeThreadId === inline.threadId}
                  onOpen={ctx.onOpenThread}
                />
              )
            }
            if (inline.kind === 'propose_threads_card') {
              const proposal = hydrateProposalFromSegment(inline, ctx)
              return (
                <ProposeThreadsCard
                  key={seg.id}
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
                key={seg.id}
                request={req}
                fromName={
                  ctx.projectNameBySlug.get(req.fromProjectSlug) ??
                  req.fromProjectSlug
                }
                toName={
                  ctx.projectNameBySlug.get(req.toProjectSlug) ??
                  req.toProjectSlug
                }
                onResolve={ctx.onResolveP2P}
              />
            )
          }
          case 'artifact_card':
            return <Fragment key={seg.id} />
          default:
            return null
        }
      })}
    </div>
  )
}
