import { useReducedMotion } from 'motion/react'
import {
  type ComponentPropsWithoutRef,
  memo,
  useContext,
  useMemo,
  useRef,
  useState,
} from 'react'
import Markdown, {
  type Components,
  type ExtraProps,
  type UrlTransform,
} from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import {
  decodeAssistantImageSentinel,
  encodeAssistantImageSentinel,
  parseAssistantImageMarkdownTarget,
} from '../../shared/assistant-images.ts'
import {
  extractMdxFallbackMarkdown,
  hasVelaMdxSignal,
  maskStreamingPreMdxText,
} from '../../shared/intelligent-ui/mdx-scanner.ts'
import {
  advanceIncrementalMarkdownSplit,
  healStreamingMarkdownTail,
  type IncrementalMarkdownSplitState,
  type StableMarkdownBlock,
} from '../../shared/streaming-markdown-heal.ts'
import { useI18n } from '../i18n.tsx'
import { IntelligentUiBlock } from '../intelligent-ui/index.ts'
import {
  ProjectInlineSegment,
  useProjectInlineContext,
  useProjectThreadPillSentinels,
} from '../projects/project-inline-context.tsx'
import { vela } from '../vela.ts'
import { CodeBlock } from './code-block.tsx'
import {
  type CodeBlockScope,
  CodeBlockScopeContext,
} from './code-block-state.ts'
import {
  InlineLocalMarkdownImageLink,
  LocalMarkdownImageLink,
} from './image-preview.tsx'
import {
  createRemarkExtDashRules,
  MarkdownBlockquote,
  MarkdownDetails,
  rehypeCodeLinks,
  remarkGithubAlerts,
  remarkSafeDetails,
} from './markdown-alerts.tsx'
import {
  createRemarkMathResilience,
  KATEX_OPTIONS,
  shieldNonMathDollars,
} from './markdown-math.ts'
import {
  containsImageElement,
  createMarkdownMediaComponents,
  InlineMediaLayoutContext,
  type MarkdownChild,
  type MarkdownRoot,
} from './markdown-media-blocks.tsx'
import {
  MarkdownBlockSourceContext,
  MarkdownTable,
} from './markdown-table-toolbar.tsx'
import { styles } from './message-styles.ts'

type MarkdownElement = Extract<MarkdownChild, { type: 'element' }>

type InkSlice = {
  start: number
  end: number
  delayMs: number
  addedAt: number
}

export type StreamingInkState = {
  paintedLen: number
  lastTailOffset: number
  slices: readonly InkSlice[]
  lastText: string | null
  lastLive: boolean
  lastReduced: boolean
}

export function createStreamingInkState(
  textLength: number,
  visibleLen: number,
  tailOffset: number,
  live: boolean,
  reduced: boolean,
): StreamingInkState {
  // Rehydrate decision uses the full text length so holding a short tail at the
  // 160-char boundary never drops the 0ms direct paint for an already long message.
  return {
    paintedLen: textLength > REHYDRATE_SKIP_LEN ? visibleLen : 0,
    lastTailOffset: tailOffset,
    slices: EMPTY_SLICES,
    lastText: null,
    lastLive: live,
    lastReduced: reduced,
  }
}

