/**
 * Quiet Vela Mono `Remote Screen Host` card inside `Settings › Devices & Mobile`
 * (macOS only): live Screen Recording & Accessibility TCC permission status +
 * Refresh + allowlisted System Settings deep-links + persisted
 * `Auto-relock on disconnect` switch.
 */

import { ExternalLink, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SettingsState } from '../../shared/bridge.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { isMacPlatform } from '../../shared/platform.ts'
import type { RemoteScreenSystemPermissionPane } from '../../shared/remote-screen-bridge.ts'
import type { ScreenPermissionsStatus } from '../../shared/screen-protocol.ts'
import { savePreferences } from '../desktop-store.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Switch } from '../ui/switch.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import { vela } from '../vela.ts'
import { styles } from './settings-page-styles.ts'

const STATUS_DOT = 'size-[6px] flex-none rounded-full'

function permissionStatusMeta(
  state: ScreenPermissionsStatus['screenRecording'],
  t: TranslateFn,
): { label: string; dotClass: string; textClass: string } {
  if (state === 'granted') {
    return {
      label: t('settings.remoteScreenHost.permGranted'),
      dotClass: 'bg-live-dot',
      textClass: 'text-live-dot font-medium',
    }
  }
  if (state === 'denied') {
    return {
      label: t('settings.remoteScreenHost.permDenied'),
      dotClass: 'bg-accent',
      textClass: 'text-accent-ink font-medium',
    }
  }
  return {
    label: t('settings.remoteScreenHost.permUnknown'),
    dotClass: 'bg-subtle',
    textClass: 'text-muted',
  }
}

export function RemoteScreenHostSection({
  settings,
  highlighted = false,
}: {
  settings?: SettingsState
  highlighted?: boolean
}) {
  const { t } = useI18n()
  const remoteScreenApi = vela?.remoteScreen
  const [permissions, setPermissions] = useState<ScreenPermissionsStatus>({
    screenRecording: 'unknown',
    accessibility: 'unknown',
  })
  const [probing, setProbing] = useState(false)
  const [savingRelock, setSavingRelock] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const probePermissions = useCallback(
    async (showFeedbackText: boolean) => {
      const api = vela?.remoteScreen
      if (!api) return
      setProbing(true)
      setErrorText(null)
      try {
        const result = await api.probeLocalPermissions()
        if (!mountedRef.current) return
        setPermissions(result)
        if (showFeedbackText) {
          setFeedback(t('settings.remoteScreenHost.refreshedFeedback'))
        }
      } catch (cause) {
        if (mountedRef.current) setErrorText(errorMessage(cause))
      } finally {
        if (mountedRef.current) setProbing(false)
      }
    },
    [t],
  )

  useEffect(() => {
    if (!isMacPlatform() || !vela?.remoteScreen) return
    void probePermissions(false)
  }, [probePermissions])

  if (!isMacPlatform()) return null

  const autoRelockEnabled = settings?.remoteScreenAutoRelock !== false

  const handleOpenPane = async (pane: RemoteScreenSystemPermissionPane) => {
    if (!remoteScreenApi) return
    setErrorText(null)
    try {
      await remoteScreenApi.openSystemPermissionSettings(pane)
    } catch (cause) {
      if (mountedRef.current) setErrorText(errorMessage(cause))
    }
  }

  const handleToggleRelock = async (checked: boolean) => {
    setSavingRelock(true)
    setErrorText(null)
    setFeedback(null)
    try {
      await savePreferences({ remoteScreenAutoRelock: checked })
      if (mountedRef.current) {
        setFeedback(t('settings.remoteScreenHost.savedFeedback'))
      }
    } catch (cause) {
      if (mountedRef.current) setErrorText(errorMessage(cause))
    } finally {
      if (mountedRef.current) setSavingRelock(false)
    }
  }

  const permissionRows: ReadonlyArray<{
    pane: RemoteScreenSystemPermissionPane
    state: ScreenPermissionsStatus['screenRecording']
    title: string
    sub: string
  }> = [
    {
      pane: 'screen_recording',
      state: permissions.screenRecording,
      title: t('settings.remoteScreenHost.screenRecordingTitle'),
      sub: t('settings.remoteScreenHost.screenRecordingSub'),
    },
    {
      pane: 'accessibility',
      state: permissions.accessibility,
      title: t('settings.remoteScreenHost.accessibilityTitle'),
      sub: t('settings.remoteScreenHost.accessibilitySub'),
    },
  ]

  return (
    <>
      <div className={styles.groupHeadRow}>
        <p className={cn(styles.groupLabel, 'm-0')}>
          <TurningText
            text={t('settings.remoteScreenHost.group')}
            delayMs={90}
          />
        </p>
        <div className="flex items-center gap-2">
          {feedback ? (
            <output className={styles.microFeedback}>{feedback}</output>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={probing}
            disabled={!remoteScreenApi || probing}
            data-remote-screen-permissions-refresh="true"
            onClick={() => void probePermissions(true)}
          >
            <RefreshCw size={13} aria-hidden="true" />
            <span>{t('common.action.refresh')}</span>
          </Button>
        </div>
      </div>

      {errorText ? (
        <div
          className="m-0 py-[9px] px-[12px] rounded-[8px] bg-accent-soft text-accent-ink text-[length:var(--vela-text-xs)] leading-[1.45]"
          role="alert"
        >
          {errorText}
        </div>
      ) : null}

      <div
        id="row-remote-screen-host"
        data-remote-screen-host-section="true"
        data-search-hit={highlighted ? 'true' : undefined}
        className={cn(
          styles.card,
          'transition-colors duration-[180ms] ease-calm data-[search-hit=true]:bg-live-soft',
        )}
      >
        {permissionRows.map((row) => {
          const meta = permissionStatusMeta(row.state, t)
          return (
            <div
              key={row.pane}
              className={styles.cardRow}
              data-remote-screen-perm={row.pane}
              data-remote-screen-perm-state={row.state}
            >
              <div className={styles.cardMain}>
                <div className={styles.cardTitle}>
                  <span>{row.title}</span>
                  <span className={cn(styles.statusInline, meta.textClass)}>
                    <span
                      className={cn(STATUS_DOT, meta.dotClass)}
                      aria-hidden="true"
                    />
                    <span>{meta.label}</span>
                  </span>
                </div>
                <span className={styles.cardSub}>{row.sub}</span>
              </div>
              <div className={styles.rowActions}>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={!remoteScreenApi}
                  data-open-perm-pane={row.pane}
                  onClick={() => void handleOpenPane(row.pane)}
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  <span>
                    {t('settings.remoteScreenHost.openSystemSettings')}
                  </span>
                </Button>
              </div>
            </div>
          )
        })}

        <div
          className={styles.cardRow}
          data-remote-screen-auto-relock-row="true"
        >
          <div className={styles.cardMain}>
            <span className={styles.cardTitle}>
              {t('settings.remoteScreenHost.autoRelockTitle')}
            </span>
            <span className={styles.cardSub}>
              {t('settings.remoteScreenHost.autoRelockSub')}
            </span>
          </div>
          <Switch
            className="gap-0"
            label=""
            aria-label={t('settings.remoteScreenHost.autoRelockTitle')}
            checked={autoRelockEnabled}
            disabled={savingRelock}
            onCheckedChange={(checked) => void handleToggleRelock(checked)}
          />
        </div>
      </div>
    </>
  )
}
