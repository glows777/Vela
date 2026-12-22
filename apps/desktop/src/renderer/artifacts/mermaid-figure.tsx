/**
 * Calm, hairline-bordered Paper & Ink inline figure for fenced `mermaid` blocks.
 * Renders `mermaid@13.0.0` strictly themed SVGs directly in prose with hover-only
 * floating top-right controls (`Diagram | Code | Open`) and zero heavy chrome bars.
 */

import { ArrowUpRight } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { tokenizeCode } from '../components/code-highlight.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import {
  isSafeSvgHref,
  renderMermaidSvg,
  UNSAFE_SVG_TAGS,
} from './mermaid-renderer.ts'
import { useLiveVelaThemeSnapshot } from './theme-sync.ts'

const TOKEN_CLASS = {
  kw: 'text-syn-kw font-medium',
  fn: 'text-syn-fn',
  str: 'text-syn-str',
  num: 'text-syn-num',
  type: 'text-syn-type',
  cm: 'text-syn-cm italic',
  op: 'text-syn-op',
} as const

function stripUnsafeSvgNodes(root: Element): void {
  const nodes = [root, ...Array.from(root.querySelectorAll('*'))]
  for (const el of nodes) {
    if (el !== root && UNSAFE_SVG_TAGS.has(el.localName.toLowerCase())) {
      el.remove()
      continue
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase()
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name)
      } else if (
        (attr.localName.toLowerCase() === 'href' ||
          name === 'href' ||
          name.endsWith(':href')) &&
        !isSafeSvgHref(attr.value, el.localName)
      ) {
        el.removeAttribute(attr.name)
      }
    }
  }
}

function mountSafeSvg(container: HTMLElement, svgMarkup: string): boolean {
  if (typeof DOMParser === 'undefined') return false
  const doc = new DOMParser().parseFromString(svgMarkup, 'image/svg+xml')
  const svg = doc.documentElement
  if (svg?.nodeName.toLowerCase() !== 'svg') return false
  if (doc.querySelector('parsererror')) return false
  const imported = document.importNode(svg, true)
  if (imported instanceof Element) {
    stripUnsafeSvgNodes(imported)
    imported.setAttribute('class', 'block mx-auto max-w-full h-auto')
  }
  container.replaceChildren(imported)
  return true
}

export type MermaidFigureProps = {
  source: string
  /** True while the parent Markdown message is actively streaming. */
  streaming?: boolean
  /** Optional handler to focus this diagram inside the right `<ArtifactsPanel />` stage. */
  onOpen?: () => void
  /** `'inline'` renders inside chat prose; `'stage'` fills a full-bleed preview panel. */
  variant?: 'inline' | 'stage'
  /** Optional `data-source` offset attribute preserved for scroll-anchor tracking. */
  dataSource?: unknown
}

