import { useMemo, useState } from 'react'
import type {
  ChatTextSize,
  DesktopPreferences,
  NotificationStyle,
  SettingsState,
} from '../../shared/bridge.ts'
import {
  LOCALE_COVERAGE,
  type LocalePreference,
} from '../../shared/i18n/index.ts'
import { savePreferences } from '../desktop-store.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import {
  buildLanguageOptions,
  LanguageReel,
  resolveBrowserSystemLocale,
} from '../ui/language-reel.tsx'
import { Select } from '../ui/select.tsx'
import { Switch } from '../ui/switch.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import { AppearanceControls } from './appearance-controls.tsx'
import { Row } from './row.tsx'
import { styles } from './settings-page-styles.ts'
import type { SettingsSection } from './settings-section.ts'
import { Terminal } from './terminal.tsx'

export { buildLanguageOptions }

/** General paths, language, appearance, and desktop lifecycle preferences. */
export function General({
  settings,
  onNavigate,
}: {
  settings: SettingsState
  onNavigate?: (section: SettingsSection) => void
}) {
  const { locale, t } = useI18n()
  const [error, setError] = useState('')

  const updatePref = (
    patch: Partial<
      Pick<
        DesktopPreferences,
        | 'locale'
        | 'theme'
        | 'themePreset'
        | 'themeAccent'
        | 'themeSurfaceTint'
        | 'chatTextSize'
        | 'reducedMotion'
        | 'defaultTerminal'
        | 'terminalAppearance'
        | 'terminalFontSize'
        | 'terminalWidthMode'
        | 'notificationsMuted'
        | 'notificationStyle'
        | 'keepAwakeWhileAgentsWork'
      >
    >,
  ) => {
    setError('')
    void savePreferences(patch).catch((cause) =>
      setError(cause instanceof Error ? cause.message : String(cause)),
    )
  }

  const languageOptions = useMemo(() => buildLanguageOptions(t), [t])
  const systemResolvedLocale = resolveBrowserSystemLocale()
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
          <h2 className={styles.title2}>
            <TurningText text={t('settings.general.title')} delayMs={25} />
          </h2>
          <p className={styles.note}>{t('settings.general.note')}</p>
        </div>
      </div>
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      <p className={styles.groupLabel}>
        <TurningText text={t('settings.general.files.group')} delayMs={40} />
      </p>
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
        <TurningText text={t('settings.general.language.group')} delayMs={65} />
      </p>
      <div className={cn(styles.card, 'relative overflow-visible')}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <label className={styles.cardTitle} htmlFor="general-language">
              <TurningText
                text={t('settings.general.language.label')}
                delayMs={55}
              />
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
          <LanguageReel
            id="general-language"
            label={t('settings.general.language.label')}
            value={localePreference}
            options={languageOptions}
            systemResolvedLocale={systemResolvedLocale}
            expandDirection="up"
            size="settings"
            onChange={(nextLocale) => updatePref({ locale: nextLocale })}
          />
        </div>
      </div>
      <p className={styles.groupLabel}>
        <TurningText
          text={t('settings.general.appearance.group')}
          delayMs={90}
        />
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
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              label={t('settings.general.appearance.reducedMotion')}
              checked={settings.reducedMotion === true}
              onCheckedChange={(reducedMotion) => updatePref({ reducedMotion })}
            />
            <span className={styles.cardSub}>
              {t('settings.general.appearance.reducedMotionSub')}
            </span>
          </div>
        </div>
      </div>
      <Terminal
        settings={settings}
        onUpdate={updatePref}
        onNavigate={onNavigate}
      />
      <p className={styles.groupLabel}>
        <TurningText
          text={t('settings.general.notifications.group')}
          delayMs={115}
        />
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
        <TurningText text={t('settings.general.power.group')} delayMs={135} />
      </p>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              data-keep-awake-agents-switch="true"
              label={t('settings.general.power.keepAwakeWhileAgentsWork')}
              checked={settings.keepAwakeWhileAgentsWork !== false}
              onCheckedChange={(keepAwakeWhileAgentsWork) =>
                updatePref({ keepAwakeWhileAgentsWork })
              }
            />
            <span className={styles.cardSub}>
              {t('settings.general.power.keepAwakeWhileAgentsWorkSub')}
            </span>
          </div>
        </div>
      </div>
    </>
  )
}
