import { ChevronRight, Monitor, Moon, Sun } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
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
import { Collapsible } from '../ui/collapsible.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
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

type SegmentedThemeMode = Exclude<ThemePreference, 'high-contrast'>

/** 3-mode Theme segmented switch, 6 curated palette cards, and collapsible OKLCH accent disclosure. */
export function AppearanceControls({
  settings,
  onUpdate,
  highlightRowId,
}: {
  settings: SettingsState
  onUpdate: (patch: Partial<ThemeAppearance>) => void
  highlightRowId?: string | null
}) {
  const { t } = useI18n()
  const resolvedMode = useResolvedThemeMode(settings.theme)
  const [accentOpen, setAccentOpen] = useState(false)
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

  useEffect(() => {
    if (highlightRowId === 'row-custom-accent') {
      setAccentOpen(true)
    }
  }, [highlightRowId])

  const themeModeOptions = useMemo(
    () =>
      [
        {
          value: 'system' as const,
          label: t('settings.appearance.modeAuto'),
          icon: <Monitor size={12.5} aria-hidden="true" />,
        },
        {
          value: 'light' as const,
          label: t('settings.appearance.modeLight'),
          icon: <Sun size={12.5} aria-hidden="true" />,
        },
        {
          value: 'dark' as const,
          label: t('settings.appearance.modeDark'),
          icon: <Moon size={12.5} aria-hidden="true" />,
        },
      ] as const,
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

  const swatchBackground =
    hasCustomAccent && activeAccent
      ? activeAccent
      : 'linear-gradient(135deg, var(--vela-paper) 0 49%, var(--vela-ink) 51% 100%)'

  return (
    <>
      <div
        id="row-theme-mode"
        data-appearance-theme-mode="true"
        data-search-hit={
          highlightRowId === 'row-theme-mode' ? 'true' : undefined
        }
        className={pageStyles.cardRow}
      >
        <div className={pageStyles.cardMain}>
          <span className={pageStyles.cardTitle}>
            {t('settings.general.appearance.theme')}
          </span>
          <span className={pageStyles.cardSub}>
            {t('settings.general.appearance.themeSub')}
          </span>
        </div>
        <MacSegmented<SegmentedThemeMode>
          label={t('settings.general.appearance.theme')}
          value={settings.theme as SegmentedThemeMode}
          options={themeModeOptions}
          fullWidth
          className={pageStyles.rowControl}
          onChange={(theme) => updateWithPending({ theme })}
        />
      </div>

      <div
        id="row-palette"
        data-search-hit={highlightRowId === 'row-palette' ? 'true' : undefined}
        className={styles.stackRow}
      >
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

      <div
        id="row-custom-accent"
        data-custom-accent-disclosure="true"
        data-search-hit={
          highlightRowId === 'row-custom-accent' ? 'true' : undefined
        }
        className={pageStyles.disclosureWrap}
      >
        <button
          type="button"
          className={pageStyles.disclosureTrigger}
          aria-expanded={accentOpen}
          onClick={() => setAccentOpen((open) => !open)}
        >
          <div className={pageStyles.cardMain}>
            <span className={pageStyles.cardTitle}>
              {t('settings.general.appearance.customColor')}
            </span>
            <span className={pageStyles.cardSub}>
              {hasCustomAccent && activeAccent
                ? t('settings.appearance.customAccentOn', {
                    hex: activeAccent.toUpperCase(),
                  })
                : t('settings.appearance.customAccentOff')}
            </span>
          </div>
          <div className={pageStyles.rowActions}>
            <span
              className={styles.swatchPreviewDot}
              style={{ background: swatchBackground }}
              aria-hidden="true"
            />
            <span className="text-[12px] font-medium text-muted">
              {accentOpen
                ? t('settings.appearance.customAccentClose')
                : t('settings.appearance.customAccentBtn')}
            </span>
            <span
              className={pageStyles.disclosureChevron}
              data-open={accentOpen ? 'true' : 'false'}
              aria-hidden="true"
            >
              <ChevronRight size={14} />
            </span>
          </div>
        </button>

        <Collapsible open={accentOpen}>
          <div
            className={cn(pageStyles.disclosureBody, styles.disclosureContent)}
          >
            <div className={styles.accentRow}>
              <input
                type="range"
                className={styles.hueSlider}
                aria-label={t('settings.general.appearance.customColorHueAria')}
                min={0}
                max={360}
                value={hueValue}
                onChange={(event) =>
                  handleHueChange(Number(event.target.value))
                }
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
              <CustomAccentInputs
                accent={accent}
                rowClassName={styles.customControls}
                colorWellClassName={styles.colorWell}
                colorInputClassName={styles.colorInput}
                colorAriaLabel={t(
                  'settings.general.appearance.customColorPickerAria',
                )}
                hexInputClassName={styles.hexInput}
                hexAriaLabel={t(
                  'settings.general.appearance.customColorHexAria',
                )}
                resetBtnClassName={styles.resetBtn}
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
        </Collapsible>
      </div>
    </>
  )
}
