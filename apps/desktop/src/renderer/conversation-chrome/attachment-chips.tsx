/**
 * Paper & Ink image previews (with click-to-lightbox and graceful pill fallback)
 * and compact attachment pills for Herdr user messages.
 */

import { Check, Image, Paperclip } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { attachmentMimeType } from '../../shared/attachment-mime.ts'
import type { ComposerAttachment } from '../../shared/bridge.ts'
import {
  HERDR_MAX_PUT_BYTES,
  type HerdrQueueAttachmentInput,
} from '../../shared/herdr.ts'
import {
  type HerdrMessageAttachment,
  isImageAttachmentName,
  isPreviewableRasterImageName,
  parseHerdrMessageAttachments,
} from '../../shared/herdr-attachments.ts'
import { createTranslator, type TranslateFn } from '../../shared/i18n/index.ts'
import { localFileDragProps } from '../components/file-drag.ts'
import { ImagePreview } from '../components/image-preview.tsx'
import { getLocaleState, useI18n } from '../i18n.tsx'
import { vela } from '../vela.ts'
import { sanitizePutFilename } from './helpers.ts'

export {
  type HerdrMessageAttachment,
  isImageAttachmentName,
  parseHerdrMessageAttachments,
}

const COPY_FEEDBACK_MS = 1500
const MAX_WARM_PREVIEW_ENTRIES = 32
const MAX_WARM_PREVIEW_CHARS = 16 * 1024 * 1024
const MAX_SINGLE_WARM_PREVIEW_CHARS =
  Math.ceil((HERDR_MAX_PUT_BYTES * 4) / 3) + 512

const PREVIEWABLE_RASTER_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
])

/** Builds a safe data-URL thumbnail for raster image attachments during optimistic send. */
function resolveOptimisticHerdrPreview(
  name: string,
  mimeType: string | undefined,
  dataBase64: string,
  isImage: boolean,
): string | undefined {
  if (!isImage || !dataBase64) return undefined
  const raw = attachmentMimeType(name, mimeType)?.toLowerCase()
  const normalized = raw === 'image/jpg' ? 'image/jpeg' : raw
  return normalized && PREVIEWABLE_RASTER_MIMES.has(normalized)
    ? `data:${normalized};base64,${dataBase64}`
    : undefined
}

const CHIP_BASE_CLASS =
  'inline-flex items-center gap-1.5 max-w-[260px] h-7 px-2.5 rounded-[var(--vela-radius-pill)] border border-hairline bg-paper text-ink text-[12px] font-medium leading-none select-none'
const CHIP_BUTTON_CLASS = `${CHIP_BASE_CLASS} cursor-default hover:bg-menu-hover hover:border-paper-edge active:bg-surface-active transition-[background-color,border-color,color] duration-micro ease-standard`

const warmPreviewCache = new Map<string, string>()
let warmPreviewTotalChars = 0

function previewCacheKey(terminalAddress: string, path: string): string {
  return `${terminalAddress}\0${path}`
}

/**
 * Seeds the bounded renderer warm preview cache so optimistic uploads hand off to
 * committed transcript messages with zero blank/loading flash on Frame 0.
 */
export function seedHerdrAttachmentPreview(
  terminalAddress: string,
  path: string,
  preview: string,
): void {
  if (
    !terminalAddress ||
    !path ||
    !preview.startsWith('data:image/') ||
    preview.length > MAX_SINGLE_WARM_PREVIEW_CHARS
  ) {
    return
  }
  const key = previewCacheKey(terminalAddress, path)
  const existing = warmPreviewCache.get(key)
  if (existing !== undefined) {
    warmPreviewTotalChars -= existing.length
    warmPreviewCache.delete(key)
  }
  while (
    warmPreviewCache.size > 0 &&
    (warmPreviewCache.size >= MAX_WARM_PREVIEW_ENTRIES ||
      warmPreviewTotalChars + preview.length > MAX_WARM_PREVIEW_CHARS)
  ) {
    const oldestKey = warmPreviewCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = warmPreviewCache.get(oldestKey)
    if (oldest !== undefined) warmPreviewTotalChars -= oldest.length
    warmPreviewCache.delete(oldestKey)
  }
  warmPreviewCache.set(key, preview)
  warmPreviewTotalChars += preview.length
}

