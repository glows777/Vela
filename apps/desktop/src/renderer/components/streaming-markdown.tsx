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
import remarkGfm from 'remark-gfm'
import {
  decodeAssistantImageSentinel,
  encodeAssistantImageSentinel,
  parseAssistantImageMarkdownTarget,
} from '../../shared/assistant-images.ts'
import { hasVelaMdxSignal } from '../../shared/intelligent-ui/mdx-scanner.ts'
import { useI18n } from '../i18n.tsx'
import { IntelligentUiBlock } from '../intelligent-ui/index.ts'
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
  containsImageElement,
  createMarkdownMediaComponents,
  InlineMediaLayoutContext,
  type MarkdownChild,
  type MarkdownRoot,
} from './markdown-media-blocks.tsx'
import { styles } from './message-styles.ts'
import {
  FENCE_CLOSE_RE,
  FENCE_OPEN_RE,
  holdbackIncompleteFenceTail,
} from './streaming-fence-holdback.ts'

type MarkdownElement = Extract<MarkdownChild, { type: 'element' }>

type InkSlice = { start: number; end: number; delayMs: number; addedAt: number }
type MarkdownSegment = { text: string; offset: number }

const REF_LINK_DEF_RE = /^\s{0,3}\[[^\]]+\]:/m
const INDENTED_RE = /^(?: {2,}|\t)/
const LIST_ITEM_RE = /^ {0,3}(?:[-*+]|\d+[.)])(?:\s|$)/
const FOOTNOTE_DEF_RE = /^ {0,3}\[\^/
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
])
const CONTAINER_TAGS = new Set(['ul', 'ol', 'table', 'thead', 'tbody', 'tr'])
const EMPTY_SLICES: readonly InkSlice[] = []
const REMARK_PLUGINS = [remarkGfm]
const EMPTY_REHYPE_PLUGINS: Array<() => (tree: MarkdownRoot) => void> = []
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
  node,
}: ComponentPropsWithoutRef<'a'> & ExtraProps) {
  const { t } = useI18n()
  const [failed, setFailed] = useState(false)
  const mediaLayout = useContext(InlineMediaLayoutContext)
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
  return (
    <>
      <a
        href={href}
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

function MarkdownTable({
  children,
  node,
}: ComponentPropsWithoutRef<'table'> & ExtraProps) {
  return (
    <div className={styles.table} data-source={node?.properties['data-source']}>
      <table>{children}</table>
    </div>
  )
}

const MARKDOWN_COMPONENTS: Components = {
  a: MessageLink,
  pre: CodeBlock,
  table: MarkdownTable,
  ...createMarkdownMediaComponents([CodeBlock, MarkdownTable]),
}

// Identify a top-level Markdown block by its source item and UTF-16 offset.
// Repeated headings and paragraphs can share the same rendered text.
function markSources(
  index?: number,
  starts?: ReadonlyMap<number, number>,
  baseOffset = 0,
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
      child.properties['data-source'] = `${currentIndex}:${offset - start}`
    }
  }
}

/** Splits streaming Markdown on clean blank-line boundaries so earlier blocks stay memoized. */
function splitStableMarkdownPrefix(text: string): {
  stableBlocks: MarkdownSegment[]
  tail: MarkdownSegment
} {
  if (!text || REF_LINK_DEF_RE.test(text)) {
    return { stableBlocks: [], tail: { text, offset: 0 } }
  }
  const lines: Array<{ start: number; end: number; content: string }> = []
  let pos = 0
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos)
    if (nl < 0) {
      lines.push({ start: pos, end: text.length, content: text.slice(pos) })
      break
    }
    const end = nl > pos && text[nl - 1] === '\r' ? nl - 1 : nl
    lines.push({ start: pos, end, content: text.slice(pos, end) })
    pos = nl + 1
    if (pos === text.length) {
      lines.push({ start: pos, end: pos, content: '' })
      break
    }
  }

  const stableBlocks: MarkdownSegment[] = []
  let fence: { char: '`' | '~'; len: number } | null = null
  let blockStart = 0
  let blockFirstNonEmpty = ''
  let lastNonEmpty = ''
  let lastNonEmptyEnd = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const content = line.content
    if (fence) {
      const close = FENCE_CLOSE_RE.exec(content)
      if (
        close &&
        close[1]![0] === fence.char &&
        close[1]!.length >= fence.len
      ) {
        fence = null
      }
      if (content.trim() !== '') {
        lastNonEmpty = content
        lastNonEmptyEnd = line.end
      }
      continue
    }
    const open = FENCE_OPEN_RE.exec(content)
    if (open) {
      const marker = open[1]!
      const info = open[2] ?? ''
      if (marker[0] !== '`' || !info.includes('`')) {
        fence = { char: marker[0] as '`' | '~', len: marker.length }
        if (!blockFirstNonEmpty) blockFirstNonEmpty = content
        lastNonEmpty = content
        lastNonEmptyEnd = line.end
        continue
      }
    }
    if (content.trim() === '') {
      let j = i + 1
      while (j < lines.length && lines[j]!.content.trim() === '') j++
      if (j < lines.length && lastNonEmpty !== '') {
        const nextContent = lines[j]!.content
        const isSafe =
          !INDENTED_RE.test(lastNonEmpty) &&
          !INDENTED_RE.test(nextContent) &&
          !(lastNonEmpty.includes('|') && nextContent.includes('|')) &&
          !(
            (LIST_ITEM_RE.test(blockFirstNonEmpty) ||
              LIST_ITEM_RE.test(lastNonEmpty)) &&
            LIST_ITEM_RE.test(nextContent)
          ) &&
          !FOOTNOTE_DEF_RE.test(nextContent)
        if (isSafe) {
          stableBlocks.push({
            text: text.slice(blockStart, lastNonEmptyEnd),
            offset: blockStart,
          })
          blockStart = lines[j]!.start
          blockFirstNonEmpty = ''
          lastNonEmpty = ''
          lastNonEmptyEnd = blockStart
        }
      }
      i = j - 1
      continue
    }
    if (!blockFirstNonEmpty) blockFirstNonEmpty = content
    lastNonEmpty = content
    lastNonEmptyEnd = line.end
  }

  return {
    stableBlocks,
    tail: { text: text.slice(blockStart), offset: blockStart },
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
}: {
  text: string
  index?: number
  starts?: ReadonlyMap<number, number>
  baseOffset: number
  slices: readonly InkSlice[]
  scope?: Omit<CodeBlockScope, 'baseOffset'>
}) {
  const rehypePlugins = useMemo(() => {
    const hasSources = index !== undefined || Boolean(starts)
    if (!hasSources && slices.length === 0) return EMPTY_REHYPE_PLUGINS
    const list: Array<() => (tree: MarkdownRoot) => void> = []
    if (hasSources) list.push(markSources(index, starts, baseOffset))
    if (slices.length > 0) list.push(markFreshSlices(slices))
    return list
  }, [index, starts, baseOffset, slices])

  const blockScope = useMemo(
    () => (scope ? { ...scope, baseOffset } : undefined),
    [scope, baseOffset],
  )

  const content = (
    <Markdown
      skipHtml
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={rehypePlugins}
      urlTransform={markdownUrlTransform}
      components={MARKDOWN_COMPONENTS}
    >
      {text}
    </Markdown>
  )

  return blockScope ? (
    <CodeBlockScopeContext.Provider value={blockScope}>
      {content}
    </CodeBlockScopeContext.Provider>
  ) : (
    content
  )
})

