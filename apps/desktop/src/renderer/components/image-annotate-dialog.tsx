/**
 * Warm Vela Paper & Ink canvas annotation dialog:
 * rectangle, arrow, freehand pen, and text callout marks with undo/clear,
 * vermilion-led ink palette, Copy PNG, Save as…, and direct Composer attachment.
 */

import {
  ArrowUpRight,
  Download,
  Paperclip,
  Pencil,
  Square,
  Trash2,
  Type,
  Undo2,
} from 'lucide-react'
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import {
  clampSuggestedFilename,
  suggestedExportStem,
} from '../artifacts/media-export.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { CopyIcon } from '../ui/copy-icon.tsx'
import {
  Dialog,
  DialogContent,
  type DialogContentProps,
} from '../ui/dialog.tsx'
import { vela } from '../vela.ts'
import {
  ANNOTATE_COLORS,
  type AnnotateColorPreset,
  type AnnotateMark,
  type AnnotateTool,
  buildAnnotatedAttachment,
  clamp01,
  exportAnnotatedPngBase64,
  isMeaningfulMark,
  type NormalizedPoint,
  paintAnnotationMarks,
} from './image-annotate-canvas.ts'
import {
  ImageAnnotateContext,
  type LoadImage,
  useAsyncImageSrc,
  useTimedFeedback,
} from './image-annotate-context.ts'

type PendingTextCallout = {
  at: NormalizedPoint
  value: string
}

const TOOL_BTN_BASE =
  'inline-flex items-center gap-1.5 h-7 px-2 rounded-[var(--vela-radius-sm)] border-0 bg-transparent text-[12px] font-medium text-muted cursor-default select-none transition-colors duration-micro ease-standard hover:bg-fill-quiet hover:text-ink disabled:opacity-35'

const FOOTER_SECONDARY_BTN =
  'inline-flex items-center gap-1.5 h-8 px-3 rounded-[var(--vela-radius-pill)] border border-hairline bg-fill-quiet text-[12.5px] font-medium text-ink cursor-default select-none transition-colors duration-micro ease-standard hover:bg-menu-hover disabled:opacity-40'

const FOOTER_PRIMARY_BTN =
  'inline-flex items-center gap-1.5 h-8 px-3.5 rounded-[var(--vela-radius-pill)] border-0 bg-button text-[12.5px] font-medium text-on-button cursor-default select-none transition-opacity duration-micro ease-standard hover:opacity-90 disabled:opacity-40'

function colorLabelKey(id: AnnotateColorPreset['id']) {
  switch (id) {
    case 'vermilion':
      return 'chat.annotate.color.vermilion' as const
    case 'crimson':
      return 'chat.annotate.color.crimson' as const
    case 'amber':
      return 'chat.annotate.color.amber' as const
    case 'green':
      return 'chat.annotate.color.green' as const
    case 'teal':
      return 'chat.annotate.color.teal' as const
    case 'ink':
      return 'chat.annotate.color.ink' as const
    case 'white':
      return 'chat.annotate.color.white' as const
  }
}

