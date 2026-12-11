import { isKeyError } from '../format.ts'
import { Button } from '../ui/button.tsx'
import styles from './session-view.module.css'

/** Error summary card shown when a session stops due to an error or key issue. */
export function SessionErrorCard({
  message,
  hint,
  errorKind,
  retrying = false,
  onUpdateKey,
  onRetry,
}: {
  message: string
  hint?: string
  errorKind?: string
  retrying?: boolean
  onUpdateKey?: () => void
  onRetry?: () => void
}) {
  const keyIssue = isKeyError(message, errorKind)
  return (
    <section className={styles.errorCard} role="alert">
      <p className={styles.errorLabel}>
        {keyIssue ? 'Model error · Stopped' : 'Error · Stopped'}
      </p>
      <h3 className={styles.errorTitle}>Vela stopped on an error.</h3>
      <p className={styles.errorText}>
        {hint || 'Nothing after this point ran, and the session is saved.'}
      </p>
      <details>
        <summary className={styles.errorText}>Technical details</summary>
        <pre className={styles.raw}>{message}</pre>
      </details>
      {(keyIssue && onUpdateKey) || onRetry ? (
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
        </div>
      ) : null}
    </section>
  )
}
