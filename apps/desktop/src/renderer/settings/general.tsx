import { useMemo, useState } from 'react'
import type {
  ChatTextSize,
  NotificationStyle,
  SettingsState,
} from '../../shared/bridge.ts'
import {
  LOCALE_COVERAGE,
  LOCALE_SPEC_LIST,
  type LocaleCoverageSnapshot,
  type LocalePreference,
  type SupportedLocale,
  type TranslateFn,
} from '../../shared/i18n/index.ts'
import { useI18n } from '../i18n.tsx'
import { savePreferences } from '../store.ts'
import { Select, type SelectOption } from '../ui/select.tsx'
import { Switch } from '../ui/switch.tsx'
import { AppearanceControls } from './appearance-controls.tsx'
import { Row } from './row.tsx'
import { styles } from './settings-page-styles.ts'
import { Terminal } from './terminal.tsx'

/**
 * Builds the `Settings › General › Language` selector options following quiet mode (1A):
 * `System` + clean autonyms for 100% locales, and `· XX%` only for in-progress locales.
 */
export function buildLanguageOptions(
  t: TranslateFn,
  coverage: Readonly<
    Record<SupportedLocale, LocaleCoverageSnapshot>
  > = LOCALE_COVERAGE,
): SelectOption<LocalePreference>[] {
  return [
    { value: 'system', label: t('settings.general.language.system') },
    ...LOCALE_SPEC_LIST.map((spec) => {
      const percent = coverage[spec.id]?.percent ?? 100
      return {
        value: spec.id,
        label:
          percent < 100
            ? t('settings.general.language.inProgress', {
                autonym: spec.autonym,
                percent,
              })
            : spec.autonym,
      }
    }),
  ]
}

/** General paths, language, appearance, and desktop lifecycle preferences. */
export function General({ settings }: { settings: SettingsState }) {
  const { locale, t } = useI18n()
  const [error, setError] = useState('')
  const updatePref = (
    patch: Partial<
      Pick<
        SettingsState,
        | 'locale'
        | 'theme'
        | 'themePreset'
        | 'themeAccent'
        | 'themeSurfaceTint'
        | 'chatTextSize'
        | 'defaultTerminal'
        | 'terminalAppearance'
        | 'stopDaemonOnQuit'
        | 'notificationsMuted'
        | 'notificationStyle'
      >
    >,
  ) => {
    setError('')
    void savePreferences(patch).catch((cause) =>
      setError(cause instanceof Error ? cause.message : String(cause)),
    )
  }

  const languageOptions = useMemo(() => buildLanguageOptions(t), [t])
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
  const notificationStyleOptions = useMemo<
    { value: NotificationStyle; label: string }[]
  >(
    () => [
      {
        value: 'hud',
        label: t('settings.general.notifications.styleOption.hud'),
      },
      {
        value: 'native',
        label: t('settings.general.notifications.styleOption.native'),
      },
      {
        value: 'off',
        label: t('settings.general.notifications.styleOption.off'),
      },
    ],
    [t],
  )

  const localePreference: LocalePreference = settings.locale ?? 'system'
  const activeCoverage = LOCALE_COVERAGE[locale]

  return (
    <>
      <div className={styles.panelHead}>
        <div className={styles.heading}>
          <h2 className={styles.title2}>{t('settings.general.title')}</h2>
          <p className={styles.note}>{t('settings.general.note')}</p>
        </div>
      </div>
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      <p className={styles.groupLabel}>{t('settings.general.files.group')}</p>
      <dl className={styles.rows}>
        <Row
          label={t('settings.general.files.velaFolder')}
          value={settings.folder}
          file="VELA_DIR"
        />
        <Row
          label={t('settings.general.files.configFile')}
          value={settings.files.config}
          file="config.json"
        />
      </dl>
      <p className={styles.groupLabel}>
        {t('settings.general.language.group')}
      </p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <label className={styles.cardTitle} htmlFor="general-language">
              {t('settings.general.language.label')}
            </label>
            <span className={styles.cardSub}>
              {t('settings.general.language.description')}
            </span>
            {activeCoverage.percent < 100 ? (
              <span className={styles.cardSub} data-locale-fallback-note="true">
                {t('settings.general.language.fallbackHint', {
                  percent: activeCoverage.percent,
                })}
              </span>
            ) : null}
          </div>
          <Select
            id="general-language"
            label={t('settings.general.language.label')}
            value={localePreference}
            options={languageOptions}
            hideDot
            className={styles.rowControl}
            onChange={(nextLocale) => updatePref({ locale: nextLocale })}
          />
        </div>
      </div>
      <p className={styles.groupLabel}>
        {t('settings.general.appearance.group')}
      </p>
      <div className={styles.card}>
        <AppearanceControls settings={settings} onUpdate={updatePref} />
        <div className={styles.cardRow}>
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
      </div>
      <Terminal settings={settings} onUpdate={updatePref} />
      <p className={styles.groupLabel}>
        {t('settings.general.notifications.group')}
      </p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <label
              className={styles.cardTitle}
              htmlFor="general-notification-style"
            >
              {t('settings.general.notifications.style')}
            </label>
            <span className={styles.cardSub}>
              {t('settings.general.notifications.styleSub')}
            </span>
          </div>
          <Select
            id="general-notification-style"
            label={t('settings.general.notifications.style')}
            value={settings.notificationStyle ?? 'hud'}
            options={notificationStyleOptions}
            hideDot
            className={styles.rowControl}
            onChange={(notificationStyle) => updatePref({ notificationStyle })}
          />
        </div>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label={t('settings.general.notifications.mute')}
              checked={settings.notificationsMuted === true}
              onCheckedChange={(notificationsMuted) =>
                updatePref({ notificationsMuted })
              }
            />
            <span className={styles.cardSub}>
              {t('settings.general.notifications.muteSub')}
            </span>
          </div>
        </div>
      </div>
      <p className={styles.groupLabel}>
        {t('settings.general.lifecycle.group')}
      </p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label={t('settings.general.lifecycle.stopDaemon')}
              checked={settings.stopDaemonOnQuit}
              onCheckedChange={(stopDaemonOnQuit) =>
                updatePref({ stopDaemonOnQuit })
              }
            />
            <span className={styles.cardSub}>
              {t('settings.general.lifecycle.stopDaemonSub')}
            </span>
          </div>
        </div>
      </div>
    </>
  )
}
