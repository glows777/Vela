import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  DEFAULT_TERMINAL_WIDTH_MODE,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  type SettingsState,
  type TerminalAppearanceMode,
  type TerminalAppId,
  type TerminalWidthMode,
} from '../../shared/bridge.ts'
import type { TerminalAction, TerminalStatus } from '../../shared/terminal.ts'
import { resolveTerminalFontSizePx } from '../herdr/terminal-typography.ts'
import { useI18n } from '../i18n.tsx'
import { errorMessage } from '../store.ts'
import {
  formatTerminalProfileSummary,
  useTerminalProfile,
} from '../terminal-profile-store.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Select, type SelectOption } from '../ui/select.tsx'
import { vela } from '../vela.ts'
import { renderRichText, richToken } from './rich-text.tsx'
import { styles } from './settings-page-styles.ts'

type TerminalPreferencePatch = Partial<{
  defaultTerminal: TerminalAppId
  terminalAppearance: TerminalAppearanceMode
  terminalFontSize: number | null
  terminalWidthMode: TerminalWidthMode
}>

const FONT_SIZE_PRESETS = Array.from(
  { length: MAX_TERMINAL_FONT_SIZE - MIN_TERMINAL_FONT_SIZE + 1 },
  (_, index) => MIN_TERMINAL_FONT_SIZE + index,
)

const CHAT_TEXT_PX_BY_SIZE = {
  small: 12,
  default: 14,
  large: 16,
  xl: 18,
} as const

