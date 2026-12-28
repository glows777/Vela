/**
 * `Settings › Herdr` section: connection status, socket path, remote machine management
 * (`HerdrMachinesSection`), default permission-bypass, runtime host-context switch,
 * and notification toggles + muted spaces/agents. Never auto-starts, stops, or restarts `herdr-core`.
 */

import { BellOff, RefreshCw, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { HerdrSettings, HerdrSnapshot } from '../../shared/herdr.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { errorMessage } from '../errors.ts'
import {
  refreshHerdrSettings,
  toggleMutedEntry,
  updateHerdrSettings,
  useHerdrSettings,
} from '../herdr/herdr-settings-store.ts'
import {
  buildHerdrSidebarModel,
  herdrDisplayTitle,
} from '../herdr/herdr-sidebar-model.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Switch } from '../ui/switch.tsx'
import { vela } from '../vela.ts'
import { HerdrAutoSleepRow } from './herdr-auto-sleep-row.tsx'
import { HerdrDefaultAgentRow } from './herdr-default-agent-row.tsx'
import { HerdrMachinesSection } from './herdr-machines-section.tsx'
import { IntegrationsLinkRow } from './integrations-link-row.tsx'
import { renderRichText, richToken } from './rich-text.tsx'
import { styles } from './settings-page-styles.ts'
import type { SettingsSection } from './settings-section.ts'

function formatConnectionSummary(
  snapshot: HerdrSnapshot | null,
  t: TranslateFn,
): {
  label: string
  detail: string
  connected: boolean
} {
  if (!snapshot) {
    return {
      label: t('settings.herdr.statusChecking'),
      detail: t('settings.herdr.statusCheckingDetail'),
      connected: false,
    }
  }
  if (snapshot.connection === 'connected') {
    const version = snapshot.version
      ? `herdr-core ${snapshot.version}`
      : 'herdr-core'
    const core = snapshot.coreName ? ` (${snapshot.coreName})` : ''
    return {
      label: t('settings.herdr.statusConnected', {
        version: `${version}${core}`,
      }),
      detail: t('settings.herdr.statusConnectedDetail'),
      connected: true,
    }
  }
  if (snapshot.connection === 'disabled') {
    return {
      label: t('settings.herdr.statusDisabled'),
      detail: t('settings.herdr.statusDisabledDetail'),
      connected: false,
    }
  }
  if (snapshot.connection === 'unavailable') {
    return {
      label: t('settings.herdr.statusUnavailable'),
      detail: snapshot.error || t('settings.herdr.statusUnavailableDetail'),
      connected: false,
    }
  }
  return {
    label: t('settings.herdr.statusNotRunning'),
    detail: snapshot.error || t('settings.herdr.statusNotRunningDetail'),
    connected: false,
  }
}

function formatMutedSpaceLabel(
  key: string,
  spaceLabels: ReadonlyMap<string, string>,
): string {
  const known = spaceLabels.get(key)
  if (known) return known
  const sep = key.indexOf('::')
  if (sep < 0) return key
  const machine = key.slice(0, sep)
  const rawId = key.slice(sep + 2)
  const cleanId = rawId.startsWith('folder:') ? rawId.slice(7) : rawId
  return machine ? `${machine} · ${cleanId}` : cleanId
}

export function SettingsHerdr({
  onNavigate,
}: {
  onNavigate?: (section: SettingsSection) => void
} = {}) {
  const { t } = useI18n()
  const [snapshot, setSnapshot] = useState<HerdrSnapshot | null>(null)
  const herdrSettings = useHerdrSettings()
  const [reconnecting, setReconnecting] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    let active = true
    mountedRef.current = true
    const off = vela.herdr.onSnapshot((next) => {
      if (active) setSnapshot(next)
    })
    void vela.herdr.getSnapshot().then(
      (next) => {
        if (active) setSnapshot(next)
      },
      (cause) => {
        if (active) setError(errorMessage(cause))
      },
    )
    void refreshHerdrSettings()
    return () => {
      active = false
      mountedRef.current = false
      off()
    }
  }, [])

  const liveCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const terminal of snapshot?.terminals ?? []) {
      if (terminal.state !== 'live') continue
      const key = terminal.machine ?? ''
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }, [snapshot])

  const spaceLabels = useMemo(() => {
    const map = new Map<string, string>()
    if (!snapshot) return map
    const model = buildHerdrSidebarModel(snapshot)
    for (const group of model.machines) {
      for (const space of group.spaces) {
        map.set(
          space.key,
          group.machine ? `${group.machine} · ${space.name}` : space.name,
        )
      }
    }
    return map
  }, [snapshot])

  const terminalLabels = useMemo(() => {
    const map = new Map<string, string>()
    if (!snapshot) return map
    for (const terminal of snapshot.terminals) {
      map.set(terminal.address, herdrDisplayTitle(terminal, snapshot))
    }
    return map
  }, [snapshot])

  const summary = formatConnectionSummary(snapshot, t)
  const localLive = liveCounts.get('') ?? 0

  const handleReconnect = async () => {
    setError(null)
    setReconnecting(true)
    try {
      await vela.herdr.reconnect()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setReconnecting(false)
    }
  }

  const handleSaveSettings = async (patch: Partial<HerdrSettings>) => {
    setError(null)
    try {
      await updateHerdrSettings(patch)
    } catch (cause) {
      if (mountedRef.current) setError(errorMessage(cause))
    }
  }

  const handleCopy = async (id: string, text: string) => {
    try {
      await vela.copyMessageCode(text)
      setCopiedId(id)
      window.setTimeout(() => {
        setCopiedId((current) => (current === id ? null : current))
      }, 1500)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const totalMuted =
    herdrSettings.mutedSpaces.length + herdrSettings.mutedTerminals.length

  return (
    <>
      <div className={styles.panelHead}>
        <div className={styles.heading}>
          <h2 className={styles.title2}>{t('settings.herdr.title')}</h2>
          <p className={styles.note}>{t('settings.herdr.note')}</p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          loading={reconnecting}
          disabled={reconnecting || snapshot?.connection === 'disabled'}
          onClick={() => void handleReconnect()}
        >
          <RefreshCw size={13} aria-hidden="true" />
          <span>{t('settings.herdr.reconnect')}</span>
        </Button>
      </div>

      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}

      <p className={styles.groupLabel}>{t('settings.herdr.connectionGroup')}</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>
              <span>{t('settings.herdr.statusLabel')}</span>
              <span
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
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <span className={styles.cardTitle}>
              {t('settings.herdr.socketLabel')}
            </span>
            <span className={styles.monoPath}>
              {snapshot?.socketPath ?? t('settings.herdr.socketUnset')}
            </span>
          </div>
        </div>
      </div>

      <HerdrMachinesSection
        snapshot={snapshot}
        connected={summary.connected}
        localLive={localLive}
        liveCounts={liveCounts}
        copiedId={copiedId}
        onCopy={(id, text) => void handleCopy(id, text)}
        onError={setError}
      />

      <p className={styles.groupLabel}>
        {t('settings.herdr.permissionsGroup')}
      </p>
      <div className={styles.card}>
        <HerdrDefaultAgentRow
          value={herdrSettings.defaultAgent}
          onChange={(defaultAgent) => void handleSaveSettings({ defaultAgent })}
        />
        <HerdrAutoSleepRow
          value={herdrSettings.autoSleepMinutes}
          onChange={(autoSleepMinutes) =>
            void handleSaveSettings({ autoSleepMinutes })
          }
        />
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label={t('settings.herdr.bypassLabel')}
              checked={herdrSettings.bypassPermissionsByDefault}
              onCheckedChange={(checked) =>
                void handleSaveSettings({ bypassPermissionsByDefault: checked })
              }
            />
            <span className={styles.cardSub}>
              {renderRichText(
                t('settings.herdr.bypassSub', {
                  agy: richToken('agy'),
                  pi: richToken('pi'),
                }),
                { agy: <code>agy</code>, pi: <code>pi</code> },
              )}
            </span>
          </div>
        </div>
      </div>

      <p className={styles.groupLabel}>
        {t('settings.herdr.hostContextGroup')}
      </p>
      <div data-settings-herdr-host-context="true" className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label={t('settings.herdr.hostContextLabel')}
              checked={herdrSettings.injectHostContext}
              onCheckedChange={(checked) =>
                void handleSaveSettings({ injectHostContext: checked })
              }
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

        <IntegrationsLinkRow
          dataAttr="data-herdr-integrations-link"
          title={t('settings.herdr.integrationsLinkTitle')}
          description={t('settings.herdr.integrationsLinkSub')}
          onNavigate={onNavigate}
        />
      </div>

      <p className={styles.groupLabel}>
        {t('settings.herdr.notificationsGroup')}
      </p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label={t('settings.herdr.notifyTurnLabel')}
              checked={herdrSettings.notifyOnTurnComplete}
              onCheckedChange={(checked) =>
                void handleSaveSettings({ notifyOnTurnComplete: checked })
              }
            />
            <span className={styles.cardSub}>
              {t('settings.herdr.notifyTurnSub')}
            </span>
          </div>
        </div>

        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label={t('settings.herdr.suppressHerdrLabel')}
              checked={herdrSettings.suppressWhenHerdrFrontmost}
              onCheckedChange={(checked) =>
                void handleSaveSettings({ suppressWhenHerdrFrontmost: checked })
              }
            />
            <span className={styles.cardSub}>
              {t('settings.herdr.suppressHerdrSub')}
            </span>
          </div>
        </div>

        {totalMuted > 0 ? (
          <div className={styles.cardRow} data-herdr-muted-list="true">
            <div className={styles.cardMain}>
              <div className="flex items-center justify-between gap-2">
                <span className={styles.cardTitle}>
                  <BellOff
                    size={13}
                    className="text-muted"
                    aria-hidden="true"
                  />
                  <span>
                    {t('settings.herdr.mutedHeading', { count: totalMuted })}
                  </span>
                </span>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    void handleSaveSettings({
                      mutedSpaces: [],
                      mutedTerminals: [],
                    })
                  }
                >
                  {t('settings.herdr.unmuteAll')}
                </Button>
              </div>
              <div className={styles.credList}>
                {herdrSettings.mutedSpaces.map((spaceKey) => {
                  const label = formatMutedSpaceLabel(spaceKey, spaceLabels)
                  return (
                    <button
                      key={`space:${spaceKey}`}
                      type="button"
                      className={cn(
                        styles.credItem,
                        'inline-flex items-center gap-1.5 hover:text-ink hover:border-border-strong',
                      )}
                      title={t('settings.herdr.unmuteSpaceTitle', { label })}
                      onClick={() =>
                        void handleSaveSettings({
                          mutedSpaces: toggleMutedEntry(
                            herdrSettings.mutedSpaces,
                            spaceKey,
                          ),
                        })
                      }
                    >
                      <span>
                        {t('settings.herdr.mutedSpaceItem', { label })}
                      </span>
                      <X size={11} aria-hidden="true" />
                    </button>
                  )
                })}
                {herdrSettings.mutedTerminals.map((address) => {
                  const label = terminalLabels.get(address) ?? address
                  return (
                    <button
                      key={`term:${address}`}
                      type="button"
                      className={cn(
                        styles.credItem,
                        'inline-flex items-center gap-1.5 hover:text-ink hover:border-border-strong',
                      )}
                      title={t('settings.herdr.unmuteAgentTitle', {
                        label,
                        address,
                      })}
                      onClick={() =>
                        void handleSaveSettings({
                          mutedTerminals: toggleMutedEntry(
                            herdrSettings.mutedTerminals,
                            address,
                          ),
                        })
                      }
                    >
                      <span>{label}</span>
                      <X size={11} aria-hidden="true" />
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </>
  )
}
