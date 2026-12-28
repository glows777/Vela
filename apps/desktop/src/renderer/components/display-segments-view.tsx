/**
 * Reusable Desktop renderer for host-projected `CanonicalDisplaySegment[]`.
 *
 * Consumes host-canonical `prose`, `code`, `mdx`, inline `artifact_card`, and
 * `project_inline` segments directly so Desktop skips redundant MDX scanning,
 * fence-holdback, streaming tail healing, and markdown re-parsing on code blocks.
 */

import { memo, useMemo } from 'react'
import type {
  CanonicalDisplayArtifactCard,
  CanonicalDisplaySegment,
  CanonicalProjectInline,
} from '../../shared/display-projection/types.ts'
import { extractMdxFallbackMarkdown } from '../../shared/intelligent-ui/mdx-scanner.ts'
import { IntelligentUiBlock } from '../intelligent-ui/index.ts'
import {
  ProjectInlineSegment,
  useProjectInlineContext,
} from '../projects/project-inline-context.tsx'
import { ResolvedCodeBlock } from './code-block.tsx'
import type { CodeBlockScope } from './code-block-state.ts'
import { styles as msgStyles } from './message-styles.ts'
import { ReplyText } from './streaming-markdown.tsx'

function isInlineRenderableArtifactCard(
  card: CanonicalDisplayArtifactCard,
): boolean {
  return Boolean(
    card.previewRef?.startsWith('inline:') &&
      !card.previewRef.startsWith('inline:brain:'),
  )
}

/**
 * Returns `true` when `segments` can be rendered losslessly on Desktop without
 * falling back to raw `ReplyBlock` parsing (skips if any inline code/artifact
 * card was truncated at the 16 KB wire cap).
 */
export function canRenderDisplaySegments(
  segments?: readonly CanonicalDisplaySegment[],
): segments is readonly CanonicalDisplaySegment[] {
  if (!segments || segments.length === 0) return false
  for (const seg of segments) {
    if (
      seg.kind === 'artifact_card' &&
      isInlineRenderableArtifactCard(seg.card) &&
      seg.card.inlineSourceTruncated
    ) {
      return false
    }
  }
  return true
}