export function Terminal({
  settings,
  onUpdate,
}: {
  settings?: Pick<
    SettingsState,
    | 'defaultTerminal'
    | 'terminalAppearance'
    | 'terminalFontSize'
    | 'terminalWidthMode'
    | 'chatTextSize'
  >
  onUpdate?: (patch: TerminalPreferencePatch) => void
}) {
  const { t } = useI18n()
  const configuredApp: TerminalAppId = settings?.defaultTerminal ?? 'auto'
  const appearanceMode: TerminalAppearanceMode =
    settings?.terminalAppearance ?? 'system'
  const configuredFontSize = settings?.terminalFontSize
  const widthMode: TerminalWidthMode =
    settings?.terminalWidthMode ?? DEFAULT_TERMINAL_WIDTH_MODE
  const chatTextPx =
    CHAT_TEXT_PX_BY_SIZE[settings?.chatTextSize ?? 'default'] ?? 14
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
      {
        value: 'auto',
        label: t('settings.terminal.autoOption', { app: detectedDefaultName }),
      },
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
  }, [configuredApp, detectedDefaultName, profileSnapshot?.installedApps, t])

  const appearanceOptions = useMemo<SelectOption<TerminalAppearanceMode>[]>(
    () => [
      {
        value: 'system',
        label: t('settings.terminal.appearanceMatchDefault', {
          app: resolvedAppName,
        }),
      },
      {
        value: 'vela',
        label: t('settings.terminal.appearanceMatchVela'),
      },
    ],
    [resolvedAppName, t],
  )

  const autoFontSize = resolveTerminalFontSizePx({
    inheritedFontSize:
      appearanceMode === 'system'
        ? profileSnapshot?.profile?.fontSize
        : undefined,
    chatTextPx,
    compact: false,
  })

  const fontSizeOptions = useMemo<SelectOption<string>[]>(
    () => [
      {
        value: 'auto',
        label: t('settings.terminal.fontSizeAuto', { size: autoFontSize }),
      },
      ...FONT_SIZE_PRESETS.map((size) => ({
        value: String(size),
        label: t('settings.terminal.fontSizePx', { size }),
      })),
    ],
    [autoFontSize, t],
  )

  const widthModeOptions = useMemo<SelectOption<TerminalWidthMode>[]>(
    () => [
      {
        value: 'shrink',
        label: t('settings.terminal.widthMode.shrink'),
      },
      {
        value: 'original',
        label: t('settings.terminal.widthMode.original'),
      },
      {
        value: 'wrap',
        label: t('settings.terminal.widthMode.wrap'),
      },
    ],
    [t],
  )

  const summaryText = profileSnapshot
    ? formatTerminalProfileSummary(profileSnapshot, appearanceMode)
    : undefined

  return (
    <>
      {onUpdate ? (
        <>
          <p className={styles.groupLabel}>{t('settings.terminal.group')}</p>
          <div className={styles.card}>
            <div className={styles.cardRow}>
              <div className={styles.cardMain}>
                <label
                  className={styles.cardTitle}
                  htmlFor="general-default-terminal"
                >
                  {t('settings.terminal.defaultApp')}
                </label>
                <span className={styles.cardSub}>
                  {t('settings.terminal.defaultAppSub')}
                </span>
              </div>
              <Select
                id="general-default-terminal"
                label={t('settings.terminal.defaultApp')}
                value={configuredApp}
                options={appOptions}
                hideDot
                className={styles.rowControl}
                onChange={(defaultTerminal) => onUpdate({ defaultTerminal })}
              />
            </div>
            <div className={styles.cardRow}>
              <div className={styles.cardMain}>
                <label
                  className={styles.cardTitle}
                  htmlFor="general-terminal-appearance"
                >
                  {t('settings.terminal.appearance')}
                </label>
                <span className={styles.cardSub}>
                  {t('settings.terminal.appearanceSub')}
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
                label={t('settings.terminal.appearance')}
                value={appearanceMode}
                options={appearanceOptions}
                hideDot
                className={styles.rowControl}
                onChange={(terminalAppearance) =>
                  onUpdate({ terminalAppearance })
                }
              />
            </div>
            <div className={styles.cardRow}>
              <div className={styles.cardMain}>
                <label
                  className={styles.cardTitle}
                  htmlFor="general-terminal-font-size"
                >
                  {t('settings.terminal.fontSize')}
                </label>
                <span className={styles.cardSub}>
                  {t('settings.terminal.fontSizeSub')}
                </span>
              </div>
              <Select
                id="general-terminal-font-size"
                label={t('settings.terminal.fontSize')}
                value={
                  configuredFontSize !== undefined
                    ? String(configuredFontSize)
                    : 'auto'
                }
                options={fontSizeOptions}
                hideDot
                className={styles.rowControl}
                onChange={(nextValue) =>
                  onUpdate({
                    terminalFontSize:
                      nextValue === 'auto' ? null : Number(nextValue),
                  })
                }
              />
            </div>
            <div className={styles.cardRow}>
              <div className={styles.cardMain}>
                <label
                  className={styles.cardTitle}
                  htmlFor="general-terminal-width-mode"
                >
                  {t('settings.terminal.widthMode')}
                </label>
                <span className={styles.cardSub}>
                  {t('settings.terminal.widthModeSub')}
                </span>
              </div>
              <Select
                id="general-terminal-width-mode"
                label={t('settings.terminal.widthMode')}
                value={widthMode}
                options={widthModeOptions}
                hideDot
                className={styles.rowControl}
                onChange={(terminalWidthMode) =>
                  onUpdate({ terminalWidthMode })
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
                  {t('common.action.retry')}
                </Button>
              </div>
            ) : null}
          </div>
        </>
      ) : null}

      {status || error ? (
        <>
          <p className={styles.groupLabel}>{t('settings.terminal.cliGroup')}</p>
          <div className={styles.card}>
            {status && (
              <div className={styles.cardRow}>
                <div className={styles.cardMain}>
                  <span className={styles.cardTitle}>
                    {t('settings.terminal.launcher')}
                  </span>
                  <code className={styles.monoPath}>{status.target}</code>
                  <span className={styles.cardSub}>
                    {status.active
                      ? renderRichText(
                          t('settings.terminal.pathFound', {
                            active: richToken('active'),
                            checkCmd: richToken('cmd'),
                          }),
                          {
                            active: <code>{status.active}</code>,
                            cmd: <code>command -v vela</code>,
                          },
                        )
                      : renderRichText(
                          t('settings.terminal.pathMissing', {
                            checkCmd: richToken('cmd'),
                          }),
                          {
                            cmd: <code>command -v vela</code>,
                          },
                        )}
                  </span>
                  {status.conflict && (
                    <span className={styles.cardSub}>{status.conflict}</span>
                  )}
                  {status.installed && !status.active && (
                    <span className={styles.cardSub}>
                      {t('settings.terminal.addPathHint')}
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
                    {status.installed
                      ? t('settings.terminal.removeLauncher')
                      : t('settings.terminal.installLauncher')}
                  </Button>
                )}
              </div>
            )}
            {status?.conflict && (
              <div className={styles.cardRow}>
                <div className={styles.cardMain}>
                  <span className={styles.cardTitle}>
                    {t('settings.terminal.bundledCommand')}
                  </span>
                  <code className={styles.monoPath}>{status.command}</code>
                </div>
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void run('status')}
                >
                  {t('common.action.refresh')}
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
                  {t('common.action.retry')}
                </Button>
              </div>
            )}
          </div>
        </>
      ) : null}
    </>
  )
}
