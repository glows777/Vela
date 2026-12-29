import type { CSSProperties } from 'react'
import type { UsageQuotaCard } from '../../shared/usage.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { formatQuotaReset } from './usage-format.ts'
import { styles } from './usage-styles.ts'

function quotaSeverity(remainingPercent: number): 'crit' | 'warn' | 'healthy' {
  if (remainingPercent <= 15) return 'crit'
  if (remainingPercent <= 35) return 'warn'
  return 'healthy'
}

const SEVERITY_TEXT_CLASS = {
  crit: 'text-accent-ink',
  warn: 'text-[var(--vela-usage-warning)]',
  healthy: 'text-ink',
} as const

const SEVERITY_BAR_STYLE = {
  crit: 'var(--vela-accent)',
  warn: 'var(--vela-usage-warning)',
  healthy: 'var(--vela-done)',
} as const

/** Responsive 1–3 column live subscription quota strip; hidden when empty without error. */
export function UsageQuotasStrip({
  cards,
  nowMs,
  error = '',
  onRetry,
}: {
  cards: readonly UsageQuotaCard[]
  nowMs: number
  error?: string
  onRetry?: () => void
}) {
  const { locale, t } = useI18n()
  const hasContent = cards.length > 0 || Boolean(error)

  const errorBanner = error ? (
    <div
      className={styles.errorBanner}
      role="alert"
      data-usage-quotas-error="true"
    >
      <span className="min-w-0 break-words">
        {t('nav.usage.quotasLoadError')}
        {`: ${error}`}
      </span>
      {onRetry ? (
        <Button
          type="button"
          size="sm"
          data-usage-quotas-retry="true"
          onClick={onRetry}
        >
          {t('common.action.retry')}
        </Button>
      ) : null}
    </div>
  ) : null

  const sourceLabel = (source: UsageQuotaCard['source']) => {
    if (source === 'cli') return t('nav.usage.quotaSourceCli')
    if (source === 'transcript') return t('nav.usage.quotaSourceTranscript')
    return t('nav.usage.quotaSourceOauth')
  }

  const cols = Math.min(3, Math.max(1, cards.length))

  return (
    <Collapsible open={hasContent} animateOnMount instant={!hasContent}>
      {cards.length === 0 ? (
        errorBanner
      ) : (
        <div className="flex flex-col gap-[8px] min-w-0">
          {errorBanner}
          <section
            className={cn(styles.paperCard, 'vela-usage-quotas-grid')}
            style={{ '--vela-usage-quota-cols': String(cols) } as CSSProperties}
            aria-label={t('nav.usage.liveQuotas')}
            data-usage-quotas="true"
          >
            {cards.map((card) => (
              <div
                key={`${card.engine}:${card.source}`}
                className={styles.quotaCell}
                data-usage-quota-card={card.engine}
              >
                <div className={styles.quotaHead}>
                  <span className={styles.quotaEngine}>
                    <AgentIcon engine={card.engine} size={15} />
                    <span className="truncate">{card.label}</span>
                    {card.planLabel ? (
                      <span className={styles.microBadge}>
                        {card.planLabel}
                      </span>
                    ) : null}
                  </span>
                  <span className={styles.quotaSourcePill}>
                    {sourceLabel(card.source)}
                  </span>
                </div>
                <div className={styles.quotaWindows}>
                  {card.windows.map((win) => {
                    const remaining = Math.max(
                      0,
                      Math.min(100, Math.round(win.remainingPercent)),
                    )
                    const sev = quotaSeverity(remaining)
                    const resetText = formatQuotaReset(
                      win.resetsAt,
                      nowMs,
                      locale,
                      t,
                    )
                    const widthPct = remaining <= 0 ? 0 : Math.max(2, remaining)
                    return (
                      <div key={win.id} className={styles.quotaWin}>
                        <div className={styles.quotaWinRow}>
                          <span className={styles.quotaWinName}>
                            {win.label}
                          </span>
                          <span className={styles.quotaWinVal}>
                            <span
                              className={cn(
                                'font-semibold',
                                SEVERITY_TEXT_CLASS[sev],
                              )}
                            >
                              {remaining}% {t('nav.usage.left')}
                            </span>
                            {resetText ? (
                              <span className={styles.quotaReset}>
                                · {resetText}
                              </span>
                            ) : null}
                          </span>
                        </div>
                        <div className={styles.quotaTrack}>
                          <div
                            className={styles.quotaFill}
                            data-quota-severity={sev}
                            style={{
                              width: `${widthPct}%`,
                              backgroundColor: SEVERITY_BAR_STYLE[sev],
                            }}
                          />
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            ))}
          </section>
        </div>
      )}
    </Collapsible>
  )
}
