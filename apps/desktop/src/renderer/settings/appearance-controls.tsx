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
import { useResolvedThemeMode } from '../theme.ts'
import { cn } from '../ui/cn.ts'
import { Select } from '../ui/select.tsx'
import { Switch } from '../ui/switch.tsx'
import { styles } from './appearance-controls-styles.ts'
import { styles as pageStyles } from './settings-page-styles.ts'

const THEME_OPTIONS: { value: ThemePreference; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'high-contrast', label: 'High contrast' },
]

/** Mode selector, curated theme palette cards, and custom OKLCH accent controls inside Settings › General. */
export function AppearanceControls({
  settings,
  onUpdate,
}: {
  settings: SettingsState
  onUpdate: (patch: Partial<ThemeAppearance>) => void
}) {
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

  const activePreset: ThemePresetId =
    settings.themePreset ?? DEFAULT_THEME_PRESET
  const isHighContrast = resolvedMode === 'high-contrast'
  const previewMode = resolvedMode === 'dark' ? 'dark' : 'light'

  const selectPreset = (presetId: ThemePresetId) => {
    cancelAndClear()
    onUpdate({
      ...(isHighContrast ? { theme: 'light' } : {}),
      themePreset: presetId,
      themeAccent: '',
    })
  }

  return (
    <>
      <div className={pageStyles.cardRow}>
        <div className={pageStyles.cardMain}>
          <label className={pageStyles.cardTitle} htmlFor="general-theme">
            Theme
          </label>
          <span className={pageStyles.cardSub}>
            Follows your system appearance by default.
          </span>
        </div>
        <Select
          id="general-theme"
          label="Theme"
          value={settings.theme}
          options={THEME_OPTIONS}
          hideDot
          className={pageStyles.rowControl}
          onChange={(theme) => updateWithPending({ theme })}
        />
      </div>
      <div className={styles.stackRow}>
        <div className={pageStyles.cardMain}>
          <span className={pageStyles.cardTitle}>Palette</span>
          <span className={pageStyles.cardSub}>
            Hand-tuned Light and Dark themes. High contrast always locks 7:1.
          </span>
        </div>
        <fieldset className={styles.presetGrid} aria-label="Theme palettes">
          {THEME_PRESET_LIST.map((preset) => {
            const p = preset.preview[previewMode]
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
                  <div className={styles.presetDesc}>{preset.description}</div>
                </div>
              </button>
            )
          })}
        </fieldset>
      </div>

      <div className={styles.stackRow}>
        <div className={styles.rowHead}>
          <div className={pageStyles.cardMain}>
            <span className={pageStyles.cardTitle}>Custom theme color</span>
            <span className={pageStyles.cardSub}>
              Derives cohesive tones in OKLCH while enforcing WCAG AA contrast.
            </span>
          </div>
          <CustomAccentInputs
            accent={accent}
            rowClassName={styles.customControls}
            colorWellClassName={styles.colorWell}
            colorInputClassName={styles.colorInput}
            colorAriaLabel="Custom theme color picker"
            hexInputClassName={styles.hexInput}
            hexAriaLabel="Custom theme color hex"
            resetBtnClassName={styles.resetBtn}
          />
        </div>

        <div className={styles.accentRow}>
          <input
            type="range"
            className={styles.hueSlider}
            aria-label="Custom theme hue"
            min={0}
            max={360}
            value={hueValue}
            onChange={(event) => handleHueChange(Number(event.target.value))}
            onPointerUp={() => flush()}
            onBlur={(event) => flush(event.relatedTarget)}
          />
          <CuratedAccentSwatches
            ariaLabel="Suggested custom colors"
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
            label="Tinted surfaces"
            disabled={!hasCustomAccent || isHighContrast}
            checked={settings.themeSurfaceTint !== false}
            onCheckedChange={(checked) =>
              updateWithPending({ themeSurfaceTint: checked })
            }
          />
          <span className={pageStyles.cardSub}>
            Subtly tint canvas and sidebar surfaces to match your custom color.
          </span>
        </div>
      </div>
    </>
  )
}
