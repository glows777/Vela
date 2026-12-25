/**
 * GitHub Alerts (`> [!NOTE]` / `[!TIP]` / `[!IMPORTANT]` / `[!WARNING]` /
 * `[!CAUTION]`), `ExtDashRules` (`---` under paragraph renders as `<hr>`
 * instead of Setext `<h2>`), and allowlist-only safe `<details>`/`<summary>`
 * disclosures that keep `skipHtml` 100% intact.
 */

import {
  ChevronRight,
  Info,
  Lightbulb,
  MessageSquareWarning,
  OctagonAlert,
  TriangleAlert,
} from 'lucide-react'
import {
  Children,
  type ComponentPropsWithoutRef,
  isValidElement,
  type ReactNode,
  useState,
} from 'react'
import type { ExtraProps } from 'react-markdown'
import { parseInlineCodeUrl } from '../../shared/streaming-markdown-heal.ts'
import { useI18n } from '../i18n.tsx'
import type { MarkdownChild, MarkdownRoot } from './markdown-media-blocks.tsx'

const GITHUB_ALERT_KINDS = [
  'note',
  'tip',
  'important',
  'warning',
  'caution',
] as const

type GithubAlertKind = (typeof GITHUB_ALERT_KINDS)[number]

type HastElement = Extract<MarkdownChild, { type: 'element' }>

function extractInlineCodeText(
  children: readonly MarkdownChild[] | undefined,
): string | null {
  if (!children || children.length === 0) return null
  let text = ''
  for (const child of children) {
    if (child.type !== 'text') return null
    text += child.value
  }
  return text
}

/**
 * Rehype plugin wrapping standalone inline `<code>` spans containing strictly a
 * valid `http://` or `https://` URL in a `.vela-code-link` anchor while skipping
 * `<pre>` blocks and existing `<a>` ancestors.
 */
export function rehypeCodeLinks() {
  const visit = (
    children: MarkdownChild[],
    inPre: boolean,
    inLink: boolean,
  ) => {
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!
      if (child.type !== 'element') continue
      const tag = child.tagName
      if (tag === 'pre') {
        visit(child.children, true, inLink)
        continue
      }
      if (tag === 'a') {
        visit(child.children, inPre, true)
        continue
      }
      if (tag === 'code' && !inPre && !inLink) {
        const raw = extractInlineCodeText(child.children)
        const href = raw ? parseInlineCodeUrl(raw) : null
        if (href) {
          const link: HastElement = {
            type: 'element',
            tagName: 'a',
            properties: {
              href,
              className: ['vela-code-link'],
              'data-code-link': 'true',
              title: href,
            },
            children: [child],
          }
          children[i] = link
          continue
        }
      }
      if (child.children.length > 0) {
        visit(child.children, inPre, inLink)
      }
    }
  }
  return (tree: MarkdownRoot) => {
    visit(tree.children, false, false)
  }
}

const ALERT_KIND_SET: ReadonlySet<string> = new Set(GITHUB_ALERT_KINDS)
const ALERT_MARKER_RE =
  /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n|$)/i
const ATX_HEADING_START_RE = /^(?: {0,3}>[ \t]?)* {0,3}#{1,6}(?:[ \t]|$)/
const DASH_RULE_LINE_RE = /^(?: {0,3}>[ \t]?)* {0,3}-{3,}[ \t]*$/

const MAX_DETAILS_DEPTH = 8
const DETAILS_OPEN_AT_START_RE = /^<details(?=\s|>)([^>]*)>/i
const DETAILS_CLOSE_AT_START_RE = /^<\/details\s*>/i
const DETAILS_OPEN_ATTR_RE =
  /(?:^|\s)open(?:\s*=\s*(?:""|''|"open"|'open'|open))?(?=\s|$)/i
const SUMMARY_BLOCK_RE = /^<summary(?=\s|>)[^>]*>([\s\S]*?)<\/summary\s*>/i
const SUMMARY_UNCLOSED_RE = /^<summary(?=\s|>)[^>]*>([\s\S]*)$/i
const DANGEROUS_ELEMENT_RE =
  /<(script|style|iframe|object|svg|form)\b[\s\S]*?(?:<\/\1\s*>|$)/gi
