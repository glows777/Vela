/**
 * `Settings › Artifacts` section: calm connection overview, manual reconnect /
 * start controls, and strictly opt-in agent plugin/skill installation for the
 * local shared artifact service (`window.vela.openArtifacts`).
 * Never auto-installs any plugin or skill and never exposes internal transport
 * or protocol plumbing terms in primary UI copy.
 */

import { Play, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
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
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { vela } from '../vela.ts'
import { styles } from './settings-page-styles.ts'

function describeStatus(status: OpenArtifactsStatus): {
  label: string
  detail: string
  connected: boolean
} {
  if (status.state === 'connected') {
    const version = status.version ? ` · v${status.version}` : ''
    if (status.error) {
      return {
        label: `Connected${version} · Sync issue`,
        detail: status.error,
        connected: false,
      }
    }
    return {
      label: `Connected${version}`,
      detail:
        'Synced with active sessions. Shared interactive documents open beside chat.',
      connected: true,
    }
  }
  if (status.state === 'disabled') {
    return {
      label: 'Disabled',
      detail: 'Disabled in this environment.',
      connected: false,
    }
  }
  if (status.state === 'error') {
    return {
      label: 'Connection error',
      detail:
        status.error ||
        'Could not reach the local artifact service. Try reconnecting or starting it again.',
      connected: false,
    }
  }
  if (status.canStart === false) {
    return {
      label: 'Not installed',
      detail: 'No local artifact service runtime was found on this computer.',
      connected: false,
    }
  }
  return {
    label: 'Not running',
    detail: 'Ready to start on demand for shared interactive documents.',
    connected: false,
  }
}

function describeAgentBadge(agent: OpenArtifactsAgentIntegration): string {
  const version = agent.version ? ` · v${agent.version}` : ''
  switch (agent.state) {
    case 'installed':
      return `Installed${version}`
    case 'outdated':
      return `Update available${version}`
    case 'broken':
      return 'Needs repair'
    case 'not_found':
      return 'Not detected'
    default:
      return 'Not installed'
  }
}

function describeAgentSub(agent: OpenArtifactsAgentIntegration): string {
  if (agent.note) return agent.note
  if (!agent.found) return 'Not detected on this computer.'
  return agent.id === 'vela' ? 'Vela Projects and CLI skill.' : 'Agent plugin.'
}

export function SettingsArtifacts() {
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

  const summary = describeStatus(status)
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
        setAgentsError(result.error || 'Could not update agent integration.')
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
          <h2 className={styles.title2}>Artifacts</h2>
          <p className={styles.note}>
            Built-in diagrams, interactive web previews, and workspace files
            work offline with strict isolation; external network access is
            blocked by default and toggleable per artifact.
          </p>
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
              <span>Start service</span>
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
            <span>Reconnect</span>
          </Button>
        </div>
      </div>

      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}

      <p className={styles.groupLabel}>Shared artifact service</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>
              <span>Status</span>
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
              <span className={styles.cardTitle}>Synced artifacts</span>
              <span className={styles.cardSub}>
                {cards.length === 0
                  ? 'No shared artifacts in active sessions yet.'
                  : cards.length === 1
                    ? '1 shared artifact available.'
                    : `${cards.length} shared artifacts available.`}
              </span>
            </div>
          </div>
        ) : null}
      </div>

      <div className="mt-[14px] mb-[-2px] flex items-center justify-between gap-2 pl-[2px]">
        <p className="m-0 text-muted text-[length:var(--vela-text-xs)] font-semibold">
          Agent integrations (optional)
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
            <span>Refresh</span>
          </Button>
        ) : null}
      </div>
      <p className={cn(styles.cardSub, 'm-0 pl-[2px]')}>
        Optional plugins and skills so coding agents can create shared
        artifacts. Nothing is installed automatically.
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
              Unavailable while disabled in this environment.
            </span>
          </div>
        ) : !agentsSnapshot && agentsLoading ? (
          <div className={styles.cardRow}>
            <span className={styles.cardSub}>Checking installed agents…</span>
          </div>
        ) : !agentsSnapshot?.available ? (
          <div className={styles.cardRow}>
            <span className={styles.cardSub}>
              {agentsError
                ? 'Could not check installed agents. Click Refresh to try again.'
                : 'No local artifact service runtime was found on this computer.'}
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
                        {describeAgentBadge(agent)}
                      </span>
                    </div>
                    <span className={styles.cardSub}>
                      {describeAgentSub(agent)}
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
                          Install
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
                          {agent.state === 'broken' ? 'Repair' : 'Update'}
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
                          Remove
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