export function ImageAnnotateDialog({
  open,
  name,
  load,
  initialSrc,
  onApply,
  applyLabel,
  onOpenChange,
  onCloseAutoFocus,
}: {
  open: boolean
  name: string
  load?: LoadImage
  initialSrc?: string
  /** Optional override for applying the flattened PNG (e.g. replacing a pending Composer attachment in-place). */
  onApply?: (
    attachment: import('../../shared/bridge.ts').ComposerAttachment,
  ) => void
  applyLabel?: string
  onOpenChange: (open: boolean) => void
  onCloseAutoFocus?: DialogContentProps['onCloseAutoFocus']
}) {
  const { t } = useI18n()
  const annotateCtx = useContext(ImageAnnotateContext)
  const [src, setSrc] = useAsyncImageSrc(load, { enabled: open, initialSrc })
  const [imageEl, setImageEl] = useState<HTMLImageElement | null>(null)
  const [tool, setTool] = useState<AnnotateTool>('rect')
  const [color, setColor] = useState<string>(ANNOTATE_COLORS[0]!.hex)
  const [doc, setDoc] = useState<{
    marks: AnnotateMark[]
    history: AnnotateMark[][]
  }>({ marks: [], history: [] })
  const { marks, history } = doc
  const [draftMark, setDraftMark] = useState<AnnotateMark | null>(null)
  const [pendingText, setPendingText] = useState<PendingTextCallout | null>(
    null,
  )
  const pendingTextRef = useRef<PendingTextCallout | null>(null)
  pendingTextRef.current = pendingText
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null)
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 })
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const { feedback, showFeedback, clearFeedback } = useTimedFeedback()

  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textInputRef = useRef<HTMLInputElement>(null)
  const nextIdRef = useRef(1)
  const dragPointerIdRef = useRef<number | null>(null)
  const attachedOnCloseRef = useRef(false)
  const draftMarkRef = useRef<AnnotateMark | null>(null)
  draftMarkRef.current = draftMark
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  // Reset editor state whenever the dialog closes so the next open starts clean
  // without racing `useAsyncImageSrc`.
  useEffect(() => {
    if (open) {
      attachedOnCloseRef.current = false
      return
    }
    setSrc(initialSrc)
    setImageEl(null)
    setDoc({ marks: [], history: [] })
    setDraftMark(null)
    setPendingText(null)
    clearFeedback()
    setCopied(false)
    setBusy(false)
    dragPointerIdRef.current = null
  }, [open, initialSrc, setSrc, clearFeedback])

  // Decode loaded image into an HTMLImageElement for crisp canvas painting & export.
  useEffect(() => {
    if (!open || !src) {
      setImageEl(null)
      return
    }
    let active = true
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => {
      if (active) setImageEl(img)
    }
    img.onerror = () => {
      if (active) setSrc(null)
    }
    img.src = src
    return () => {
      active = false
    }
  }, [open, src, setSrc])

  // Track stage viewport dimensions via callback ref so Radix Portal mounts trigger measurement.
  useLayoutEffect(() => {
    if (!open || !stageEl) return
    const sync = () => {
      const w = Math.max(0, stageEl.clientWidth - 24)
      const h = Math.max(0, stageEl.clientHeight - 24)
      setStageSize((prev) =>
        prev.width === w && prev.height === h ? prev : { width: w, height: h },
      )
    }
    sync()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(sync)
    observer.observe(stageEl)
    return () => observer.disconnect()
  }, [open, stageEl])

  const natW = imageEl?.naturalWidth || imageEl?.width || 0
  const natH = imageEl?.naturalHeight || imageEl?.height || 0
  const fitScale =
    natW > 0 && natH > 0 && stageSize.width > 0 && stageSize.height > 0
      ? Math.min(stageSize.width / natW, stageSize.height / natH)
      : 0
  const displayW = fitScale > 0 ? Math.max(1, Math.round(natW * fitScale)) : 0
  const displayH = fitScale > 0 ? Math.max(1, Math.round(natH * fitScale)) : 0

  // Paint image + vector annotations onto Retina-scaled 2D canvas.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !imageEl || displayW <= 0 || displayH <= 0) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    canvas.width = Math.max(1, Math.round(displayW * dpr))
    canvas.height = Math.max(1, Math.round(displayH * dpr))
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, displayW, displayH)
    ctx.drawImage(imageEl, 0, 0, displayW, displayH)
    const allMarks = draftMark ? [...marks, draftMark] : marks
    paintAnnotationMarks(ctx, allMarks, displayW, displayH)
  }, [imageEl, displayW, displayH, marks, draftMark])

  const hasPendingText = pendingText !== null
  useEffect(() => {
    if (hasPendingText) {
      textInputRef.current?.focus({ preventScroll: true })
    }
  }, [hasPendingText])

  const pushMark = useCallback((nextMark: AnnotateMark) => {
    setDoc((prev) => ({
      marks: [...prev.marks, nextMark],
      history: [...prev.history, prev.marks],
    }))
  }, [])

  const commitPendingText = useCallback(() => {
    const cur = pendingTextRef.current
    if (!cur) return
    pendingTextRef.current = null
    setPendingText(null)
    const trimmed = cur.value.trim()
    if (trimmed) {
      pushMark({
        id: nextIdRef.current++,
        tool: 'text',
        color,
        at: cur.at,
        text: trimmed,
      })
    }
  }, [color, pushMark])

  const handleUndo = useCallback(() => {
    setDoc((prev) => {
      if (prev.history.length === 0) return prev
      const previousMarks = prev.history[prev.history.length - 1]!
      return {
        marks: previousMarks,
        history: prev.history.slice(0, -1),
      }
    })
  }, [])

  const handleClear = useCallback(() => {
    pendingTextRef.current = null
    setPendingText(null)
    setDoc((prev) =>
      prev.marks.length === 0
        ? prev
        : { marks: [], history: [...prev.history, prev.marks] },
    )
  }, [])

  const toNormalizedPoint = (
    event: ReactPointerEvent<HTMLCanvasElement>,
  ): NormalizedPoint => {
    const rect = event.currentTarget.getBoundingClientRect()
    return {
      x: clamp01((event.clientX - rect.left) / Math.max(1, rect.width)),
      y: clamp01((event.clientY - rect.top) / Math.max(1, rect.height)),
    }
  }

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || !imageEl) return
    const pt = toNormalizedPoint(event)
    if (pendingText) {
      commitPendingText()
      if (tool !== 'text') return
    }
    if (tool === 'text') {
      event.preventDefault()
      setPendingText({ at: pt, value: '' })
      return
    }
    event.preventDefault()
    dragPointerIdRef.current = event.pointerId
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Synthetic pointer events in tests may not have an active capture target.
    }
    const id = nextIdRef.current++
    const started: AnnotateMark =
      tool === 'pen'
        ? { id, tool: 'pen', color, points: [pt] }
        : { id, tool, color, from: pt, to: pt }
    setDraftMark(started)
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (dragPointerIdRef.current !== event.pointerId) return
    const cur = draftMarkRef.current
    if (!cur) return
    const pt = toNormalizedPoint(event)
    if (cur.tool === 'pen') {
      const last = cur.points[cur.points.length - 1]!
      if (Math.hypot(pt.x - last.x, pt.y - last.y) < 0.0025) return
      setDraftMark({ ...cur, points: [...cur.points, pt] })
    } else if (cur.tool === 'rect' || cur.tool === 'arrow') {
      setDraftMark({ ...cur, to: pt })
    }
  }

  const finishPointer = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (dragPointerIdRef.current !== event.pointerId) return
    dragPointerIdRef.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      try {
        event.currentTarget.releasePointerCapture(event.pointerId)
      } catch {
        // Ignore if capture was already released.
      }
    }
    const finished = draftMarkRef.current
    setDraftMark(null)
    if (finished && isMeaningfulMark(finished)) {
      pushMark(finished)
    }
  }

  const buildExport = useCallback(() => {
    if (!imageEl) return null
    const pendingLabel = pendingText?.value.trim()
    const allMarks =
      pendingText && pendingLabel
        ? [
            ...marks,
            {
              id: nextIdRef.current++,
              tool: 'text' as const,
              color,
              at: pendingText.at,
              text: pendingLabel,
            },
          ]
        : marks
    const exported = exportAnnotatedPngBase64(imageEl, allMarks)
    if ('error' in exported) {
      showFeedback(
        'error',
        exported.error === 'too_large'
          ? t('chat.annotate.tooLarge')
          : t('chat.annotate.exportFailed'),
      )
      return null
    }
    return exported
  }, [imageEl, pendingText, marks, color, showFeedback, t])

  const applyTarget = onApply ?? annotateCtx?.onAttachAnnotatedImage

  const handleAttach = useCallback(() => {
    if (busy || !applyTarget) return
    const exported = buildExport()
    if (!exported) return
    const attachment = buildAnnotatedAttachment(
      name,
      exported.base64,
      exported.byteLength,
    )
    attachedOnCloseRef.current = true
    applyTarget(attachment)
    onOpenChange(false)
  }, [busy, applyTarget, buildExport, name, onOpenChange])

  const handleCopyPng = useCallback(async () => {
    if (busy) return
    const bridge = vela?.artifacts
    if (typeof bridge?.copyImage !== 'function') {
      showFeedback('error', t('artifacts.error.previewServiceUnavailable'))
      return
    }
    const exported = buildExport()
    if (!exported) return
    setBusy(true)
    try {
      await bridge.copyImage({ pngBase64: exported.base64 })
      setCopied(true)
      showFeedback('ok', t('common.action.copied'))
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setCopied(false), 1600)
    } catch (cause) {
      showFeedback('error', errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }, [busy, buildExport, showFeedback, t])

  const handleSaveAs = useCallback(async () => {
    if (busy) return
    const bridge = vela?.artifacts
    if (typeof bridge?.saveFile !== 'function') {
      showFeedback('error', t('artifacts.error.previewServiceUnavailable'))
      return
    }
    const exported = buildExport()
    if (!exported) return
    setBusy(true)
    try {
      const stem = suggestedExportStem(name, 'image')
      const suggestedName = clampSuggestedFilename(
        `annotated-${stem}.png`,
        'annotated-image.png',
      )
      const res = await bridge.saveFile({
        suggestedName,
        dataBase64: exported.base64,
        mime: 'image/png',
      })
      if (res.saved) {
        showFeedback('ok', t('artifacts.canvas.saved'))
      }
    } catch (cause) {
      showFeedback('error', errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }, [busy, buildExport, name, showFeedback, t])

  // Keyboard shortcuts: Cmd/Ctrl+Z undo, Cmd/Ctrl+Enter attach.
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      const target = event.target
      const inInput =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        event.key.toLowerCase() === 'z' &&
        !inInput
      ) {
        event.preventDefault()
        handleUndo()
      } else if (
        (event.metaKey || event.ctrlKey) &&
        event.key === 'Enter' &&
        applyTarget
      ) {
        event.preventDefault()
        handleAttach()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, handleUndo, handleAttach, applyTarget])

  const canAttach = Boolean(applyTarget)
  const toolItems: Array<{
    id: AnnotateTool
    label: string
    icon: typeof Square
  }> = [
    { id: 'rect', label: t('chat.annotate.toolRect'), icon: Square },
    { id: 'arrow', label: t('chat.annotate.toolArrow'), icon: ArrowUpRight },
    { id: 'pen', label: t('chat.annotate.toolPen'), icon: Pencil },
    { id: 'text', label: t('chat.annotate.toolText'), icon: Type },
  ]

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={t('chat.annotate.title')}
        aria-describedby={undefined}
        data-annotate-dialog="true"
        className="w-[min(980px,calc(100vw-48px))] h-[min(86vh,780px)] overflow-hidden"
        bodyClassName="flex-1 min-h-0 gap-3 overflow-hidden"
        onEscapeKeyDown={(event) => {
          if (pendingText) {
            event.preventDefault()
            setPendingText(null)
          }
        }}
        onCloseAutoFocus={(event) => {
          if (attachedOnCloseRef.current) {
            attachedOnCloseRef.current = false
            event.preventDefault()
            return
          }
          onCloseAutoFocus?.(event)
        }}
      >
        {/* Toolbar */}
        <div
          role="toolbar"
          aria-label={t('chat.annotate.title')}
          className="flex flex-wrap items-center gap-1.5 rounded-[var(--vela-radius-md)] bg-group px-2 py-1.5 shadow-[inset_0_0_0_0.5px_var(--vela-hairline)] select-none"
        >
          <div className="flex items-center gap-0.5">
            {toolItems.map(({ id, label, icon: Icon }) => {
              const active = tool === id
              return (
                <button
                  key={id}
                  type="button"
                  data-annotate-tool={id}
                  aria-pressed={active}
                  title={label}
                  onClick={() => {
                    if (pendingText) commitPendingText()
                    setTool(id)
                  }}
                  className={cn(
                    TOOL_BTN_BASE,
                    active &&
                      'bg-nav-selected text-on-nav-selected hover:bg-nav-selected hover:text-on-nav-selected',
                  )}
                >
                  <Icon size={13.5} aria-hidden="true" />
                  <span>{label}</span>
                </button>
              )
            })}
          </div>

          <span
            className="mx-1 h-4 w-px flex-none bg-hairline"
            aria-hidden="true"
          />

          <div className="flex items-center gap-1.5">
            {ANNOTATE_COLORS.map((preset) => {
              const active = color === preset.hex
              const colorName = t(colorLabelKey(preset.id))
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-annotate-color={preset.id}
                  aria-label={t('chat.annotate.colorAria', { name: colorName })}
                  aria-pressed={active}
                  title={colorName}
                  onClick={() => setColor(preset.hex)}
                  className={cn(
                    'size-[18px] rounded-[var(--vela-radius-round)] border border-paper-edge p-0 cursor-default transition-transform duration-micro ease-standard focus-visible:outline-2 focus-visible:outline-focus-ring focus-visible:outline-offset-2',
                    active &&
                      'scale-110 ring-2 ring-ink ring-offset-1 ring-offset-group',
                  )}
                  style={{ backgroundColor: preset.hex }}
                />
              )
            })}
          </div>

          <span
            className="mx-1 h-4 w-px flex-none bg-hairline"
            aria-hidden="true"
          />

          <button
            type="button"
            data-annotate-undo="true"
            disabled={history.length === 0}
            title={t('common.action.undo')}
            onClick={handleUndo}
            className={TOOL_BTN_BASE}
          >
            <Undo2 size={13.5} aria-hidden="true" />
            <span>{t('common.action.undo')}</span>
          </button>

          <button
            type="button"
            data-annotate-clear="true"
            disabled={marks.length === 0 && !pendingText}
            title={t('chat.annotate.clear')}
            onClick={handleClear}
            className={TOOL_BTN_BASE}
          >
            <Trash2 size={13.5} aria-hidden="true" />
            <span>{t('chat.annotate.clear')}</span>
          </button>
        </div>

        {/* Canvas stage */}
        <div
          ref={setStageEl}
          className="relative flex flex-1 min-h-0 items-center justify-center overflow-hidden rounded-inner border border-hairline bg-canvas p-3 select-none"
        >
          {src === null ? (
            <div className="text-[length:var(--vela-text-sm)] text-muted">
              <span role="status">
                {t('chat.image.unavailable')}{' '}
                {load ? (
                  <button
                    type="button"
                    className="border-0 bg-transparent text-teal hover:underline"
                    onClick={() => setSrc(undefined)}
                  >
                    {t('common.action.retry')}
                  </button>
                ) : null}
              </span>
            </div>
          ) : !imageEl || displayW <= 0 || displayH <= 0 ? (
            <span
              role="status"
              className="text-[length:var(--vela-text-sm)] text-muted"
            >
              {t('chat.image.loading')}
            </span>
          ) : (
            <div
              className="relative flex-none overflow-hidden rounded-[6px] shadow-paper ring-1 ring-hairline"
              style={{ width: displayW, height: displayH }}
            >
              <canvas
                ref={canvasRef}
                data-annotate-canvas="true"
                aria-label={t('chat.annotate.canvasAria')}
                style={{ width: displayW, height: displayH }}
                className={cn(
                  'block touch-none',
                  tool === 'text' ? 'cursor-text' : 'cursor-crosshair',
                )}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={finishPointer}
                onPointerCancel={finishPointer}
              />
              {pendingText ? (
                <form
                  className="absolute z-20 flex items-center gap-1 rounded-[var(--vela-radius-md)] border border-paper-edge bg-paper p-1 shadow-popover"
                  style={{
                    left: Math.min(
                      Math.max(6, pendingText.at.x * displayW),
                      Math.max(6, displayW - 224),
                    ),
                    top: Math.min(
                      Math.max(6, pendingText.at.y * displayH - 18),
                      Math.max(6, displayH - 42),
                    ),
                  }}
                  onSubmit={(event) => {
                    event.preventDefault()
                    commitPendingText()
                  }}
                >
                  <input
                    ref={textInputRef}
                    type="text"
                    data-annotate-text-input="true"
                    value={pendingText.value}
                    onChange={(event) =>
                      setPendingText((cur) =>
                        cur ? { ...cur, value: event.target.value } : null,
                      )
                    }
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        event.stopPropagation()
                        setPendingText(null)
                      }
                    }}
                    placeholder={t('chat.annotate.textPlaceholder')}
                    aria-label={t('chat.annotate.textPlaceholder')}
                    className="h-6 w-36 rounded-[var(--vela-radius-sm)] border border-hairline bg-canvas px-2 text-[12px] text-ink select-text focus:border-teal focus:outline-none"
                  />
                  <button
                    type="submit"
                    className="h-6 rounded-[var(--vela-radius-sm)] border-0 bg-button px-2 text-[11.5px] font-medium text-on-button cursor-default hover:opacity-90"
                  >
                    {t('chat.annotate.textConfirm')}
                  </button>
                </form>
              ) : null}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 select-none">
          <div className="min-w-0 flex-1 text-[12px]">
            {feedback ? (
              <span
                role={feedback.kind === 'error' ? 'alert' : 'status'}
                className={
                  feedback.kind === 'error'
                    ? 'font-medium text-accent-ink'
                    : 'font-medium text-teal'
                }
              >
                {feedback.text}
              </span>
            ) : (
              <span className="text-subtle">{t('chat.annotate.hint')}</span>
            )}
          </div>

          <div className="flex flex-none items-center gap-2">
            <button
              type="button"
              data-annotate-copy="true"
              disabled={!imageEl || busy}
              onClick={() => void handleCopyPng()}
              className={FOOTER_SECONDARY_BTN}
            >
              <CopyIcon copied={copied} size={13} />
              <span>
                {copied
                  ? t('common.action.copied')
                  : t('chat.annotate.copyPng')}
              </span>
            </button>

            <button
              type="button"
              data-annotate-save="true"
              disabled={!imageEl || busy}
              onClick={() => void handleSaveAs()}
              className={FOOTER_SECONDARY_BTN}
            >
              <Download size={13} aria-hidden="true" />
              <span>{t('artifacts.canvas.saveAs')}</span>
            </button>

            {canAttach ? (
              <button
                type="button"
                data-annotate-attach="true"
                disabled={!imageEl || busy}
                onClick={handleAttach}
                className={FOOTER_PRIMARY_BTN}
              >
                <Paperclip size={13} aria-hidden="true" />
                <span>{applyLabel ?? t('chat.annotate.attachToChat')}</span>
              </button>
            ) : null}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