const DANGEROUS_VOID_RE = /<embed\b[^>]*>/gi
const HTML_TAG_RE = /<[^>]*>/g
const BASIC_ENTITY_RE = /&(?:amp|lt|gt|quot|#39|#x27|nbsp);/gi

const ENTITY_MAP: Readonly<Record<string, string>> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&#x27;': "'",
  '&nbsp;': ' ',
}

interface MdastPosition {
  start?: { offset?: number; line?: number; column?: number }
  end?: { offset?: number; line?: number; column?: number }
}

interface MdastNode {
  type: string
  depth?: number
  value?: string
  children?: MdastNode[]
  position?: MdastPosition
  data?: {
    hName?: string
    hProperties?: Record<string, unknown>
  }
}

function stripDangerousElementsOnly(raw: string): string {
  if (!raw.includes('<')) return raw
  let prev = ''
  let cur = raw
  while (cur !== prev) {
    prev = cur
    cur = cur.replace(DANGEROUS_ELEMENT_RE, '').replace(DANGEROUS_VOID_RE, '')
  }
  return cur
}

/**
 * Strictly strips dangerous HTML elements (including their entire bodies) and
 * all remaining HTML tags, returning safe decoded plain text.
 */
export function stripDangerousHtmlToText(raw: string): string {
  if (!raw) return ''
  let prev = ''
  let cur = raw
  // Loop until fixed point so nested obfuscated tags like `<scr<script>ipt>` cannot survive.
  while (cur !== prev) {
    prev = cur
    cur = cur
      .replace(DANGEROUS_ELEMENT_RE, '')
      .replace(DANGEROUS_VOID_RE, '')
      .replace(HTML_TAG_RE, '')
  }
  const unclosedLt = cur.indexOf('<')
  if (unclosedLt >= 0) cur = cur.slice(0, unclosedLt)
  return cur
    .replace(
      BASIC_ENTITY_RE,
      (entity) => ENTITY_MAP[entity.toLowerCase()] ?? entity,
    )
    .trim()
}

/**
 * Remark plugin implementing `ExtDashRules`: a line of three or more dashes
 * (`---`) immediately under paragraph text renders as `<p>...</p><hr />`
 * instead of a Setext `<h2>`, while `===` keeps Setext `<h1>` semantics.
 */
export function createRemarkExtDashRules(sourceText: string) {
  return () => (tree: MdastNode) => {
    const walk = (parent: MdastNode) => {
      const children = parent.children
      if (!children) return
      for (let i = 0; i < children.length; i++) {
        const node = children[i]!
        if (node.type === 'heading' && node.depth === 2) {
          const startPoint = node.position?.start
          const endPoint = node.position?.end
          const start = startPoint?.offset
          const end = endPoint?.offset
          const startLine = startPoint?.line
          const startColumn = startPoint?.column
          if (
            start !== undefined &&
            end !== undefined &&
            startLine !== undefined &&
            startColumn !== undefined &&
            end > start &&
            end <= sourceText.length
          ) {
            const raw = sourceText.slice(start, end)
            const lastNl = raw.lastIndexOf('\n')
            if (lastNl > 0 && !ATX_HEADING_START_RE.test(raw)) {
              const lastLine = raw.slice(lastNl + 1).replace(/\r$/, '')
              if (DASH_RULE_LINE_RE.test(lastLine)) {
                const paraRaw = raw.slice(0, lastNl).replace(/\r$/, '')
                let nlCount = 0
                let lastInnerNl = -1
                for (
                  let pos = paraRaw.indexOf('\n');
                  pos >= 0;
                  pos = paraRaw.indexOf('\n', pos + 1)
                ) {
                  nlCount++
                  lastInnerNl = pos
                }
                const paraEndLine = startLine + nlCount
                const paraEndColumn =
                  nlCount === 0
                    ? startColumn + paraRaw.length
                    : 1 + (paraRaw.length - (lastInnerNl + 1))
                const paraEndOffset = start + paraRaw.length
                const paragraph: MdastNode = {
                  type: 'paragraph',
                  children: node.children ?? [],
                  position: {
                    start: startPoint,
                    end: {
                      line: paraEndLine,
                      column: paraEndColumn,
                      offset: paraEndOffset,
                    },
                  },
                }
                const rule: MdastNode = {
                  type: 'thematicBreak',
                  position: {
                    start: {
                      line: paraEndLine + 1,
                      column: 1,
                      offset: start + lastNl + 1,
                    },
                    end: endPoint,
                  },
                }
                children.splice(i, 1, paragraph, rule)
                i++
                continue
              }
            }
          }
        }
        walk(node)
      }
    }
    walk(tree)
  }
}

