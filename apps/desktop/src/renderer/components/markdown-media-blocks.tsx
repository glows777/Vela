import {
  Children,
  type ComponentPropsWithoutRef,
  createContext,
  isValidElement,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useState,
} from 'react'
import type { AllowElement, Components, ExtraProps } from 'react-markdown'
import { decodeAssistantImageSentinel } from '../../shared/assistant-images.ts'
import { AssistantImageContext } from './assistant-image-context.ts'
import {
  AssistantImageStrip,
  LocalMarkdownImage,
  MarkdownImage,
} from './image-preview.tsx'
import { styles as imagePreviewStyles } from './image-preview-styles.ts'

export type MarkdownRoot = Extract<
  Parameters<AllowElement>[2],
  { type: 'root' }
>
export type MarkdownChild = MarkdownRoot['children'][number]

type LocalImageLinkRef = { path: string; label: string }

export type InlineMediaLayoutContextValue = {
  inMixedProse: boolean
  unavailablePaths: ReadonlySet<string>
}

const EMPTY_PATHS: ReadonlySet<string> = new Set()

const STANDALONE_MEDIA_LAYOUT: InlineMediaLayoutContextValue = {
  inMixedProse: false,
  unavailablePaths: EMPTY_PATHS,
}

export const InlineMediaLayoutContext =
  createContext<InlineMediaLayoutContextValue>(STANDALONE_MEDIA_LAYOUT)

const NESTED_BLOCK_TAGS = new Set([
  'p',
  'ul',
  'ol',
  'blockquote',
  'pre',
  'table',
  'hr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'div',
  'details',
])

export function containsImageElement(
  children: readonly MarkdownChild[] | undefined,
): boolean {
  if (!children) return false
  for (const child of children) {
    if (child.type !== 'element') continue
    if (child.tagName === 'img') return true
    if (containsImageElement(child.children)) return true
  }
  return false
}

function extractHastText(
  children: readonly MarkdownChild[] | undefined,
): string {
  if (!children) return ''
  let text = ''
  for (const child of children) {
    if (child.type === 'text') text += child.value
    else if (child.type === 'element') text += extractHastText(child.children)
  }
  return text
}

function analyzeInlineLocalImages(
  children: readonly MarkdownChild[] | undefined,
): {
  links: LocalImageLinkRef[]
  hasProse: boolean
  imageCount: number
} {
  const links: LocalImageLinkRef[] = []
  const seen = new Set<string>()
  let hasProse = false
  let imageCount = 0

  const walk = (nodes: readonly MarkdownChild[] | undefined) => {
    if (!nodes) return
    for (const child of nodes) {
      if (child.type === 'text') {
        if (child.value.trim().length > 0) hasProse = true
        continue
      }
      if (child.type !== 'element') continue
      const tag = child.tagName
      if (NESTED_BLOCK_TAGS.has(tag)) continue
      if (tag === 'br' || tag === 'input') continue
      if (tag === 'img') {
        imageCount++
        continue
      }
      if (tag === 'a') {
        const href =
          typeof child.properties?.href === 'string'
            ? child.properties.href
            : undefined
        const localPath = decodeAssistantImageSentinel(href)
        if (localPath && !containsImageElement(child.children)) {
          if (!seen.has(localPath)) {
            seen.add(localPath)
            links.push({
              path: localPath,
              label: extractHastText(child.children).trim(),
            })
          }
          continue
        }
        if (containsImageElement(child.children)) {
          walk(child.children)
          continue
        }
        hasProse = true
        continue
      }
      walk(child.children)
    }
  }

  walk(children)
  return { links, hasProse, imageCount }
}

