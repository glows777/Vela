import { Copy, FolderOpen, RotateCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { DatabaseStorageInfo, SettingsState } from '../../shared/bridge.ts'
import {
  getDatabaseSize,
  restartDesktopDaemon,
  revealDesktopPath,
} from '../owner-api.ts'
import { errorMessage } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { vela } from '../vela.ts'
import { styles } from './settings-page-styles.ts'

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function formatDatabaseHint(
  dbInfo: DatabaseStorageInfo | undefined,
  dbError: string,
): string {
  if (dbError) return `Could not read size: ${dbError}`
  if (dbInfo === undefined) return 'vela.db · Calculating…'
  if (!dbInfo.exists) return 'vela.db · Not created yet'
  const wal = dbInfo.includesWal ? ' (including WAL/SHM)' : ''
  return `vela.db · ${formatStorageBytes(dbInfo.bytes)}${wal}`
}

/** Daemon log path, database storage size, and restart/reveal maintenance actions. */
export function LogsData({ settings }: { settings: SettingsState }) {
  const [copiedKey, setCopiedKey] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [restarting, setRestarting] = useState(false)
  const [dbInfo, setDbInfo] = useState<DatabaseStorageInfo>()
  const [dbError, setDbError] = useState('')
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const dbReqRef = useRef(0)

  const refreshDatabaseSize = useCallback(async () => {
    const seq = ++dbReqRef.current
    setDbError('')
    try {
      const info = await getDatabaseSize()
      if (dbReqRef.current === seq) setDbInfo(info)
    } catch (cause) {
      if (dbReqRef.current === seq) setDbError(errorMessage(cause))
    }
  }, [])

  useEffect(() => {
    void settings.folder
    void refreshDatabaseSize()
  }, [settings.folder, refreshDatabaseSize])

  useEffect(() => {
    return () => {
      dbReqRef.current += 1
      if (timerRef.current) clearTimeout(timerRef.current)
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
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

  const handleRestartDaemon = async () => {
    if (restarting) return
    setRestarting(true)
    setError('')
    setNotice('')
    try {
      await restartDesktopDaemon()
      setNotice('Background service restarted.')
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
      noticeTimerRef.current = setTimeout(() => setNotice(''), 3000)
      await refreshDatabaseSize()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setRestarting(false)
    }
  }

  const dbPath = dbInfo?.path ?? `${settings.folder}/vela.db`
  const dbHint = formatDatabaseHint(dbInfo, dbError)

  const entries = [
    {
      key: 'database',
      label: 'Database',
      value: dbPath,
      hint: dbHint,
    },
    {
      key: 'logPath',
      label: 'Daemon log',
      value: settings.logPath ?? `${settings.folder}/daemon.log`,
      hint: 'Daemon log stream',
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
      hint: 'auth.json (private)',
    },
  ]

  return (
    <>
      <div className={styles.panelHead}>
        <div className={styles.heading}>
          <h2 className={styles.title2}>Logs & Data</h2>
          <p className={styles.note}>
            Local daemon log file, database storage, and owner data paths on
            this computer.
          </p>
        </div>
      </div>

      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <output className={styles.microFeedback}>{notice}</output>
      ) : null}

      <p className={styles.groupLabel}>Background service</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>Restart daemon</div>
            <div className={styles.cardSub}>
              Stops and restarts the local Vela background service and
              reconnects this window.
            </div>
          </div>
          <div className={styles.rowActions}>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={restarting}
              onClick={() => void handleRestartDaemon()}
            >
              <RotateCw size={13} aria-hidden="true" />
              {restarting ? 'Restarting…' : 'Restart daemon'}
            </Button>
          </div>
        </div>
      </div>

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
