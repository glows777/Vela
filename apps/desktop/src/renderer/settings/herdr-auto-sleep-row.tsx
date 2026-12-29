import { useMemo } from 'react'
import { useI18n } from '../i18n.tsx'
import { Select } from '../ui/select.tsx'
import { styles } from './settings-page-styles.ts'

const PRESET_MINUTES = [0, 15, 30, 60, 120, 240] as const

/** Idle auto-sleep selector row in `Settings › Agents & Models` (`0` disables auto-sleep). */
export function HerdrAutoSleepRow({
  value,
  onChange,
  highlighted = false,
}: {
  value: number | undefined
  onChange: (minutes: number) => void
  highlighted?: boolean
}) {
  const { t } = useI18n()
  const current =
    typeof value === 'number' && Number.isFinite(value)
      ? Math.max(0, Math.min(1440, Math.trunc(value)))
      : 0

  const options = useMemo(() => {
    const formatMinutes = (minutes: number): string => {
      if (minutes === 0) return t('settings.herdr.autoSleepOff')
      if (minutes % 60 === 0) {
        return t('settings.herdr.autoSleepHours', { hours: minutes / 60 })
      }
      return t('settings.herdr.autoSleepMinutes', { minutes })
    }
    const values: number[] = [...PRESET_MINUTES]
    if (!values.includes(current)) {
      values.push(current)
      values.sort((a, b) => a - b)
    }
    return values.map((minutes) => ({
      value: String(minutes),
      label: formatMinutes(minutes),
    }))
  }, [current, t])

  return (
    <div
      id="row-auto-sleep"
      data-settings-herdr-auto-sleep="true"
      data-search-hit={highlighted ? 'true' : undefined}
      className={styles.cardRow}
    >
      <div className={styles.cardMain}>
        <label className={styles.cardTitle} htmlFor="herdr-auto-sleep">
          {t('settings.herdr.autoSleepLabel')}
        </label>
        <span className={styles.cardSub}>
          {t('settings.herdr.autoSleepSub')}
        </span>
      </div>
      <Select
        id="herdr-auto-sleep"
        label={t('settings.herdr.autoSleepLabel')}
        value={String(current)}
        options={options}
        hideDot
        className={styles.rowControl}
        onChange={(next) => {
          const parsed = Number.parseInt(next, 10)
          if (Number.isFinite(parsed)) onChange(parsed)
        }}
      />
    </div>
  )
}
