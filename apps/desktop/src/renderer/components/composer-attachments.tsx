import { FileText, Image, RotateCw, X } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { useI18n } from '../i18n.tsx'
import { chooseDesktopFiles } from '../owner-api.ts'
import { velaMotion } from '../ui/motion.ts'
import { styles } from './composer-styles.ts'
import type { DraftFile } from './draft-files.ts'
import { ImageViewer } from './image-preview.tsx'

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
}: {
  draftKey: string
  attachments: readonly DraftFile[]
  reduced: boolean
  onExitComplete: () => void
  onRetry: (file: DraftFile) => void
  onRemove: (file: DraftFile) => void
}) {
  const { t } = useI18n()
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
          {attachments.map((att) => (
            <motion.li
              key={att.id}
              layout={reduced ? false : 'position'}
              className={styles.attachChip}
              data-image={att.image || undefined}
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
              {att.image && att.ready?.dataBase64 ? (
                <ImageViewer
                  key={draftKey}
                  name={att.name}
                  className={styles.thumbnailButton}
                  load={async () =>
                    `data:${att.ready?.mimeType};base64,${att.ready?.dataBase64}`
                  }
                >
                  <img
                    className={styles.thumbnail}
                    alt={att.name}
                    src={`data:${att.ready.mimeType};base64,${att.ready.dataBase64}`}
                  />
                </ImageViewer>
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
          ))}
        </AnimatePresence>
      </ul>
    </motion.div>
  )
}
