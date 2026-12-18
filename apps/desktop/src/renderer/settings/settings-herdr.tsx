/**
 * `Settings › Herdr` section: connection status, socket path, machines & reconnect,
 * default permission-bypass and notification dedup preferences, and copyable optional hook snippets.
 * Never auto-starts, stops, or restarts `herdr-core`.
 */

import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { HerdrSettings, HerdrSnapshot } from '../../shared/herdr.ts'
import { errorMessage } from '../errors.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { Switch } from '../ui/switch.tsx'
import { vela } from '../vela.ts'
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

export function SettingsHerdr() {
  const [snapshot, setSnapshot] = useState<HerdrSnapshot | null>(null)
  const [herdrSettings, setHerdrSettings] = useState<HerdrSettings>({
    suppressWhenHerdrFrontmost: true,
    bypassPermissionsByDefault: true,
  })
  const settingsRef = useRef<HerdrSettings>(herdrSettings)
  const persistedRef = useRef<HerdrSettings>(herdrSettings)
  const keySeqRef = useRef<Record<keyof HerdrSettings, number>>({
    suppressWhenHerdrFrontmost: 0,
    bypassPermissionsByDefault: 0,
  })
  const savedSeqRef = useRef<Record<keyof HerdrSettings, number>>({
    suppressWhenHerdrFrontmost: 0,
    bypassPermissionsByDefault: 0,
  })
  const mountedRef = useRef(true)
  const [reconnecting, setReconnecting] = useState(false)
  const [connectingMachine, setConnectingMachine] = useState<string | null>(
    null,
  )
  const [hooksOpen, setHooksOpen] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const applySettings = useCallback((next: HerdrSettings) => {
    settingsRef.current = next
    setHerdrSettings(next)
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
    void vela.herdr.getSettings().then(
      (next) => {
        if (!active) return
        persistedRef.current = {
          suppressWhenHerdrFrontmost:
            savedSeqRef.current.suppressWhenHerdrFrontmost === 0
              ? next.suppressWhenHerdrFrontmost
              : persistedRef.current.suppressWhenHerdrFrontmost,
          bypassPermissionsByDefault:
            savedSeqRef.current.bypassPermissionsByDefault === 0
              ? next.bypassPermissionsByDefault
              : persistedRef.current.bypassPermissionsByDefault,
        }
        applySettings({
          suppressWhenHerdrFrontmost:
            keySeqRef.current.suppressWhenHerdrFrontmost === 0
              ? next.suppressWhenHerdrFrontmost
              : settingsRef.current.suppressWhenHerdrFrontmost,
          bypassPermissionsByDefault:
            keySeqRef.current.bypassPermissionsByDefault === 0
              ? next.bypassPermissionsByDefault
              : settingsRef.current.bypassPermissionsByDefault,
        })
      },
      () => {},
    )
    return () => {
      active = false
      mountedRef.current = false
      off()
    }
  }, [applySettings])

  const liveCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const terminal of snapshot?.terminals ?? []) {
      if (terminal.state !== 'live') continue
      const key = terminal.machine ?? ''
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }, [snapshot])

  const summary = formatConnectionSummary(snapshot)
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

  const handleMachineConnect = async (machine: string) => {
    setError(null)
    setConnectingMachine(machine)
    try {
      await vela.herdr.machineConnect(machine)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setConnectingMachine(null)
    }
  }

  const handleToggleSetting = async <K extends keyof HerdrSettings>(
    key: K,
    checked: HerdrSettings[K],
  ) => {
    setError(null)
    const seq = ++keySeqRef.current[key]
    applySettings({ ...settingsRef.current, [key]: checked })
    try {
      const saved = await vela.herdr.saveSettings({ [key]: checked })
      if (!mountedRef.current) return
      if (seq >= savedSeqRef.current[key]) {
        savedSeqRef.current[key] = seq
        persistedRef.current = { ...persistedRef.current, [key]: saved[key] }
      }
      if (keySeqRef.current[key] === seq) {
        applySettings({ ...settingsRef.current, [key]: saved[key] })
      }
    } catch (cause) {
      if (!mountedRef.current) return
      if (keySeqRef.current[key] === seq) {
        applySettings({
          ...settingsRef.current,
          [key]: persistedRef.current[key],
        })
        setError(errorMessage(cause))
      }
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

      <p className={styles.groupLabel}>Machines</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <div className={styles.cardTitle}>
              <span>This computer</span>
              <span
                className={cn(
                  styles.badge,
                  summary.connected && styles.badgeDefault,
                )}
              >
                {summary.connected
                  ? 'connected'
                  : (snapshot?.connection ?? 'offline')}
              </span>
            </div>
            <span className={styles.cardSub}>
              {localLive} live {localLive === 1 ? 'terminal' : 'terminals'}
            </span>
          </div>
        </div>

        {(snapshot?.machines ?? []).map((machine) => {
          const count = liveCounts.get(machine.name) ?? 0
          const isOnline = machine.state === 'connected'
          const busy = connectingMachine === machine.name
          return (
            <div key={machine.name} className={styles.cardRow}>
              <div className={styles.cardMain}>
                <div className={styles.cardTitle}>
                  <span>{machine.name}</span>
                  <span
                    className={cn(
                      styles.badge,
                      isOnline && styles.badgeDefault,
                    )}
                  >
                    {machine.state}
                  </span>
                </div>
                <span className={styles.cardSub}>
                  {machine.host || machine.target} · {count} live{' '}
                  {count === 1 ? 'terminal' : 'terminals'}
                  {machine.why ? ` · ${machine.why}` : ''}
                </span>
              </div>
              <div className={styles.rowActions}>
                <Button
                  variant="secondary"
                  size="sm"
                  loading={busy}
                  disabled={busy || !summary.connected}
                  onClick={() => void handleMachineConnect(machine.name)}
                >
                  Reconnect
                </Button>
              </div>
            </div>
          )
        })}

        <div className={styles.cardRow}>
          <span className={styles.cardSub}>
            Add another machine from your shell with{' '}
            <code className={styles.monoPath}>
              hc machine add &lt;user@host&gt;
            </code>
            .
          </span>
        </div>
      </div>

      <p className={styles.groupLabel}>Permissions</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label="Bypass permissions by default"
              checked={herdrSettings.bypassPermissionsByDefault}
              onCheckedChange={(checked) =>
                void handleToggleSetting('bypassPermissionsByDefault', checked)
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

      <p className={styles.groupLabel}>Notifications</p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label="Suppress Herdr alerts while Herdr.app is active"
              checked={herdrSettings.suppressWhenHerdrFrontmost}
              onCheckedChange={(checked) =>
                void handleToggleSetting('suppressWhenHerdrFrontmost', checked)
              }
            />
            <span className={styles.cardSub}>
              Avoids duplicate desktop notifications when Herdr.app is already
              frontmost. Alerts are always suppressed for the terminal you are
              actively viewing in Vela.
            </span>
          </div>
        </div>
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
