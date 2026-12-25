/**
 * `<Markdown>` reactive prose primitive for Vela Intelligent UI.
 *
 * Renders sandbox-produced Markdown (string children or `content` prop) with
 * the same `.vela-prose` typography as chat replies, under a strict read-only
 * sandbox: no raw HTML, no image or network loads, no nested `vela-ui` /
 * Mermaid / artifact interception, and only `http:` / `https:` links open
 * (through the same host-validated path as chat links).
 */

import {
  type ComponentPropsWithoutRef,
  createContext,
  memo,
  useContext,
  useState,
} from 'react'
import Markdown, {
  type Components,
  type ExtraProps,
  type UrlTransform,
} from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type {
  VelaUiChild,
  VelaUiTone,
} from '../../shared/intelligent-ui/types.ts'
import { MermaidFigure } from '../artifacts/mermaid-figure.tsx'
import { normalizeCodeLanguage } from '../components/code-highlight.ts'
import {
  extractCodeChild,
  StandardCodeBlock,
} from '../components/standard-code-block.tsx'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { vela } from '../vela.ts'
import {
  readString,
  readTone,
  TEXT_TONE_CLASS,
  type VelaUiProps,
} from './tokens.ts'

const REMARK_PLUGINS: NonNullable<
  ComponentPropsWithoutRef<typeof Markdown>['remarkPlugins']
> = [[remarkGfm, { singleTilde: false }]]
const OPENABLE_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:'])

const SIZE_CLASS: Readonly<Record<'sm' | 'md', string>> = {
  sm: 'text-[length:calc(var(--vela-chat-text-size)-1.5px)]',
  md: '',
}

/** Returns the normalized URL when it may open externally, otherwise `null`. */
function openableHref(raw: string | undefined): string | null {
  if (!raw || !URL.canParse(raw)) return null
  const url = new URL(raw)
  return OPENABLE_PROTOCOLS.has(url.protocol) ? url.href : null
}

// Relative paths, `javascript:`, `file:`, `data:`, `vela-artifact:` and every
// other scheme collapse to an empty href before any component sees them.
const urlTransform: UrlTransform = (href) => openableHref(href) ?? ''

function MarkdownLink({
  href,
  children,
}: ComponentPropsWithoutRef<'a'> & ExtraProps) {
  const { t } = useI18n()
  const [failed, setFailed] = useState(false)
  const target = openableHref(href)
  if (!target) return <span data-vela-md-link="inert">{children}</span>
  return (
    <>
      <a
        href={target}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(event) => {
          event.preventDefault()
          setFailed(false)
          void vela.openMessageLink(target).catch(() => setFailed(true))
        }}
      >
        {children}
      </a>
      {failed ? (
        <span role="status"> {t('artifacts.iui.markdown.linkError')}</span>
      ) : null}
    </>
  )
}

const MdxMarkdownStreamingContext = createContext(false)

/**
 * MDX `<Markdown>` fenced code renderer: allows standard syntax-highlighted code
 * blocks and read-only `<MermaidFigure>` diagrams while strictly blocking recursive
 * `vela-ui` execution and dangerous HTML/artifact rendering.
 */
function MdxMarkdownPre({
  children,
}: ComponentPropsWithoutRef<'pre'> & ExtraProps) {
  const streaming = useContext(MdxMarkdownStreamingContext)
  const { className, source } = extractCodeChild(children)
  const language = normalizeCodeLanguage(className)
  const rawLangToken =
    className
      ?.match(/language-([^\s]+)/i)?.[1]
      ?.trim()
      .toLowerCase() ?? ''
  const isMermaid =
    language === 'mermaid' ||
    rawLangToken === 'mermaid' ||
    rawLangToken === 'mmd'

  if (isMermaid && source !== undefined) {
    return <MermaidFigure source={source} streaming={streaming} />
  }

  return (
    <StandardCodeBlock
      className={className}
      language={language}
      source={source}
      streaming={streaming}
    >
      {children}
    </StandardCodeBlock>
  )
}

const MARKDOWN_COMPONENTS: Components = {
  a: MarkdownLink,
  // Images never load: render their alt text only (zero network, zero pixels).
  img: ({ alt }) => <span data-vela-md-image="blocked">{alt}</span>,
  // Plain calm code block: never routes through chat `CodeBlock`, so nested
  // `vela-ui`, Mermaid, and HTML artifact fences stay inert source text.
  pre: ({ children }) => (
    <pre className="overflow-x-auto rounded-paper border border-hairline bg-code px-3 py-2.5 text-[0.9em] leading-[1.55] whitespace-pre">
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div className="vela-table">
      <table>{children}</table>
    </div>
  ),
}

const MDX_MARKDOWN_COMPONENTS: Components = {
  a: MarkdownLink,
  img: ({ alt }) => <span data-vela-md-image="blocked">{alt}</span>,
  pre: MdxMarkdownPre,
  table: ({ children }) => (
    <div className="vela-table">
      <table>{children}</table>
    </div>
  ),
}

const MarkdownProse = memo(function MarkdownProse({
  text,
  tone,
  size,
  mdxMode,
  streaming,
}: {
  text: string
  tone: VelaUiTone
  size: 'sm' | 'md'
  mdxMode: boolean
  streaming: boolean
}) {
  const rendered = (
    <div
      data-vela-ui="Markdown"
      data-tone={tone}
      data-size={size}
      className={cn(
        'vela-prose min-w-0',
        TEXT_TONE_CLASS[tone],
        SIZE_CLASS[size],
      )}
    >
      <Markdown
        skipHtml
        remarkPlugins={REMARK_PLUGINS}
        urlTransform={urlTransform}
        components={mdxMode ? MDX_MARKDOWN_COMPONENTS : MARKDOWN_COMPONENTS}
      >
        {text}
      </Markdown>
    </div>
  )

  return mdxMode ? (
    <MdxMarkdownStreamingContext.Provider value={streaming}>
      {rendered}
    </MdxMarkdownStreamingContext.Provider>
  ) : (
    rendered
  )
})

export function VelaMarkdown({
  props,
  nodeChildren,
  mdxMode = false,
  streaming = false,
}: {
  props: VelaUiProps
  nodeChildren: readonly VelaUiChild[]
  mdxMode?: boolean
  streaming?: boolean
}) {
  const joined = nodeChildren
    .filter((child): child is string => typeof child === 'string')
    .join('')
  const text = joined || (readString(props.content) ?? '')
  if (!text.trim()) return null
  const size = readString(props.size) === 'sm' ? 'sm' : 'md'
  return (
    <MarkdownProse
      text={text}
      tone={readTone(props.tone, 'neutral')}
      size={size}
      mdxMode={mdxMode}
      streaming={streaming}
    />
  )
}
