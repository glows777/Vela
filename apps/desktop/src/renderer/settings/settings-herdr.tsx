/**
 * `Settings › Herdr` section: connection status, socket path, remote machine management
 * (`HerdrMachinesSection`), default permission-bypass, notification toggles + muted spaces/agents,
 * and optional hook snippets. Never auto-starts, stops, or restarts `herdr-core`.
 */

import { BellOff, ChevronDown, ChevronRight, RefreshCw, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  HerdrAgyHostContextHookAction,
  HerdrAgyHostContextHookStatus,
  HerdrSettings,
  HerdrSnapshot,
} from '../../shared/herdr.ts'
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
import { CopyIcon } from '../ui/copy-icon.tsx'
import { Switch } from '../ui/switch.tsx'
import { vela } from '../vela.ts'
import { HerdrDefaultAgentRow } from './herdr-default-agent-row.tsx'
import { HerdrMachinesSection } from './herdr-machines-section.tsx'
import { renderRichText, richToken } from './rich-text.tsx'
import { styles } from './settings-page-styles.ts'

const AGY_HOOK_SNIPPET = JSON.stringify(
  {
    hooks: {
      SessionStart: [
        {
          command:
            'test -n "$HC_TERMINAL_ID" && hc label "$HC_TERMINAL_ID" "vela.session=agy:id:$ANTIGRAVITY_CONVERSATION_ID"; echo "{}"',
        },
      ],
      PreInvocation: [
        {
          command:
            'test -n "$HC_TERMINAL_ID" && hc label "$HC_TERMINAL_ID" "vela.session=agy:id:$ANTIGRAVITY_CONVERSATION_ID"; echo "{}"',
        },
      ],
    },
  },
  null,
  2,
)

const CODEX_SNIPPET =
  'hc run -- codex --no-daemon\n# Or add --no-daemon to your Herdr template so Codex writes a per-session rollout.'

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

function formatHookStatusBadge(
  status: HerdrAgyHostContextHookStatus | null,
  loading: boolean,
  unavailable: boolean,
  t: TranslateFn,
): {
  label: string
  installed: boolean
} {
  if (loading && !status)
    return { label: t('settings.herdr.agyHookBadgeChecking'), installed: false }
  if (unavailable || !status)
    return {
      label: t('settings.herdr.agyHookBadgeUnavailable'),
      installed: false,
    }
  switch (status.state) {
    case 'installed':
      return {
        label: t('settings.herdr.agyHookBadgeInstalled', {
          version: status.pluginVersion,
        }),
        installed: true,
      }
    case 'outdated':
      return {
        label: t('settings.herdr.agyHookBadgeOutdated'),
        installed: false,
      }
    case 'unmanaged':
      return { label: t('settings.herdr.agyHookBadgeCustom'), installed: false }
    default:
      return {
        label: t('settings.herdr.agyHookBadgeNotInstalled'),
        installed: false,
      }
  }
}

