import type {
  SettingsState,
  ThemeAppearance,
  ThemePreference,
  ThemePresetId,
} from '../../shared/bridge.ts'
import {
  CURATED_ACCENT_SWATCHES,
  DEFAULT_THEME_PRESET,
  THEME_PRESET_LIST,
} from '../../shared/theme-palettes.ts'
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
  const {
    activeAccent,
    pickerHex,
    draftHex,
    hueValue,
    hasCustomAccent,
    previewAccent,
    handleHexChange,
    handleHexBlur,
    handleHueChange,
    resetAccent,
    cancelAndClear,
    updateWithPending,
    flush,
  } = useCustomAccent({ appearance: settings, resolvedMode, onUpdate })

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
          <div className={styles.customControls}>
            <label className={styles.colorWell} title="Pick custom theme color">
              <input
                type="color"
                className={styles.colorInput}
                aria-label="Custom theme color picker"
                value={pickerHex}
                onChange={(event) => previewAccent(event.target.value, false)}
                onBlur={(event) => flush(event.relatedTarget)}
              />
            </label>
            <input
              type="text"
              className={styles.hexInput}
              aria-label="Custom theme color hex"
              placeholder="#HEX"
              maxLength={7}
              spellCheck={false}
              value={draftHex}
              onChange={(event) => handleHexChange(event.target.value)}
              onBlur={(event) => handleHexBlur(event.relatedTarget)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  handleHexBlur()
                }
              }}
            />
            <button
              type="button"
              className={styles.resetBtn}
              data-accent-cancel="true"
              disabled={!hasCustomAccent}
              onClick={resetAccent}
            >
              Reset
            </button>
          </div>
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
          <fieldset
            className={styles.quickDots}
            aria-label="Suggested custom colors"
          >
            {CURATED_ACCENT_SWATCHES.map((swatch) => (
              <button
                key={swatch.hex}
                type="button"
                className={styles.quickDot}
                style={{ backgroundColor: swatch.hex }}
                data-accent-cancel="true"
                aria-label={`Use ${swatch.label} accent`}
                aria-pressed={!isHighContrast && activeAccent === swatch.hex}
                title={`${swatch.label} (${swatch.hex.toUpperCase()})`}
                onClick={() => previewAccent(swatch.hex, true)}
              />
            ))}
          </fieldset>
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