export function advanceStreamingInkState(
  state: StreamingInkState,
  input: {
    text: string
    tailText: string
    tailOffset: number
    visibleLen: number
    isMdx: boolean
    live: boolean
    reduced: boolean
    now?: number
  },
): void {
  const { text, tailText, tailOffset, visibleLen, isMdx, live, reduced } = input
  if (
    text === state.lastText &&
    live === state.lastLive &&
    reduced === state.lastReduced
  ) {
    return
  }
  const prevText = state.lastText
  const textShrank = prevText !== null && text.length < prevText.length
  state.lastText = text
  state.lastLive = live
  state.lastReduced = reduced

  if (isMdx || !live || reduced) {
    state.slices = EMPTY_SLICES
    state.paintedLen = visibleLen
    state.lastTailOffset = tailOffset
    return
  }

  const now = input.now ?? performance.now()
  let nextSlices = state.slices
  if (textShrank || tailOffset !== state.lastTailOffset) {
    nextSlices = EMPTY_SLICES
    if (textShrank) state.paintedLen = 0
    state.lastTailOffset = tailOffset
  } else if (visibleLen < state.paintedLen) {
    // Holdback contraction (e.g. 1-3 space indented fence `"  "` -> `"  \`"` or
    // pre-MDX `{expr` / `<Tag` holdback): clamp painted cursor and active slices
    // instead of resetting `paintedLen` to 0 and re-animating settled prose.
    state.paintedLen = visibleLen
    const maxLocal = tailText.length
    nextSlices = nextSlices
      .filter((s) => s.start < maxLocal)
      .map((s) => (s.end > maxLocal ? { ...s, end: maxLocal } : s))
  }

  if (visibleLen > state.paintedLen) {
    const deltaStart = Math.max(tailOffset, state.paintedLen) - tailOffset
    const deltaText = tailText.slice(deltaStart)
    const segments = segmentInkDelta(deltaText, deltaStart)
    if (segments.length > MAX_BURST_SEGMENTS) {
      nextSlices = EMPTY_SLICES
    } else if (segments.length >= 1) {
      const baseList =
        nextSlices.length > MAX_ACTIVE_SLICES
          ? nextSlices.filter((s) => now - s.addedAt < SETTLED_SLICE_TTL_MS)
          : nextSlices
      const added: InkSlice[] = segments.map((seg, i) => ({
        start: seg.start,
        end: seg.end,
        delayMs:
          segments.length === 1
            ? 0
            : Math.min(i * STAGGER_STEP_MS, STAGGER_CAP_MS),
        addedAt: now,
      }))
      nextSlices = [...baseList, ...added]
    }
    state.paintedLen = visibleLen
  }
  state.slices = nextSlices
}

