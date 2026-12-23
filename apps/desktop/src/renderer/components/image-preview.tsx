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
import {
  clampSuggestedFilename,
  parseDataUrlBase64,
  rasterizeImageUrlToPngBase64,
} from '../artifacts/media-export.ts'
import { getLocaleState, useI18n } from '../i18n.tsx'
import {
  Dialog,
  DialogContent,
  type DialogContentProps,
  DialogTrigger,
} from '../ui/dialog.tsx'
import { vela } from '../vela.ts'
import { AssistantImageContext } from './assistant-image-context.ts'
import { styles } from './image-preview-styles.ts'
import { PanZoomCanvas, useNaturalImageSize } from './pan-zoom-canvas.tsx'

export type LoadImage = () => Promise<string | undefined>

function FullImage({ name, load }: { name: string; load: LoadImage }) {
  const { t } = useI18n()
  const [src, setSrc] = useState<string | null>()
  const { naturalSize, onImageLoad } = useNaturalImageSize(src)

  useEffect(() => {
    if (src !== undefined) return
    let active = true
    void load().then(
      (value) => {
        if (active) setSrc(value ?? null)
      },
      () => {
        if (active) setSrc(null)
      },
    )
    return () => {
      active = false
    }
  }, [load, src])

  const handleCopyImage = useCallback(async () => {
    if (!src) return
    const bridge = vela?.artifacts
    if (typeof bridge?.copyImage !== 'function') {
      throw new Error(t('artifacts.error.previewServiceUnavailable'))
    }
    const pngBase64 = await rasterizeImageUrlToPngBase64(src)
    await bridge.copyImage({ pngBase64 })
  }, [src, t])

  const handleSaveAs = useCallback(async () => {
    if (!src) return false
    const bridge = vela?.artifacts
    if (typeof bridge?.saveFile !== 'function') {
      throw new Error(t('artifacts.error.previewServiceUnavailable'))
    }
    const suggestedName = clampSuggestedFilename(name, 'image')
    const parsed = parseDataUrlBase64(src)
    if (parsed) {
      const res = await bridge.saveFile({
        suggestedName,
        dataBase64: parsed.base64,
        mime: parsed.mime,
      })
      return res.saved
    }
    const pngBase64 = await rasterizeImageUrlToPngBase64(src)
    const res = await bridge.saveFile({
      suggestedName,
      dataBase64: pngBase64,
      mime: 'image/png',
    })
    return res.saved
  }, [name, src, t])

  if (src) {
    return (
      <PanZoomCanvas
        contentSize={naturalSize}
        resetKey={src}
        surfaceClassName="bg-canvas"
        allowCheckerboard
        onCopyImage={handleCopyImage}
        onSaveAs={handleSaveAs}
        ariaLabel={name}
        className="flex-1 min-h-0 rounded-inner border border-hairline"
      >
        <img
          className={styles.full}
          src={src}
          alt={name}
          draggable={false}
          onLoad={onImageLoad}
          style={
            naturalSize
              ? { width: naturalSize.width, height: naturalSize.height }
              : undefined
          }
          onError={() => setSrc(null)}
        />
      </PanZoomCanvas>
    )
  }
  if (src === null)
    return (
      <div className={styles.viewerStatus}>
        <span role="status">
          {t('chat.image.unavailable')}{' '}
          <button type="button" onClick={() => setSrc(undefined)}>
            {t('common.action.retry')}
          </button>
        </span>
      </div>
    )
  return (
    <div className={styles.viewerStatus}>
      <span role="status">{t('chat.image.loading')}</span>
    </div>
  )
}

type ViewerImage = { name: string; load: LoadImage }
type OpenedImage = ViewerImage & { trigger: HTMLButtonElement }
type OpenedImageEntry = OpenedImage & { openSeq: number }
const ImageViewerContext = createContext<((image: OpenedImage) => void) | null>(
  null,
)

function ImageViewerContent({
  image,
  openSeq,
  onCloseAutoFocus,
}: {
  image?: ViewerImage
  openSeq?: number
  onCloseAutoFocus?: DialogContentProps['onCloseAutoFocus']
}) {
  return (
    <DialogContent
      className={styles.viewer}
      bodyClassName="flex-1 min-h-0 overflow-hidden"
      title={image?.name ?? ''}
      aria-describedby={undefined}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {image && (
        <FullImage
          key={openSeq ?? image.name}
          name={image.name}
          load={image.load}
        />
      )}
    </DialogContent>
  )
}

