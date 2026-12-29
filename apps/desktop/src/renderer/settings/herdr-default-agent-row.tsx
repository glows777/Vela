import { useMemo } from 'react'
import { useI18n } from '../i18n.tsx'
import { Select } from '../ui/select.tsx'
import { styles } from './settings-page-styles.ts'

const ASK_VALUE = '__ask__'

/** Default engine preference row in `Settings › Agents & Models` for 1-keystroke `⌘N` direct launch. */
export function HerdrDefaultAgentRow({
  value,
  onChange,
  highlighted = false,
}: {
  value: string | null | undefined
  onChange: (next: string | null) => void
  highlighted?: boolean
}) {
  const { t } = useI18n()
  const options = useMemo(
    () => [
      { value: ASK_VALUE, label: t('settings.herdr.defaultAgentAsk') },
      { value: 'claude', label: 'Claude Code (claude)' },
      { value: 'agy', label: 'Antigravity (agy)' },
      { value: 'codex', label: 'Codex (codex)' },
      { value: 'pi', label: 'pi' },
      { value: 'vela', label: 'Vela CLI (vela)' },
      { value: 'zsh', label: t('herdr.newAgent.engine.zsh') },
    ],
    [t],
  )
  return (
    <div
      id="row-default-agent"
      data-search-hit={highlighted ? 'true' : undefined}
      className={styles.cardRow}
    >
      <div className={styles.cardMain}>
        <label className={styles.cardTitle} htmlFor="herdr-default-agent">
          {t('settings.herdr.defaultAgentLabel')}
        </label>
        <span className={styles.cardSub}>
          {t('settings.herdr.defaultAgentSub')}
        </span>
      </div>
      <Select
        id="herdr-default-agent"
        label={t('settings.herdr.defaultAgentLabel')}
        value={value?.trim() || ASK_VALUE}
        options={options}
        hideDot
        className={styles.rowControl}
        onChange={(next) => onChange(next === ASK_VALUE ? null : next)}
      />
    </div>
  )
}