/**
 * Renders assistant Markdown with block-prefix memoization while streaming and
 * unified subtle inline ink-in on single-token and multi-segment tail deltas
 * without remounting previously painted spans.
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
}) {
  const reduced = (useReducedMotion() ?? false) || typeof window === 'undefined'
  const isMdx = allowMdx && hasVelaMdxSignal(text)
  const wasSplitRef = useRef(false)
  const split = useMemo(() => {
    if (!isMdx && (live || wasSplitRef.current) && !starts) {
      const next = splitStableMarkdownPrefix(text)
      if (next.stableBlocks.length > 0) wasSplitRef.current = true
      return next
    }
    return { stableBlocks: [] as MarkdownSegment[], tail: { text, offset: 0 } }
  }, [isMdx, text, live, starts])
  const tailText = live
    ? holdbackIncompleteFenceTail(split.tail.text)
    : split.tail.text
  const visibleLen = split.tail.offset + tailText.length

  // Rehydrate decision uses the full text length so holding a short tail at the
  // 160-char boundary never drops the 0ms direct paint for an already long message.
  const paintedLenRef = useRef(
    text.length > REHYDRATE_SKIP_LEN ? visibleLen : 0,
  )
  const lastTailOffsetRef = useRef(split.tail.offset)
  const slicesRef = useRef<readonly InkSlice[]>(EMPTY_SLICES)
  const lastTextRef = useRef<string | null>(null)
  const lastLiveRef = useRef(live)
  const lastReducedRef = useRef(reduced)

  if (
    text !== lastTextRef.current ||
    live !== lastLiveRef.current ||
    reduced !== lastReducedRef.current
  ) {
    lastTextRef.current = text
    lastLiveRef.current = live
    lastReducedRef.current = reduced
    if (isMdx || !live || reduced) {
      slicesRef.current = EMPTY_SLICES
      paintedLenRef.current = visibleLen
      lastTailOffsetRef.current = split.tail.offset
    } else {
      const now = performance.now()
      let nextSlices = slicesRef.current
      if (
        visibleLen < paintedLenRef.current ||
        split.tail.offset !== lastTailOffsetRef.current
      ) {
        nextSlices = EMPTY_SLICES
        if (visibleLen < paintedLenRef.current) paintedLenRef.current = 0
        lastTailOffsetRef.current = split.tail.offset
      }
      if (visibleLen > paintedLenRef.current) {
        const deltaStart =
          Math.max(split.tail.offset, paintedLenRef.current) - split.tail.offset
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
        paintedLenRef.current = visibleLen
      }
      slicesRef.current = nextSlices
    }
  }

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
        text={text}
        index={index}
        starts={starts}
        baseOffset={0}
        slices={EMPTY_SLICES}
        scope={scope}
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
      {[...split.stableBlocks, split.tail].map((block) => (
        <MarkdownBlock
          key={block.offset}
          text={block === split.tail ? tailText : block.text}
          index={index}
          starts={starts}
          baseOffset={block.offset}
          slices={block === split.tail ? slicesRef.current : EMPTY_SLICES}
          scope={scope}
        />
      ))}
    </div>
  )
})
