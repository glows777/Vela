/**
 * Optional direct `~/.vela` background utility model selector inside
 * `Settings › Models`. Powers background quick-reply chips and settled
 * collapsed step-group summaries without spawning `vela daemon` or altering
 * any agent Prompt Cache prefix.
 */

import { useMemo } from 'react'
import type { SettingsState } from '../../shared/bridge.ts'
import { useI18n } from '../i18n.tsx'
import { Select } from '../ui/select.tsx'
import { styles } from './settings-page-styles.ts'

const UTILITY_DEFAULT_VALUE = ''
const UTILITY_OFF_VALUE = 'off'

export function UtilityModelSection({
  settings,
  saving,
  onSelect,
}: {
  settings: SettingsState
  saving: boolean
  onSelect: (next: string | null) => void
}) {
  const { t } = useI18n()
  const currentValue = settings.utilityModel ?? UTILITY_DEFAULT_VALUE

  const { options, hasAuthenticatedModel } = useMemo(() => {
    const modelRefs: string[] = []
    const seen = new Set<string>()
    for (const provider of settings.providers) {
      if (!provider.credential) continue
      for (const model of provider.models) {
        const ref = `${provider.name}/${model.id}`
        if (seen.has(ref)) continue
        seen.add(ref)
        modelRefs.push(ref)
      }
    }
    const list: Array<{ value: string; label: string }> = [
      {
        value: UTILITY_DEFAULT_VALUE,
        label: t('settings.models.utilityDefault'),
      },
      {
        value: UTILITY_OFF_VALUE,
        label: t('settings.models.utilityOff'),
      },
      ...modelRefs.map((ref) => ({ value: ref, label: ref })),
    ]
    if (
      currentValue &&
      currentValue !== UTILITY_OFF_VALUE &&
      !seen.has(currentValue)
    ) {
      list.push({ value: currentValue, label: currentValue })
    }
    return {
      options: list,
      hasAuthenticatedModel: modelRefs.length > 0,
    }
  }, [settings.providers, currentValue, t])

  return (
    <>
      <p className={styles.groupLabel}>{t('settings.models.utilityGroup')}</p>
      <p className={styles.note}>{t('settings.models.utilityNote')}</p>
      <div className={styles.card} data-utility-model-section="true">
        <div className={styles.cardRow}>
          <div className={styles.cardMain}>
            <span className={styles.cardTitle}>
              {t('settings.models.utilityLabel')}
            </span>
            <span className={styles.cardSub}>
              {hasAuthenticatedModel
                ? t('settings.models.utilitySub')
                : t('settings.models.utilityNoAuthHint')}
            </span>
          </div>
          <div className="w-[240px] flex-none">
            <Select
              id="settings-utility-model"
              label={t('settings.models.utilityLabel')}
              value={currentValue}
              disabled={saving}
              options={options}
              onChange={(value) => {
                onSelect(value === UTILITY_DEFAULT_VALUE ? null : value)
              }}
            />
          </div>
        </div>
      </div>
    </>
  )
}
