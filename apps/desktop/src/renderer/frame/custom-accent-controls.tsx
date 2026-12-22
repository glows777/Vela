import { CURATED_ACCENT_SWATCHES } from '../../shared/theme-palettes.ts'
import { useI18n } from '../i18n.tsx'
import type { useCustomAccent } from './use-custom-accent.ts'

const SWATCH_LABEL_KEYS = {
  Blue: 'nav.accent.swatch.blue',
  Pine: 'nav.accent.swatch.pine',
  Amber: 'nav.accent.swatch.amber',
  Iris: 'nav.accent.swatch.iris',
  Burgundy: 'nav.accent.swatch.burgundy',
} as const

type CustomAccentBinding = Pick<
  ReturnType<typeof useCustomAccent>,
  | 'pickerHex'
  | 'draftHex'
  | 'hasCustomAccent'
  | 'previewAccent'
  | 'handleHexChange'
  | 'handleHexBlur'
  | 'resetAccent'
  | 'flush'
>

export function CuratedAccentSwatches({
  ariaLabel,
  fieldsetClassName,
  dotClassName,
  isHighContrast,
  activeAccent,
  onSelectSwatch,
}: {
  ariaLabel: string
  fieldsetClassName: string
  dotClassName: string
  isHighContrast: boolean
  activeAccent: string
  onSelectSwatch: (hex: string) => void
}) {
  const { t } = useI18n()
  return (
    <fieldset className={fieldsetClassName} aria-label={ariaLabel}>
      {CURATED_ACCENT_SWATCHES.map((swatch) => {
        const key =
          SWATCH_LABEL_KEYS[swatch.label as keyof typeof SWATCH_LABEL_KEYS]
        const label = key ? t(key) : swatch.label
        return (
          <button
            key={swatch.hex}
            type="button"
            className={dotClassName}
            style={{ backgroundColor: swatch.hex }}
            data-accent-cancel="true"
            aria-label={t('nav.accent.useSwatch', { label })}
            aria-pressed={!isHighContrast && activeAccent === swatch.hex}
            title={`${label} (${swatch.hex.toUpperCase()})`}
            onClick={() => onSelectSwatch(swatch.hex)}
          />
        )
      })}
    </fieldset>
  )
}

export function CustomAccentInputs({
  accent,
  rowClassName,
  colorWellClassName,
  colorInputClassName,
  colorAriaLabel,
  hexInputClassName,
  hexAriaLabel,
  resetBtnClassName,
}: {
  accent: CustomAccentBinding
  rowClassName: string
  colorWellClassName: string
  colorInputClassName: string
  colorAriaLabel: string
  hexInputClassName: string
  hexAriaLabel: string
  resetBtnClassName: string
}) {
  const { t } = useI18n()
  return (
    <div className={rowClassName}>
      <label className={colorWellClassName} title={t('nav.accent.pickColor')}>
        <input
          type="color"
          className={colorInputClassName}
          aria-label={colorAriaLabel}
          value={accent.pickerHex}
          onChange={(event) => accent.previewAccent(event.target.value, false)}
          onBlur={(event) => accent.flush(event.relatedTarget)}
        />
      </label>
      <input
        type="text"
        className={hexInputClassName}
        aria-label={hexAriaLabel}
        // i18n-ignore: technical hex color notation
        placeholder="#HEX"
        maxLength={7}
        spellCheck={false}
        value={accent.draftHex}
        onChange={(event) => accent.handleHexChange(event.target.value)}
        onBlur={(event) => accent.handleHexBlur(event.relatedTarget)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            accent.handleHexBlur()
          }
        }}
      />
      <button
        type="button"
        className={resetBtnClassName}
        data-accent-cancel="true"
        disabled={!accent.hasCustomAccent}
        onClick={accent.resetAccent}
      >
        {t('common.action.reset')}
      </button>
    </div>
  )
}