export function SettingsHerdr() {
  const { t } = useI18n()
  const [snapshot, setSnapshot] = useState<HerdrSnapshot | null>(null)
  const herdrSettings = useHerdrSettings()
  const [reconnecting, setReconnecting] = useState(false)
  const [hookStatus, setHookStatus] =
    useState<HerdrAgyHostContextHookStatus | null>(null)
  const [hookLoading, setHookLoading] = useState(false)
  const [hookUnavailable, setHookUnavailable] = useState(false)
  const [hookBusy, setHookBusy] =
    useState<HerdrAgyHostContextHookAction | null>(null)
  const [hookError, setHookError] = useState<string | null>(null)
  const [hooksOpen, setHooksOpen] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const hookRefreshGenRef = useRef(0)

  const refreshHookStatus = useCallback(async () => {
    if (typeof vela.herdr.getHostContextHookStatus !== 'function') {
      if (mountedRef.current) {
        setHookLoading(false)
        setHookUnavailable(true)
      }
      return
    }
    const gen = ++hookRefreshGenRef.current
    setHookLoading(true)
    setHookError(null)
    try {
      const next = await vela.herdr.getHostContextHookStatus()
      if (!mountedRef.current || gen !== hookRefreshGenRef.current) return
      setHookStatus(next)
      setHookUnavailable(false)
    } catch (cause) {
      if (!mountedRef.current || gen !== hookRefreshGenRef.current) return
      setHookUnavailable(true)
      setHookError(errorMessage(cause))
    } finally {
      if (mountedRef.current && gen === hookRefreshGenRef.current) {
        setHookLoading(false)
      }
    }
  }, [])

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
    void refreshHookStatus()
    return () => {
      active = false
      mountedRef.current = false
      off()
    }
  }, [refreshHookStatus])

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
      void refreshHookStatus()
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

  const handleManageHook = async (action: HerdrAgyHostContextHookAction) => {
    if (typeof vela.herdr.manageHostContextHook !== 'function') return
    const gen = ++hookRefreshGenRef.current
    setHookError(null)
    setHookBusy(action)
    try {
      const result = await vela.herdr.manageHostContextHook(action)
      if (!mountedRef.current || gen !== hookRefreshGenRef.current) return
      setHookStatus(result.status)
      setHookUnavailable(false)
      if (!result.ok) {
        setHookError(result.error || t('settings.herdr.agyHookUpdateFailed'))
      }
    } catch (cause) {
      if (mountedRef.current && gen === hookRefreshGenRef.current) {
        setHookError(errorMessage(cause))
      }
    } finally {
      if (mountedRef.current) setHookBusy(null)
    }
  }

  const hookBadge = formatHookStatusBadge(
    hookStatus,
    hookLoading,
    hookUnavailable,
    t,
  )
  const canCheckHook = typeof vela.herdr.getHostContextHookStatus === 'function'
  const showHookError = Boolean(hookError && hookError !== hookStatus?.detail)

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

        <div data-settings-agy-host-hook="true" className={styles.cardRow}>
          <div className={styles.cardMain}>
            <div className="flex items-center justify-between gap-2">
              <div className={styles.cardTitle}>
                <span>
                  {renderRichText(
                    t('settings.herdr.agyHookTitle', { agy: richToken('agy') }),
                    { agy: <code>agy</code> },
                  )}
                </span>
                <span
                  data-agy-host-hook-state={
                    hookStatus?.state ??
                    (hookUnavailable ? 'unavailable' : 'loading')
                  }
                  className={cn(
                    styles.badge,
                    hookBadge.installed && styles.badgeDefault,
                  )}
                >
                  {hookBadge.label}
                </span>
              </div>
              <div className="flex flex-none items-center gap-1.5">
                {!hookStatus && hookUnavailable && canCheckHook ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    loading={hookLoading}
                    disabled={hookLoading || hookBusy !== null}
                    onClick={() => void refreshHookStatus()}
                  >
                    {t('common.action.retry')}
                  </Button>
                ) : null}
                {hookStatus?.state === 'absent' ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    loading={hookBusy === 'install'}
                    disabled={hookBusy !== null || hookLoading}
                    onClick={() => void handleManageHook('install')}
                  >
                    {t('settings.herdr.agyHookInstall')}
                  </Button>
                ) : null}
                {hookStatus?.state === 'outdated' ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    loading={hookBusy === 'update'}
                    disabled={hookBusy !== null || hookLoading}
                    onClick={() => void handleManageHook('update')}
                  >
                    {t('settings.herdr.agyHookUpdate')}
                  </Button>
                ) : null}
                {hookStatus?.state === 'installed' ||
                hookStatus?.state === 'outdated' ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    loading={hookBusy === 'remove'}
                    disabled={hookBusy !== null || hookLoading}
                    onClick={() => void handleManageHook('remove')}
                  >
                    {t('common.action.remove')}
                  </Button>
                ) : null}
              </div>
            </div>
            <span className={styles.cardSub}>
              {hookStatus?.detail || t('settings.herdr.agyHookDefaultDetail')}
            </span>
            {showHookError ? (
              <span className={styles.error} role="alert">
                {hookError}
              </span>
            ) : null}
          </div>
        </div>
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

      <p className={styles.groupLabel}>{t('settings.herdr.hooksGroup')}</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <button
            type="button"
            className="flex flex-1 items-center justify-between gap-2 border-0 bg-transparent p-0 text-left text-ink text-[length:var(--vela-text-sm)] font-medium"
            aria-expanded={hooksOpen}
            onClick={() => setHooksOpen((open) => !open)}
          >
            <span>{t('settings.herdr.hooksToggle')}</span>
            {hooksOpen ? (
              <ChevronDown
                size={15}
                className="text-muted"
                aria-hidden="true"
              />
            ) : (
              <ChevronRight
                size={15}
                className="text-muted"
                aria-hidden="true"
              />
            )}
          </button>
        </div>

        {hooksOpen ? (
          <>
            <div className={styles.cardRow}>
              <div className={styles.cardMain}>
                <div className="flex items-center justify-between gap-2">
                  <span className={styles.cardTitle}>
                    <span>
                      {renderRichText(
                        t('settings.herdr.hooksAgyTitle', {
                          file: richToken('file'),
                        }),
                        { file: <code>hooks.json</code> },
                      )}
                    </span>
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      void handleCopy('agy-hook', AGY_HOOK_SNIPPET)
                    }
                  >
                    <CopyIcon copied={copiedId === 'agy-hook'} size={12} />
                    <span>
                      {copiedId === 'agy-hook'
                        ? t('common.action.copied')
                        : t('common.action.copy')}
                    </span>
                  </Button>
                </div>
                <span className={styles.cardSub}>
                  {t('settings.herdr.hooksAgyDesc')}
                </span>
                <pre className="m-0 mt-1.5 p-2.5 overflow-x-auto rounded-[var(--vela-radius-md)] border border-hairline bg-canvas text-ink font-mono text-[11.5px] leading-[1.45]">
                  {AGY_HOOK_SNIPPET}
                </pre>
              </div>
            </div>

            <div className={styles.cardRow}>
              <div className={styles.cardMain}>
                <div className="flex items-center justify-between gap-2">
                  <span className={styles.cardTitle}>
                    <span>
                      {renderRichText(
                        t('settings.herdr.codexSnippetTitle', {
                          flag: richToken('flag'),
                        }),
                        { flag: <code>--no-daemon</code> },
                      )}
                    </span>
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void handleCopy('codex-tip', CODEX_SNIPPET)}
                  >
                    <CopyIcon copied={copiedId === 'codex-tip'} size={12} />
                    <span>
                      {copiedId === 'codex-tip'
                        ? t('common.action.copied')
                        : t('common.action.copy')}
                    </span>
                  </Button>
                </div>
                <span className={styles.cardSub}>
                  {renderRichText(
                    t('settings.herdr.codexSnippetDesc', {
                      flag: richToken('flag'),
                    }),
                    { flag: <code>--no-daemon</code> },
                  )}
                </span>
                <pre className="m-0 mt-1.5 p-2.5 overflow-x-auto rounded-[var(--vela-radius-md)] border border-hairline bg-canvas text-ink font-mono text-[11.5px] leading-[1.45]">
                  {CODEX_SNIPPET}
                </pre>
              </div>
            </div>
          </>
        ) : null}
      </div>
    </>
  )
}