/** Reports whether `segments` contains at least one segment visible in `DisplaySegmentsView`. */
export function hasVisibleDisplaySegment(
  segments: readonly CanonicalDisplaySegment[] | undefined,
  hasProjectCtx: boolean,
): boolean {
  if (!segments?.length) return false
  for (const seg of segments) {
    if (seg.kind === 'prose' || seg.kind === 'code' || seg.kind === 'mdx') {
      return true
    }
    if (
      seg.kind === 'artifact_card' &&
      isInlineRenderableArtifactCard(seg.card) &&
      seg.card.inlineSource
    ) {
      return true
    }
    if (seg.kind === 'project_inline' && hasProjectCtx) {
      return true
    }
  }
  return false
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
  hasProjectCtx: boolean,
): RenderGroup[] {
  const hasThreadPill =
    hasProjectCtx &&
    rawSegments.some(
      (seg) =>
        seg.kind === 'project_inline' && seg.inline.kind === 'thread_pill',
    )
  if (!hasThreadPill) {
    return rawSegments.map((segment) => ({ kind: 'block', segment }))
  }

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

function ProjectedCodeSegment({
  lang,
  code,
  streaming,
  scope,
  offset,
  fallbackTitle,
}: {
  lang: string
  code: string
  streaming: boolean
  scope?: CodeBlockScope
  offset: number
  fallbackTitle?: string
}) {
  const rawLang = lang.trim().toLowerCase()
  const className = rawLang ? `language-${rawLang}` : undefined
  return (
    <ResolvedCodeBlock
      className={className}
      rawLangToken={rawLang}
      source={code}
      scope={scope}
      offset={offset}
      streaming={streaming}
      fallbackTitle={fallbackTitle}
    >
      <code className={className}>{code}</code>
    </ResolvedCodeBlock>
  )
}

export const DisplaySegmentsView = memo(function DisplaySegmentsView({
  segments,
  sessionId,
  runId,
  messageId,
  live = false,
  inLiveTurn = live,
  ptySoftWrap = false,
}: {
  segments: readonly CanonicalDisplaySegment[]
  sessionId?: string
  runId?: string
  messageId?: string
  live?: boolean
  inLiveTurn?: boolean
  ptySoftWrap?: boolean
}) {
  const projectInlineCtx = useProjectInlineContext()
  const hasProjectCtx = Boolean(projectInlineCtx)
  const groups = useMemo(
    () => groupDisplaySegments(segments, hasProjectCtx),
    [segments, hasProjectCtx],
  )
  const lastProseGroupIdx = useMemo(() => {
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i]!
      if (g.kind === 'inline_run' || g.segment.kind === 'prose') return i
    }
    return -1
  }, [groups])

  const makeScope = (blockKey: string): CodeBlockScope | undefined =>
    sessionId
      ? {
          sessionId,
          runId,
          messageId,
          live: inLiveTurn,
          blockKey,
          baseOffset: 0,
        }
      : inLiveTurn
        ? {
            sessionId: '',
            runId,
            messageId,
            live: true,
            blockKey: '',
            baseOffset: 0,
          }
        : undefined

  return (
    <div
      className="flex flex-col gap-2"
      data-display-segments="true"
      data-project-display-segments={hasProjectCtx ? 'true' : undefined}
    >
      {groups.map((group, groupIdx) => {
        if (group.kind === 'inline_run') {
          return (
            <div
              key={group.id}
              className={`${msgStyles.text} leading-[1.65]`}
              data-project-inline-run="true"
            >
              {group.segments.map((item, itemIdx) => {
                if (item.kind === 'project_inline') {
                  return (
                    <ProjectInlineSegment key={item.id} inline={item.inline} />
                  )
                }
                const isLastInRun =
                  groupIdx === lastProseGroupIdx &&
                  itemIdx === group.segments.length - 1
                return (
                  <span
                    key={item.id}
                    className="inline [&>div]:inline [&>div>p]:inline"
                  >
                    <ReplyText
                      text={item.markdown}
                      live={live && isLastInRun}
                      inLiveTurn={inLiveTurn}
                      sessionId={sessionId}
                      runId={runId}
                      messageId={messageId}
                      blockKey={item.id}
                      ptySoftWrap={ptySoftWrap}
                      allowMdx={false}
                      projectedProse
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
                live={live && groupIdx === lastProseGroupIdx}
                inLiveTurn={inLiveTurn}
                sessionId={sessionId}
                runId={runId}
                messageId={messageId}
                blockKey={seg.id}
                ptySoftWrap={ptySoftWrap}
                allowMdx={false}
                projectedProse
              />
            )
          case 'code':
            return (
              <ProjectedCodeSegment
                key={seg.id}
                lang={seg.lang}
                code={seg.code}
                streaming={live && !seg.isClosed}
                scope={makeScope(seg.id)}
                offset={groupIdx}
              />
            )
          case 'mdx': {
            const segStreaming = live && !seg.isClosed
            const scope = makeScope(seg.id)
            const fallback =
              seg.mode === 'fenced' ? (
                <ProjectedCodeSegment
                  lang="vela-ui"
                  code={seg.source}
                  streaming={segStreaming}
                  scope={scope}
                  offset={groupIdx}
                />
              ) : (
                <ReplyText
                  text={extractMdxFallbackMarkdown(seg.source, segStreaming)}
                  live={segStreaming}
                  inLiveTurn={inLiveTurn}
                  sessionId={sessionId}
                  runId={runId}
                  messageId={messageId}
                  blockKey={`${seg.id}:fb`}
                  ptySoftWrap={ptySoftWrap}
                  allowMdx={false}
                  projectedProse
                />
              )
            return (
              <div
                key={seg.id}
                className={msgStyles.text}
                data-reading-text
                data-typing={segStreaming || undefined}
              >
                <IntelligentUiBlock
                  source={seg.source}
                  mode={seg.mode}
                  ptySoftWrap={ptySoftWrap}
                  streaming={segStreaming}
                  blockScope={scope}
                  offset={groupIdx}
                  fallback={fallback}
                />
              </div>
            )
          }
          case 'artifact_card': {
            if (!isInlineRenderableArtifactCard(seg.card)) return null
            const source = seg.card.inlineSource
            if (!source) return null
            if (
              seg.card.kind === 'code' &&
              seg.card.artifactId.includes(':text:')
            ) {
              return (
                <ReplyText
                  key={seg.id}
                  text={source}
                  live={false}
                  inLiveTurn={inLiveTurn}
                  sessionId={sessionId}
                  runId={runId}
                  messageId={messageId}
                  blockKey={seg.id}
                  ptySoftWrap={ptySoftWrap}
                  allowMdx={false}
                  projectedProse
                />
              )
            }
            return (
              <ProjectedCodeSegment
                key={seg.id}
                lang={seg.card.language ?? seg.card.kind}
                code={source}
                streaming={Boolean(seg.card.isStreaming)}
                scope={makeScope(seg.id)}
                offset={groupIdx}
                fallbackTitle={seg.card.title}
              />
            )
          }
          case 'project_inline':
            return hasProjectCtx ? (
              <ProjectInlineSegment key={seg.id} inline={seg.inline} />
            ) : null
          default:
            return null
        }
      })}
    </div>
  )
})
