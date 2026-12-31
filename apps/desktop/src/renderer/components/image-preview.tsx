import { ImageOff, PenLine } from 'lucide-react'
import {
  createContext,
  isValidElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react'
import { createTranslator } from '../../shared/i18n/index.ts'
import { externalImageUrl, type OutputImage } from '../../shared/images.ts'
import { getLocaleState, useI18n } from '../i18n.tsx'
import { Dialog, DialogTrigger } from '../ui/dialog.tsx'
import { vela } from '../vela.ts'
import { AssistantImageContext } from './assistant-image-context.ts'
import { localFileDragProps } from './file-drag.ts'
import type { LoadImage } from './image-annotate-context.ts'
import { ImageAnnotateDialog } from './image-annotate-dialog.tsx'
import { styles } from './image-preview-styles.ts'
import {
  ImageViewerContent,
  type ViewerImage,
} from './image-viewer-content.tsx'

export type { LoadImage }

const SVG_EXT_RE = /\.svg(?:$|[?#])/i
const SVG_DATA_URL_RE = /^data:image\/svg\+xml\b/i

/** True when an attachment or image preview refers to an SVG (which cannot be raster-annotated). */
export function isSvgImageRef(
  name?: string | null,
  mimeType?: string | null,
  src?: string | null,
): boolean {
  if (mimeType?.toLowerCase().includes('image/svg+xml')) return true
  if (name && SVG_EXT_RE.test(name.trim())) return true
  if (src && SVG_DATA_URL_RE.test(src.trim())) return true
  return false
}

type OpenedImage = ViewerImage & {
  trigger: HTMLButtonElement
  initialSrc?: string
}
type OpenedImageEntry = OpenedImage & { openSeq: number }
type ImageScopeActions = {
  openViewer: (image: OpenedImage) => void
  openAnnotate: (image: OpenedImage) => void
}
const ImageViewerContext = createContext<ImageScopeActions | null>(null)

export function ImageViewerScope({
  children,
  focusTranscript,
}: {
  children: ReactNode
  focusTranscript: () => void
}) {
  const [image, setImage] = useState<OpenedImageEntry>()
  const [annotating, setAnnotating] = useState<OpenedImageEntry>()
  const openSeqRef = useRef(0)
  const lastImageRef = useRef<OpenedImageEntry | undefined>(undefined)
  const lastAnnotateRef = useRef<OpenedImageEntry | undefined>(undefined)
  const handoffToAnnotateRef = useRef(false)
  if (image) lastImageRef.current = image
  if (annotating) lastAnnotateRef.current = annotating
  const activeImage = image ?? lastImageRef.current
  const activeAnnotate = annotating ?? lastAnnotateRef.current

  const openViewer = useCallback((next: OpenedImage) => {
    setAnnotating(undefined)
    setImage({ ...next, openSeq: ++openSeqRef.current })
  }, [])
  const openAnnotate = useCallback((next: OpenedImage) => {
    setImage(undefined)
    setAnnotating({ ...next, openSeq: ++openSeqRef.current })
  }, [])
  const scopeActions = useRef<ImageScopeActions>({ openViewer, openAnnotate })
  scopeActions.current = { openViewer, openAnnotate }
  const stableActions = useCallback(
    () => ({
      openViewer: (next: OpenedImage) => scopeActions.current.openViewer(next),
      openAnnotate: (next: OpenedImage) =>
        scopeActions.current.openAnnotate(next),
    }),
    [],
  )
  const [actions] = useState(stableActions)

  const restoreFocus = useCallback(
    (trigger: HTMLButtonElement | undefined) => {
      if (trigger?.isConnected) trigger.focus({ preventScroll: true })
      else focusTranscript()
    },
    [focusTranscript],
  )

  return (
    <ImageViewerContext.Provider value={actions}>
      {children}
      <Dialog
        open={image !== undefined}
        onOpenChange={(open) => {
          if (!open) setImage(undefined)
        }}
      >
        <ImageViewerContent
          image={activeImage}
          openSeq={activeImage?.openSeq}
          onAnnotate={
            activeImage &&
            !isSvgImageRef(activeImage.name, undefined, activeImage.initialSrc)
              ? (loadedSrc) => {
                  handoffToAnnotateRef.current = true
                  setImage(undefined)
                  setAnnotating({
                    name: activeImage.name,
                    load: activeImage.load,
                    trigger: activeImage.trigger,
                    initialSrc: loadedSrc,
                    openSeq: ++openSeqRef.current,
                  })
                }
              : undefined
          }
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (handoffToAnnotateRef.current) {
              handoffToAnnotateRef.current = false
              return
            }
            restoreFocus(lastImageRef.current?.trigger)
          }}
        />
      </Dialog>
      <ImageAnnotateDialog
        key={activeAnnotate?.openSeq}
        open={annotating !== undefined}
        name={activeAnnotate?.name ?? ''}
        load={activeAnnotate?.load}
        initialSrc={activeAnnotate?.initialSrc}
        onOpenChange={(open) => {
          if (!open) setAnnotating(undefined)
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          restoreFocus(lastAnnotateRef.current?.trigger)
        }}
      />
    </ImageViewerContext.Provider>
  )
}

export function ImageViewer({
  name,
  load,
  className,
  ariaLabel,
  dataAttributes,
  localDragPath,
  children,
}: ViewerImage & {
  className?: string
  ariaLabel?: string
  dataAttributes?: Readonly<Record<string, string | undefined>>
  localDragPath?: string
  children: ReactNode
}) {
  const { t } = useI18n()
  const scope = useContext(ImageViewerContext)
  const [viewerOpen, setViewerOpen] = useState(false)
  const [annotateSrc, setAnnotateSrc] = useState<string | null>(null)
  const label = ariaLabel ?? t('chat.image.viewAria', { name })
  const dragProps = localFileDragProps(localDragPath)
  if (scope)
    return (
      <button
        className={className}
        type="button"
        aria-label={label}
        aria-haspopup="dialog"
        {...dataAttributes}
        {...dragProps}
        onClick={(event) =>
          scope.openViewer({ name, load, trigger: event.currentTarget })
        }
      >
        {children}
      </button>
    )
  return (
    <>
      <Dialog open={viewerOpen} onOpenChange={setViewerOpen}>
        <DialogTrigger
          className={className}
          type="button"
          aria-label={label}
          {...dataAttributes}
          {...dragProps}
        >
          {children}
        </DialogTrigger>
        <ImageViewerContent
          image={{ name, load }}
          onAnnotate={
            isSvgImageRef(name)
              ? undefined
              : (loadedSrc) => {
                  setViewerOpen(false)
                  setAnnotateSrc(loadedSrc)
                }
          }
        />
      </Dialog>
      <ImageAnnotateDialog
        open={annotateSrc !== null}
        name={name}
        load={load}
        initialSrc={annotateSrc ?? undefined}
        onOpenChange={(open) => {
          if (!open) setAnnotateSrc(null)
        }}
      />
    </>
  )
}

async function thumbnail(src: string) {
  const image = new Image()
  image.src = src
  await image.decode()
  const { naturalWidth: width, naturalHeight: height } = image
  const scale = Math.min(1, 480 / Math.max(width, height))
  if (scale === 1) return { src, width, height }
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const context = canvas.getContext('2d')
  if (!context)
    throw Error(
      createTranslator(getLocaleState().locale)(
        'chat.image.previewUnavailable',
      ),
    )
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  return { src: canvas.toDataURL('image/png'), width, height }
}

export function ImagePreview({
  name,
  load,
  previewLoad = load,
  refreshKey,
  onRetry,
  onUnavailable,
  width,
  height,
  retained,
  initialSrc,
  maxWidth = 320,
  missing,
  block = false,
  fallback,
  dataAttributes,
  localDragPath,
}: {
  name: string
  load?: LoadImage
  previewLoad?: LoadImage
  /** Optional revision token triggering silent in-place revalidation after initial load. */
  refreshKey?: string
  onRetry?: () => void
  onUnavailable?: () => void
  width?: number
  height?: number
  retained?: boolean
  initialSrc?: string | null
  maxWidth?: number
  missing?: string
  /** Render as a block-level grid (`display: grid`) instead of inline-grid inside prose. */
  block?: boolean
  /** Optional replacement element rendered instead of the unavailable status box. */
  fallback?: ReactNode
  dataAttributes?: Readonly<Record<string, string | undefined>>
  localDragPath?: string
}) {
  const { t } = useI18n()
  const scope = useContext(ImageViewerContext)
  const host = useRef<HTMLSpanElement>(null)
  const onUnavailableRef = useRef(onUnavailable)
  onUnavailableRef.current = onUnavailable
  const [preview, setPreview] = useState<string | null | undefined>(initialSrc)
  const [naturalRatio, setNaturalRatio] = useState<number>()
  const [localAnnotateOpen, setLocalAnnotateOpen] = useState(false)
  const prevRefreshKeyRef = useRef(refreshKey)
  const previewRef = useRef(preview)
  previewRef.current = preview

  useEffect(() => {
    if (!previewLoad || preview !== undefined || !host.current) return
    let active = true
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      observer.disconnect()
      void previewLoad()
        .then((src) => (src ? thumbnail(src) : undefined))
        .then(
          (image) => {
            if (!active) return
            if (image?.src) {
              if (image.width > 0 && image.height > 0) {
                setNaturalRatio(
                  Math.min(2.4, Math.max(0.55, image.width / image.height)),
                )
              }
              setPreview(image.src)
            } else {
              setPreview(null)
              onUnavailableRef.current?.()
            }
          },
          () => {
            if (!active) return
            setPreview(null)
            onUnavailableRef.current?.()
          },
        )
    })
    observer.observe(host.current!)
    return () => {
      active = false
      observer.disconnect()
    }
  }, [previewLoad, preview])

  // Silently refresh already-rendered thumbnails when `refreshKey` advances (e.g. file overwritten in place).
  useEffect(() => {
    if (prevRefreshKeyRef.current === refreshKey) return
    prevRefreshKeyRef.current = refreshKey
    if (!previewLoad || !previewRef.current) return
    let active = true
    void previewLoad()
      .then((src) => (src ? thumbnail(src) : undefined))
      .then(
        (image) => {
          if (!active || !image?.src) return
          if (image.width > 0 && image.height > 0) {
            setNaturalRatio(
              Math.min(2.4, Math.max(0.55, image.width / image.height)),
            )
          }
          setPreview((cur) => (cur === image.src ? cur : image.src))
        },
        () => {},
      )
    return () => {
      active = false
    }
  }, [refreshKey, previewLoad])

  if (fallback !== undefined && (!load || preview === null)) {
    return <>{fallback}</>
  }
  const ratio = width && height ? width / height : (naturalRatio ?? 4 / 3)
  return (
    <span
      ref={host}
      className={block ? styles.previewBlock : styles.preview}
      {...dataAttributes}
      style={{
        aspectRatio: ratio,
        width: Math.min(maxWidth, Math.max(96, 210 * ratio)),
      }}
    >
      {preview && load ? (
        <>
          <ImageViewer
            name={name}
            load={load}
            className={styles.previewButton}
            localDragPath={localDragPath}
          >
            <img
              src={preview}
              alt={name}
              decoding="async"
              onError={() => {
                setPreview(null)
                onUnavailableRef.current?.()
              }}
            />
          </ImageViewer>
          {!isSvgImageRef(name, undefined, preview) ? (
            <>
              <button
                type="button"
                className={styles.annotatePill}
                data-image-annotate="true"
                data-annotate-label={t('chat.image.annotate')}
                aria-label={t('chat.image.annotateAria', { name })}
                title={t('chat.image.annotate')}
                onClick={(event) => {
                  event.stopPropagation()
                  if (scope) {
                    scope.openAnnotate({
                      name,
                      load,
                      trigger: event.currentTarget,
                    })
                  } else {
                    setLocalAnnotateOpen(true)
                  }
                }}
              >
                <PenLine size={11} aria-hidden="true" />
              </button>
              {!scope ? (
                <ImageAnnotateDialog
                  open={localAnnotateOpen}
                  name={name}
                  load={load}
                  onOpenChange={setLocalAnnotateOpen}
                />
              ) : null}
            </>
          ) : null}
        </>
      ) : !load || preview === null ? (
        <span role="status">
          {missing ?? t('chat.image.unavailable')}{' '}
          {load && (
            <button
              type="button"
              onClick={onRetry ?? (() => setPreview(undefined))}
            >
              {t('common.action.retry')}
            </button>
          )}
        </span>
      ) : (
        <span role="status">{t('chat.image.loading')}</span>
      )}
      {retained && preview && <small>{t('chat.image.retained')}</small>}
    </span>
  )
}

