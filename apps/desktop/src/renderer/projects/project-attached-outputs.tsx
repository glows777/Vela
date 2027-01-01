/**
 * Direction 3A `attached_outputs` renderer for Vela Projects v3 Message Stream:
 * - Raster image file attachments render as clickable `176px` `<ImagePreview>`
 *   thumbnails (matching regular Herdr sessions with Lightbox + Annotate +
 *   graceful chip fallback).
 * - `url`, non-image `file`, and non-deduplicated `artifact` outputs render as
 *   compact `28px` single-row wrapping horizontal chips with a frosted portaled
 *   hover/focus popover displaying the full description and URL/path.
 */

import { ArrowUpRight, FileCode2, Globe, Sparkles } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import {
  isPreviewableRasterImageName,
  parseHerdrAttachmentPath,
} from '../../shared/herdr-attachments.ts'
import {
  normalizeSafeLibraryRelativePath,
  type ProjectAttachedOutput,
} from '../../shared/projects.ts'
import { useSessionArtifactsContext } from '../artifacts/artifact-context.tsx'
import { HerdrAttachmentImage } from '../conversation-chrome/attachment-chips.tsx'
import { formatHerdrCwd } from '../conversation-chrome/helpers.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { useProjectInlineContext } from './project-inline-context.tsx'
import {
  openAttachedOutput,
  parseSafeHttpUrl,
} from './project-message-helpers.ts'
import { projectStyles as styles } from './project-styles.ts'

const TOOLTIP_MARGIN = 12
const TOOLTIP_GAP = 8
const EST_TOOLTIP_WIDTH = 300
const EST_TOOLTIP_HEIGHT = 76

function extractHostHint(rawUrl: string): string | null {
  const parsed = parseSafeHttpUrl(rawUrl)
  if (!parsed) return null
  try {
    return new URL(parsed.href).host
  } catch {
    return null
  }
}

/** Returns true when a project `file` output is a previewable uploaded Herdr raster image. */
function isPreviewableProjectImageOutput(
  output: ProjectAttachedOutput,
  terminalAddress?: string,
): boolean {
  if (output.kind !== 'file' || !terminalAddress) return false
  const parsed = parseHerdrAttachmentPath(output.pathOrUrl)
  if (!parsed) return false
  return (
    isPreviewableRasterImageName(parsed.name) ||
    isPreviewableRasterImageName(output.label)
  )
}

type TooltipPayload = {
  anchor: HTMLElement
  title: string
  description?: string
  meta: string
}

function AttachedChipTooltip({
  payload,
  onDismiss,
}: {
  payload: TooltipPayload
  onDismiss: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  useEffect(() => {
    const dismiss = () => onDismiss()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onDismiss()
      }
    }
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [onDismiss])

  useLayoutEffect(() => {
    const rect = payload.anchor.getBoundingClientRect()
    const el = ref.current
    const width = Math.min(
      el?.offsetWidth || EST_TOOLTIP_WIDTH,
      Math.max(180, window.innerWidth - TOOLTIP_MARGIN * 2),
    )
    const height = el?.offsetHeight || EST_TOOLTIP_HEIGHT
    const maxLeft = Math.max(
      TOOLTIP_MARGIN,
      window.innerWidth - width - TOOLTIP_MARGIN,
    )
    const left = Math.max(TOOLTIP_MARGIN, Math.min(rect.left, maxLeft))
    const spaceAbove = rect.top - TOOLTIP_MARGIN
    const top =
      spaceAbove >= height + TOOLTIP_GAP
        ? rect.top - height - TOOLTIP_GAP
        : Math.max(
            TOOLTIP_MARGIN,
            Math.min(
              window.innerHeight - height - TOOLTIP_MARGIN,
              rect.bottom + TOOLTIP_GAP,
            ),
          )
    setPos({ left, top })
  }, [payload])

  if (typeof document === 'undefined') return null
  return createPortal(
    <div
      ref={ref}
      role="tooltip"
      className={styles.attachedTooltip}
      data-attached-output-tooltip="true"
      style={{
        left: pos?.left ?? -9999,
        top: pos?.top ?? -9999,
        visibility: pos ? 'visible' : 'hidden',
      }}
    >
      <span className={styles.attachedTooltipTitle}>{payload.title}</span>
      {payload.description ? (
        <span className={styles.attachedTooltipDesc}>
          {payload.description}
        </span>
      ) : null}
      <span className={styles.attachedTooltipMeta}>{payload.meta}</span>
    </div>,
    document.body,
  )
}

