import { useMemo, useRef, useState } from 'react'
import type {
  DesktopPreferences,
  SettingsState,
  ThemePreference,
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
import { Switch } from '../ui/switch.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import { styles } from './settings-page-styles.ts'
import { SettingsPaneHeader } from './settings-shared.tsx'

export { buildLanguageOptions }

type BaseThemeMode = Exclude<ThemePreference, 'high-contrast'>

/** General language, power/wake, and accessibility preferences. */
export function General({
  settings,
  highlightRowId,
}: {
  settings: SettingsState
  highlightRowId?: string | null
}) {
  const { locale, t } = useI18n()
  const [error, setError] = useState('')
  const lastBaseThemeRef = useRef<BaseThemeMode>(
    settings.theme === 'high-contrast' ? 'system' : settings.theme,
  )
  if (settings.theme !== 'high-contrast') {
    lastBaseThemeRef.current = settings.theme
  }

  const updatePref = (
    patch: Partial<
      Pick<
        DesktopPreferences,
        | 'locale'
        | 'theme'
        | 'reducedMotion'
        | 'keepAwakeWhileAgentsWork'
        | 'keepAwakeForMobile'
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
  const localePreference: LocalePreference = settings.locale ?? 'system'
  const activeCoverage = LOCALE_COVERAGE[locale]
  const isHighContrast = settings.theme === 'high-contrast'

  return (
    <>
      <SettingsPaneHeader
        title={t('settings.general.title')}
        note={t('settings.general.note')}
        error={error}
      />

      <p className={styles.groupLabel}>
        <TurningText text={t('settings.general.language.group')} delayMs={40} />
      </p>
      <div className={cn(styles.card, 'relative overflow-visible')}>
        <div
          id="row-language"
          data-search-hit={
            highlightRowId === 'row-language' ? 'true' : undefined
          }
          className={styles.cardRow}
        >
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
        <TurningText text={t('settings.general.power.group')} delayMs={65} />
      </p>
      <div className={styles.card}>
        <div
          id="row-awake-agents"
          data-search-hit={
            highlightRowId === 'row-awake-agents' ? 'true' : undefined
          }
          className={styles.cardRow}
        >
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
        <div
          id="row-awake-mobile"
          data-search-hit={
            highlightRowId === 'row-awake-mobile' ? 'true' : undefined
          }
          className={styles.cardRow}
        >
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              data-keep-awake-mobile-switch="true"
              label={t('settings.mobile.keepAwakeForMobile')}
              checked={settings.keepAwakeForMobile === true}
              onCheckedChange={(keepAwakeForMobile) =>
                updatePref({ keepAwakeForMobile })
              }
            />
            <span className={styles.cardSub}>
              {t('settings.mobile.keepAwakeForMobileSub')}
            </span>
          </div>
        </div>
      </div>

      <p className={styles.groupLabel}>
        <TurningText text={t('settings.general.a11y.group')} delayMs={90} />
      </p>
      <div className={styles.card}>
        <div
          id="row-reduced-motion"
          data-search-hit={
            highlightRowId === 'row-reduced-motion' ? 'true' : undefined
          }
          className={styles.cardRow}
        >
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              data-reduced-motion-switch="true"
              label={t('settings.general.appearance.reducedMotion')}
              checked={settings.reducedMotion === true}
              onCheckedChange={(reducedMotion) => updatePref({ reducedMotion })}
            />
            <span className={styles.cardSub}>
              {t('settings.general.appearance.reducedMotionSub')}
            </span>
          </div>
        </div>
        <div
          id="row-high-contrast"
          data-search-hit={
            highlightRowId === 'row-high-contrast' ? 'true' : undefined
          }
          className={styles.cardRow}
        >
          <div className={styles.cardMain}>
            <Switch
              className={styles.rowSwitch}
              data-high-contrast-switch="true"
              label={t('settings.general.a11y.highContrast')}
              checked={isHighContrast}
              onCheckedChange={(enabled) =>
                updatePref({
                  theme: enabled ? 'high-contrast' : lastBaseThemeRef.current,
                })
              }
            />
            <span className={styles.cardSub}>
              {t('settings.general.a11y.highContrastSub')}
            </span>
          </div>
        </div>
      </div>
    </>
  )
}