export function TranscriptImage({
  sessionId,
  image,
  maxWidth,
}: {
  sessionId: string
  image: OutputImage
  maxWidth?: number
}) {
  const ref = image.ref
  const readOutputImage = vela?.readOutputImage
  return (
    <ImagePreview
      {...image}
      maxWidth={maxWidth}
      key={JSON.stringify([sessionId, ref])}
      load={
        ref && readOutputImage
          ? () => readOutputImage({ sessionId, ref })
          : undefined
      }
      previewLoad={
        ref && readOutputImage
          ? () => readOutputImage({ sessionId, ref, thumbnail: true })
          : undefined
      }
    />
  )
}

function basenameOfPath(filePath: string, fallback: string): string {
  const slash = filePath.lastIndexOf('/')
  return (slash >= 0 ? filePath.slice(slash + 1) : filePath) || fallback
}

function extractNodeText(node: ReactNode): string {
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractNodeText).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractNodeText(node.props.children)
  }
  return ''
}

function useAssistantImageLoaders(path: string) {
  const ctx = useContext(AssistantImageContext)
  const previewLoad = useCallback(
    () =>
      ctx?.readImage(path, { thumbnail: true }) ?? Promise.resolve(undefined),
    [ctx, path],
  )
  const load = useCallback(
    () => ctx?.readImage(path) ?? Promise.resolve(undefined),
    [ctx, path],
  )
  return {
    ctx,
    scopePathKey: `${ctx?.scopeKey ?? ''}\0${path}`,
    refreshKey: ctx?.refreshKey,
    previewLoad,
    load,
  }
}