function useInlineMediaRun(nodes: readonly MarkdownChild[] | undefined) {
  const { links, hasProse, imageCount } = useMemo(
    () => analyzeInlineLocalImages(nodes),
    [nodes],
  )
  const mediaCount = links.length + imageCount
  const hasMedia = mediaCount > 0
  const isMixedWithLinks = hasProse && links.length > 0
  const ctx = useContext(AssistantImageContext)
  const scopeKey = ctx?.scopeKey ?? ''
  const [state, setState] = useState<{
    scopeKey: string
    paths: ReadonlySet<string>
  }>({ scopeKey, paths: EMPTY_PATHS })
  const unavailablePaths =
    state.scopeKey === scopeKey ? state.paths : EMPTY_PATHS
  const markUnavailable = useCallback(
    (path: string) => {
      setState((prev) => {
        const base = prev.scopeKey === scopeKey ? prev.paths : EMPTY_PATHS
        if (base.has(path)) return prev
        const next = new Set(base)
        next.add(path)
        return { scopeKey, paths: next }
      })
    },
    [scopeKey],
  )
  const layoutValue = useMemo<InlineMediaLayoutContextValue>(
    () =>
      hasProse
        ? { inMixedProse: true, unavailablePaths }
        : STANDALONE_MEDIA_LAYOUT,
    [hasProse, unavailablePaths],
  )
  const hasVisibleStrip =
    isMixedWithLinks &&
    Boolean(ctx) &&
    links.some((item) => !unavailablePaths.has(item.path))

  return {
    ctx,
    links,
    hasProse,
    mediaCount,
    hasMedia,
    isMixedWithLinks,
    unavailablePaths,
    markUnavailable,
    layoutValue,
    hasVisibleStrip,
  }
}

function InlineMediaSegment({
  hastNodes,
  children,
}: {
  hastNodes: readonly MarkdownChild[]
  children: ReactNode
}) {
  const run = useInlineMediaRun(hastNodes)
  if (!run.hasMedia) return children
  return (
    <>
      <InlineMediaLayoutContext.Provider value={run.layoutValue}>
        {children}
      </InlineMediaLayoutContext.Provider>
      {run.isMixedWithLinks ? (
        <AssistantImageStrip
          items={run.links}
          unavailablePaths={run.unavailablePaths}
          onUnavailablePath={run.markUnavailable}
        />
      ) : null}
    </>
  )
}

function splitHastInlineRuns(
  nodes: readonly MarkdownChild[] | undefined,
): MarkdownChild[][] {
  const runs: MarkdownChild[][] = [[]]
  if (!nodes) return runs
  for (const child of nodes) {
    if (child.type === 'element' && NESTED_BLOCK_TAGS.has(child.tagName)) {
      runs.push([])
    } else {
      runs[runs.length - 1]!.push(child)
    }
  }
  return runs
}

function joinClassNames(
  a: string | undefined,
  b: string | undefined,
): string | undefined {
  if (!a) return b
  if (!b) return a
  return `${a} ${b}`
}

function MarkdownImageNode({
  src,
  alt,
}: ComponentPropsWithoutRef<'img'> & ExtraProps) {
  const { inMixedProse } = useContext(InlineMediaLayoutContext)
  const localPath = decodeAssistantImageSentinel(
    typeof src === 'string' ? src : undefined,
  )
  if (localPath) {
    return (
      <LocalMarkdownImage
        key={localPath}
        path={localPath}
        alt={alt}
        block={inMixedProse}
      />
    )
  }
  return (
    <MarkdownImage
      key={src}
      src={typeof src === 'string' ? src : undefined}
      alt={alt}
      block={inMixedProse}
    />
  )
}

function createOutsideStripBlock<
  T extends 'p' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6',
>(tag: T, allowStandaloneRow: boolean) {
  const Tag = tag as 'p'
  return function MarkdownMediaBlock({
    children,
    node,
    className,
    ...rest
  }: ComponentPropsWithoutRef<T> & ExtraProps) {
    const block = useInlineMediaRun(node?.children)
    if (!block.hasMedia) {
      return (
        <Tag {...(rest as ComponentPropsWithoutRef<'p'>)} className={className}>
          {children}
        </Tag>
      )
    }
    const extraClass = block.hasVisibleStrip
      ? imagePreviewStyles.proseWithStrip
      : allowStandaloneRow &&
          !block.hasProse &&
          block.ctx &&
          block.mediaCount >= 2
        ? imagePreviewStyles.standaloneMediaRow
        : undefined
    return (
      <>
        <Tag
          {...(rest as ComponentPropsWithoutRef<'p'>)}
          className={joinClassNames(className, extraClass)}
        >
          <InlineMediaLayoutContext.Provider value={block.layoutValue}>
            {children}
          </InlineMediaLayoutContext.Provider>
        </Tag>
        {block.isMixedWithLinks ? (
          <AssistantImageStrip
            items={block.links}
            unavailablePaths={block.unavailablePaths}
            onUnavailablePath={block.markUnavailable}
          />
        ) : null}
      </>
    )
  }
}

