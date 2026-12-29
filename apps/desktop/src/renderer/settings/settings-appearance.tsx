import { useMemo, useState } from 'react'
import type {
  ChatTextSize,
  DesktopPreferences,
  SettingsState,
} from '../../shared/bridge.ts'
import { savePreferences } from '../desktop-store.ts'
import { useI18n } from '../i18n.tsx'
import { Select } from '../ui/select.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import { AppearanceControls } from './appearance-controls.tsx'
import { styles } from './settings-page-styles.ts'
import { SettingsPaneHeader } from './settings-shared.tsx'
import { Terminal } from './terminal.tsx'

/** `Settings › Appearance`: theme mode, 6 palette cards, custom OKLCH accent, typography, and terminal. */
export function SettingsAppearance({
  settings,
  highlightRowId,
}: {
  settings: SettingsState
  highlightRowId?: string | null
}) {
  const { t } = useI18n()
  const [error, setError] = useState('')

  const updatePref = (
    patch: Partial<
      Pick<
        DesktopPreferences,
        | 'theme'
        | 'themePreset'
        | 'themeAccent'
        | 'themeSurfaceTint'
        | 'chatTextSize'
        | 'defaultTerminal'
        | 'terminalAppearance'
        | 'terminalFontSize'
        | 'terminalWidthMode'
      >
    >,
  ) => {
    setError('')
    void savePreferences(patch).catch((cause) =>
      setError(cause instanceof Error ? cause.message : String(cause)),
    )
  }

  const chatSizeOptions = useMemo<{ value: ChatTextSize; label: string }[]>(
    () => [
      {
        value: 'small',
        label: t('settings.general.appearance.chatSize.small'),
      },
      {
        value: 'default',
        label: t('settings.general.appearance.chatSize.default'),
      },
      {
        value: 'large',
        label: t('settings.general.appearance.chatSize.large'),
      },
      { value: 'xl', label: t('settings.general.appearance.chatSize.xl') },
    ],
    [t],
  )

  return (
    <div data-settings-appearance="true" className="flex flex-col gap-[10px]">
      <SettingsPaneHeader
        title={t('settings.appearance.title')}
        note={t('settings.appearance.note')}
        error={error}
      />

      <p className={styles.groupLabel}>
        <TurningText text={t('settings.appearance.themeGroup')} delayMs={40} />
      </p>
      <div className={styles.card}>
        <AppearanceControls
          settings={settings}
          onUpdate={updatePref}
          highlightRowId={highlightRowId}
        />
      </div>

      <p className={styles.groupLabel}>
        <TurningText
          text={t('settings.appearance.readingGroup')}
          delayMs={65}
        />
      </p>
      <div className={styles.card}>
        <div
          id="row-chat-size"
          data-search-hit={
            highlightRowId === 'row-chat-size' ? 'true' : undefined
          }
          className={styles.cardRow}
        >
          <div className={styles.cardMain}>
            <label className={styles.cardTitle} htmlFor="general-chat-size">
              {t('settings.general.appearance.chatTextSize')}
            </label>
            <span className={styles.cardSub}>
              {t('settings.general.appearance.chatTextSizeSub')}
            </span>
          </div>
          <Select
            id="general-chat-size"
            label={t('settings.general.appearance.chatTextSize')}
            value={settings.chatTextSize}
            options={chatSizeOptions}
            hideDot
            className={styles.rowControl}
            onChange={(chatTextSize) => updatePref({ chatTextSize })}
          />
        </div>
        <Terminal
          settings={settings}
          onUpdate={updatePref}
          highlightRowId={highlightRowId}
        />
      </div>
    </div>
  )
}