const WORD_RE = /\S+\s*/g
const CJK_SPLIT_RE =
  /([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+)/g

const PROSE_TAGS = new Set([
  'p',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'td',
  'th',
  'strong',
  'em',
  'del',
  'a',
  'summary',
])
const CONTAINER_TAGS = new Set([
  'ul',
  'ol',
  'table',
  'thead',
  'tbody',
  'tr',
  'details',
])
const EMPTY_SLICES: readonly InkSlice[] = []
const EMPTY_STABLE_BLOCKS: readonly StableMarkdownBlock[] = []
type MarkdownPlugins = NonNullable<
  ComponentPropsWithoutRef<typeof Markdown>['remarkPlugins']
>
type RehypePlugins = NonNullable<
  ComponentPropsWithoutRef<typeof Markdown>['rehypePlugins']
>
const REMARK_GFM_PLUGIN: MarkdownPlugins[number] = [
  remarkGfm,
  { singleTilde: false },
]
const BASE_REMARK_PLUGINS: MarkdownPlugins = [REMARK_GFM_PLUGIN, remarkMath]
const BASE_REHYPE_PLUGINS: RehypePlugins = [[rehypeKatex, KATEX_OPTIONS]]
const REHYDRATE_SKIP_LEN = 160
const MAX_BURST_SEGMENTS = 40
const MAX_ACTIVE_SLICES = 64
const SETTLED_SLICE_TTL_MS = 600
const STAGGER_STEP_MS = 16
const STAGGER_CAP_MS = 80
const CJK_CHUNK_SIZE = 3

function MessageLink({
  children,
  href,
  className,
  title,
  node,
}: ComponentPropsWithoutRef<'a'> & ExtraProps) {
  const { t } = useI18n()
  const [failed, setFailed] = useState(false)
  const mediaLayout = useContext(InlineMediaLayoutContext)
  const projectInlineCtx = useProjectInlineContext()
  const threadPillSentinels = useProjectThreadPillSentinels()
  const threadPill = href ? threadPillSentinels?.get(href) : undefined
  if (threadPill) {
    if (!projectInlineCtx) return <>{children}</>
    return <ProjectInlineSegment inline={threadPill} />
  }
  const localImagePath = decodeAssistantImageSentinel(href)
  if (localImagePath) {
    if (containsImageElement(node?.children)) return <>{children}</>
    if (mediaLayout.inMixedProse) {
      return (
        <InlineLocalMarkdownImageLink
          key={localImagePath}
          path={localImagePath}
          unavailable={mediaLayout.unavailablePaths.has(localImagePath)}
        >
          {children}
        </InlineLocalMarkdownImageLink>
      )
    }
    return (
      <LocalMarkdownImageLink key={localImagePath} path={localImagePath}>
        {children}
      </LocalMarkdownImageLink>
    )
  }
  if (!href || !URL.canParse(href)) return <>{children}</>
  const protocol = new URL(href).protocol
  if (protocol !== 'http:' && protocol !== 'https:') return <>{children}</>
  const isCodeLink = node?.properties?.['data-code-link'] === 'true'
  return (
    <>
      <a
        href={href}
        className={className}
        title={title}
        data-code-link={isCodeLink ? 'true' : undefined}
        onClick={(event) => {
          const target = event.target
          if (
            !(target instanceof Element) ||
            !event.currentTarget.contains(target)
          )
            return
          event.preventDefault()
          if (target.closest('button')) return
          setFailed(false)
          void vela.openMessageLink(href).catch(() => setFailed(true))
        }}
      >
        {children}
      </a>
      {failed ? (
        <span role="status"> {t('chat.markdown.linkOpenError')}</span>
      ) : null}
    </>
  )
}

const markdownUrlTransform: UrlTransform = (href, key, node) => {
  if (
    (key === 'src' && node.tagName === 'img') ||
    (key === 'href' && node.tagName === 'a')
  ) {
    const local = parseAssistantImageMarkdownTarget(href)
    if (local) return encodeAssistantImageSentinel(local.path)
  }
  if (!URL.canParse(href)) return ''
  const url = new URL(href)
  return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : ''
}

const MARKDOWN_COMPONENTS: Components = {
  a: MessageLink,
  blockquote: MarkdownBlockquote,
  details: MarkdownDetails,
  pre: CodeBlock,
  table: MarkdownTable,
  ...createMarkdownMediaComponents([CodeBlock, MarkdownTable, MarkdownDetails]),
}

// Identify a top-level Markdown block by its source item and UTF-16 offset.
// Repeated headings and paragraphs can share the same rendered text.
function markSources(
  index?: number,
  starts?: ReadonlyMap<number, number>,
  baseOffset = 0,
  sourceScope?: string,
) {
  return () => (tree: MarkdownRoot) => {
    const entries = starts?.entries()
    let next = entries?.next().value
    let currentIndex = index
    let start = 0
    for (const child of tree.children) {
      if (child.type !== 'element') continue
      const rawOffset = child.position?.start.offset
      if (rawOffset === undefined) continue
      const offset = rawOffset + baseOffset
      while (next && next[1] <= offset) {
        currentIndex = next[0]
        start = next[1]
        next = entries?.next().value
      }
      const base = `${currentIndex ?? 0}:${offset - start}`
      child.properties['data-source'] = sourceScope
        ? `${sourceScope}:${base}`
        : `${currentIndex}:${offset - start}`
    }
  }
}

function segmentInkDelta(
  delta: string,
  base: number,
): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = []
  WORD_RE.lastIndex = 0
  let cursor = 0
  let match = WORD_RE.exec(delta)
  while (match) {
    const start = match.index === cursor ? match.index : cursor
    const token = delta.slice(start, match.index + match[0].length)
    let local = start
    const parts = token.split(CJK_SPLIT_RE)
    for (let p = 0; p < parts.length; p++) {
      const part = parts[p]!
      if (!part) continue
      if (p % 2 === 1 && part.length > CJK_CHUNK_SIZE) {
        const nextPart = parts[p + 1]
        const attachSpace =
          nextPart !== undefined &&
          nextPart.length > 0 &&
          /^\s+$/.test(nextPart)
        for (let k = 0; k < part.length; k += CJK_CHUNK_SIZE) {
          const chunkEnd = Math.min(k + CJK_CHUNK_SIZE, part.length)
          const extra = attachSpace && chunkEnd === part.length ? nextPart : ''
          out.push({
            start: base + local + k,
            end: base + local + chunkEnd + extra.length,
          })
        }
        local += part.length + (attachSpace ? nextPart.length : 0)
        if (attachSpace) p++
      } else {
        const nextPart = parts[p + 1]
        const mergeTrailingSpace =
          p % 2 === 1 &&
          nextPart !== undefined &&
          nextPart.length > 0 &&
          /^\s+$/.test(nextPart)
        const spanLen = part.length + (mergeTrailingSpace ? nextPart.length : 0)
        out.push({ start: base + local, end: base + local + spanLen })
        local += spanLen
        if (mergeTrailingSpace) p++
      }
    }
    cursor = match.index + match[0].length
    match = WORD_RE.exec(delta)
  }
  return out
}

