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
  return (
    <div>
      <div className={styles.groupLabel}>Usage</div>
      {error ? (
        <div className={styles.row}>
          <p className={styles.errorBanner} role="alert">
            {error}
          </p>
          <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
            Retry
          </Button>
        </div>
      ) : (
        <div className={styles.usageGrid}>
          <div className={styles.usageCell}>
            <span className={styles.usageNum}>
              {usage ? String(usage.runs) : '—'}
            </span>
            <span className={styles.usageLabel}>Runs</span>
          </div>
          <div className={styles.usageCell}>
            <span className={styles.usageNum}>
              {usage
                ? formatCompactCount(usage.inputTokens + usage.outputTokens)
                : '—'}
            </span>
            <span className={styles.usageLabel}>Tokens</span>
          </div>
          <div className={styles.usageCell}>
            <span className={styles.usageNum}>
              {usage ? formatCompactCount(usage.cacheReadTokens) : '—'}
            </span>
            <span className={styles.usageLabel}>Cache read</span>
          </div>
          <div className={styles.usageCell}>
            <span className={styles.usageNum}>
              {usage
                ? usage.knownCostUsd !== null
                  ? `$${usage.knownCostUsd.toFixed(4)}`
                  : '—'
                : '—'}
            </span>
            <span className={styles.usageLabel}>Known cost</span>
          </div>
        </div>
      )}
    </div>
  )
}
