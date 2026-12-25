import { ArrowRight } from 'lucide-react'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { styles } from './settings-page-styles.ts'
import type { SettingsSection } from './settings-section.ts'

/** Shared compact navigation row jumping from a feature settings pane to `Settings › Integrations`. */
export function IntegrationsLinkRow({
  title,
  description,
  dataAttr,
  showAction = true,
  onNavigate,
}: {
  title: string
  description: string
  dataAttr: string
  showAction?: boolean
  onNavigate?: (section: SettingsSection) => void
}) {
  const { t } = useI18n()
  return (
    <div {...{ [dataAttr]: 'true' }} className={styles.cardRow}>
      <div className={styles.cardMain}>
        <span className={styles.cardTitle}>{title}</span>
        <span className={styles.cardSub}>{description}</span>
      </div>
      {showAction && onNavigate ? (
        <div className={styles.rowActions}>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onNavigate('integrations')}
          >
            <span>{t('settings.integrations.manageInIntegrations')}</span>
            <ArrowRight size={13} aria-hidden="true" />
          </Button>
        </div>
      ) : null}
    </div>
  )
}
