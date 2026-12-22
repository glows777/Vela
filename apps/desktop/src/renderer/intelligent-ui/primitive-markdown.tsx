/**
 * `<Markdown>` reactive prose primitive for Vela Intelligent UI.
 *
 * Renders sandbox-produced Markdown (string children or `content` prop) with
 * the same `.vela-prose` typography as chat replies, under a strict read-only
 * sandbox: no raw HTML, no image or network loads, no nested `vela-ui` /
 * Mermaid / artifact interception, and only `http:` / `https:` links open
 * (through the same host-validated path as chat links).
 */

import { type ComponentPropsWithoutRef, memo, useState } from 'react'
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
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { vela } from '../vela.ts'
import {
  readString,
  readTone,
  TEXT_TONE_CLASS,
  type VelaUiProps,
} from './tokens.ts'

const REMARK_PLUGINS = [remarkGfm]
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

const MarkdownProse = memo(function MarkdownProse({
  text,
  tone,
  size,
}: {
  text: string
  tone: VelaUiTone
  size: 'sm' | 'md'
}) {
  return (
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
        components={MARKDOWN_COMPONENTS}
      >
        {text}
      </Markdown>
    </div>
  )
})

export function VelaMarkdown({
  props,
  nodeChildren,
}: {
  props: VelaUiProps
  nodeChildren: readonly VelaUiChild[]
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
    />
  )
}
