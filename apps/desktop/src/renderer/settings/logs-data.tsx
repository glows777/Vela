import { FolderOpen } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { DatabaseStorageInfo, SettingsState } from '../../shared/bridge.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { CopyIcon } from '../ui/copy-icon.tsx'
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

/** Merged local data directory, config/auth paths, and database storage card inside `Settings › About & Data`. */
export function LocalStorageSection({
  settings,
  highlighted = false,
  onError,
}: {
  settings: SettingsState
  highlighted?: boolean
  onError?: (message: string) => void
}) {
  const { t } = useI18n()
  const [copiedKey, setCopiedKey] = useState('')
  const [dbInfo, setDbInfo] = useState<DatabaseStorageInfo>()
  const [dbError, setDbError] = useState('')
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const dbReqRef = useRef(0)

  const refreshDatabaseSize = useCallback(async () => {
    if (typeof vela?.databaseSize !== 'function') return
    const seq = ++dbReqRef.current
    setDbError('')
    try {
      const info = await vela.databaseSize()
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
    }
  }, [])

  const copyPath = async (key: string, value: string) => {
    onError?.('')
    try {
      await vela.copyMessageCode(value)
      setCopiedKey(key)
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => setCopiedKey(''), 1600)
    } catch (cause) {
      onError?.(errorMessage(cause))
    }
  }

  const reveal = async (path: string) => {
    onError?.('')
    try {
      await vela.revealPath(path)
    } catch (cause) {
      onError?.(errorMessage(cause))
    }
  }

  const dbPath = dbInfo?.path ?? `${settings.folder}/vela.db`
  const dbHint = formatDatabaseHint(dbInfo, dbError, t)

  const entries = [
    {
      key: 'folder',
      label: t('settings.about.dataDirLabel'),
      value: settings.folder,
      hint: t('settings.logs.velaFolderHint'),
    },
    {
      key: 'config',
      label: t('settings.about.configFileLabel'),
      value: settings.files.config,
      hint: 'config.json',
    },
    {
      key: 'auth',
      label: t('settings.logs.authLabel'),
      value: settings.files.auth,
      hint: t('settings.logs.authHint'),
    },
    {
      key: 'database',
      label: t('settings.logs.databaseLabel'),
      value: dbPath,
      hint: dbHint,
    },
  ]

  return (
    <>
      <p className={styles.groupLabel}>{t('settings.about.storageGroup')}</p>
      <div
        id="row-storage"
        data-about-storage="true"
        data-search-hit={highlighted ? 'true' : undefined}
        className={cn(
          styles.card,
          'transition-colors duration-[180ms] ease-calm data-[search-hit=true]:bg-live-soft',
        )}
      >
        {entries.map((entry) => (
          <div key={entry.key} className={styles.cardRow}>
            <div className={styles.cardMain}>
              <div className={styles.cardTitle}>
                <span>{entry.label}</span>
                <span className={cn(styles.badge, 'font-mono text-[10.5px]')}>
                  {entry.hint}
                </span>
              </div>
              <code className={cn(styles.monoPath, 'text-subtle selectable')}>
                {entry.value}
              </code>
            </div>
            <div className={styles.rowActions}>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void reveal(entry.value)}
              >
                <FolderOpen size={13} aria-hidden="true" />
                <span>{t('settings.logs.reveal')}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void copyPath(entry.key, entry.value)}
              >
                <CopyIcon copied={copiedKey === entry.key} size={12.5} />
                <span>
                  {copiedKey === entry.key
                    ? t('settings.logs.copiedBadge')
                    : t('common.action.copy')}
                </span>
              </Button>
            </div>
          </div>
        ))}
      </div>
    </>
  )
}