function AttachedOutputChip({
  output,
  onActivate,
  onShowTooltip,
  onHideTooltip,
}: {
  output: ProjectAttachedOutput
  onActivate: (output: ProjectAttachedOutput) => void
  onShowTooltip: (payload: TooltipPayload) => void
  onHideTooltip: () => void
}) {
  const { t } = useI18n()
  const kindLabel =
    output.kind === 'artifact'
      ? t('projects.v3.outputs.artifactKind')
      : output.kind === 'file'
        ? t('projects.v3.outputs.fileKind')
        : t('projects.v3.outputs.urlKind')
  const ariaLabel =
    output.kind === 'artifact'
      ? t('projects.v3.outputs.openArtifact', { label: output.label })
      : output.kind === 'file'
        ? t('projects.v3.outputs.revealFile', { label: output.label })
        : t('projects.v3.outputs.openUrl', { label: output.label })
  const parsedUrl =
    output.kind === 'url' ? parseSafeHttpUrl(output.pathOrUrl) : null
  const hostHint =
    output.kind === 'url'
      ? (extractHostHint(output.pathOrUrl) ?? kindLabel)
      : kindLabel
  const detailMeta =
    output.kind === 'url'
      ? (parsedUrl?.display ?? output.pathOrUrl)
      : formatHerdrCwd(output.pathOrUrl)

  const handleOpenTip = (anchor: HTMLElement) => {
    if (!output.description && !detailMeta) return
    onShowTooltip({
      anchor,
      title: output.label,
      description: output.description,
      meta: detailMeta,
    })
  }

  return (
    <button
      type="button"
      className={styles.attachedChip}
      aria-label={ariaLabel}
      data-attached-output-kind={output.kind}
      data-attached-output-target={output.pathOrUrl}
      onClick={() => onActivate(output)}
      onMouseEnter={(e) => handleOpenTip(e.currentTarget)}
      onFocus={(e) => handleOpenTip(e.currentTarget)}
      onMouseLeave={onHideTooltip}
      onBlur={onHideTooltip}
    >
      <span className={styles.attachedChipIcon} aria-hidden="true">
        {output.kind === 'artifact' ? (
          <Sparkles size={12} />
        ) : output.kind === 'file' ? (
          <FileCode2 size={12} />
        ) : (
          <Globe size={12} />
        )}
      </span>
      <span className={styles.attachedChipLabel}>{output.label}</span>
      <span className={styles.attachedChipHost}>{hostHint}</span>
      <ArrowUpRight
        size={11}
        className={styles.attachedChipArrow}
        aria-hidden="true"
      />
    </button>
  )
}