/**
 * Remark plugin detecting GitHub Alerts (`> [!NOTE]` / `[!TIP]` / `[!IMPORTANT]`
 * / `[!WARNING]` / `[!CAUTION]`) and shifting the first text node's start
 * offset so streaming ink slices stay aligned.
 */
export function remarkGithubAlerts() {
  return (tree: MdastNode) => {
    const walk = (node: MdastNode) => {
      if (node.type === 'blockquote' && node.children?.length) {
        const first = node.children[0]!
        if (first.type === 'paragraph' && first.children?.length) {
          const firstInline = first.children[0]!
          if (
            firstInline.type === 'text' &&
            typeof firstInline.value === 'string'
          ) {
            const match = ALERT_MARKER_RE.exec(firstInline.value)
            if (match) {
              const matched = match[0]
              const hasNewline = matched.endsWith('\n')
              const nextInline = first.children[1]
              const validStandaloneLine =
                hasNewline ||
                first.children.length === 1 ||
                nextInline?.type === 'break'

              if (validStandaloneLine) {
                const kind = match[1]!.toLowerCase() as GithubAlertKind
                const remaining = firstInline.value.slice(matched.length)
                if (remaining.length > 0) {
                  firstInline.value = remaining
                  if (firstInline.position?.start?.offset !== undefined) {
                    firstInline.position = {
                      ...firstInline.position,
                      start: {
                        ...firstInline.position.start,
                        offset:
                          firstInline.position.start.offset + matched.length,
                      },
                    }
                  }
                } else {
                  first.children.shift()
                  if (!hasNewline && first.children[0]?.type === 'break') {
                    first.children.shift()
                  }
                }
                if (first.children.length === 0) {
                  node.children.shift()
                }
                node.data = {
                  ...node.data,
                  hProperties: {
                    ...(node.data?.hProperties ?? {}),
                    'data-alert': kind,
                  },
                }
              }
            }
          }
        }
      }
      if (node.children) {
        for (const child of node.children) walk(child)
      }
    }
    walk(tree)
  }
}

type OpenDetailsFrame = {
  open: boolean
  summary: string
  children: MdastNode[]
  position?: MdastPosition
}

function finalizeDetailsFrame(frame: OpenDetailsFrame): MdastNode {
  const summaryNode: MdastNode = {
    type: 'safeSummary',
    data: { hName: 'summary', hProperties: {} },
    children: frame.summary ? [{ type: 'text', value: frame.summary }] : [],
  }
  return {
    type: 'safeDetails',
    position: frame.position,
    data: {
      hName: 'details',
      hProperties: {
        'data-safe-details': 'true',
        ...(frame.open ? { open: true } : {}),
      },
    },
    children: [summaryNode, ...frame.children],
  }
}

function appendSafeTextParagraph(target: MdastNode[], rawChunk: string): void {
  const clean = stripDangerousHtmlToText(rawChunk)
  if (!clean) return
  target.push({
    type: 'paragraph',
    children: [{ type: 'text', value: clean }],
  })
}

/**
 * Consumes a raw MDAST `html` node containing `<details>` / `</details>` tags
 * into the active disclosure stack without weakening `skipHtml` for any other
 * HTML tag. Returns `true` if the node was handled as part of `<details>`.
 */
