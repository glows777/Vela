/**
 * Group 2 (`Vela Managed MCP & Plugins`) for `Settings › Integrations`:
 * Shared Artifacts Service, Open Artifacts 5-engine adapter matrix, and
 * collapsed read-only `vela-project-mcp` session-isolation metadata.
 */

import { Play, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type { ProjectMcpIntegrationMetadata } from '../../shared/integrations.ts'
import type {
  OpenArtifactsAgentAction,
  OpenArtifactsAgentIntegration,
  OpenArtifactsAgentIntegrationsSnapshot,
  OpenArtifactsInstallableAgentId,
  OpenArtifactsStatus,
} from '../../shared/open-artifacts.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { Switch } from '../ui/switch.tsx'
import { renderRichText, richToken } from './rich-text.tsx'
import {
  DisclosureChevron,
  describeArtifactsService,
  EngineChip,
  type EngineChipState,
  INTEGRATIONS_OA_ORDER,
  type IntegrationBadgeTone,
  integrationBadgeClass,
  oaAgentToIconEngine,
  orderById,
  StatusDotText,
} from './settings-integrations-shared.tsx'
import { hubStyles } from './settings-integrations-styles.ts'
import { styles } from './settings-page-styles.ts'

const PROJECT_MCP_LABEL = 'vela-project-mcp'

function describeOpenArtifactsBadge(
  agent: OpenArtifactsAgentIntegration,
  t: TranslateFn,
): { label: string; tone: IntegrationBadgeTone } {
  switch (agent.state) {
    case 'installed':
      return {
        label: agent.version
          ? t('settings.artifacts.badgeInstalledVersion', {
              version: agent.version,
            })
          : t('settings.artifacts.badgeInstalled'),
        tone: 'positive',
      }
    case 'outdated':
      return {
        label: agent.version
          ? t('settings.artifacts.badgeOutdatedVersion', {
              version: agent.version,
            })
          : t('settings.artifacts.badgeOutdated'),
        tone: 'attention',
      }
    case 'broken':
      return {
        label: t('settings.artifacts.badgeBroken'),
        tone: 'attention',
      }
    case 'not_found':
      return {
        label: t('settings.artifacts.badgeNotDetected'),
        tone: 'neutral',
      }
    default:
      return {
        label: t('settings.artifacts.badgeNotInstalled'),
        tone: 'neutral',
      }
  }
}

function describeOpenArtifactsSub(
  agent: OpenArtifactsAgentIntegration,
  t: TranslateFn,
): string {
  if (agent.note) return agent.note
  if (!agent.found) return t('settings.artifacts.agentNotDetected')
  return agent.id === 'vela'
    ? t('settings.artifacts.agentVelaSkill')
    : t('settings.artifacts.agentPlugin')
}

function oaChipSpec(
  agent: OpenArtifactsAgentIntegration,
  t: TranslateFn,
): {
  chipState: EngineChipState
  pressed: boolean
  title: string
  action?: OpenArtifactsAgentAction
} {
  if (!agent.found || agent.state === 'not_found') {
    return {
      chipState: 'uninstalled',
      pressed: false,
      title: t('settings.integrations.mcp.oaChipNotFoundTitle', {
        engine: agent.title,
      }),
    }
  }
  if (agent.state === 'outdated' || agent.state === 'broken') {
    return {
      chipState: 'drifted',
      pressed: true,
      title: t(
        agent.state === 'broken'
          ? 'settings.integrations.mcp.oaChipBrokenTitle'
          : 'settings.integrations.mcp.oaChipOutdatedTitle',
        { engine: agent.title },
      ),
      action: agent.actions.includes('update') ? 'update' : undefined,
    }
  }
  if (agent.state === 'installed') {
    return {
      chipState: 'active',
      pressed: true,
      title: t('settings.integrations.mcp.oaChipInstalledTitle', {
        engine: agent.title,
      }),
      action: agent.actions.includes('uninstall') ? 'uninstall' : undefined,
    }
  }
  return {
    chipState: 'off',
    pressed: false,
    title: t('settings.integrations.mcp.oaChipAbsentTitle', {
      engine: agent.title,
    }),
    action: agent.actions.includes('install') ? 'install' : undefined,
  }
}

function projectMcpMechanismNote(
  mechanism: ProjectMcpIntegrationMetadata['engines'][number]['mechanism'],
  t: TranslateFn,
): string {
  switch (mechanism) {
    case 'claude-mcp-config':
      return t('settings.integrations.mcp.projectMcpNoteHttp')
    case 'agy-add-dir':
      return t('settings.integrations.mcp.projectMcpNotePlugin')
    case 'codex-config-override':
      return t('settings.integrations.mcp.projectMcpNoteCodex')
    default:
      return t('settings.integrations.mcp.projectMcpNoteExtension')
  }
}

/** Open Artifacts 5-engine plugin disclosure embedded inside the Group 2 card. */
function OpenArtifactsIntegrationsSection({
  snapshot,
  disabled = false,
  busyKey,
  anyBusy,
  onAction,
  onInstallMissing,
  highlighted = false,
  defaultOpen = false,
  embedded = false,
  t,
}: {
  snapshot: OpenArtifactsAgentIntegrationsSnapshot
  disabled?: boolean
  busyKey: string | null
  anyBusy: boolean
  onAction: (
    id: OpenArtifactsInstallableAgentId,
    action: OpenArtifactsAgentAction,
  ) => void
  onInstallMissing?: () => void
  highlighted?: boolean
  defaultOpen?: boolean
  embedded?: boolean
  t: TranslateFn
}) {
  const [open, setOpen] = useState(defaultOpen)
  useEffect(() => {
    if (highlighted) setOpen(true)
  }, [highlighted])

  const orderedAgents = orderById(snapshot.agents, INTEGRATIONS_OA_ORDER)
  const readyCount = orderedAgents.filter(
    (agent) => agent.state === 'installed' || agent.state === 'outdated',
  ).length
  const attentionCount = orderedAgents.filter(
    (agent) => agent.state === 'outdated' || agent.state === 'broken',
  ).length
  const missingInstallable = orderedAgents.filter(
    (agent) =>
      agent.found &&
      agent.state === 'not_installed' &&
      agent.actions.includes('install'),
  )

  const body = (
    <div
      id="row-oa-plugins"
      data-settings-artifacts-agents="true"
      data-search-hit={highlighted ? 'true' : undefined}
      className={embedded ? styles.disclosureWrap : styles.card}
    >
      {disabled ? (
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <span className={styles.cardTitle}>
              {t('settings.integrations.mcp.oaTitle')}
            </span>
            <span className={styles.cardSub}>
              {t('settings.artifacts.agentsDisabled')}
            </span>
          </div>
        </div>
      ) : !snapshot.available ? (
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <span className={styles.cardTitle}>
              {t('settings.integrations.mcp.oaTitle')}
            </span>
            <span className={styles.cardSub}>
              {snapshot.error
                ? t('settings.artifacts.agentCheckFailed')
                : t('settings.artifacts.statusNotInstalledDetail')}
            </span>
            {snapshot.error ? (
              <span className={styles.error} role="alert">
                {snapshot.error}
              </span>
            ) : null}
          </div>
        </div>
      ) : (
        <>
          <div className={hubStyles.disclosureRow}>
            <button
              type="button"
              className="flex flex-1 flex-col gap-[2px] min-w-0 border-0 bg-transparent p-0 text-left cursor-default"
              aria-expanded={open}
              onClick={() => setOpen((cur) => !cur)}
            >
              <div className={styles.cardTitle}>
                <span>{t('settings.integrations.mcp.oaTitle')}</span>
                {attentionCount > 0 ? (
                  <span className={integrationBadgeClass('attention')}>
                    {t('settings.integrations.mcp.oaUpdateCount', {
                      count: attentionCount,
                    })}
                  </span>
                ) : (
                  <StatusDotText live={readyCount > 0}>
                    {t('settings.integrations.mcp.oaConnectedCount', {
                      ready: readyCount,
                      total: orderedAgents.length || 5,
                    })}
                  </StatusDotText>
                )}
              </div>
              <span className={styles.cardSub}>
                {t('settings.integrations.mcp.oaDesc')}
              </span>
            </button>

            <div className={styles.rowActions}>
              <fieldset
                className={cn(hubStyles.chipStrip, 'm-0 p-0 border-0')}
                aria-label={t('settings.integrations.mcp.oaTitle')}
              >
                {orderedAgents.map((agent) => {
                  const spec = oaChipSpec(agent, t)
                  return (
                    <EngineChip
                      key={agent.id}
                      engine={oaAgentToIconEngine(agent.id)}
                      state={spec.chipState}
                      title={spec.title}
                      pressed={spec.pressed}
                      disabled={anyBusy}
                      dataAttr={{ 'data-oa-chip': agent.id }}
                      onClick={
                        spec.action
                          ? () => onAction(agent.id, spec.action!)
                          : undefined
                      }
                    />
                  )
                })}
              </fieldset>
              <button
                type="button"
                className={hubStyles.disclosureIconBtn}
                aria-expanded={open}
                aria-label={t('settings.integrations.mcp.oaExpandAria')}
                onClick={() => setOpen((cur) => !cur)}
              >
                <DisclosureChevron open={open} />
              </button>
            </div>
          </div>

          <Collapsible open={open}>
            <div>
              {snapshot.error ? (
                <div className={hubStyles.subRow}>
                  <span className={styles.error} role="alert">
                    {snapshot.error}
                  </span>
                </div>
              ) : null}
              {snapshot.nodeWarning ? (
                <div
                  data-agent-node-warning="true"
                  className={hubStyles.subRow}
                >
                  <span className={styles.cardSub}>{snapshot.nodeWarning}</span>
                </div>
              ) : null}
              {missingInstallable.length > 0 && onInstallMissing ? (
                <div
                  data-oa-install-missing-bar="true"
                  className={hubStyles.subRow}
                >
                  <span className={styles.cardSub}>
                    {t('settings.integrations.mcp.oaMissingBar', {
                      count: missingInstallable.length,
                    })}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    data-oa-install-missing="true"
                    loading={busyKey === 'oa:install-missing'}
                    disabled={anyBusy}
                    onClick={onInstallMissing}
                  >
                    {t('settings.integrations.mcp.oaInstallMissing', {
                      count: missingInstallable.length,
                    })}
                  </Button>
                </div>
              ) : null}

              {orderedAgents.map((agent) => {
                const badge = describeOpenArtifactsBadge(agent, t)
                const checked =
                  agent.state === 'installed' || agent.state === 'outdated'
                const canInstall = agent.actions.includes('install')
                const canUninstall = agent.actions.includes('uninstall')
                const switchDisabled =
                  anyBusy ||
                  !agent.found ||
                  (checked ? !canUninstall : !canInstall)
                return (
                  <div
                    key={agent.id}
                    data-agent-integration-row={agent.id}
                    className={hubStyles.subRow}
                  >
                    <div className={hubStyles.engineRowLeft}>
                      <AgentIcon
                        engine={oaAgentToIconEngine(agent.id)}
                        size={14}
                      />
                      <div className={styles.cardMain}>
                        <span className={hubStyles.engineRowTitle}>
                          {agent.title}
                        </span>
                        <span className={styles.cardSub}>
                          {describeOpenArtifactsSub(agent, t)}
                        </span>
                      </div>
                    </div>

                    <div className={styles.rowActions}>
                      <span
                        data-agent-integration-state={agent.state}
                        className={integrationBadgeClass(badge.tone)}
                      >
                        {badge.label}
                      </span>
                      {agent.actions.includes('update') ? (
                        <Button
                          variant="primary"
                          size="sm"
                          loading={busyKey === `oa:${agent.id}:update`}
                          disabled={anyBusy}
                          onClick={() => onAction(agent.id, 'update')}
                        >
                          {agent.state === 'broken'
                            ? t('settings.artifacts.repair')
                            : t('settings.artifacts.update')}
                        </Button>
                      ) : null}
                      <Switch
                        data-oa-switch={agent.id}
                        checked={checked}
                        disabled={switchDisabled}
                        aria-label={t(
                          'settings.integrations.mcp.oaSwitchAria',
                          {
                            engine: agent.title,
                          },
                        )}
                        onCheckedChange={(nextChecked) => {
                          if (nextChecked && canInstall) {
                            onAction(agent.id, 'install')
                          } else if (!nextChecked && canUninstall) {
                            onAction(agent.id, 'uninstall')
                          }
                        }}
                      />
                    </div>
                  </div>
                )
              })}
            </div>
          </Collapsible>
        </>
      )}
    </div>
  )

  if (embedded) return body
  return (
    <>
      <p className={styles.groupLabel}>
        {t('settings.integrations.mcp.group')}
      </p>
      {body}
    </>
  )
}

/** Group 2 · Vela Managed MCP & Plugins: Shared Artifacts Service, Open Artifacts matrix, and `vela-project-mcp`. */
export function ManagedMcpSection({
  serviceStatus,
  syncedCardsCount,
  serviceBusyAction,
  canReconnectService,
  onReconnectService,
  openArtifacts,
  projectMcp,
  busyKey,
  anyBusy,
  onOpenArtifactsAction,
  onInstallMissingOpenArtifacts,
  highlightRowId,
  t,
}: {
  serviceStatus: OpenArtifactsStatus
  syncedCardsCount: number
  serviceBusyAction: 'reconnect' | 'start' | null
  canReconnectService: boolean
  onReconnectService: (start: boolean) => void
  openArtifacts: OpenArtifactsAgentIntegrationsSnapshot
  projectMcp: ProjectMcpIntegrationMetadata
  busyKey: string | null
  anyBusy: boolean
  onOpenArtifactsAction: (
    id: OpenArtifactsInstallableAgentId,
    action: OpenArtifactsAgentAction,
  ) => void
  onInstallMissingOpenArtifacts: () => void
  highlightRowId?: string | null
  t: TranslateFn
}) {
  const [projectMcpOpen, setProjectMcpOpen] = useState(false)
  useEffect(() => {
    if (highlightRowId === 'row-project-mcp') setProjectMcpOpen(true)
  }, [highlightRowId])

  const summary = describeArtifactsService(serviceStatus, t)
  const showStart =
    canReconnectService &&
    serviceStatus.canStart !== false &&
    (serviceStatus.state === 'offline' || serviceStatus.state === 'error')

  return (
    <>
      <div className={styles.groupHeadRow}>
        <p className={cn(styles.groupLabel, 'm-0')}>
          {t('settings.integrations.mcp.group')}
        </p>
        <span className={hubStyles.groupHint}>
          {t('settings.integrations.mcp.groupHint')}
        </span>
      </div>

      <div className={styles.card}>
        {/* 2a. Shared Artifacts Service */}
        <div
          id="row-artifacts-svc"
          data-settings-artifacts="true"
          data-search-hit={
            highlightRowId === 'row-artifacts-svc' ? 'true' : undefined
          }
          className={styles.cardRow}
        >
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>
              <span>{t('settings.artifacts.serviceGroup')}</span>
              <span
                data-artifacts-service-status={serviceStatus.state}
                className={
                  summary.connected
                    ? cn(styles.statusInline, 'text-ink')
                    : styles.badge
                }
              >
                {summary.connected ? (
                  <span
                    className={cn(styles.statusDot, 'bg-live-dot')}
                    aria-hidden="true"
                  />
                ) : null}
                <span>{summary.label}</span>
              </span>
            </div>
            <span className={styles.cardSub}>
              {summary.detail}
              {serviceStatus.state === 'connected'
                ? ` ${
                    syncedCardsCount === 0
                      ? t('settings.artifacts.syncedEmpty')
                      : t('settings.artifacts.syncedCount', {
                          count: syncedCardsCount,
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
                loading={serviceBusyAction === 'start'}
                disabled={serviceBusyAction !== null}
                onClick={() => onReconnectService(true)}
              >
                <Play size={12.5} aria-hidden="true" />
                <span>{t('settings.artifacts.startService')}</span>
              </Button>
            ) : null}
            <Button
              variant="secondary"
              size="sm"
              loading={serviceBusyAction === 'reconnect'}
              disabled={!canReconnectService || serviceBusyAction !== null}
              onClick={() => onReconnectService(false)}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>{t('settings.artifacts.reconnect')}</span>
            </Button>
          </div>
        </div>

        {/* 2b. Open Artifacts 5-Engine Adapter Matrix */}
        <OpenArtifactsIntegrationsSection
          snapshot={openArtifacts}
          disabled={serviceStatus.state === 'disabled'}
          busyKey={busyKey}
          anyBusy={anyBusy}
          onAction={onOpenArtifactsAction}
          onInstallMissing={onInstallMissingOpenArtifacts}
          highlighted={highlightRowId === 'row-oa-plugins'}
          embedded
          t={t}
        />

        {/* 2c. vela-project-mcp (Collapsed read-only zero-pollution metadata) */}
        <div
          id="row-project-mcp"
          data-integrations-project-mcp="true"
          data-search-hit={
            highlightRowId === 'row-project-mcp' ? 'true' : undefined
          }
          className={styles.disclosureWrap}
        >
          <button
            type="button"
            className={styles.disclosureTrigger}
            aria-expanded={projectMcpOpen}
            onClick={() => setProjectMcpOpen((cur) => !cur)}
          >
            <div className={styles.cardMain}>
              <div className={styles.cardTitle}>
                <span className="font-mono text-[13px]">
                  {PROJECT_MCP_LABEL}
                </span>
                <span className={styles.badge}>
                  {t('settings.integrations.mcp.projectMcpBadge')}
                </span>
              </div>
              <span className={styles.cardSub}>
                {renderRichText(
                  t('settings.integrations.mcp.projectMcpDesc', {
                    dirMode: richToken('dirMode'),
                    secretMode: richToken('secretMode'),
                  }),
                  {
                    dirMode: <code>{projectMcp.sessionDirMode}</code>,
                    secretMode: <code>{projectMcp.secretFileMode}</code>,
                  },
                )}
              </span>
            </div>
            <div className={styles.rowActions}>
              <StatusDotText live>
                {t('settings.integrations.mcp.projectMcpReady', {
                  count: projectMcp.engines.length || 5,
                })}
              </StatusDotText>
              <DisclosureChevron open={projectMcpOpen} />
            </div>
          </button>

          <Collapsible open={projectMcpOpen}>
            <div className={styles.disclosureBody}>
              <div className="flex flex-col gap-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                  <span className="text-subtle">
                    {t('settings.integrations.mcp.projectMcpSessionRoot')}
                  </span>
                  <code className={cn(styles.monoPath, 'selectable')}>
                    {projectMcp.sessionRootPath}
                  </code>
                </div>
                <div className={hubStyles.mechGrid}>
                  {projectMcp.engines.map((engine) => (
                    <div
                      key={engine.id}
                      data-project-mcp-engine={engine.id}
                      className={hubStyles.mechRow}
                    >
                      <span className={hubStyles.mechEngine}>
                        <AgentIcon engine={engine.id} size={13} />
                        <span>{engine.title}</span>
                      </span>
                      <code className="font-mono text-[11px] text-muted wrap-anywhere selectable">
                        {engine.flagSummary}
                      </code>
                      <span className={hubStyles.mechNote}>
                        {projectMcpMechanismNote(engine.mechanism, t)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </Collapsible>
        </div>
      </div>
    </>
  )
}