export function LocalMarkdownImage({
  path,
  alt,
  block = false,
  initialPreview,
}: {
  path: string
  alt?: string
  block?: boolean
  initialPreview?: string | null
}) {
  const { t } = useI18n()
  const { ctx, scopePathKey, refreshKey, previewLoad, load } =
    useAssistantImageLoaders(path)
  if (!ctx) return alt ? <span>{alt}</span> : null
  const name = alt?.trim() || basenameOfPath(path, t('chat.image.fallbackName'))
  const fallbackNode = !block ? (
    <span
      data-assistant-image-fallback="true"
      className="inline-flex max-w-full items-center gap-2 rounded-[var(--vela-radius-md)] border border-hairline bg-surface-subtle px-2.5 py-1.5 text-[12px] text-muted"
      title={path}
    >
      <ImageOff
        size={14}
        className="flex-none text-subtle"
        aria-hidden="true"
      />
      <span className="truncate font-medium text-ink">{name}</span>
      <span className="flex-none text-[11px] text-subtle">
        {t('chat.image.unavailable')}
      </span>
    </span>
  ) : alt ? (
    <span>{alt}</span>
  ) : null
  return (
    <ImagePreview
      key={scopePathKey}
      name={name}
      maxWidth={360}
      block={block}
      initialSrc={initialPreview}
      refreshKey={refreshKey}
      previewLoad={previewLoad}
      load={load}
      fallback={fallbackNode}
      dataAttributes={{ 'data-assistant-image': 'true' }}
    />
  )
}

