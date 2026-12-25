import { useMemo } from 'react'
import type {
  SettingsState,
  ThemeAppearance,
  ThemePreference,
  ThemePresetId,
} from '../../shared/bridge.ts'
import {
  DEFAULT_THEME_PRESET,
  THEME_PRESET_LIST,
} from '../../shared/theme-palettes.ts'
import {
  CuratedAccentSwatches,
  CustomAccentInputs,
} from '../frame/custom-accent-controls.tsx'
import { useCustomAccent } from '../frame/use-custom-accent.ts'
import { useI18n } from '../i18n.tsx'
import { useResolvedThemeMode } from '../theme.ts'
import { cn } from '../ui/cn.ts'
import { Select } from '../ui/select.tsx'
import { Switch } from '../ui/switch.tsx'
import { styles } from './appearance-controls-styles.ts'
import { styles as pageStyles } from './settings-page-styles.ts'

const PRESET_DESC_KEYS = {
  mono: 'settings.general.appearance.presetDesc.mono',
  vela: 'settings.general.appearance.presetDesc.vela',
  'soft-dark': 'settings.general.appearance.presetDesc.softDark',
  linen: 'settings.general.appearance.presetDesc.linen',
  pacific: 'settings.general.appearance.presetDesc.pacific',
  dusk: 'settings.general.appearance.presetDesc.dusk',
} as const