function readWarmHerdrAttachmentPreview(
  terminalAddress: string | undefined,
  path: string | undefined,
): string | undefined {
  if (!terminalAddress || !path) return undefined
  return warmPreviewCache.get(previewCacheKey(terminalAddress, path))
}

function AttachmentPill({
  item,
  isLocal = false,
}: {
  item: HerdrMessageAttachment
  isLocal?: boolean
}) {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) clearTimeout(timerRef.current)
    }
  }, [])

  const icon = copied ? (
    <Check size={12} className="flex-none text-teal" aria-hidden="true" />
  ) : item.isImage ? (
    <Image size={12} className="flex-none text-teal" aria-hidden="true" />
  ) : (
    <Paperclip size={12} className="flex-none text-teal" aria-hidden="true" />
  )

  if (!item.path) {
    return (
      <span
        className={CHIP_BASE_CLASS}
        title={item.name}
        data-herdr-attachment-chip="true"
        data-attachment-kind={item.isImage ? 'image' : 'file'}
      >
        {icon}
        <span className="min-w-0 truncate">{item.name}</span>
      </span>
    )
  }

  const fullPath = item.path
  const handleCopy = () => {
    if (timerRef.current !== undefined) clearTimeout(timerRef.current)
    void vela
      .copyMessageCode(fullPath)
      .then(() => {
        setCopied(true)
        timerRef.current = setTimeout(() => setCopied(false), COPY_FEEDBACK_MS)
      })
      .catch(() => {})
  }

  return (
    <button
      type="button"
      className={CHIP_BUTTON_CLASS}
      title={
        copied
          ? t('herdr.attachment.copiedTitle', { path: fullPath })
          : fullPath
      }
      aria-label={
        copied
          ? t('herdr.attachment.copiedPathAria', { name: item.name })
          : t('herdr.attachment.copyPathAria', { name: item.name })
      }
      data-herdr-attachment-chip="true"
      data-attachment-kind={item.isImage ? 'image' : 'file'}
      data-attachment-path={fullPath}
      data-copied={copied ? 'true' : undefined}
      {...(isLocal ? localFileDragProps(fullPath) : undefined)}
      onClick={handleCopy}
    >
      {icon}
      <span className="min-w-0 truncate">{item.name}</span>
    </button>
  )
}

export function HerdrAttachmentImage({
  item,
  terminalAddress,
  isLocal = false,
  fallback,
  dataAttributes,
}: {
  item: HerdrMessageAttachment
  terminalAddress?: string
  isLocal?: boolean
  fallback?: ReactNode
  dataAttributes?: Readonly<Record<string, string | undefined>>
}) {
  const path = item.path
  const warmPreview =
    item.preview ?? readWarmHerdrAttachmentPreview(terminalAddress, path)

  const previewLoad = useCallback(async (): Promise<string | undefined> => {
    if (warmPreview !== undefined) return warmPreview
    if (
      !terminalAddress ||
      !path ||
      typeof vela?.herdr?.readAttachmentImage !== 'function'
    ) {
      return undefined
    }
    const src = await vela.herdr.readAttachmentImage(terminalAddress, path, {
      thumbnail: true,
    })
    if (src) seedHerdrAttachmentPreview(terminalAddress, path, src)
    return src
  }, [warmPreview, terminalAddress, path])

  const load = useCallback(async (): Promise<string | undefined> => {
    if (
      terminalAddress &&
      path &&
      typeof vela?.herdr?.readAttachmentImage === 'function'
    ) {
      const full = await vela.herdr.readAttachmentImage(terminalAddress, path)
      if (full) return full
    }
    return warmPreview ?? readWarmHerdrAttachmentPreview(terminalAddress, path)
  }, [terminalAddress, path, warmPreview])

  return (
    <ImagePreview
      key={`${terminalAddress ?? ''}\0${path ?? item.name}`}
      name={item.name}
      maxWidth={176}
      initialSrc={warmPreview}
      previewLoad={previewLoad}
      load={load}
      localDragPath={isLocal ? path : undefined}
      fallback={fallback ?? <AttachmentPill item={item} isLocal={isLocal} />}
      dataAttributes={{
        'data-herdr-attachment-image': 'true',
        'data-attachment-path': path,
        ...dataAttributes,
      }}
    />
  )
}

