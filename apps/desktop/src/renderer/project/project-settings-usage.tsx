import { useI18n } from '../i18n.tsx'
import type { getProjectUsage } from '../owner-api.ts'
import { Button } from '../ui/button.tsx'
import { styles } from './project-settings-styles.ts'

type ProjectUsage = Awaited<ReturnType<typeof getProjectUsage>>

function formatCompactCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(value)
}

export function ProjectSettingsUsage({
  usage,
  error,
  onRetry,
}: {
  usage?: ProjectUsage
  error: string
  onRetry: () => void
}) {
  const { t, fmt } = useI18n()
  return (
    <div>
      <div className={styles.groupLabel}>
        {t('projects.settings.usage.group')}
      </div>
      {error ? (
        <div className={styles.row}>
          <p className={styles.errorBanner} role="alert">
            {error}
          </p>
          <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
            {t('common.action.retry')}
          </Button>
        </div>
      ) : (
        <div className={styles.usageGrid}>
          <div className={styles.usageCell}>
            <span className={styles.usageNum}>
              {usage ? fmt.number(usage.runs) : '—'}
            </span>
            <span className={styles.usageLabel}>
              {t('projects.settings.usage.runs')}
            </span>
          </div>
          <div className={styles.usageCell}>
            <span className={styles.usageNum}>
              {usage
                ? formatCompactCount(usage.inputTokens + usage.outputTokens)
                : '—'}
            </span>
            <span className={styles.usageLabel}>
              {t('projects.settings.usage.tokens')}
            </span>
          </div>
          <div className={styles.usageCell}>
            <span className={styles.usageNum}>
              {usage ? formatCompactCount(usage.cacheReadTokens) : '—'}
            </span>
            <span className={styles.usageLabel}>
              {t('projects.settings.usage.cacheRead')}
            </span>
          </div>
          <div className={styles.usageCell}>
            <span className={styles.usageNum}>
              {usage
                ? usage.knownCostUsd !== null
                  ? `$${usage.knownCostUsd.toFixed(4)}`
                  : '—'
                : '—'}
            </span>
            <span className={styles.usageLabel}>
              {t('projects.settings.usage.knownCost')}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}
