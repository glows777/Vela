import { Copy, FolderOpen, RotateCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { DatabaseStorageInfo, SettingsState } from '../../shared/bridge.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { useI18n } from '../i18n.tsx'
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
  t: TranslateFn,
): string {
  if (dbError) return t('settings.logs.dbError', { error: dbError })
  if (dbInfo === undefined) return t('settings.logs.dbCalculating')
  if (!dbInfo.exists) return t('settings.logs.dbNotCreated')
  const size = formatStorageBytes(dbInfo.bytes)
  return dbInfo.includesWal
    ? t('settings.logs.dbSizeWithWal', { size })
    : `vela.db · ${size}`
}

/** Daemon log path, database storage size, and restart/reveal maintenance actions. */
export function LogsData({ settings }: { settings: SettingsState }) {
  const { t } = useI18n()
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
      setNotice(t('settings.logs.restartedNotice'))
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
  const dbHint = formatDatabaseHint(dbInfo, dbError, t)

  const entries = [
    {
      key: 'database',
      label: t('settings.logs.databaseLabel'),
      value: dbPath,
      hint: dbHint,
    },
    {
      key: 'logPath',
      label: t('settings.logs.daemonLogLabel'),
      value: settings.logPath ?? `${settings.folder}/daemon.log`,
      hint: t('settings.logs.daemonLogHint'),
    },
    {
      key: 'folder',
      label: t('settings.general.files.velaFolder'),
      value: settings.folder,
      hint: t('settings.logs.velaFolderHint'),
    },
    {
      key: 'config',
      label: t('settings.general.files.configFile'),
      value: settings.files.config,
      hint: 'config.json',
    },
    {
      key: 'auth',
      label: t('settings.logs.authLabel'),
      value: settings.files.auth,
      hint: t('settings.logs.authHint'),
    },
  ]

  return (
    <>
      <div className={styles.panelHead}>
        <div className={styles.heading}>
          <h2 className={styles.title2}>{t('settings.logs.title')}</h2>
          <p className={styles.note}>{t('settings.logs.note')}</p>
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

      <p className={styles.groupLabel}>{t('settings.logs.backgroundGroup')}</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>
              {t('settings.logs.restartButton')}
            </div>
            <div className={styles.cardSub}>
              {t('settings.logs.restartDesc')}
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
              {restarting
                ? t('settings.logs.restarting')
                : t('settings.logs.restartButton')}
            </Button>
          </div>
        </div>
      </div>

      <p className={styles.groupLabel}>{t('settings.logs.diagnosticsGroup')}</p>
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
                {t('settings.logs.reveal')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void copyPath(entry.key, entry.value)}
              >
                <Copy size={13} aria-hidden="true" />
                {copiedKey === entry.key
                  ? t('settings.logs.copiedBadge')
                  : t('common.action.copy')}
              </Button>
            </div>
          </div>
        ))}
      </div>
    </>
  )
}
