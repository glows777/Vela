import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react'
import { externalImageUrl, type OutputImage } from '../../shared/images.ts'
import {
  Dialog,
  DialogContent,
  type DialogContentProps,
  DialogTrigger,
} from '../ui/dialog.tsx'
import { vela } from '../vela.ts'
import { styles } from './image-preview-styles.ts'

export type LoadImage = () => Promise<string | undefined>

function FullImage({ name, load }: { name: string; load: LoadImage }) {
  const [src, setSrc] = useState<string | null>()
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
  if (src)
    return (
      <img
        className={styles.full}
        src={src}
        alt={name}
        onError={() => setSrc(null)}
      />
    )
  if (src === null)
    return (
      <span role="status">
        Image unavailable{' '}
        <button type="button" onClick={() => setSrc(undefined)}>
          Retry
        </button>
      </span>
    )
  return <span role="status">Loading image…</span>
}

type ViewerImage = { name: string; load: LoadImage }
type OpenedImage = ViewerImage & { trigger: HTMLButtonElement }
const ImageViewerContext = createContext<((image: OpenedImage) => void) | null>(
  null,
)

function ImageViewerContent({
  image,
  onCloseAutoFocus,
}: {
  image?: ViewerImage
  onCloseAutoFocus?: DialogContentProps['onCloseAutoFocus']
}) {
  return (
    <DialogContent
      className={styles.viewer}
      title={image?.name ?? ''}
      aria-describedby={undefined}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {image && <FullImage name={image.name} load={image.load} />}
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
  const [image, setImage] = useState<OpenedImage>()
  return (
    <ImageViewerContext.Provider value={setImage}>
      {children}
      <Dialog
        open={image !== undefined}
        onOpenChange={(open) => {
          if (!open) setImage(undefined)
        }}
      >
        <ImageViewerContent
          image={image}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (image?.trigger.isConnected)
              image.trigger.focus({ preventScroll: true })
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
  children,
}: ViewerImage & {
  className?: string
  children: ReactNode
}) {
  const openImage = useContext(ImageViewerContext)
  if (openImage)
    return (
      <button
        className={className}
        type="button"
        aria-label={`View ${name}`}
        aria-haspopup="dialog"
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
        aria-label={`View ${name}`}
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
  if (!context) throw Error('Image preview is unavailable.')
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  return { src: canvas.toDataURL('image/png'), width, height }
}

export function ImagePreview({
  name,
  load,
  previewLoad = load,
  onRetry,
  width,
  height,
  retained,
  initialSrc,
  maxWidth = 320,
  missing = 'Image unavailable',
}: {
  name: string
  load?: LoadImage
  previewLoad?: LoadImage
  onRetry?: () => void
  width?: number
  height?: number
  retained?: boolean
  initialSrc?: string
  maxWidth?: number
  missing?: string
}) {
  const host = useRef<HTMLSpanElement>(null)
  const [preview, setPreview] = useState<string | null | undefined>(initialSrc)
  useEffect(() => {
    if (!previewLoad || preview !== undefined) return
    let active = true
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      observer.disconnect()
      void previewLoad()
        .then((src) => (src ? thumbnail(src) : undefined))
        .then(
          (image) => {
            if (active) setPreview(image?.src ?? null)
          },
          () => {
            if (active) setPreview(null)
          },
        )
    })
    observer.observe(host.current!)
    return () => {
      active = false
      observer.disconnect()
    }
  }, [previewLoad, preview])
  const ratio = width && height ? width / height : 4 / 3
  return (
    <span
      ref={host}
      className={styles.preview}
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
            onError={() => setPreview(null)}
          />
        </ImageViewer>
      ) : !load || preview === null ? (
        <span role="status">
          {missing}{' '}
          {load && (
            <button
              type="button"
              onClick={onRetry ?? (() => setPreview(undefined))}
            >
              Retry
            </button>
          )}
        </span>
      ) : (
        <span role="status">Loading image…</span>
      )}
      {retained && preview && <small>Retained version</small>}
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

export function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const url = externalImageUrl(src ?? '')
  const [loaded, setLoaded] = useState<{ url: string; data: string }>()
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  if (!url) return alt ? <span>{alt}</span> : null
  const href = url.href
  const name = alt || 'External image'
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
        load={async () => loaded.data}
        onRetry={requestImage}
      />
    )
  return (
    <span className={styles.external}>
      <button
        type="button"
        disabled={pending}
        aria-label={`Load image from ${url.host}`}
        onClick={requestImage}
      >
        {pending ? 'Loading image…' : `Load image from ${url.host}`}
      </button>
      {failed && <span role="status">Image could not be loaded</span>}
    </span>
  )
}
