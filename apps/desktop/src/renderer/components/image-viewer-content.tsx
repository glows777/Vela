import { useCallback } from 'react'
import {
  clampSuggestedFilename,
  parseDataUrlBase64,
  rasterizeImageUrlToPngBase64,
} from '../artifacts/media-export.ts'
import { useI18n } from '../i18n.tsx'
import { DialogContent, type DialogContentProps } from '../ui/dialog.tsx'
import { vela } from '../vela.ts'
import { type LoadImage, useAsyncImageSrc } from './image-annotate-context.ts'
import { styles } from './image-preview-styles.ts'
import { PanZoomCanvas, useNaturalImageSize } from './pan-zoom-canvas.tsx'

export type ViewerImage = { name: string; load: LoadImage }

function isSvgViewerImage(name: string, src?: string | null): boolean {
  return (
    /\.svg(?:$|[?#])/i.test(name.trim()) ||
    Boolean(src && /^data:image\/svg\+xml\b/i.test(src.trim()))
  )
}

function FullImage({
  name,
  load,
  onAnnotate,
}: {
  name: string
  load: LoadImage
  onAnnotate?: (loadedSrc: string) => void
}) {
  const { t } = useI18n()
  const [src, setSrc] = useAsyncImageSrc(load)
  const { naturalSize, onImageLoad } = useNaturalImageSize(src)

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
        onAnnotate={
          onAnnotate && !isSvgViewerImage(name, src)
            ? () => onAnnotate(src)
            : undefined
        }
        annotateLabel={t('chat.image.annotate')}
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

export function ImageViewerContent({
  image,
  openSeq,
  onAnnotate,
  onCloseAutoFocus,
}: {
  image?: ViewerImage
  openSeq?: number
  onAnnotate?: (loadedSrc: string) => void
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
          onAnnotate={onAnnotate}
        />
      )}
    </DialogContent>
  )
}
