import { useEffect, useRef, useState } from 'react'
import { isKeyError } from '../format.ts'
import { Button } from '../ui/button.tsx'
import { vela } from '../vela.ts'
import styles from './session-view.module.css'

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

function formatErrorHint(hint?: string): string {
  const trimmed = hint?.trim()
  if (!trimmed) return 'Nothing after this point ran, and the session is saved.'
  if (/\bcheck the error above\b/i.test(trimmed)) {
    return 'Retry, or copy the error details if it persists.'
  }
  return trimmed
}

/** Error summary card shown when a session stops due to an error or key issue. */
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
      <p className={styles.errorLabel}>
        {keyIssue ? 'Model error · Stopped' : 'Error · Stopped'}
      </p>
      <h3 className={styles.errorTitle}>Vela stopped on an error.</h3>
      <p className={styles.errorMessage}>{summary}</p>
      <p className={styles.errorText}>{formatErrorHint(hint)}</p>
      {hasDetails ? (
        <details>
          <summary className={styles.errorText}>Technical details</summary>
          <pre className={styles.raw}>{message}</pre>
        </details>
      ) : null}
      <div className={styles.errorActions}>
        {keyIssue && onUpdateKey ? (
          <Button type="button" variant="primary" onClick={onUpdateKey}>
            Update the key
          </Button>
        ) : null}
        {onRetry ? (
          <Button
            type="button"
            variant={keyIssue && onUpdateKey ? 'secondary' : 'primary'}
            disabled={retrying}
            onClick={onRetry}
          >
            Retry
          </Button>
        ) : null}
        <Button type="button" variant="secondary" onClick={handleCopy}>
          {copyLabel}
        </Button>
        {onDismiss ? (
          <Button
            type="button"
            variant="ghost"
            className={styles.errorDismiss}
            onClick={onDismiss}
          >
            Dismiss
          </Button>
        ) : null}
      </div>
    </section>
  )
}