function sliceTextNode(
  value: string,
  nodeStart: number,
  slices: readonly InkSlice[],
): MarkdownChild[] | null {
  const nodeEnd = nodeStart + value.length
  let cursor = 0
  let out: MarkdownChild[] | null = null
  for (const slice of slices) {
    if (slice.end <= nodeStart) continue
    if (slice.start >= nodeEnd) break
    const localStart = Math.max(0, slice.start - nodeStart)
    const localEnd = Math.min(value.length, slice.end - nodeStart)
    if (localEnd <= localStart) continue
    out ??= []
    if (localStart > cursor) {
      out.push({ type: 'text', value: value.slice(cursor, localStart) })
    }
    const span: MarkdownElement = {
      type: 'element',
      tagName: 'span',
      properties: {
        className: ['vela-ink-chunk'],
        style: `--vela-d:${slice.delayMs}ms`,
      },
      children: [{ type: 'text', value: value.slice(localStart, localEnd) }],
    }
    out.push(span)
    cursor = localEnd
  }
  if (!out) return null
  if (cursor < value.length) {
    out.push({ type: 'text', value: value.slice(cursor) })
  }
  return out
}

function markFreshSlices(slices: readonly InkSlice[]) {
  const visit = (children: MarkdownChild[], inProse: boolean) => {
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!
      if (child.type === 'text') {
        if (!inProse || !child.value) continue
        const start = child.position?.start.offset
        const end = child.position?.end.offset
        if (start === undefined || end !== start + child.value.length) continue
        const replaced = sliceTextNode(child.value, start, slices)
        if (replaced) {
          children.splice(i, 1, ...replaced)
          i += replaced.length - 1
        }
        continue
      }
      if (child.type !== 'element') continue
      const tag = child.tagName
      if (tag === 'pre' || tag === 'code') continue
      if (PROSE_TAGS.has(tag)) visit(child.children, true)
      else if (CONTAINER_TAGS.has(tag)) visit(child.children, false)
    }
  }
  return () => (tree: MarkdownRoot) => {
    visit(tree.children, false)
  }
}