function consumeDetailsHtmlNode(
  rawHtml: string,
  position: MdastPosition | undefined,
  stack: OpenDetailsFrame[],
  out: MdastNode[],
): boolean {
  // Obliterate dangerous elements (<script>, <style>, <iframe>, <object>, <embed>,
  // <svg>, <form>) BEFORE scanning for <details>/<summary>/</details> so payloads
  // like `<script>"</details>"</script>` can never spoof disclosure boundaries.
  const sanitized = stripDangerousElementsOnly(rawHtml)
  const trimmed = sanitized.trim()
  if (!trimmed) return false
  if (
    stack.length > 0 &&
    !stack[stack.length - 1]!.summary &&
    stack[stack.length - 1]!.children.length === 0 &&
    SUMMARY_BLOCK_RE.test(trimmed)
  ) {
    const sumMatch = SUMMARY_BLOCK_RE.exec(trimmed)!
    stack[stack.length - 1]!.summary = stripDangerousHtmlToText(
      sumMatch[1] ?? '',
    )
    const after = trimmed.slice(sumMatch[0].length).trim()
    if (after) {
      if (!consumeDetailsHtmlNode(after, position, stack, out)) {
        appendSafeTextParagraph(stack[stack.length - 1]!.children, after)
      }
    }
    return true
  }
  if (
    !DETAILS_OPEN_AT_START_RE.test(trimmed) &&
    !(stack.length > 0 && /<\/details\s*>/i.test(trimmed))
  ) {
    return false
  }

  let cursor = trimmed
  const pushToCurrent = (node: MdastNode) => {
    if (stack.length > 0) stack[stack.length - 1]!.children.push(node)
    else out.push(node)
  }

  while (cursor.length > 0) {
    const openMatch = DETAILS_OPEN_AT_START_RE.exec(cursor)
    if (openMatch && stack.length < MAX_DETAILS_DEPTH) {
      const attrs = openMatch[1] ?? ''
      const frame: OpenDetailsFrame = {
        open: DETAILS_OPEN_ATTR_RE.test(attrs),
        summary: '',
        children: [],
        position,
      }
      cursor = cursor.slice(openMatch[0].length).trimStart()
      const sumMatch = SUMMARY_BLOCK_RE.exec(cursor)
      if (sumMatch) {
        frame.summary = stripDangerousHtmlToText(sumMatch[1] ?? '')
        cursor = cursor.slice(sumMatch[0].length).trimStart()
      } else {
        const unclosedSum = SUMMARY_UNCLOSED_RE.exec(cursor)
        if (unclosedSum) {
          frame.summary = stripDangerousHtmlToText(unclosedSum[1] ?? '')
          cursor = ''
        }
      }
      stack.push(frame)
      continue
    }

    const closeMatch = DETAILS_CLOSE_AT_START_RE.exec(cursor)
    if (closeMatch) {
      if (stack.length > 0) {
        const finished = stack.pop()!
        pushToCurrent(finalizeDetailsFrame(finished))
      }
      cursor = cursor.slice(closeMatch[0].length).trimStart()
      continue
    }

    const target = stack.length > 0 ? stack[stack.length - 1]!.children : out

    // Look ahead for the next `<details` or `</details>` inside the same HTML block.
    const nextTagRe = /<details(?=[\s>])|<\/details\s*>/i
    const nextTag = nextTagRe.exec(cursor)
    if (!nextTag) {
      appendSafeTextParagraph(target, cursor)
      break
    }
    if (nextTag.index > 0) {
      appendSafeTextParagraph(target, cursor.slice(0, nextTag.index))
      cursor = cursor.slice(nextTag.index)
    } else {
      // Depth limit reached on nested `<details`: safely drop the tag marker.
      const gt = cursor.indexOf('>')
      cursor = gt >= 0 ? cursor.slice(gt + 1).trimStart() : ''
    }
  }

  return true
}

/**
 * Allowlist-only remark plugin transforming safe `<details>` / `<summary>`
 * blocks into structured HAST `<details>`/`<summary>` nodes while keeping
 * `skipHtml` enabled so `<script>`, `<style>`, `<iframe>`, `<object>`,
 * `<embed>`, `<svg>`, `<form>`, `on*`, and unsafe URLs remain 100% stripped.
 */