function createInsideStripCell<T extends 'td' | 'th'>(tag: T) {
  const Tag = tag as 'td'
  return function MarkdownMediaCell({
    children,
    node,
    ...rest
  }: ComponentPropsWithoutRef<T> & ExtraProps) {
    const block = useInlineMediaRun(node?.children)
    if (!block.hasMedia) {
      return <Tag {...(rest as ComponentPropsWithoutRef<'td'>)}>{children}</Tag>
    }
    return (
      <Tag {...(rest as ComponentPropsWithoutRef<'td'>)}>
        <InlineMediaLayoutContext.Provider value={block.layoutValue}>
          {children}
        </InlineMediaLayoutContext.Provider>
        {block.isMixedWithLinks ? (
          <AssistantImageStrip
            items={block.links}
            unavailablePaths={block.unavailablePaths}
            onUnavailablePath={block.markUnavailable}
          />
        ) : null}
      </Tag>
    )
  }
}

/**
 * Builds prose-safe Markdown block/image component overrides so mid-sentence local
 * image links stay unbroken inline triggers with a horizontal thumbnail strip below.
 */
export function createMarkdownMediaComponents(
  customBlockTypes: readonly unknown[],
): Partial<Components> {
  const MarkdownP = createOutsideStripBlock('p', true)
  const MarkdownH1 = createOutsideStripBlock('h1', false)
  const MarkdownH2 = createOutsideStripBlock('h2', false)
  const MarkdownH3 = createOutsideStripBlock('h3', false)
  const MarkdownH4 = createOutsideStripBlock('h4', false)
  const MarkdownH5 = createOutsideStripBlock('h5', false)
  const MarkdownH6 = createOutsideStripBlock('h6', false)
  const MarkdownTd = createInsideStripCell('td')
  const MarkdownTh = createInsideStripCell('th')

  const nestedBlockComponents = new Set<unknown>([
    ...customBlockTypes,
    MarkdownP,
    MarkdownH1,
    MarkdownH2,
    MarkdownH3,
    MarkdownH4,
    MarkdownH5,
    MarkdownH6,
  ])

  const isNestedBlockElement = (child: ReactNode): boolean => {
    if (!isValidElement(child)) return false
    if (typeof child.type === 'string') return NESTED_BLOCK_TAGS.has(child.type)
    return nestedBlockComponents.has(child.type)
  }

  function MarkdownLi({
    children,
    node,
    ...rest
  }: ComponentPropsWithoutRef<'li'> & ExtraProps) {
    const hastRuns = useMemo(() => splitHastInlineRuns(node?.children), [node])
    const hasAnyInlineMedia = useMemo(
      () =>
        hastRuns.some((run) => {
          const info = analyzeInlineLocalImages(run)
          return info.links.length > 0 || info.imageCount > 0
        }),
      [hastRuns],
    )
    if (!hasAnyInlineMedia) return <li {...rest}>{children}</li>

    const reactChildren = Children.toArray(children)
    const segments: Array<
      | { kind: 'inline'; runIndex: number; nodes: ReactNode[] }
      | { kind: 'block'; key: string; node: ReactNode }
    > = []
    let currentInline: ReactNode[] = []
    let runIndex = 0
    for (let i = 0; i < reactChildren.length; i++) {
      const child = reactChildren[i]!
      if (isNestedBlockElement(child)) {
        if (currentInline.length > 0) {
          segments.push({ kind: 'inline', runIndex, nodes: currentInline })
          currentInline = []
        }
        segments.push({ kind: 'block', key: `block-${i}`, node: child })
        runIndex++
      } else {
        currentInline.push(child)
      }
    }
    if (currentInline.length > 0) {
      segments.push({ kind: 'inline', runIndex, nodes: currentInline })
    }

    return (
      <li {...rest}>
        {segments.map((seg) =>
          seg.kind === 'inline' ? (
            <InlineMediaSegment
              key={`inline-${seg.runIndex}`}
              hastNodes={hastRuns[seg.runIndex] ?? []}
            >
              {seg.nodes}
            </InlineMediaSegment>
          ) : (
            <InlineMediaLayoutContext.Provider
              key={seg.key}
              value={STANDALONE_MEDIA_LAYOUT}
            >
              {seg.node}
            </InlineMediaLayoutContext.Provider>
          ),
        )}
      </li>
    )
  }

  return {
    img: MarkdownImageNode,
    p: MarkdownP,
    li: MarkdownLi,
    h1: MarkdownH1,
    h2: MarkdownH2,
    h3: MarkdownH3,
    h4: MarkdownH4,
    h5: MarkdownH5,
    h6: MarkdownH6,
    td: MarkdownTd,
    th: MarkdownTh,
  }
}
