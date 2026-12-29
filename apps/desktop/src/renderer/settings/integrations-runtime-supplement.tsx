/**
 * Runtime capabilities supplement rendered inside `Settings › Integrations`
 * for Slice 1 before Slice 3 merges the 4-group Integrations Hub:
 * hosts Shared Artifacts service status/reconnect/start and the Vela Desktop
 * host-context injection toggle without editing `settings-integrations*.tsx`.
 */

import { Play, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type { OpenArtifactsStatus } from '../../shared/open-artifacts.ts'
import {
  reconnectOpenArtifacts,
  useOpenArtifactsStatus,
} from '../artifacts/open-artifacts-store.ts'
import { errorMessage } from '../errors.ts'
import {
  refreshHerdrSettings,
  updateHerdrSettings,
  useHerdrSettings,
} from '../herdr/herdr-settings-store.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Switch } from '../ui/switch.tsx'
import { vela } from '../vela.ts'
import { renderRichText, richToken } from './rich-text.tsx'
import { styles } from './settings-page-styles.ts'

function describeArtifactsService(
  status: OpenArtifactsStatus,
  t: TranslateFn,
): {
  label: string
  detail: string
  connected: boolean
} {
  if (status.state === 'connected') {
    if (status.error) {
      return {
        label: status.version
          ? t('settings.artifacts.statusSyncIssueVersion', {
              version: status.version,
            })
          : t('settings.artifacts.statusSyncIssue'),
        detail: status.error,
        connected: false,
      }
    }
    return {
      label: status.version
        ? t('settings.artifacts.statusConnectedVersion', {
            version: status.version,
          })
        : t('settings.artifacts.statusConnected'),
      detail: t('settings.artifacts.statusConnectedDetail'),
      connected: true,
    }
  }
  if (status.state === 'disabled') {
    return {
      label: t('settings.artifacts.statusDisabled'),
      detail: t('settings.artifacts.statusDisabledDetail'),
      connected: false,
    }
  }
  if (status.state === 'error') {
    return {
      label: t('settings.artifacts.statusError'),
      detail: status.error || t('settings.artifacts.statusErrorDetail'),
      connected: false,
    }
  }
  if (status.canStart === false) {
    return {
      label: t('settings.artifacts.statusNotInstalled'),
      detail: t('settings.artifacts.statusNotInstalledDetail'),
      connected: false,
    }
  }
  return {
    label: t('settings.artifacts.statusNotRunning'),
    detail: t('settings.artifacts.statusNotRunningDetail'),
    connected: false,
  }
}

export function IntegrationsRuntimeSupplement({
  highlightRowId,
}: {
  highlightRowId?: string | null
}) {
  const { t } = useI18n()
  const { status, cards } = useOpenArtifactsStatus()
  const herdrSettings = useHerdrSettings()
  const [busyAction, setBusyAction] = useState<'reconnect' | 'start' | null>(
    null,
  )
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  const bridge = vela?.openArtifacts

  useEffect(() => {
    mountedRef.current = true
    void refreshHerdrSettings()
    return () => {
      mountedRef.current = false
    }
  }, [])

  const summary = describeArtifactsService(status, t)
  const canReconnect =
    status.state !== 'disabled' && typeof bridge?.reconnect === 'function'
  const showStart =
    canReconnect &&
    status.canStart !== false &&
    (status.state === 'offline' || status.state === 'error')

  const runReconnect = async (start: boolean) => {
    if (!bridge || typeof bridge.reconnect !== 'function') return
    setBusyAction(start ? 'start' : 'reconnect')
    setError(null)
    try {
      await reconnectOpenArtifacts(start)
    } catch (cause) {
      if (mountedRef.current) setError(errorMessage(cause))
    } finally {
      if (mountedRef.current) setBusyAction(null)
    }
  }

  const handleHostContext = async (injectHostContext: boolean) => {
    setError(null)
    try {
      await updateHerdrSettings({ injectHostContext })
    } catch (cause) {
      if (mountedRef.current) setError(errorMessage(cause))
    }
  }

  return (
    <div data-settings-artifacts="true" className="flex flex-col gap-[10px]">
      <p className={styles.groupLabel}>
        {t('settings.integrations.runtimeGroup')}
      </p>
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      <div className={styles.card}>
        <div
          id="row-artifacts-svc"
          data-search-hit={
            highlightRowId === 'row-artifacts-svc' ? 'true' : undefined
          }
          className={styles.cardRow}
        >
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>
              <span>{t('settings.artifacts.serviceGroup')}</span>
              <span
                data-artifacts-service-status={status.state}
                className={cn(
                  styles.badge,
                  summary.connected && styles.badgeDefault,
                )}
              >
                {summary.label}
              </span>
            </div>
            <span className={styles.cardSub}>
              {summary.detail}
              {status.state === 'connected'
                ? ` ${
                    cards.length === 0
                      ? t('settings.artifacts.syncedEmpty')
                      : t('settings.artifacts.syncedCount', {
                          count: cards.length,
                        })
                  }`
                : ''}
            </span>
          </div>
          <div className={styles.rowActions}>
            {showStart ? (
              <Button
                variant="primary"
                size="sm"
                loading={busyAction === 'start'}
                disabled={busyAction !== null}
                onClick={() => void runReconnect(true)}
              >
                <Play size={12.5} aria-hidden="true" />
                <span>{t('settings.artifacts.startService')}</span>
              </Button>
            ) : null}
            <Button
              variant="secondary"
              size="sm"
              loading={busyAction === 'reconnect'}
              disabled={!canReconnect || busyAction !== null}
              onClick={() => void runReconnect(false)}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>{t('settings.artifacts.reconnect')}</span>
            </Button>
          </div>
        </div>

        <div
          id="row-host-context"
          data-settings-herdr-host-context="true"
          data-search-hit={
            highlightRowId === 'row-host-context' ? 'true' : undefined
          }
          className={styles.cardRow}
        >
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label={t('settings.herdr.hostContextLabel')}
              checked={herdrSettings.injectHostContext}
              onCheckedChange={(checked) => void handleHostContext(checked)}
            />
            <span className={styles.cardSub}>
              {renderRichText(
                t('settings.herdr.hostContextSub', {
                  pi: richToken('pi'),
                  appendFile: richToken('appendFile'),
                  configToml: richToken('configToml'),
                  devInstr: richToken('devInstr'),
                }),
                {
                  pi: <code>pi</code>,
                  appendFile: <code>APPEND_SYSTEM.md</code>,
                  configToml: <code>config.toml</code>,
                  devInstr: <code>developer_instructions</code>,
                },
              )}
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}
