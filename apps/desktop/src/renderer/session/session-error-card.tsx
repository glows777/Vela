import { useEffect, useRef, useState } from 'react'
import { isKeyError } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { vela } from '../vela.ts'
import { styles } from './session-view-styles.ts'

const SUMMARY_MAX_LINES = 3
const SUMMARY_MAX_CHARS = 240

function summarizeErrorMessage(
  message: string,
  unknownFallback: string,
): {
  summary: string
  hasDetails: boolean
} {
  const trimmed = message.trim()
  if (!trimmed) return { summary: unknownFallback, hasDetails: false }
  const lines = trimmed.split(/\r?\n/)
  if (
    lines.length <= SUMMARY_MAX_LINES &&
    trimmed.length <= SUMMARY_MAX_CHARS
  ) {
    return { summary: trimmed, hasDetails: false }
  }
  const head = lines.slice(0, SUMMARY_MAX_LINES).join('\n')
  const clipped =
    head.length > SUMMARY_MAX_CHARS
      ? `${head.slice(0, SUMMARY_MAX_CHARS).trimEnd()}…`
      : `${head}…`
  return { summary: clipped, hasDetails: true }
}

function formatErrorHint(hint?: string): string | undefined {
  const trimmed = hint?.trim()
  if (!trimmed || /\bcheck the error above\b/i.test(trimmed)) return undefined
  return trimmed
}

/** Compact D1 left-accent error strip shown when a session stops due to an error or key issue. */
export function SessionErrorCard({
  message,
  hint,
  errorKind,
  retrying = false,
  onUpdateKey,
  onRetry,
  onDismiss,
}: {
  message: string
  hint?: string
  errorKind?: string
  retrying?: boolean
  onUpdateKey?: () => void
  onRetry?: () => void
  onDismiss?: () => void
}) {
  const { t } = useI18n()
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>(
    'idle',
  )
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  useEffect(() => {
    void message
    if (resetTimer.current) {
      clearTimeout(resetTimer.current)
      resetTimer.current = undefined
    }
    setCopyState('idle')
  }, [message])

  useEffect(() => {
    return () => {
      if (resetTimer.current) clearTimeout(resetTimer.current)
    }
  }, [])

  const keyIssue = isKeyError(message, errorKind)
  const { summary, hasDetails } = summarizeErrorMessage(
    message,
    t('chat.error.unknown'),
  )
  const detailHint = formatErrorHint(hint)

  const handleCopy = () => {
    if (resetTimer.current) clearTimeout(resetTimer.current)
    void vela.copyMessageCode(message.replace(/\n$/, '')).then(
      () => {
        setCopyState('copied')
        resetTimer.current = setTimeout(() => setCopyState('idle'), 1800)
      },
      () => {
        setCopyState('error')
        resetTimer.current = setTimeout(() => setCopyState('idle'), 2200)
      },
    )
  }

  const copyLabel =
    copyState === 'copied'
      ? t('common.action.copied')
      : copyState === 'error'
        ? t('common.action.copyFailed')
        : t('common.action.copy')

  return (
    <section className={styles.errorCard} role="alert">
      <div className={styles.errorMain}>
        <div className={styles.errorHead}>
          <h3 className={styles.errorTitle}>{t('chat.error.stoppedTitle')}</h3>
          {keyIssue ? (
            <span className={styles.errorLabel}>
              {t('chat.error.modelError')}
            </span>
          ) : null}
        </div>
        <p className={styles.errorMessage}>{summary}</p>
        {detailHint ? <p className={styles.errorText}>{detailHint}</p> : null}
        {hasDetails ? (
          <details className={styles.errorDetails}>
            <summary className={styles.errorText}>
              {t('chat.error.technicalDetails')}
            </summary>
            <pre className={styles.raw}>{message}</pre>
          </details>
        ) : null}
      </div>
      <div className={styles.errorActions}>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className={styles.errorActionQuiet}
          onClick={handleCopy}
        >
          {copyLabel}
        </Button>
        {onDismiss ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className={styles.errorActionQuiet}
            onClick={onDismiss}
          >
            {t('common.action.dismiss')}
          </Button>
        ) : null}
        {keyIssue && onUpdateKey ? (
          <Button
            type="button"
            size="sm"
            variant="primary"
            onClick={onUpdateKey}
          >
            {t('chat.error.updateKey')}
          </Button>
        ) : null}
        {onRetry ? (
          <Button
            type="button"
            size="sm"
            variant={keyIssue && onUpdateKey ? 'secondary' : 'primary'}
            className={
              keyIssue && onUpdateKey ? styles.errorActionQuiet : undefined
            }
            disabled={retrying}
            onClick={onRetry}
          >
            {t('common.action.retry')}
          </Button>
        ) : null}
      </div>
    </section>
  )
}