export function MermaidFigure({
  source,
  streaming = false,
  onOpen,
  variant = 'inline',
  dataSource,
}: MermaidFigureProps) {
  const { t } = useI18n()
  const theme = useLiveVelaThemeSnapshot()
  const [mode, setMode] = useState<'diagram' | 'code'>('diagram')
  const [svgMarkup, setSvgMarkup] = useState<string | null>(null)
  const [renderFailed, setRenderFailed] = useState(false)
  const svgHostRef = useRef<HTMLDivElement>(null)
  const renderSeqRef = useRef(0)

  const trimmed = source.trim()

  useEffect(() => {
    if (!trimmed) {
      setSvgMarkup(null)
      setRenderFailed(false)
      return
    }
    const seq = ++renderSeqRef.current
    const delayMs = streaming ? 180 : 0
    const timer = setTimeout(() => {
      void renderMermaidSvg(trimmed, theme).then(
        (result) => {
          if (renderSeqRef.current !== seq) return
          setSvgMarkup(result.svg)
          setRenderFailed(false)
        },
        () => {
          if (renderSeqRef.current !== seq) return
          // Keep the last valid frame during active streaming instead of flashing an error.
          if (!streaming) {
            setSvgMarkup(null)
            setRenderFailed(true)
          }
        },
      )
    }, delayMs)

    return () => {
      clearTimeout(timer)
    }
  }, [trimmed, theme, streaming])

  useEffect(() => {
    const host = svgHostRef.current
    if (!host) return
    if (mode !== 'diagram' || !svgMarkup) {
      host.replaceChildren()
      return
    }
    if (!mountSafeSvg(host, svgMarkup)) {
      host.replaceChildren()
      setRenderFailed(true)
    }
  }, [mode, svgMarkup])

  const codeTokens = useMemo(
    () => (mode === 'code' || renderFailed ? tokenizeCode(source, 'text') : []),
    [mode, renderFailed, source],
  )

  const showCode = mode === 'code' || (renderFailed && !streaming)

  if (variant === 'stage') {
    return (
      <div
        className="flex flex-1 min-h-0 size-full items-center justify-center overflow-auto bg-paper p-8"
        data-mermaid-stage="true"
      >
        {renderFailed ? (
          <div className="max-w-[420px] text-center text-[length:var(--vela-text-xs)] text-muted">
            {t('artifacts.diagram.renderFailedStage')}
          </div>
        ) : (
          <div
            ref={svgHostRef}
            className="flex max-w-full items-center justify-center"
            role="img"
            aria-label={t('artifacts.diagram.previewAria')}
          />
        )}
      </div>
    )
  }

  return (
    <figure
      className="group/mmd relative m-0 [margin-block-end:0.75em] min-w-0 max-w-full overflow-hidden rounded-paper border border-hairline bg-paper"
      data-mermaid-figure="true"
      data-mermaid-mode={showCode ? 'code' : 'diagram'}
      data-source={typeof dataSource === 'string' ? dataSource : undefined}
    >
      <div
        className={cn(
          'absolute top-2 right-2 z-10 inline-flex items-center gap-0.5 rounded-[var(--vela-radius-md)] border border-paper-edge bg-paper/95 p-0.5 shadow-tab select-none',
          'opacity-0 transition-opacity duration-micro ease-standard group-hover/mmd:opacity-100 group-focus-within/mmd:opacity-100',
          showCode && 'opacity-100',
        )}
        role="toolbar"
        aria-label={t('artifacts.diagram.actionsAria')}
      >
        <button
          type="button"
          className={cn(
            'h-[22px] px-2 rounded-[var(--vela-radius-sm)] border-0 text-[11px] font-medium leading-none cursor-default transition-colors duration-micro ease-standard',
            !showCode
              ? 'bg-nav-selected text-on-nav-selected'
              : 'bg-transparent text-muted hover:bg-menu-hover hover:text-ink',
          )}
          aria-pressed={!showCode}
          disabled={renderFailed && !streaming}
          onClick={() => setMode('diagram')}
        >
          {t('artifacts.diagram.label')}
        </button>
        <button
          type="button"
          className={cn(
            'h-[22px] px-2 rounded-[var(--vela-radius-sm)] border-0 text-[11px] font-medium leading-none cursor-default transition-colors duration-micro ease-standard',
            showCode
              ? 'bg-nav-selected text-on-nav-selected'
              : 'bg-transparent text-muted hover:bg-menu-hover hover:text-ink',
          )}
          aria-pressed={showCode}
          onClick={() => setMode('code')}
        >
          {t('artifacts.diagram.code')}
        </button>
        {onOpen ? (
          <button
            type="button"
            className="inline-flex items-center gap-0.5 h-[22px] px-2 rounded-[var(--vela-radius-sm)] border-0 bg-transparent text-[11px] font-medium leading-none text-muted cursor-default hover:bg-menu-hover hover:text-ink transition-colors duration-micro ease-standard"
            title={t('artifacts.diagram.openInPanel')}
            onClick={onOpen}
          >
            <span>{t('common.action.open')}</span>
            <ArrowUpRight size={11} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      {showCode ? (
        <div className="bg-code">
          {renderFailed ? (
            <div className="px-3.5 pt-2.5 text-[11px] text-muted select-none">
              {t('artifacts.diagram.renderFailedInline')}
            </div>
          ) : null}
          <pre className="m-0 py-3 px-3.5 overflow-x-auto font-mono text-[length:calc(var(--vela-chat-text-size)-1px)] leading-[1.55] whitespace-pre select-text cursor-text">
            <code data-language="mermaid">
              {codeTokens.map((token) =>
                token.kind === 'plain' ? (
                  token.text
                ) : (
                  <span
                    key={`${token.offset}:${token.kind}`}
                    className={TOKEN_CLASS[token.kind]}
                  >
                    {token.text}
                  </span>
                ),
              )}
            </code>
          </pre>
        </div>
      ) : (
        <div className="px-5 py-6 overflow-x-auto">
          <div
            ref={svgHostRef}
            className="flex min-h-[64px] items-center justify-center"
            role="img"
            aria-label={t('artifacts.diagram.label')}
          />
          {!svgMarkup ? (
            <div className="py-3 text-center text-[11.5px] text-subtle select-none">
              {t('artifacts.diagram.rendering')}
            </div>
          ) : null}
        </div>
      )}
    </figure>
  )
}
