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
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { Switch } from '../ui/switch.tsx'
import { vela } from '../vela.ts'
import { HerdrMachinesSection } from './herdr-machines-section.tsx'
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

function formatConnectionSummary(snapshot: HerdrSnapshot | null): {
  label: string
  detail: string
  connected: boolean
} {
  if (!snapshot) {
    return {
      label: 'Checking…',
      detail: 'Reading Herdr connection status.',
      connected: false,
    }
  }
  if (snapshot.connection === 'connected') {
    const version = snapshot.version
      ? `herdr-core ${snapshot.version}`
      : 'herdr-core'
    const core = snapshot.coreName ? ` (${snapshot.coreName})` : ''
    return {
      label: `Connected · ${version}${core}`,
      detail:
        'Receiving live terminal snapshots and events over the local socket.',
      connected: true,
    }
  }
  if (snapshot.connection === 'disabled') {
    return {
      label: 'Disabled',
      detail: 'Disabled by VELA_HERDR_SOCKET=off in this environment.',
      connected: false,
    }
  }
  if (snapshot.connection === 'unavailable') {
    return {
      label: 'Unavailable',
      detail:
        snapshot.error ||
        'Herdr socket was not found. Start herdr-core (hc) or Herdr.app, then click Reconnect.',
      connected: false,
    }
  }
  return {
    label: 'Not running',
    detail:
      snapshot.error ||
      'herdr-core is not running on this socket. Start hc or open Herdr.app, then click Reconnect.',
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
): {
  label: string
  installed: boolean
} {
  if (loading && !status) return { label: 'Checking…', installed: false }
  if (unavailable || !status) return { label: 'Unavailable', installed: false }
  switch (status.state) {
    case 'installed':
      return { label: `Installed · v${status.pluginVersion}`, installed: true }
    case 'outdated':
      return { label: 'Update available', installed: false }
    case 'unmanaged':
      return { label: 'Custom', installed: false }
    default:
      return { label: 'Not installed', installed: false }
  }
}

export function SettingsHerdr() {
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

  const summary = formatConnectionSummary(snapshot)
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
        setHookError(
          result.error || 'Could not update Antigravity host-context hook.',
        )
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
          <h2 className={styles.title2}>Herdr</h2>
          <p className={styles.note}>
            Connect Vela Desktop to local and remote coding agents managed by
            herdr-core.
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          loading={reconnecting}
          disabled={reconnecting || snapshot?.connection === 'disabled'}
          onClick={() => void handleReconnect()}
        >
          <RefreshCw size={13} aria-hidden="true" />
          <span>Reconnect</span>
        </Button>
      </div>

      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}

      <p className={styles.groupLabel}>Connection</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>
              <span>Status</span>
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
            <span className={styles.cardTitle}>Unix socket</span>
            <span className={styles.monoPath}>
              {snapshot?.socketPath ?? 'Not configured'}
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

      <p className={styles.groupLabel}>Permissions</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label="Bypass permissions by default"
              checked={herdrSettings.bypassPermissionsByDefault}
              onCheckedChange={(checked) =>
                void handleSaveSettings({ bypassPermissionsByDefault: checked })
              }
            />
            <span className={styles.cardSub}>
              Starts new Claude Code, Codex, and Antigravity (<code>agy</code>)
              chats with permission prompts bypassed. Does not affect{' '}
              <code>pi</code>, Vela CLI, shells, or templates, and can be
              overridden per launch in New agent.
            </span>
          </div>
        </div>
      </div>

      <p className={styles.groupLabel}>Host context (optional)</p>
      <div data-settings-herdr-host-context="true" className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label="Inject Vela Desktop host context"
              checked={herdrSettings.injectHostContext}
              onCheckedChange={(checked) =>
                void handleSaveSettings({ injectHostContext: checked })
              }
            />
            <span className={styles.cardSub}>
              Passes a short startup note to new Claude Code, Codex,{' '}
              <code>pi</code>, and Vela CLI sessions (local and remote) so they
              render inline <code>vela-ui</code> and sandboxed Artifacts
              directly instead of assuming a plain terminal. Does not modify
              global config files; per session, overrides{' '}
              <code>APPEND_SYSTEM.md</code> (<code>pi</code>/Vela) or{' '}
              <code>config.toml</code> <code>developer_instructions</code>{' '}
              (Codex).
            </span>
          </div>
        </div>

        <div data-settings-agy-host-hook="true" className={styles.cardRow}>
          <div className={styles.cardMain}>
            <div className="flex items-center justify-between gap-2">
              <div className={styles.cardTitle}>
                <span>
                  Antigravity (<code>agy</code>) SessionStart hook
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
                    Retry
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
                    Install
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
                    Update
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
                    Remove
                  </Button>
                ) : null}
              </div>
            </div>
            <span className={styles.cardSub}>
              {hookStatus?.detail ||
                'Applies to local agy sessions on this computer (~/.gemini/config/plugins/vela-desktop-host); activates only inside Vela/Herdr sessions with zero effect in standalone terminals. Start a new agy session after installing.'}
            </span>
            {showHookError ? (
              <span className={styles.error} role="alert">
                {hookError}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      <p className={styles.groupLabel}>Notifications</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label="Notify when an agent finishes a turn"
              checked={herdrSettings.notifyOnTurnComplete}
              onCheckedChange={(checked) =>
                void handleSaveSettings({ notifyOnTurnComplete: checked })
              }
            />
            <span className={styles.cardSub}>
              Sends a desktop alert when a working agent completes its turn
              while Vela is unfocused.
            </span>
          </div>
        </div>

        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label="Suppress Herdr alerts while Herdr.app is active"
              checked={herdrSettings.suppressWhenHerdrFrontmost}
              onCheckedChange={(checked) =>
                void handleSaveSettings({ suppressWhenHerdrFrontmost: checked })
              }
            />
            <span className={styles.cardSub}>
              Avoids duplicate desktop notifications when Herdr.app is already
              frontmost. Alerts are always suppressed for the terminal you are
              actively viewing in Vela.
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
                  <span>Muted spaces &amp; agents ({totalMuted})</span>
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
                  Unmute all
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
                      title={`Unmute space ${label}`}
                      onClick={() =>
                        void handleSaveSettings({
                          mutedSpaces: toggleMutedEntry(
                            herdrSettings.mutedSpaces,
                            spaceKey,
                          ),
                        })
                      }
                    >
                      <span>Space: {label}</span>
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
                      title={`Unmute agent ${label} (${address})`}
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

      <p className={styles.groupLabel}>Optional hooks &amp; tips</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <button
            type="button"
            className="flex flex-1 items-center justify-between gap-2 border-0 bg-transparent p-0 text-left text-ink text-[length:var(--vela-text-sm)] font-medium"
            aria-expanded={hooksOpen}
            onClick={() => setHooksOpen((open) => !open)}
          >
            <span>Transcript binding snippets (agy &amp; Codex)</span>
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
                      Antigravity CLI (<code>hooks.json</code>)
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
                    <span>{copiedId === 'agy-hook' ? 'Copied' : 'Copy'}</span>
                  </Button>
                </div>
                <span className={styles.cardSub}>
                  Labels each agy terminal with its conversation ID for instant
                  binding on local and remote hosts.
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
                      Codex CLI (<code>--no-daemon</code>)
                    </span>
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void handleCopy('codex-tip', CODEX_SNIPPET)}
                  >
                    <CopyIcon copied={copiedId === 'codex-tip'} size={12} />
                    <span>{copiedId === 'codex-tip' ? 'Copied' : 'Copy'}</span>
                  </Button>
                </div>
                <span className={styles.cardSub}>
                  Vela injects <code>--no-daemon</code> when launching Codex so
                  shared daemon multiplexing does not block transcript binding.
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