const MarkdownBlock = memo(function MarkdownBlock({
  text,
  index,
  starts,
  baseOffset,
  slices,
  scope,
  sourceScope,
  isLiveTail = false,
}: {
  text: string
  index?: number
  starts?: ReadonlyMap<number, number>
  baseOffset: number
  slices: readonly InkSlice[]
  scope?: Omit<CodeBlockScope, 'baseOffset'>
  sourceScope?: string
  isLiveTail?: boolean
}) {
  const shielded = useMemo(() => shieldNonMathDollars(text), [text])
  const remarkPlugins = useMemo<MarkdownPlugins>(() => {
    const needsMath = Boolean(shielded.sentinel) || text.includes('$')
    const needsDashRules = text.includes('---') && text.includes('\n')
    const needsAlerts = text.includes('[!')
    const needsDetails =
      text.includes('<') && text.toLowerCase().includes('<details')
    if (!needsMath && !needsDashRules && !needsAlerts && !needsDetails) {
      return BASE_REMARK_PLUGINS
    }
    const list: MarkdownPlugins = [REMARK_GFM_PLUGIN, remarkMath]
    if (needsMath) {
      list.push(createRemarkMathResilience(shielded.sentinel, shielded.text))
    }
    if (needsDashRules) {
      list.push(createRemarkExtDashRules(shielded.text))
    }
    if (needsAlerts) {
      list.push(remarkGithubAlerts)
    }
    if (needsDetails) {
      list.push(remarkSafeDetails)
    }
    return list
  }, [shielded, text])

  const rehypePlugins = useMemo<RehypePlugins>(() => {
    const hasSources =
      index !== undefined || Boolean(starts) || Boolean(sourceScope)
    const needsCodeLinks = text.includes('`') && /https?:\/\//i.test(text)
    if (!hasSources && slices.length === 0 && !needsCodeLinks) {
      return BASE_REHYPE_PLUGINS
    }
    const list: RehypePlugins = [[rehypeKatex, KATEX_OPTIONS]]
    if (needsCodeLinks) list.push(rehypeCodeLinks)
    if (hasSources) {
      list.push(markSources(index, starts, baseOffset, sourceScope))
    }
    if (slices.length > 0) list.push(markFreshSlices(slices))
    return list
  }, [index, starts, baseOffset, sourceScope, slices, text])

  const blockScope = useMemo(
    () => (scope ? { ...scope, baseOffset } : undefined),
    [scope, baseOffset],
  )
  const blockSource = useMemo(
    () => ({ sourceText: text, isLiveTail }),
    [text, isLiveTail],
  )

  const threadPillSentinels = useProjectThreadPillSentinels()
  const urlTransform = useMemo<UrlTransform>(
    () =>
      threadPillSentinels && threadPillSentinels.size > 0
        ? (href, key, node) =>
            key === 'href' &&
            node.tagName === 'a' &&
            threadPillSentinels.has(href)
              ? href
              : markdownUrlTransform(href, key, node)
        : markdownUrlTransform,
    [threadPillSentinels],
  )

  const rendered = (
    <MarkdownBlockSourceContext.Provider value={blockSource}>
      <Markdown
        skipHtml
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        urlTransform={urlTransform}
        components={MARKDOWN_COMPONENTS}
      >
        {shielded.text}
      </Markdown>
    </MarkdownBlockSourceContext.Provider>
  )

  return blockScope ? (
    <CodeBlockScopeContext.Provider value={blockScope}>
      {rendered}
    </CodeBlockScopeContext.Provider>
  ) : (
    rendered
  )
})

/**
 * Renders assistant Markdown with O(delta) block-prefix memoization, live
 * streaming syntax healing, and unified subtle inline ink-in on single-token
 * and multi-segment tail deltas without remounting previously painted spans.
 */
