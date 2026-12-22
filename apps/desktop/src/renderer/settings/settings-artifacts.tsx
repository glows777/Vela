/**
 * `Settings › Artifacts` section: calm connection overview, manual reconnect /
 * start controls, and strictly opt-in agent plugin/skill installation for the
 * local shared artifact service (`window.vela.openArtifacts`).
 * Never auto-installs any plugin or skill and never exposes internal transport
 * or protocol plumbing terms in primary UI copy.
 */

import { Play, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type {
  OpenArtifactsAgentAction,
  OpenArtifactsAgentIntegration,
  OpenArtifactsAgentIntegrationsSnapshot,
  OpenArtifactsInstallableAgentId,
  OpenArtifactsStatus,
} from '../../shared/open-artifacts.ts'
import {
  reconnectOpenArtifacts,
  useOpenArtifactsStatus,
} from '../artifacts/open-artifacts-store.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { vela } from '../vela.ts'
import { styles } from './settings-page-styles.ts'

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

function describeAgentBadge(
  agent: OpenArtifactsAgentIntegration,
  t: TranslateFn,
): string {
  switch (agent.state) {
    case 'installed':
      return agent.version
        ? t('settings.artifacts.badgeInstalledVersion', {
            version: agent.version,
          })
        : t('settings.artifacts.badgeInstalled')
    case 'outdated':
      return agent.version
        ? t('settings.artifacts.badgeOutdatedVersion', {
            version: agent.version,
          })
        : t('settings.artifacts.badgeOutdated')
    case 'broken':
      return t('settings.artifacts.badgeBroken')
    case 'not_found':
      return t('settings.artifacts.badgeNotDetected')
    default:
      return t('settings.artifacts.badgeNotInstalled')
  }
}

function describeAgentSub(
  agent: OpenArtifactsAgentIntegration,
  t: TranslateFn,
): string {
  if (agent.note) return agent.note
  if (!agent.found) return t('settings.artifacts.agentNotDetected')
  return agent.id === 'vela'
    ? t('settings.artifacts.agentVelaSkill')
    : t('settings.artifacts.agentPlugin')
}

export function SettingsArtifacts() {
  const { t } = useI18n()
  const { status, cards } = useOpenArtifactsStatus()
  const [busyAction, setBusyAction] = useState<'reconnect' | 'start' | null>(
    null,
  )
  const [error, setError] = useState<string | null>(null)
  const [agentsSnapshot, setAgentsSnapshot] =
    useState<OpenArtifactsAgentIntegrationsSnapshot | null>(null)
  const [agentsLoading, setAgentsLoading] = useState(false)
  const [busyAgent, setBusyAgent] = useState<{
    id: OpenArtifactsInstallableAgentId
    action: OpenArtifactsAgentAction
  } | null>(null)
  const [agentsError, setAgentsError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const refreshGenRef = useRef(0)

  const bridge = vela?.openArtifacts
  const canListAgents =
    status.state !== 'disabled' &&
    typeof bridge?.listAgentIntegrations === 'function'

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refreshAgents = useCallback(async () => {
    const oa = vela?.openArtifacts
    if (!oa || typeof oa.listAgentIntegrations !== 'function') return
    const gen = ++refreshGenRef.current
    setAgentsLoading(true)
    setAgentsError(null)
    try {
      const next = await oa.listAgentIntegrations()
      if (!mountedRef.current || gen !== refreshGenRef.current) return
      setAgentsSnapshot(next)
      if (next.error) setAgentsError(next.error)
    } catch (cause) {
      if (!mountedRef.current || gen !== refreshGenRef.current) return
      setAgentsError(errorMessage(cause))
    } finally {
      if (mountedRef.current && gen === refreshGenRef.current) {
        setAgentsLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    if (!canListAgents) {
      refreshGenRef.current += 1
      setAgentsLoading(false)
      setAgentsError(null)
      return
    }
    void refreshAgents()
  }, [canListAgents, refreshAgents])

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

  const runAgentAction = async (
    id: OpenArtifactsInstallableAgentId,
    action: OpenArtifactsAgentAction,
  ) => {
    if (!bridge || typeof bridge.manageAgentIntegration !== 'function') return
    const gen = ++refreshGenRef.current
    setAgentsLoading(false)
    setBusyAgent({ id, action })
    setAgentsError(null)
    try {
      const result = await bridge.manageAgentIntegration(id, action)
      if (!mountedRef.current || gen !== refreshGenRef.current) return
      setAgentsSnapshot(result.snapshot)
      if (!result.ok) {
        setAgentsError(
          result.error || t('settings.artifacts.agentUpdateFailed'),
        )
      }
    } catch (cause) {
      if (mountedRef.current && gen === refreshGenRef.current) {
        setAgentsError(errorMessage(cause))
      }
    } finally {
      if (mountedRef.current) setBusyAgent(null)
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

      <div className="mt-[14px] mb-[-2px] flex items-center justify-between gap-2 pl-[2px]">
        <p className="m-0 text-muted text-[length:var(--vela-text-xs)] font-semibold">
          {t('settings.artifacts.agentsGroup')}
        </p>
        {canListAgents ? (
          <Button
            variant="ghost"
            size="sm"
            loading={agentsLoading}
            disabled={agentsLoading || busyAgent !== null}
            onClick={() => void refreshAgents()}
          >
            <RefreshCw size={12} aria-hidden="true" />
            <span>{t('common.action.refresh')}</span>
          </Button>
        ) : null}
      </div>
      <p className={cn(styles.cardSub, 'm-0 pl-[2px]')}>
        {t('settings.artifacts.agentsDesc')}
      </p>

      {agentsError && status.state !== 'disabled' ? (
        <p className={styles.error} role="alert">
          {agentsError}
        </p>
      ) : null}

      <div data-settings-artifacts-agents="true" className={styles.card}>
        {status.state === 'disabled' ? (
          <div className={styles.cardRow}>
            <span className={styles.cardSub}>
              {t('settings.artifacts.agentsDisabled')}
            </span>
          </div>
        ) : !agentsSnapshot && agentsLoading ? (
          <div className={styles.cardRow}>
            <span className={styles.cardSub}>
              {t('settings.artifacts.agentChecking')}
            </span>
          </div>
        ) : !agentsSnapshot?.available ? (
          <div className={styles.cardRow}>
            <span className={styles.cardSub}>
              {agentsError
                ? t('settings.artifacts.agentCheckFailed')
                : t('settings.artifacts.statusNotInstalledDetail')}
            </span>
          </div>
        ) : (
          <>
            {agentsSnapshot.nodeWarning ? (
              <div data-agent-node-warning="true" className={styles.cardRow}>
                <span className={styles.cardSub}>
                  {agentsSnapshot.nodeWarning}
                </span>
              </div>
            ) : null}
            {agentsSnapshot.agents.map((agent) => {
              const isRowBusy = busyAgent?.id === agent.id
              const anyBusy = busyAgent !== null || agentsLoading
              return (
                <div
                  key={agent.id}
                  data-agent-integration-row={agent.id}
                  className={styles.cardRow}
                >
                  <div className={styles.cardMain}>
                    <div className={styles.cardTitle}>
                      <span>{agent.title}</span>
                      <span
                        data-agent-integration-state={agent.state}
                        className={cn(
                          styles.badge,
                          agent.state === 'installed' && styles.badgeDefault,
                        )}
                      >
                        {describeAgentBadge(agent, t)}
                      </span>
                    </div>
                    <span className={styles.cardSub}>
                      {describeAgentSub(agent, t)}
                    </span>
                  </div>
                  {agent.actions.length > 0 ? (
                    <div className={styles.rowActions}>
                      {agent.actions.includes('install') ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          loading={isRowBusy && busyAgent?.action === 'install'}
                          disabled={anyBusy}
                          onClick={() =>
                            void runAgentAction(agent.id, 'install')
                          }
                        >
                          {t('settings.artifacts.install')}
                        </Button>
                      ) : null}
                      {agent.actions.includes('update') ? (
                        <Button
                          variant="primary"
                          size="sm"
                          loading={isRowBusy && busyAgent?.action === 'update'}
                          disabled={anyBusy}
                          onClick={() =>
                            void runAgentAction(agent.id, 'update')
                          }
                        >
                          {agent.state === 'broken'
                            ? t('settings.artifacts.repair')
                            : t('settings.artifacts.update')}
                        </Button>
                      ) : null}
                      {agent.actions.includes('uninstall') ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={
                            isRowBusy && busyAgent?.action === 'uninstall'
                          }
                          disabled={anyBusy}
                          onClick={() =>
                            void runAgentAction(agent.id, 'uninstall')
                          }
                        >
                          {t('common.action.remove')}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </>
        )}
      </div>
    </div>
  )
}
