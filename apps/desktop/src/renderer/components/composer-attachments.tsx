import { FileText, Image, PenLine, RotateCw, X } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { useState } from 'react'
import type { ComposerAttachment } from '../../shared/bridge.ts'
import { useI18n } from '../i18n.tsx'
import { velaMotion } from '../ui/motion.ts'
import { vela } from '../vela.ts'
import { styles } from './composer-styles.ts'
import type { DraftFile } from './draft-files.ts'
import { ImageAnnotateDialog } from './image-annotate-dialog.tsx'
import { ImageViewer, isSvgImageRef } from './image-preview.tsx'

export const chooseDesktopFiles = () => vela.chooseFiles()

function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Animated attachment thumbnail/chip strip rendered inside `<Composer />`. */
export function ComposerAttachmentStrip({
  draftKey,
  attachments,
  reduced,
  onExitComplete,
  onRetry,
  onRemove,
  onReplace,
}: {
  draftKey: string
  attachments: readonly DraftFile[]
  reduced: boolean
  onExitComplete: () => void
  onRetry: (file: DraftFile) => void
  onRemove: (file: DraftFile) => void
  onReplace?: (file: DraftFile, next: ComposerAttachment) => void
}) {
  const { t } = useI18n()
  const [annotating, setAnnotating] = useState<{
    file: DraftFile
    src: string
    seq: number
  } | null>(null)
  return (
    <motion.div
      className="overflow-hidden"
      initial={reduced ? false : { height: 0, opacity: 0 }}
      animate={{ height: 'auto', opacity: 1 }}
      transition={
        reduced
          ? velaMotion.instant
          : { duration: 0.2, ease: [...velaMotion.ease.out] }
      }
    >
      <ul
        className={styles.attachStrip}
        aria-label={t('chat.composer.attachmentsAria')}
      >
        <AnimatePresence initial={false} onExitComplete={onExitComplete}>
          {attachments.map((att) => {
            const imageSrc =
              att.image && att.ready?.dataBase64
                ? `data:${att.ready.mimeType || 'image/png'};base64,${att.ready.dataBase64}`
                : undefined
            return (
              <motion.li
                key={att.id}
                layout={reduced ? false : 'position'}
                className={styles.attachChip}
                data-image={att.image || undefined}
                data-attachment-id={att.id}
                title={att.error || att.name}
                initial={reduced ? false : { opacity: 0, scale: 0.92, y: 4 }}
                animate={{
                  opacity: 1,
                  scale: 1,
                  y: 0,
                  pointerEvents: 'unset',
                }}
                exit={
                  reduced || att.read === chooseDesktopFiles
                    ? undefined
                    : {
                        opacity: 0,
                        scale: 0.9,
                        pointerEvents: 'none',
                        transition: { duration: 0.11 },
                      }
                }
                transition={
                  reduced ? velaMotion.instant : velaMotion.spring.snappy
                }
              >
                {imageSrc ? (
                  <div className="relative flex flex-none items-center">
                    <ImageViewer
                      key={`${draftKey}:${att.id}:${att.ready?.size ?? 0}`}
                      name={att.name}
                      className={styles.thumbnailButton}
                      load={async () => imageSrc}
                    >
                      <img
                        className={styles.thumbnail}
                        alt={att.name}
                        src={imageSrc}
                      />
                    </ImageViewer>
                  </div>
                ) : att.image ? (
                  <Image size={12} aria-hidden="true" />
                ) : (
                  <FileText size={12} aria-hidden="true" />
                )}
                <span className={styles.attachName}>{att.name}</span>
                <span
                  className={styles.attachSize}
                  role={att.error ? 'alert' : undefined}
                >
                  {att.error
                    ? att.read
                      ? t('chat.composer.readFailed')
                      : att.error
                    : att.ready
                      ? formatAttachmentSize(att.ready.size)
                      : t('chat.composer.reading')}
                </span>
                {imageSrc &&
                onReplace &&
                !isSvgImageRef(att.name, att.ready?.mimeType, imageSrc) ? (
                  <button
                    type="button"
                    className={styles.attachAnnotate}
                    data-composer-annotate={att.id}
                    aria-label={t('chat.image.annotateAria', {
                      name: att.name,
                    })}
                    title={t('chat.image.annotate')}
                    onClick={() =>
                      setAnnotating((prev) => ({
                        file: att,
                        src: imageSrc,
                        seq: (prev?.seq ?? 0) + 1,
                      }))
                    }
                  >
                    <PenLine size={11} aria-hidden="true" />
                  </button>
                ) : null}
                {att.error && att.read && (
                  <button
                    type="button"
                    className={styles.attachRemove}
                    aria-label={t('chat.composer.retryAttachment', {
                      name: att.name,
                    })}
                    onClick={() => onRetry(att)}
                  >
                    <RotateCw size={13} aria-hidden="true" />
                  </button>
                )}
                <button
                  type="button"
                  className={styles.attachRemove}
                  aria-label={t('chat.composer.removeAttachment', {
                    name: att.name,
                  })}
                  onClick={() => onRemove(att)}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </motion.li>
            )
          })}
        </AnimatePresence>
      </ul>
      <ImageAnnotateDialog
        key={annotating?.seq ?? 0}
        open={annotating !== null}
        name={annotating?.file.name ?? ''}
        initialSrc={annotating?.src}
        applyLabel={t('chat.annotate.replaceAttachment')}
        onApply={
          annotating && onReplace
            ? (next) => {
                onReplace(annotating.file, next)
                setAnnotating(null)
              }
            : undefined
        }
        onOpenChange={(open) => {
          if (!open) setAnnotating(null)
        }}
      />
    </motion.div>
  )
}
