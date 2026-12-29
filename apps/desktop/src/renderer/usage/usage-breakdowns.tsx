import { motion, useReducedMotion } from 'motion/react'
import { type ReactNode, useState } from 'react'
import type {
  UsageEngine,
  UsageEngineBreakdown,
  UsageMachineBreakdown,
  UsageProjectBreakdown,
} from '../../shared/usage.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { useI18n } from '../i18n.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { velaMotion } from '../ui/motion.ts'
import { TurningText } from '../ui/turning-text.tsx'
import {
  engineColorVar,
  engineDisplayLabel,
  formatCompactTokens,
  formatCostByStatus,
  formatMachineLabel,
  formatPercent,
  formatProjectLabel,
  formatRemoteStatusLabel,
} from './usage-format.ts'
import { styles } from './usage-styles.ts'

type ScopeTab = 'projects' | 'machines'

function BreakdownBarRow({
  leading,
  secondary,
  tokens,
  share,
  widthPct,
  fillColor,
  reduced,
  onPointerEnter,
  onPointerLeave,
}: {
  leading: ReactNode
  secondary: string
  tokens: number
  share: number
  widthPct: number
  fillColor: string
  reduced: boolean
  onPointerEnter?: () => void
  onPointerLeave?: () => void
}) {
  return (
    <motion.div
      layout={reduced ? false : 'position'}
      transition={reduced ? velaMotion.instant : velaMotion.spring.smooth}
      className={styles.barItem}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      <div className={styles.barItemTop}>
        <span className={styles.barItemName}>{leading}</span>
        <span className={styles.barItemVals}>
          <span>{secondary}</span>
          <strong className="font-semibold text-ink">
            {formatCompactTokens(tokens)}
          </strong>
          <span>({formatPercent(share, 1)})</span>
        </span>
      </div>
      <div className={styles.barTrack}>
        <div
          className={styles.barFill}
          style={{
            width: `${widthPct.toFixed(1)}%`,
            backgroundColor: fillColor,
          }}
        />
      </div>
    </motion.div>
  )
}

/** Two-column ledger breakdown: By Engine + By Project & Machine. */
export function UsageBreakdowns({
  byEngine,
  byProject,
  byMachine,
  onHoverEngine,
}: {
  byEngine: readonly UsageEngineBreakdown[]
  byProject: readonly UsageProjectBreakdown[]
  byMachine: readonly UsageMachineBreakdown[]
  onHoverEngine: (engine: UsageEngine | null) => void
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const [scopeTab, setScopeTab] = useState<ScopeTab>('projects')

  const maxEngineTokens = Math.max(
    1,
    ...byEngine.map((item) => item.totalTokens),
  )
  const scopeRows =
    scopeTab === 'projects'
      ? byProject.map((item) => ({
          key: `proj:${item.projectSlug}`,
          label: formatProjectLabel(item.projectSlug, t),
          tokens: item.totalTokens,
          costLabel: formatCostByStatus(
            item.costUsd,
            item.costStatus,
            item.turns,
            t,
          ),
          share: item.share,
          badge: undefined as string | undefined,
        }))
      : byMachine.map((item) => ({
          key: `host:${item.host}`,
          label: formatMachineLabel(item.host, t),
          tokens: item.totalTokens,
          costLabel: formatCostByStatus(
            item.costUsd,
            item.costStatus,
            item.turns,
            t,
          ),
          share: item.share,
          badge:
            item.remoteStatus && item.remoteStatus !== 'ok'
              ? formatRemoteStatusLabel(item.remoteStatus, t)
              : undefined,
        }))
  const maxScopeTokens = Math.max(1, ...scopeRows.map((row) => row.tokens))

  return (
    <section className="vela-usage-breakdown-grid" data-usage-breakdowns="true">
      <div className={styles.paperCard}>
        <div className={styles.cardHead}>
          <div className={styles.cardTitleBlock}>
            <h2 className={styles.cardTitle}>
              <TurningText text={t('nav.usage.byEngine')} delayMs={85} />
            </h2>
            <p className={styles.cardSubtitle}>{t('nav.usage.byEngineDesc')}</p>
          </div>
        </div>
        <div className={styles.cardBody}>
          {byEngine.length === 0 ? (
            <p className="m-0 py-[10px] text-[12px] text-subtle">
              {t('nav.usage.noActivity')}
            </p>
          ) : (
            <div className={styles.barList}>
              {byEngine.map((item) => {
                const iconEngine = item.engine === 'aux' ? 'vela' : item.engine
                return (
                  <BreakdownBarRow
                    key={item.engine}
                    leading={
                      <>
                        <AgentIcon engine={iconEngine} size={15} />
                        <span className="truncate">
                          {engineDisplayLabel(item.engine, t)}
                        </span>
                        {item.included ? (
                          <span className={styles.microBadgePlan}>
                            {t('nav.usage.included')}
                          </span>
                        ) : null}
                        {item.engine === 'aux' ? (
                          <span className={`${styles.microBadge} font-mono`}>
                            aux
                          </span>
                        ) : null}
                      </>
                    }
                    secondary={t('nav.usage.cacheShare', {
                      pct: formatPercent(item.cacheHitRate, 0),
                    })}
                    tokens={item.totalTokens}
                    share={item.share}
                    widthPct={Math.max(
                      2,
                      (item.totalTokens / maxEngineTokens) * 100,
                    )}
                    fillColor={`var(${engineColorVar(item.engine)})`}
                    reduced={reduced}
                    onPointerEnter={() => onHoverEngine(item.engine)}
                    onPointerLeave={() => onHoverEngine(null)}
                  />
                )
              })}
            </div>
          )}
        </div>
      </div>

      <div className={styles.paperCard}>
        <div className={styles.cardHead}>
          <div className={styles.cardTitleBlock}>
            <h2 className={styles.cardTitle}>
              <TurningText text={t('nav.usage.byScope')} delayMs={100} />
            </h2>
            <p className={styles.cardSubtitle}>{t('nav.usage.byScopeDesc')}</p>
          </div>
          <MacSegmented<ScopeTab>
            label={t('nav.usage.scopeAria')}
            value={scopeTab}
            options={[
              { value: 'projects', label: t('nav.usage.tabProjects') },
              { value: 'machines', label: t('nav.usage.tabMachines') },
            ]}
            onChange={setScopeTab}
          />
        </div>
        <div className={styles.cardBody}>
          <motion.div
            key={scopeTab}
            initial={reduced ? false : { opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={
              reduced
                ? velaMotion.instant
                : {
                    duration: velaMotion.duration.fast,
                    ease: [...velaMotion.ease.standard],
                  }
            }
          >
            {scopeRows.length === 0 ? (
              <p className="m-0 py-[10px] text-[12px] text-subtle">
                {t('nav.usage.noActivity')}
              </p>
            ) : (
              <div className={styles.barList}>
                {scopeRows.map((item) => (
                  <BreakdownBarRow
                    key={item.key}
                    leading={
                      <>
                        <span className="truncate">{item.label}</span>
                        {item.badge ? (
                          <span className={styles.microBadge}>
                            {item.badge}
                          </span>
                        ) : null}
                      </>
                    }
                    secondary={item.costLabel}
                    tokens={item.tokens}
                    share={item.share}
                    widthPct={Math.max(2, (item.tokens / maxScopeTokens) * 100)}
                    fillColor="var(--vela-ink)"
                    reduced={reduced}
                  />
                ))}
              </div>
            )}
          </motion.div>
        </div>
      </div>
    </section>
  )
}