export function remarkSafeDetails() {
  return (tree: MdastNode) => {
    const transformContainer = (container: MdastNode) => {
      const children = container.children
      if (!children || children.length === 0) return

      const out: MdastNode[] = []
      const stack: OpenDetailsFrame[] = []

      for (const child of children) {
        if (
          child.type === 'html' &&
          typeof child.value === 'string' &&
          consumeDetailsHtmlNode(child.value, child.position, stack, out)
        ) {
          continue
        }
        transformContainer(child)
        if (stack.length > 0) stack[stack.length - 1]!.children.push(child)
        else out.push(child)
      }

      while (stack.length > 0) {
        const unclosed = stack.pop()!
        const node = finalizeDetailsFrame(unclosed)
        if (stack.length > 0) stack[stack.length - 1]!.children.push(node)
        else out.push(node)
      }

      container.children = out
    }

    transformContainer(tree)
  }
}

type AlertLabelKey =
  | 'chat.markdown.alertNote'
  | 'chat.markdown.alertTip'
  | 'chat.markdown.alertImportant'
  | 'chat.markdown.alertWarning'
  | 'chat.markdown.alertCaution'

const ALERT_META: Readonly<
  Record<
    GithubAlertKind,
    { readonly labelKey: AlertLabelKey; readonly Icon: typeof Info }
  >
> = {
  note: { labelKey: 'chat.markdown.alertNote', Icon: Info },
  tip: { labelKey: 'chat.markdown.alertTip', Icon: Lightbulb },
  important: {
    labelKey: 'chat.markdown.alertImportant',
    Icon: MessageSquareWarning,
  },
  warning: { labelKey: 'chat.markdown.alertWarning', Icon: TriangleAlert },
  caution: { labelKey: 'chat.markdown.alertCaution', Icon: OctagonAlert },
}

export function MarkdownBlockquote({
  children,
  node,
}: ComponentPropsWithoutRef<'blockquote'> & ExtraProps) {
  const { t } = useI18n()
  const rawKind = node?.properties?.['data-alert']
  const dataSource = node?.properties?.['data-source']
  if (typeof rawKind === 'string' && ALERT_KIND_SET.has(rawKind)) {
    const kind = rawKind as GithubAlertKind
    const { labelKey, Icon } = ALERT_META[kind]
    const hasBody = Children.toArray(children).some(
      (child) => typeof child !== 'string' || child.trim().length > 0,
    )
    return (
      <blockquote
        className="vela-alert"
        data-alert={kind}
        data-source={dataSource}
      >
        <div className="vela-alert-header">
          <Icon size={15} aria-hidden="true" />
          <span>{t(labelKey)}</span>
        </div>
        {hasBody ? <div className="vela-alert-body">{children}</div> : null}
      </blockquote>
    )
  }
  return <blockquote data-source={dataSource}>{children}</blockquote>
}

export function MarkdownDetails({
  children,
  open,
  node,
}: ComponentPropsWithoutRef<'details'> & ExtraProps) {
  const { t } = useI18n()
  const [isOpen, setIsOpen] = useState(Boolean(open))
  const dataSource = node?.properties?.['data-source']

  let summaryContent: ReactNode = null
  const bodyChildren: ReactNode[] = []

  for (const child of Children.toArray(children)) {
    if (
      summaryContent === null &&
      isValidElement<{ children?: ReactNode }>(child) &&
      child.type === 'summary'
    ) {
      summaryContent = child.props.children
    } else {
      bodyChildren.push(child)
    }
  }

  return (
    <details
      className="vela-details"
      open={isOpen}
      data-safe-details="true"
      data-source={dataSource}
      onToggle={(event) => setIsOpen(event.currentTarget.open)}
    >
      <summary className="vela-details-summary">
        <ChevronRight
          size={14}
          className="vela-details-chevron"
          aria-hidden="true"
        />
        <span>{summaryContent || t('chat.markdown.detailsFallback')}</span>
      </summary>
      {bodyChildren.length > 0 ? (
        <div className="vela-details-body">{bodyChildren}</div>
      ) : null}
    </details>
  )
}