export function InlineLocalMarkdownImageLink({
  path,
  unavailable = false,
  children,
}: {
  path: string
  unavailable?: boolean
  children: ReactNode
}) {
  const { t } = useI18n()
  const { ctx, load } = useAssistantImageLoaders(path)
  if (!ctx || unavailable) return <>{children}</>
  const name =
    extractNodeText(children).trim() ||
    basenameOfPath(path, t('chat.image.fallbackName'))
  return (
    <ImageViewer
      name={name}
      load={load}
      className={styles.inlineLink}
      ariaLabel={t('chat.image.openAria', { name })}
      dataAttributes={{ 'data-assistant-image-inline-link': 'true' }}
    >
      {children}
    </ImageViewer>
  )
}

export function LocalMarkdownImageLink({
  path,
  label,
  hideOnUnavailable = false,
  onUnavailable,
  children,
}: {
  path: string
  label?: string
  hideOnUnavailable?: boolean
  onUnavailable?: () => void
  children?: ReactNode
}) {
  const { t } = useI18n()
  const { ctx, scopePathKey, refreshKey, previewLoad, load } =
    useAssistantImageLoaders(path)
  const [unavailableKey, setUnavailableKey] = useState<string | null>(null)
  const markUnavailable = useCallback(() => {
    setUnavailableKey(scopePathKey)
    onUnavailable?.()
  }, [scopePathKey, onUnavailable])

  if (!ctx || unavailableKey === scopePathKey) {
    return hideOnUnavailable ? null : (children ?? null)
  }
  const name =
    label?.trim() ||
    extractNodeText(children).trim() ||
    basenameOfPath(path, t('chat.image.fallbackName'))
  return (
    <span className={styles.localLink} data-assistant-image-link="true">
      <ImagePreview
        key={scopePathKey}
        name={name}
        maxWidth={280}
        refreshKey={refreshKey}
        previewLoad={previewLoad}
        load={load}
        onUnavailable={markUnavailable}
        fallback={hideOnUnavailable ? null : children}
        dataAttributes={{ 'data-assistant-image': 'true' }}
      />
      <span className={styles.localLinkCaption}>{name}</span>
    </span>
  )
}

