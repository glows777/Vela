/**
 * `Settings › Artifacts` section: calm connection overview, manual reconnect /
 * start controls, and a direct jump to `Settings › Integrations` for opt-in
 * shared artifact agent plugins and skills. Never exposes internal transport
 * or protocol plumbing terms in primary UI copy.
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
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { vela } from '../vela.ts'
import { IntegrationsLinkRow } from './integrations-link-row.tsx'
import { styles } from './settings-page-styles.ts'
import type { SettingsSection } from './settings-section.ts'

function describeStatus(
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

export function SettingsArtifacts({
  onNavigate,
}: {
  onNavigate?: (section: SettingsSection) => void
} = {}) {
  const { t } = useI18n()
  const { status, cards } = useOpenArtifactsStatus()
  const [busyAction, setBusyAction] = useState<'reconnect' | 'start' | null>(
    null,
  )
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  const bridge = vela?.openArtifacts

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const summary = describeStatus(status, t)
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

  return (
    <div data-settings-artifacts="true" className="flex flex-col gap-[10px]">
      <div className={styles.panelHead}>
        <div className={styles.heading}>
          <h2 className={styles.title2}>{t('settings.artifacts.title')}</h2>
          <p className={styles.note}>{t('settings.artifacts.note')}</p>
        </div>
        <div className="flex flex-none items-center gap-2">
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

      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}

      <p className={styles.groupLabel}>
        {t('settings.artifacts.serviceGroup')}
      </p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>
              <span>{t('settings.artifacts.statusLabel')}</span>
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
            <span className={styles.cardSub}>{summary.detail}</span>
          </div>
        </div>
        {status.state === 'connected' ? (
          <div className={styles.cardRow}>
            <div className={styles.cardMain}>
              <span className={styles.cardTitle}>
                {t('settings.artifacts.syncedTitle')}
              </span>
              <span className={styles.cardSub}>
                {cards.length === 0
                  ? t('settings.artifacts.syncedEmpty')
                  : t('settings.artifacts.syncedCount', {
                      count: cards.length,
                    })}
              </span>
            </div>
          </div>
        ) : null}
      </div>

      <p className={styles.groupLabel}>{t('settings.artifacts.agentsGroup')}</p>
      <div className={styles.card}>
        <IntegrationsLinkRow
          dataAttr="data-artifacts-integrations-link"
          title={t('settings.artifacts.manageAgentsTitle')}
          description={
            status.state === 'disabled'
              ? t('settings.artifacts.agentsDisabled')
              : t('settings.artifacts.agentsDesc')
          }
          showAction={status.state !== 'disabled'}
          onNavigate={onNavigate}
        />
      </div>
    </div>
  )
}
