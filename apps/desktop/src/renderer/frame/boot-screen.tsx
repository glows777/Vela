import { styles } from '../app-styles.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { Wordmark } from './wordmark.tsx'

export function BootScreen({
  error,
  onRetry,
}: {
  error?: string
  onRetry: () => void
}) {
  const { t } = useI18n()
  if (error) {
    return (
      <main className={styles.hostError}>
        <Wordmark heading />
        <p role="alert">{error}</p>
        <p className={styles.hint}>{t('nav.boot.errorHint')}</p>
        <div>
          <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
            {t('common.action.retry')}
          </Button>
        </div>
      </main>
    )
  }
  return (
    <main className={styles.hostError} aria-busy="true">
      <Wordmark heading />
      <p className={styles.hint}>{t('nav.boot.connecting')}</p>
    </main>
  )
}
