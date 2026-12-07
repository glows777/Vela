import { Copy, FolderOpen } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { SettingsState } from '../../shared/bridge.ts'
import { revealDesktopPath } from '../owner-api.ts'
import { errorMessage } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { vela } from '../vela.ts'
import styles from './settings-page.module.css'

/** Daemon log path and owner data files with safe Reveal & Copy actions. */
export function LogsData({ settings }: { settings: SettingsState }) {
  const [copiedKey, setCopiedKey] = useState('')
  const [error, setError] = useState('')
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const copyPath = async (key: string, value: string) => {
    setError('')
    try {
      await vela.copyMessageCode(value)
      setCopiedKey(key)
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => setCopiedKey(''), 1600)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const reveal = async (path: string) => {
    setError('')
    try {
      await revealDesktopPath(path)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const entries = [
    {
      key: 'logPath',
      label: 'Daemon log',
      value: settings.logPath ?? `${settings.folder}/daemon.log`,
      hint: 'Daemon log stream (settings.logPath)',
    },
    {
      key: 'folder',
      label: 'Vela folder',
      value: settings.folder,
      hint: 'VELA_DIR root',
    },
    {
      key: 'config',
      label: 'Config file',
      value: settings.files.config,
      hint: 'config.json',
    },
    {
      key: 'auth',
      label: 'Credentials file',
      value: settings.files.auth,
      hint: 'auth.json (0600)',
    },
  ]

  return (
    <>
      <div className={styles.panelHead}>
        <div className={styles.heading}>
          <h2 className={styles.title2}>Logs & Data</h2>
          <p className={styles.note}>
            Local daemon log file and owner data paths on this computer.
          </p>
        </div>
      </div>

      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}

      <p className={styles.groupLabel}>Daemon diagnostics & storage</p>
      <div className={styles.card}>
        {entries.map((entry) => (
          <div key={entry.key} className={styles.cardRow}>
            <div className={styles.cardMain}>
              <div className={styles.cardTitle}>{entry.label}</div>
              <div className={`${styles.monoPath} selectable`}>
                {entry.value}
              </div>
              <div className={styles.cardSub}>{entry.hint}</div>
            </div>
            <div className={styles.rowActions}>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void reveal(entry.value)}
              >
                <FolderOpen size={13} aria-hidden="true" />
                Reveal
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void copyPath(entry.key, entry.value)}
              >
                <Copy size={13} aria-hidden="true" />
                {copiedKey === entry.key ? '✓ Copied' : 'Copy'}
              </Button>
            </div>
          </div>
        ))}
      </div>
    </>
  )
}