export function AssistantImageStrip({
  items,
  unavailablePaths,
  onUnavailablePath,
}: {
  items: readonly { path: string; label: string }[]
  unavailablePaths: ReadonlySet<string>
  onUnavailablePath: (path: string) => void
}) {
  const ctx = useContext(AssistantImageContext)
  if (!ctx || items.length === 0) return null
  const visible = items.filter((item) => !unavailablePaths.has(item.path))
  if (visible.length === 0) return null
  return (
    <div className={styles.localLinkStrip} data-assistant-image-strip="true">
      {visible.map((item) => (
        <LocalMarkdownImageLink
          key={item.path}
          path={item.path}
          label={item.label}
          hideOnUnavailable
          onUnavailable={() => onUnavailablePath(item.path)}
        />
      ))}
    </div>
  )
}

export function MarkdownImage({
  src,
  alt,
  block = false,
}: {
  src?: string
  alt?: string
  block?: boolean
}) {
  const { t } = useI18n()
  const url = externalImageUrl(src ?? '')
  const [loaded, setLoaded] = useState<{ url: string; data: string }>()
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  if (!url) return alt ? <span>{alt}</span> : null
  const href = url.href
  const name = alt || t('chat.image.externalDefault')
  const requestImage = () => {
    setLoaded(undefined)
    setPending(true)
    setFailed(false)
    void vela
      .loadExternalImage(href)
      .then(
        (data) => setLoaded({ url: href, data }),
        () => setFailed(true),
      )
      .finally(() => setPending(false))
  }
  if (loaded?.url === href)
    return (
      <ImagePreview
        name={name}
        block={block}
        load={async () => loaded.data}
        onRetry={requestImage}
      />
    )
  const loadFromHost = t('chat.image.loadFromHost', { host: url.host })
  return (
    <span className={styles.external}>
      <button
        type="button"
        disabled={pending}
        aria-label={loadFromHost}
        onClick={requestImage}
      >
        {pending ? t('chat.image.loading') : loadFromHost}
      </button>
      {failed && <span role="status">{t('chat.image.loadError')}</span>}
    </span>
  )
}
