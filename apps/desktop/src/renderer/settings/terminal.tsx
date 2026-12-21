import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  SettingsState,
  TerminalAppearanceMode,
  TerminalAppId,
} from '../../shared/bridge.ts'
import type { TerminalAction, TerminalStatus } from '../../shared/terminal.ts'
import { errorMessage } from '../store.ts'
import {
  formatTerminalProfileSummary,
  useTerminalProfile,
} from '../terminal-profile-store.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Select, type SelectOption } from '../ui/select.tsx'
import { vela } from '../vela.ts'
import { styles } from './settings-page-styles.ts'

type TerminalPreferencePatch = Partial<
  Pick<SettingsState, 'defaultTerminal' | 'terminalAppearance'>
>

export function Terminal({
  settings,
  onUpdate,
}: {
  settings?: Pick<SettingsState, 'defaultTerminal' | 'terminalAppearance'>
  onUpdate?: (patch: TerminalPreferencePatch) => void
}) {
  const configuredApp: TerminalAppId = settings?.defaultTerminal ?? 'auto'
  const appearanceMode: TerminalAppearanceMode =
    settings?.terminalAppearance ?? 'system'
  const {
    snapshot: profileSnapshot,
    error: profileError,
    refresh: refreshProfile,
  } = useTerminalProfile(configuredApp, appearanceMode)

  const [status, setStatus] = useState<TerminalStatus>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const run = useCallback(async (action: TerminalAction) => {
    setBusy(true)
    setError('')
    try {
      setStatus(await vela.terminal(action))
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }, [])
  useEffect(() => {
    void run('status')
  }, [run])

  const detectedDefaultName =
    profileSnapshot?.detectedDefaultApp.name ?? 'Terminal'
  const resolvedAppName = profileSnapshot?.resolvedApp.name ?? 'Terminal'

  const appOptions = useMemo<SelectOption<TerminalAppId>[]>(() => {
    const items: SelectOption<TerminalAppId>[] = [
      { value: 'auto', label: `Auto (${detectedDefaultName})` },
    ]
    const seen = new Set<TerminalAppId>(['auto'])
    for (const app of profileSnapshot?.installedApps ?? []) {
      if (seen.has(app.id)) continue
      seen.add(app.id)
      items.push({ value: app.id, label: app.name })
    }
    if (!seen.has(configuredApp)) {
      items.push({ value: configuredApp, label: configuredApp })
    }
    return items
  }, [configuredApp, detectedDefaultName, profileSnapshot?.installedApps])

  const appearanceOptions = useMemo<SelectOption<TerminalAppearanceMode>[]>(
    () => [
      {
        value: 'system',
        label: `Match default terminal (${resolvedAppName})`,
      },
      { value: 'vela', label: 'Match Vela theme' },
    ],
    [resolvedAppName],
  )

  const summaryText = profileSnapshot
    ? formatTerminalProfileSummary(profileSnapshot, appearanceMode)
    : undefined

  return (
    <>
      {onUpdate ? (
        <>
          <p className={styles.groupLabel}>Terminal</p>
          <div className={styles.card}>
            <div className={styles.cardRow}>
              <div className={styles.cardMain}>
                <label
                  className={styles.cardTitle}
                  htmlFor="general-default-terminal"
                >
                  Default terminal app
                </label>
                <span className={styles.cardSub}>
                  Used when opening folders in an external terminal and
                  inheriting terminal preferences.
                </span>
              </div>
              <Select
                id="general-default-terminal"
                label="Default terminal app"
                value={configuredApp}
                options={appOptions}
                hideDot
                className="flex-none w-[224px]"
                onChange={(defaultTerminal) => onUpdate({ defaultTerminal })}
              />
            </div>
            <div className={styles.cardRow}>
              <div className={styles.cardMain}>
                <label
                  className={styles.cardTitle}
                  htmlFor="general-terminal-appearance"
                >
                  Built-in terminal appearance
                </label>
                <span className={styles.cardSub}>
                  Inherit colors, typography, and Option-key behavior from your
                  default terminal, or follow Vela’s theme.
                </span>
                {summaryText ? (
                  <span
                    className={cn(styles.cardSub, 'font-mono text-[11px]')}
                    data-terminal-profile-summary="true"
                  >
                    {summaryText}
                  </span>
                ) : null}
              </div>
              <Select
                id="general-terminal-appearance"
                label="Built-in terminal appearance"
                value={appearanceMode}
                options={appearanceOptions}
                hideDot
                className="flex-none w-[224px]"
                onChange={(terminalAppearance) =>
                  onUpdate({ terminalAppearance })
                }
              />
            </div>
            {profileError ? (
              <div className={styles.cardRow}>
                <span className={styles.error} role="alert">
                  {profileError}
                </span>
                <Button
                  variant="secondary"
                  onClick={() => void refreshProfile()}
                >
                  Retry
                </Button>
              </div>
            ) : null}
          </div>
        </>
      ) : null}

      {status || error ? (
        <>
          <p className={styles.groupLabel}>Command line</p>
          <div className={styles.card}>
            {status && (
              <div className={styles.cardRow}>
                <div className={styles.cardMain}>
                  <span className={styles.cardTitle}>Terminal launcher</span>
                  <code className={styles.monoPath}>{status.target}</code>
                  <span className={styles.cardSub}>
                    {status.active ? (
                      <>
                        Desktop finds <code>{status.active}</code> first on
                        PATH.
                      </>
                    ) : (
                      'Desktop found no vela on PATH.'
                    )}{' '}
                    Check your shell with <code>command -v vela</code>.
                  </span>
                  {status.conflict && (
                    <span className={styles.cardSub}>{status.conflict}</span>
                  )}
                  {status.installed && !status.active && (
                    <span className={styles.cardSub}>
                      Use the full path or add ~/.local/bin to your shell’s
                      PATH.
                    </span>
                  )}
                </div>
                {!status.conflict && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      void run(status.installed ? 'remove' : 'install')
                    }
                  >
                    {status.installed ? 'Remove launcher' : 'Install launcher'}
                  </Button>
                )}
              </div>
            )}
            {status?.conflict && (
              <div className={styles.cardRow}>
                <div className={styles.cardMain}>
                  <span className={styles.cardTitle}>Bundled command</span>
                  <code className={styles.monoPath}>{status.command}</code>
                </div>
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void run('status')}
                >
                  Refresh
                </Button>
              </div>
            )}
            {error && (
              <div className={styles.cardRow}>
                <span className={styles.error} role="alert">
                  {error}
                </span>
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void run('status')}
                >
                  Retry
                </Button>
              </div>
            )}
          </div>
        </>
      ) : null}
    </>
  )
}
