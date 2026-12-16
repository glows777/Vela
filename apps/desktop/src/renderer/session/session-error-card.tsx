import { useEffect, useRef, useState } from 'react'
import { isKeyError } from '../format.ts'
import { Button } from '../ui/button.tsx'
import { vela } from '../vela.ts'
import { styles } from './session-view-styles.ts'

const SUMMARY_MAX_LINES = 3
const SUMMARY_MAX_CHARS = 240

function summarizeErrorMessage(message: string): {
  summary: string
  hasDetails: boolean
} {
  const trimmed = message.trim()
  if (!trimmed) return { summary: 'Unknown error.', hasDetails: false }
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
  const [copyLabel, setCopyLabel] = useState<
    'Copy' | 'Copied' | 'Could not copy'
  >('Copy')
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  useEffect(() => {
    void message
    if (resetTimer.current) {
      clearTimeout(resetTimer.current)
      resetTimer.current = undefined
    }
    setCopyLabel('Copy')
  }, [message])

  useEffect(() => {
    return () => {
      if (resetTimer.current) clearTimeout(resetTimer.current)
    }
  }, [])

  const keyIssue = isKeyError(message, errorKind)
  const { summary, hasDetails } = summarizeErrorMessage(message)
  const detailHint = formatErrorHint(hint)

  const handleCopy = () => {
    if (resetTimer.current) clearTimeout(resetTimer.current)
    void vela.copyMessageCode(message.replace(/\n$/, '')).then(
      () => {
        setCopyLabel('Copied')
        resetTimer.current = setTimeout(() => setCopyLabel('Copy'), 1800)
      },
      () => {
        setCopyLabel('Could not copy')
        resetTimer.current = setTimeout(() => setCopyLabel('Copy'), 2200)
      },
    )
  }

  return (
    <section className={styles.errorCard} role="alert">
      <div className={styles.errorMain}>
        <div className={styles.errorHead}>
          <h3 className={styles.errorTitle}>Vela stopped on an error.</h3>
          {keyIssue ? (
            <span className={styles.errorLabel}>Model error</span>
          ) : null}
        </div>
        <p className={styles.errorMessage}>{summary}</p>
        {detailHint ? <p className={styles.errorText}>{detailHint}</p> : null}
        {hasDetails ? (
          <details className={styles.errorDetails}>
            <summary className={styles.errorText}>Technical details</summary>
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
            Dismiss
          </Button>
        ) : null}
        {keyIssue && onUpdateKey ? (
          <Button
            type="button"
            size="sm"
            variant="primary"
            onClick={onUpdateKey}
          >
            Update the key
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
            Retry
          </Button>
        ) : null}
      </div>
    </section>
  )
}