/** Mode selector, curated theme palette cards, and custom OKLCH accent controls inside Settings › General. */
export function AppearanceControls({
  settings,
  onUpdate,
}: {
  settings: SettingsState
  onUpdate: (patch: Partial<ThemeAppearance>) => void
}) {
  const { t } = useI18n()
  const resolvedMode = useResolvedThemeMode(settings.theme)
  const accent = useCustomAccent({
    appearance: settings,
    resolvedMode,
    onUpdate,
  })
  const {
    activeAccent,
    hueValue,
    hasCustomAccent,
    previewAccent,
    handleHueChange,
    cancelAndClear,
    updateWithPending,
    flush,
  } = accent

  const themeOptions = useMemo<{ value: ThemePreference; label: string }[]>(
    () => [
      {
        value: 'system',
        label: t('settings.general.appearance.themeOption.system'),
      },
      {
        value: 'light',
        label: t('settings.general.appearance.themeOption.light'),
      },
      {
        value: 'dark',
        label: t('settings.general.appearance.themeOption.dark'),
      },
      {
        value: 'high-contrast',
        label: t('settings.general.appearance.themeOption.highContrast'),
      },
    ],
    [t],
  )

  const activePreset: ThemePresetId =
    settings.themePreset ?? DEFAULT_THEME_PRESET
  const isHighContrast = resolvedMode === 'high-contrast'
  const previewMode = resolvedMode === 'dark' ? 'dark' : 'light'

  const selectPreset = (presetId: ThemePresetId) => {
    const meta = THEME_PRESET_LIST.find((item) => item.id === presetId)
    cancelAndClear()
    onUpdate({
      ...(meta?.preferredMode
        ? { theme: meta.preferredMode }
        : isHighContrast
          ? { theme: 'light' }
          : {}),
      themePreset: presetId,
      themeAccent: '',
    })
  }

  return (
    <>
      <div className={pageStyles.cardRow}>
        <div className={pageStyles.cardMain}>
          <label className={pageStyles.cardTitle} htmlFor="general-theme">
            {t('settings.general.appearance.theme')}
          </label>
          <span className={pageStyles.cardSub}>
            {t('settings.general.appearance.themeSub')}
          </span>
        </div>
        <Select
          id="general-theme"
          label={t('settings.general.appearance.theme')}
          value={settings.theme}
          options={themeOptions}
          hideDot
          className={pageStyles.rowControl}
          onChange={(theme) => updateWithPending({ theme })}
        />
      </div>
      <div className={styles.stackRow}>
        <div className={pageStyles.cardMain}>
          <span className={pageStyles.cardTitle}>
            {t('settings.general.appearance.palette')}
          </span>
          <span className={pageStyles.cardSub}>
            {t('settings.general.appearance.paletteSub')}
          </span>
        </div>
        <fieldset
          className={styles.presetGrid}
          aria-label={t('settings.general.appearance.palettesAria')}
        >
          {THEME_PRESET_LIST.map((preset) => {
            const p = preset.preview[preset.preferredMode ?? previewMode]
            const selected =
              !isHighContrast && !hasCustomAccent && activePreset === preset.id
            return (
              <button
                key={preset.id}
                type="button"
                className={styles.presetCard}
                aria-pressed={selected}
                data-accent-cancel="true"
                onClick={() => selectPreset(preset.id)}
              >
                <div
                  className={styles.miniWindow}
                  style={{ background: p.canvas }}
                  aria-hidden="true"
                >
                  <div
                    className={styles.miniSide}
                    style={{ background: p.sidebar }}
                  >
                    <div
                      className={styles.miniPill}
                      style={{ background: p.navSelected }}
                    />
                    <div
                      className={styles.miniPill}
                      style={{ background: p.ink, opacity: 0.16, width: '74%' }}
                    />
                    <div
                      className={styles.miniPill}
                      style={{ background: p.ink, opacity: 0.1, width: '56%' }}
                    />
                  </div>
                  <div
                    className={styles.miniMain}
                    style={{ background: p.paper }}
                  >
                    <div className={styles.miniLines}>
                      <div
                        className={styles.miniLine}
                        style={{ background: p.ink }}
                      />
                      <div
                        className={styles.miniLineShort}
                        style={{ background: p.muted }}
                      />
                    </div>
                    <div className={styles.miniFoot}>
                      <span className={styles.miniSignal} />
                      <span
                        className={styles.miniBtn}
                        style={{ background: p.button }}
                      />
                    </div>
                  </div>
                </div>
                <div>
                  <div className={styles.presetTitle}>{preset.label}</div>
                  <div className={styles.presetDesc}>
                    {t(PRESET_DESC_KEYS[preset.id])}
                  </div>
                </div>
              </button>
            )
          })}
        </fieldset>
      </div>

      <div className={styles.stackRow}>
        <div className={styles.rowHead}>
          <div className={pageStyles.cardMain}>
            <span className={pageStyles.cardTitle}>
              {t('settings.general.appearance.customColor')}
            </span>
            <span className={pageStyles.cardSub}>
              {t('settings.general.appearance.customColorSub')}
            </span>
          </div>
          <CustomAccentInputs
            accent={accent}
            rowClassName={styles.customControls}
            colorWellClassName={styles.colorWell}
            colorInputClassName={styles.colorInput}
            colorAriaLabel={t(
              'settings.general.appearance.customColorPickerAria',
            )}
            hexInputClassName={styles.hexInput}
            hexAriaLabel={t('settings.general.appearance.customColorHexAria')}
            resetBtnClassName={styles.resetBtn}
          />
        </div>

        <div className={styles.accentRow}>
          <input
            type="range"
            className={styles.hueSlider}
            aria-label={t('settings.general.appearance.customColorHueAria')}
            min={0}
            max={360}
            value={hueValue}
            onChange={(event) => handleHueChange(Number(event.target.value))}
            onPointerUp={() => flush()}
            onBlur={(event) => flush(event.relatedTarget)}
          />
          <CuratedAccentSwatches
            ariaLabel={t('settings.general.appearance.suggestedColorsAria')}
            fieldsetClassName={styles.quickDots}
            dotClassName={styles.quickDot}
            isHighContrast={isHighContrast}
            activeAccent={activeAccent}
            onSelectSwatch={(hex) => previewAccent(hex, true)}
          />
        </div>

        <div
          className={cn(
            styles.tintSwitchRow,
            (!hasCustomAccent || isHighContrast) && 'opacity-55',
          )}
        >
          <Switch
            className={pageStyles.rowSwitch}
            label={t('settings.general.appearance.tintedSurfaces')}
            disabled={!hasCustomAccent || isHighContrast}
            checked={settings.themeSurfaceTint !== false}
            onCheckedChange={(checked) =>
              updateWithPending({ themeSurfaceTint: checked })
            }
          />
          <span className={pageStyles.cardSub}>
            {t('settings.general.appearance.tintedSurfacesSub')}
          </span>
        </div>
      </div>
    </>
  )
}