function isPreviewableAttachment(
  item: HerdrMessageAttachment,
  terminalAddress?: string,
): boolean {
  if (!item.isImage) return false
  if (item.preview?.startsWith('data:image/')) return true
  return Boolean(
    terminalAddress && item.path && isPreviewableRasterImageName(item.name),
  )
}

/** Validates composer attachments against size/data limits and prepares optimistic previews. */
export function prepareHerdrSendAttachments(
  attachments: ComposerAttachment[] | undefined,
  t: TranslateFn = createTranslator(getLocaleState().locale),
):
  | { ok: true; items: HerdrMessageAttachment[] }
  | { ok: false; error: string } {
  const items: HerdrMessageAttachment[] = []
  for (const attachment of attachments ?? []) {
    if (attachment.size > HERDR_MAX_PUT_BYTES) {
      return {
        ok: false,
        error: t('herdr.upload.exceedsLimit', { name: attachment.name }),
      }
    }
    if (!attachment.dataBase64) {
      return {
        ok: false,
        error: t('herdr.upload.couldNotRead', { name: attachment.name }),
      }
    }
    const name = sanitizePutFilename(attachment.name)
    const isImage = attachment.isImage || isImageAttachmentName(name)
    const preview = resolveOptimisticHerdrPreview(
      name,
      attachment.mimeType,
      attachment.dataBase64,
      isImage,
    )
    items.push({
      name,
      isImage,
      ...(preview ? { preview } : {}),
    })
  }
  return { ok: true, items }
}

/** Converts ready composer attachments into Herdr/Projects follow-up queue attachment payloads. */
export function toHerdrQueueAttachments(
  rawAttachments: readonly ComposerAttachment[] | undefined,
): HerdrQueueAttachmentInput[] | undefined {
  if (!rawAttachments || rawAttachments.length === 0) return undefined
  return rawAttachments.map((attachment) => {
    const name = sanitizePutFilename(attachment.name)
    const mimeType = attachmentMimeType(name, attachment.mimeType)
    return {
      name,
      ...(mimeType ? { mimeType } : {}),
      isImage: attachment.isImage || isImageAttachmentName(name),
      size: attachment.size,
      dataBase64: attachment.dataBase64!,
    }
  })
}

export function HerdrAttachmentChips({
  attachments,
  terminalAddress,
  isLocal = false,
}: {
  attachments: readonly HerdrMessageAttachment[]
  terminalAddress?: string
  isLocal?: boolean
}) {
  if (attachments.length === 0) return null
  const seen = new Map<string, number>()
  const keyed = attachments.map((item) => {
    const base = item.path ?? item.name
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    return { item, key: count === 1 ? base : `${base}#${count}` }
  })
  return (
    <div
      className="flex flex-wrap justify-end items-end gap-1.5 max-w-[78%]"
      data-herdr-attachments="true"
    >
      {keyed.map(({ item, key }) =>
        isPreviewableAttachment(item, terminalAddress) ? (
          <HerdrAttachmentImage
            key={key}
            item={item}
            terminalAddress={terminalAddress}
            isLocal={isLocal}
          />
        ) : (
          <AttachmentPill key={key} item={item} isLocal={isLocal} />
        ),
      )}
    </div>
  )
}