export function ImageViewerScope({
  children,
  focusTranscript,
}: {
  children: ReactNode
  focusTranscript: () => void
}) {
  const [image, setImage] = useState<OpenedImageEntry>()
  const openSeqRef = useRef(0)
  const lastImageRef = useRef<OpenedImageEntry | undefined>(undefined)
  if (image) lastImageRef.current = image
  const activeImage = image ?? lastImageRef.current
  const openImage = useCallback((next: OpenedImage) => {
    setImage({ ...next, openSeq: ++openSeqRef.current })
  }, [])
  return (
    <ImageViewerContext.Provider value={openImage}>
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
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            const trigger = lastImageRef.current?.trigger
            if (trigger?.isConnected) trigger.focus({ preventScroll: true })
            else focusTranscript()
          }}
        />
      </Dialog>
    </ImageViewerContext.Provider>
  )
}

export function ImageViewer({
  name,
  load,
  className,
  ariaLabel,
  dataAttributes,
  children,
}: ViewerImage & {
  className?: string
  ariaLabel?: string
  dataAttributes?: Readonly<Record<string, string | undefined>>
  children: ReactNode
}) {
  const { t } = useI18n()
  const openImage = useContext(ImageViewerContext)
  const label = ariaLabel ?? t('chat.image.viewAria', { name })
  if (openImage)
    return (
      <button
        className={className}
        type="button"
        aria-label={label}
        aria-haspopup="dialog"
        {...dataAttributes}
        onClick={(event) =>
          openImage({ name, load, trigger: event.currentTarget })
        }
      >
        {children}
      </button>
    )
  return (
    <Dialog>
      <DialogTrigger
        className={className}
        type="button"
        aria-label={label}
        {...dataAttributes}
      >
        {children}
      </DialogTrigger>
      <ImageViewerContent image={{ name, load }} />
    </Dialog>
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
}: {
  name: string
  load?: LoadImage
  previewLoad?: LoadImage
  onRetry?: () => void
  onUnavailable?: () => void
  width?: number
  height?: number
  retained?: boolean
  initialSrc?: string
  maxWidth?: number
  missing?: string
  /** Render as a block-level grid (`display: grid`) instead of inline-grid inside prose. */
  block?: boolean
  /** Optional replacement element rendered instead of the unavailable status box. */
  fallback?: ReactNode
  dataAttributes?: Readonly<Record<string, string | undefined>>
}) {
  const { t } = useI18n()
  const host = useRef<HTMLSpanElement>(null)
  const onUnavailableRef = useRef(onUnavailable)
  onUnavailableRef.current = onUnavailable
  const [preview, setPreview] = useState<string | null | undefined>(initialSrc)
  const [naturalRatio, setNaturalRatio] = useState<number>()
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
        <ImageViewer name={name} load={load} className={styles.previewButton}>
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
}: {
  sessionId: string
  image: OutputImage
}) {
  const ref = image.ref
  return (
    <ImagePreview
      {...image}
      key={JSON.stringify([sessionId, ref])}
      load={ref ? () => vela.readOutputImage({ sessionId, ref }) : undefined}
      previewLoad={
        ref
          ? () => vela.readOutputImage({ sessionId, ref, thumbnail: true })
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
    previewLoad,
    load,
  }
}

export function LocalMarkdownImage({
  path,
  alt,
  block = false,
}: {
  path: string
  alt?: string
  block?: boolean
}) {
  const { t } = useI18n()
  const { ctx, scopePathKey, previewLoad, load } =
    useAssistantImageLoaders(path)
  if (!ctx) return alt ? <span>{alt}</span> : null
  const name = alt?.trim() || basenameOfPath(path, t('chat.image.fallbackName'))
  return (
    <ImagePreview
      key={scopePathKey}
      name={name}
      maxWidth={360}
      block={block}
      previewLoad={previewLoad}
      load={load}
      fallback={alt ? <span>{alt}</span> : null}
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
  const { ctx, scopePathKey, previewLoad, load } =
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
