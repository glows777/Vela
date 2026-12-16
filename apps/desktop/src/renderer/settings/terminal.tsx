import { useCallback, useEffect, useState } from 'react'
import type { TerminalAction, TerminalStatus } from '../../shared/terminal.ts'
import { errorMessage } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { vela } from '../vela.ts'
import { styles } from './settings-page-styles.ts'

export function Terminal() {
  const [status, setStatus] = useState<TerminalStatus>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const run = useCallback(async (action: TerminalAction) => {
    setBusy(true)
    setError('')
    try {
      setStatus(await vela.terminal(action))
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }, [])
  useEffect(() => {
    void run('status')
  }, [run])
  if (!status && !error) return null
  return (
    <>
      <p className={styles.groupLabel}>Command line</p>
      <div className={styles.card}>
        {status && (
          <div className={styles.cardRow}>
            <div className={styles.cardMain}>
              <span className={styles.cardTitle}>Terminal launcher</span>
              <code className={styles.monoPath}>{status.target}</code>
              <span className={styles.cardSub}>
                {status.active ? (
                  <>
                    Desktop finds <code>{status.active}</code> first on PATH.
                  </>
                ) : (
                  'Desktop found no vela on PATH.'
                )}{' '}
                Check your shell with <code>command -v vela</code>.
              </span>
              {status.conflict && (
                <span className={styles.cardSub}>{status.conflict}</span>
              )}
              {status.installed && !status.active && (
                <span className={styles.cardSub}>
                  Use the full path or add ~/.local/bin to your shell’s PATH.
                </span>
              )}
            </div>
            {!status.conflict && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  void run(status.installed ? 'remove' : 'install')
                }
              >
                {status.installed ? 'Remove launcher' : 'Install launcher'}
              </Button>
            )}
          </div>
        )}
        {status?.conflict && (
          <div className={styles.cardRow}>
            <div className={styles.cardMain}>
              <span className={styles.cardTitle}>Bundled command</span>
              <code className={styles.monoPath}>{status.command}</code>
            </div>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => void run('status')}
            >
              Refresh
            </Button>
          </div>
        )}
        {error && (
          <div className={styles.cardRow}>
            <span className={styles.error} role="alert">
              {error}
            </span>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => void run('status')}
            >
              Retry
            </Button>
          </div>
        )}
      </div>
    </>
  )
}
