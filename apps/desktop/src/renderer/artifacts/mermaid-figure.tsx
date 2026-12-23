/**
 * Calm, hairline-bordered Paper & Ink figure for fenced `mermaid` blocks.
 * - Inline variant: calm card in chat prose & Markdown with floating top-right
 *   hover controls (`Diagram | Code | Copy | Expand | Open`), Shiki Mermaid
 *   code highlighting, and a full-viewport interactive pan-zoom lightbox.
 * - Stage variant: full-bleed `<PanZoomCanvas />` rendering at natural SVG
 *   intrinsic dimensions with smart Fit, Copy PNG, Save SVG, and Save PNG.
 */

import { ArrowUpRight, Maximize2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { PanZoomCanvas } from '../components/pan-zoom-canvas.tsx'
import {
  parseSvgIntrinsicSize,
  type Size2D,
} from '../components/pan-zoom-math.ts'
import { useI18n } from '../i18n.tsx'
import { CodeLineSpans } from '../inspector/files-parts.tsx'
import { useHighlightedLines } from '../inspector/shiki-highlighter.ts'
import { cn } from '../ui/cn.ts'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { vela } from '../vela.ts'
import {
  normalizeSvgForExport,
  rasterizeSvgToPngBase64,
  suggestedExportStem,
} from './media-export.ts'
import {
  isSafeSvgHref,
  renderMermaidSvg,
  UNSAFE_SVG_TAGS,
} from './mermaid-renderer.ts'
import { useLiveVelaThemeSnapshot } from './theme-sync.ts'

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

function mountSafeSvg(
  container: HTMLElement,
  svgMarkup: string,
  options: { fitWidth: boolean; naturalSize?: Size2D | null },
): boolean {
  if (typeof DOMParser === 'undefined') return false
  const doc = new DOMParser().parseFromString(svgMarkup, 'image/svg+xml')
  const svg = doc.documentElement
  if (svg?.nodeName.toLowerCase() !== 'svg') return false
  if (doc.querySelector('parsererror')) return false
  const imported = document.importNode(svg, true)
  if (imported instanceof Element) {
    stripUnsafeSvgNodes(imported)
    if (options.fitWidth) {
      imported.setAttribute('class', 'block mx-auto max-w-full h-auto')
    } else {
      imported.setAttribute('class', 'block')
      const size = options.naturalSize ?? parseSvgIntrinsicSize(svgMarkup)
      if (size && size.width > 0 && size.height > 0) {
        const w = Math.ceil(size.width)
        const h = Math.ceil(size.height)
        imported.setAttribute('width', String(w))
        imported.setAttribute('height', String(h))
        if (imported instanceof SVGElement) {
          imported.style.maxWidth = 'none'
          imported.style.width = `${w}px`
          imported.style.height = `${h}px`
        }
      }
    }
  }
  container.replaceChildren(imported)
  return true
}

export type MermaidFigureProps = {
  source: string
  /** Optional title used for lightbox heading and exported SVG/PNG filenames. */
  title?: string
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
  title,
  streaming = false,
  onOpen,
  variant = 'inline',
  dataSource,
}: MermaidFigureProps) {
  const { t } = useI18n()
  const theme = useLiveVelaThemeSnapshot()
  const [mode, setMode] = useState<'diagram' | 'code'>('diagram')
  const [rendered, setRendered] = useState<{
    svg: string
    size: Size2D | null
  } | null>(null)
  const [renderFailed, setRenderFailed] = useState(false)
  const [copied, setCopied] = useState(false)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const svgHostRef = useRef<HTMLDivElement>(null)
  const renderSeqRef = useRef(0)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  const trimmed = source.trim()
  const svgMarkup = rendered?.svg ?? null

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!trimmed) {
      setRendered(null)
      setRenderFailed(false)
      return
    }
    const seq = ++renderSeqRef.current
    const delayMs = streaming ? 180 : 0
    const timer = setTimeout(() => {
      void renderMermaidSvg(trimmed, theme).then(
        (result) => {
          if (renderSeqRef.current !== seq) return
          const size =
            result.width && result.height
              ? { width: result.width, height: result.height }
              : parseSvgIntrinsicSize(result.svg)
          setRendered({ svg: result.svg, size })
          setRenderFailed(false)
        },
        () => {
          if (renderSeqRef.current !== seq) return
          // Keep the last valid frame during active streaming instead of flashing an error.
          if (!streaming) {
            setRendered(null)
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
    if (
      !mountSafeSvg(host, svgMarkup, {
        fitWidth: variant === 'inline',
        naturalSize: rendered?.size ?? null,
      })
    ) {
      host.replaceChildren()
      setRenderFailed(true)
    }
  }, [mode, svgMarkup, variant, rendered?.size])

  const showCode = mode === 'code' || (renderFailed && !streaming)
  const highlightedLines = useHighlightedLines(
    variant === 'inline' && showCode ? source : undefined,
    'mermaid',
  )

  const exportStem = suggestedExportStem(title, 'diagram')

  const handleCopySource = useCallback(() => {
    void vela.copyMessageCode(source).then(
      () => {
        setCopied(true)
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => setCopied(false), 1600)
      },
      () => {
        setCopied(false)
      },
    )
  }, [source])

  const handleCopyPng = useCallback(async () => {
    if (!svgMarkup) return
    const bridge = vela?.artifacts
    if (typeof bridge?.copyImage !== 'function') {
      throw new Error(t('artifacts.error.previewServiceUnavailable'))
    }
    const pngBase64 = await rasterizeSvgToPngBase64(svgMarkup, {
      scale: 2,
      backgroundColor: theme.tokens['--vela-paper'],
    })
    await bridge.copyImage({ pngBase64 })
  }, [svgMarkup, t, theme.tokens])

  const handleExportSvg = useCallback(async () => {
    if (!svgMarkup) return false
    const bridge = vela?.artifacts
    if (typeof bridge?.saveFile !== 'function') {
      throw new Error(t('artifacts.error.previewServiceUnavailable'))
    }
    const { svg } = normalizeSvgForExport(svgMarkup)
    const res = await bridge.saveFile({
      suggestedName: `${exportStem}.svg`,
      text: svg,
      mime: 'image/svg+xml',
    })
    return res.saved
  }, [exportStem, svgMarkup, t])

  const handleExportPng = useCallback(async () => {
    if (!svgMarkup) return false
    const bridge = vela?.artifacts
    if (typeof bridge?.saveFile !== 'function') {
      throw new Error(t('artifacts.error.previewServiceUnavailable'))
    }
    const pngBase64 = await rasterizeSvgToPngBase64(svgMarkup, {
      scale: 2,
      backgroundColor: theme.tokens['--vela-paper'],
    })
    const res = await bridge.saveFile({
      suggestedName: `${exportStem}.png`,
      dataBase64: pngBase64,
      mime: 'image/png',
    })
    return res.saved
  }, [exportStem, svgMarkup, t, theme.tokens])

  if (variant === 'stage') {
    if (renderFailed) {
      return (
        <div
          className="flex flex-1 min-h-0 size-full items-center justify-center overflow-auto bg-paper p-8"
          data-mermaid-stage="true"
        >
          <div className="max-w-[420px] text-center text-[length:var(--vela-text-xs)] text-muted">
            {t('artifacts.diagram.renderFailedStage')}
          </div>
        </div>
      )
    }

    return (
      <div
        className="relative flex flex-1 min-h-0 size-full overflow-hidden bg-paper"
        data-mermaid-stage="true"
      >
        <PanZoomCanvas
          contentSize={rendered?.size ?? null}
          resetKey={trimmed}
          surfaceClassName="bg-paper"
          copyLabel={t('artifacts.canvas.copyPng')}
          onCopyImage={svgMarkup ? handleCopyPng : undefined}
          onExportSvg={svgMarkup ? handleExportSvg : undefined}
          onExportPng={svgMarkup ? handleExportPng : undefined}
          ariaLabel={title?.trim() || t('artifacts.diagram.previewAria')}
        >
          <div
            ref={svgHostRef}
            className="flex items-center justify-center"
            role="img"
            aria-label={t('artifacts.diagram.previewAria')}
          />
        </PanZoomCanvas>
        {!svgMarkup ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-[11.5px] text-subtle select-none">
            {t('artifacts.diagram.rendering')}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <>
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
          <button
            type="button"
            data-mermaid-copy="true"
            className="inline-flex items-center justify-center h-[22px] w-[22px] rounded-[var(--vela-radius-sm)] border-0 bg-transparent text-muted cursor-default hover:bg-menu-hover hover:text-ink transition-colors duration-micro ease-standard"
            aria-label={
              copied
                ? t('common.action.copied')
                : t('artifacts.diagram.copySource')
            }
            title={
              copied
                ? t('common.action.copied')
                : t('artifacts.diagram.copySource')
            }
            onClick={handleCopySource}
          >
            <CopyIcon copied={copied} size={11} />
          </button>
          <button
            type="button"
            data-mermaid-expand="true"
            className="inline-flex items-center justify-center h-[22px] w-[22px] rounded-[var(--vela-radius-sm)] border-0 bg-transparent text-muted cursor-default hover:bg-menu-hover hover:text-ink disabled:opacity-35 transition-colors duration-micro ease-standard"
            aria-label={t('artifacts.diagram.expandLightbox')}
            title={t('artifacts.diagram.expandLightbox')}
            disabled={!svgMarkup || (renderFailed && !streaming)}
            onClick={() => setLightboxOpen(true)}
          >
            <Maximize2 size={11} aria-hidden="true" />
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
                {highlightedLines.map((line, idx) => (
                  <span key={line.lineNumber}>
                    <CodeLineSpans spans={line.spans} emptyFallback="" />
                    {idx < highlightedLines.length - 1 ? '\n' : null}
                  </span>
                ))}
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

      <Dialog open={lightboxOpen} onOpenChange={setLightboxOpen}>
        <DialogContent
          className="w-[min(1120px,calc(100vw-48px))] h-[min(82vh,820px)] overflow-hidden"
          bodyClassName="flex-1 min-h-0 overflow-hidden"
          title={title?.trim() || t('artifacts.diagram.label')}
          aria-describedby={undefined}
          data-mermaid-lightbox="true"
        >
          {lightboxOpen ? (
            <div className="flex flex-1 min-h-0 overflow-hidden rounded-inner border border-hairline">
              <MermaidFigure source={source} title={title} variant="stage" />
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  )
}
