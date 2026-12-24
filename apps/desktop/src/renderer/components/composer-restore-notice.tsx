import { FileText, X } from 'lucide-react'
import { useI18n } from '../i18n.tsx'
import { styles } from './composer-restore-notice-styles.ts'

/** Dismissible notice listing attachments dropped when a normal restart restored only draft text. */
export function ComposerRestoreNotice({
  names,
  onDismiss,
}: {
  names: readonly string[]
  onDismiss: () => void
}) {
  const { locale, t } = useI18n()
  if (names.length === 0) return null
  const formatted = new Intl.ListFormat(locale, {
    style: 'long',
    type: 'conjunction',
  }).format(names)
  const label = t('chat.composer.restoreNotice.dismiss')
  return (
    <section
      className={styles.notice}
      role="status"
      data-composer-restore-notice="true"
    >
      <FileText size={13} aria-hidden="true" className={styles.icon} />
      <span className={styles.text}>
        {t('chat.composer.restoreNotice.attachments', {
          count: names.length,
          names: formatted,
        })}
      </span>
      <button
        type="button"
        className={styles.close}
        aria-label={label}
        title={label}
        onClick={onDismiss}
      >
        <X size={13} aria-hidden="true" />
      </button>
    </section>
  )
}