export const ReplyText = memo(function ReplyText({
  text,
  live,
  inLiveTurn = live,
  index,
  starts,
  sessionId,
  runId,
  messageId,
  blockKey,
  ptySoftWrap = false,
  allowMdx = true,
  projectedProse = false,
}: {
  text: string
  live: boolean
  inLiveTurn?: boolean
  index?: number
  starts?: ReadonlyMap<number, number>
  sessionId?: string
  runId?: string
  messageId?: string
  blockKey?: string
  ptySoftWrap?: boolean
  allowMdx?: boolean
  /**
   * True when `text` already comes from host-projected `CanonicalDisplaySegment`
   * (`kind: 'prose'`), so MDX detection, pre-MDX masking, and streaming tail
   * healing have already been performed by the host projector.
   */
  projectedProse?: boolean
}) {
  const reduced = (useReducedMotion() ?? false) || typeof window === 'undefined'
  const isMdx = !projectedProse && allowMdx && hasVelaMdxSignal(text)
  const streamText =
    !projectedProse && allowMdx && live && !isMdx
      ? maskStreamingPreMdxText(text)
      : text
  const wasSplitRef = useRef(false)
  const splitStateRef = useRef<IncrementalMarkdownSplitState | null>(null)

  const split = useMemo(() => {
    if (!isMdx && (live || wasSplitRef.current) && !starts) {
      const next = advanceIncrementalMarkdownSplit(
        splitStateRef.current,
        streamText,
      )
      splitStateRef.current = next
      if (next.stableBlocks.length > 0) wasSplitRef.current = true
      return next
    }
    splitStateRef.current = null
    return null
  }, [isMdx, streamText, live, starts])

  const stableBlocks = split ? split.stableBlocks : EMPTY_STABLE_BLOCKS
  const rawTail = split ? split.tail : { text: streamText, offset: 0 }
  const tailRefDefsSuffix = split ? split.tailRefDefsSuffix : ''

  const healedTail = useMemo(
    () =>
      live && !projectedProse
        ? healStreamingMarkdownTail(rawTail.text)
        : {
            sourceText: rawTail.text,
            healedText: rawTail.text,
            sourceLen: rawTail.text.length,
          },
    [live, projectedProse, rawTail.text],
  )
  const tailText = healedTail.sourceText
  const tailRenderText = tailRefDefsSuffix
    ? `${healedTail.healedText}${tailRefDefsSuffix}`
    : healedTail.healedText
  const visibleLen = rawTail.offset + tailText.length

  const inkRef = useRef<StreamingInkState | null>(null)
  let inkState = inkRef.current
  if (inkState === null) {
    inkState = createStreamingInkState(
      text.length,
      visibleLen,
      rawTail.offset,
      live,
      reduced,
    )
    inkRef.current = inkState
  }
  advanceStreamingInkState(inkState, {
    text,
    tailText,
    tailOffset: rawTail.offset,
    visibleLen,
    isMdx,
    live,
    reduced,
  })
  const tailSlices = inkState.slices

  const scope = useMemo(
    () =>
      sessionId && blockKey !== undefined
        ? { sessionId, runId, messageId, live: inLiveTurn, blockKey }
        : inLiveTurn
          ? { sessionId: '', runId, messageId, live: true, blockKey: '' }
          : undefined,
    [sessionId, runId, messageId, inLiveTurn, blockKey],
  )

  if (isMdx) {
    const plainFallback = (
      <MarkdownBlock
        text={extractMdxFallbackMarkdown(text, live)}
        index={index}
        starts={starts}
        baseOffset={0}
        slices={EMPTY_SLICES}
        scope={scope}
        sourceScope={blockKey}
        isLiveTail={live}
      />
    )
    return (
      <div
        className={styles.text}
        data-reading-text
        data-typing={live || undefined}
      >
        <IntelligentUiBlock
          source={text}
          mode="mdx"
          ptySoftWrap={ptySoftWrap}
          streaming={live}
          blockScope={scope}
          offset={0}
          fallback={plainFallback}
        />
      </div>
    )
  }

  return (
    <div
      className={styles.text}
      data-reading-text
      data-typing={live || undefined}
    >
      {[...stableBlocks, null].map((block) =>
        block ? (
          <MarkdownBlock
            key={block.offset}
            text={block.renderText}
            index={index}
            starts={starts}
            baseOffset={block.offset}
            slices={EMPTY_SLICES}
            scope={scope}
            sourceScope={blockKey}
            isLiveTail={false}
          />
        ) : (
          <MarkdownBlock
            key={rawTail.offset}
            text={tailRenderText}
            index={index}
            starts={starts}
            baseOffset={rawTail.offset}
            slices={tailSlices}
            scope={scope}
            sourceScope={blockKey}
            isLiveTail={live}
          />
        ),
      )}
    </div>
  )
})