export function ProjectAttachedOutputs({
  messageId,
  outputs,
  sourceThreadId,
  terminalAddress,
  align = 'start',
}: {
  messageId?: string
  outputs: readonly ProjectAttachedOutput[]
  sourceThreadId?: string
  terminalAddress?: string
  align?: 'start' | 'end'
}) {
  const { t } = useI18n()
  const inlineCtx = useProjectInlineContext()
  const artifactsCtx = useSessionArtifactsContext()
  const [outputError, setOutputError] = useState<string | null>(null)
  const [tooltip, setTooltip] = useState<TooltipPayload | null>(null)

  const renderedTargets = useMemo(() => {
    if (!artifactsCtx || !messageId) return null
    const cards = artifactsCtx.workspaceArtifactsForMessage(messageId)
    if (cards.length === 0) return null
    const libraryPaths = new Set<string>()
    const rawOutputTargets = new Set<string>()
    for (const item of cards) {
      if (item.source.kind === 'project-library') {
        libraryPaths.add(item.source.path)
      }
      for (const target of item.attachedOutputTargets ?? []) {
        rawOutputTargets.add(target)
      }
    }
    return libraryPaths.size > 0 || rawOutputTargets.size > 0
      ? { libraryPaths, rawOutputTargets }
      : null
  }, [artifactsCtx, messageId])

  const visibleOutputs = useMemo(
    () =>
      renderedTargets
        ? outputs.filter((output) => {
            if (output.kind === 'url') return true
            if (renderedTargets.rawOutputTargets.has(output.pathOrUrl.trim())) {
              return false
            }
            if (output.kind === 'artifact') {
              const rel = normalizeSafeLibraryRelativePath(output.pathOrUrl)
              return !rel || !renderedTargets.libraryPaths.has(rel)
            }
            return true
          })
        : outputs,
    [outputs, renderedTargets],
  )

  const handleActivate = useCallback(
    async (output: ProjectAttachedOutput) => {
      setOutputError(null)
      setTooltip(null)
      const err = await openAttachedOutput(output, {
        sourceThreadId,
        isRemote: inlineCtx?.isRemote,
        linkedFolders: inlineCtx?.linkedFolders,
        libraryRootPath: inlineCtx?.libraryRootPath,
        invalidUrlMessage: t('projects.v3.outputs.invalidUrl'),
        invalidPathMessage: t('projects.v3.outputs.invalidPath'),
        remoteFileUnavailableMessage: t(
          'projects.v3.outputs.remoteFileUnavailable',
        ),
        onOpenArtifact: inlineCtx?.onOpenArtifact,
      })
      if (err) setOutputError(err)
    },
    [inlineCtx, sourceThreadId, t],
  )

  const hideTooltip = useCallback(() => setTooltip(null), [])

  if (visibleOutputs.length === 0) return null

  const imageOutputs: Array<{ output: ProjectAttachedOutput; key: string }> = []
  const chipOutputs: Array<{ output: ProjectAttachedOutput; key: string }> = []
  for (let idx = 0; idx < visibleOutputs.length; idx++) {
    const output = visibleOutputs[idx]!
    const key = `${output.kind}:${output.pathOrUrl}:${idx}`
    if (isPreviewableProjectImageOutput(output, terminalAddress)) {
      imageOutputs.push({ output, key })
    } else {
      chipOutputs.push({ output, key })
    }
  }

  const isLocal = !inlineCtx?.isRemote
  const alignClass = align === 'end' ? 'justify-end' : 'justify-start'

  return (
    <div
      className={cn(styles.attachedOutputsWrap, align === 'end' && 'items-end')}
      data-project-attached-outputs="true"
    >
      {imageOutputs.length > 0 ? (
        <div
          className={cn(styles.attachedImageRow, alignClass)}
          data-project-attached-images="true"
        >
          {imageOutputs.map(({ output, key }) => {
            const name =
              output.label.trim() ||
              parseHerdrAttachmentPath(output.pathOrUrl)?.name ||
              'image.png'
            return (
              <HerdrAttachmentImage
                key={key}
                item={{ name, path: output.pathOrUrl, isImage: true }}
                terminalAddress={terminalAddress}
                isLocal={isLocal}
                dataAttributes={{
                  'data-attached-output-kind': output.kind,
                  'data-attached-output-target': output.pathOrUrl,
                  'data-project-image-preview': 'true',
                }}
                fallback={
                  <AttachedOutputChip
                    output={output}
                    onActivate={(item) => void handleActivate(item)}
                    onShowTooltip={setTooltip}
                    onHideTooltip={hideTooltip}
                  />
                }
              />
            )
          })}
        </div>
      ) : null}

      {chipOutputs.length > 0 ? (
        <div
          className={cn(styles.attachedChipRow, alignClass)}
          data-project-attached-chips="true"
        >
          {chipOutputs.map(({ output, key }) => (
            <AttachedOutputChip
              key={key}
              output={output}
              onActivate={(item) => void handleActivate(item)}
              onShowTooltip={setTooltip}
              onHideTooltip={hideTooltip}
            />
          ))}
        </div>
      ) : null}

      {outputError ? (
        <p
          className="m-0 text-[11.5px] text-accent-ink"
          role="alert"
          data-attached-output-error="true"
        >
          {outputError}
        </p>
      ) : null}

      {tooltip ? (
        <AttachedChipTooltip payload={tooltip} onDismiss={hideTooltip} />
      ) : null}
    </div>
  )
}
