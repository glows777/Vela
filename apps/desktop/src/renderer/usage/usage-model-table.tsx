import { ArrowDown } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { MessageKey } from '../../shared/i18n/index.ts'
import type { UsageModelBreakdown } from '../../shared/usage.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { useI18n } from '../i18n.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import {
  engineDisplayLabel,
  formatCompactTokens,
  formatCostUsd,
  formatCount,
  formatPercent,
  type SortDirection,
  sortModelRows,
  type UsageModelSortKey,
} from './usage-format.ts'
import { styles } from './usage-styles.ts'

const COLUMNS: ReadonlyArray<{
  key: UsageModelSortKey
  labelKey: Extract<MessageKey, `nav.usage.col${string}`>
}> = [
  { key: 'model', labelKey: 'nav.usage.colModel' },
  { key: 'engine', labelKey: 'nav.usage.colEngine' },
  { key: 'turns', labelKey: 'nav.usage.colTurns' },
  { key: 'inputTokens', labelKey: 'nav.usage.colInput' },
  { key: 'outputTokens', labelKey: 'nav.usage.colOutput' },
  { key: 'cacheReadTokens', labelKey: 'nav.usage.colCacheRead' },
  { key: 'cacheWriteTokens', labelKey: 'nav.usage.colCacheWrite' },
  { key: 'cacheHitRate', labelKey: 'nav.usage.colCachePct' },
  { key: 'costUsd', labelKey: 'nav.usage.colCost' },
]

/** Sortable 9-column model statistics ledger with 3-state cost readout and aux pill. */
export function UsageModelTable({
  rows,
}: {
  rows: readonly UsageModelBreakdown[]
}) {
  const { t } = useI18n()
  const [sortKey, setSortKey] = useState<UsageModelSortKey>('costUsd')
  const [sortDir, setSortDir] = useState<SortDirection>('desc')

  const sorted = useMemo(
    () => sortModelRows(rows, sortKey, sortDir),
    [rows, sortKey, sortDir],
  )

  const toggleSort = (key: UsageModelSortKey) => {
    if (sortKey === key) {
      setSortDir((cur) => (cur === 'desc' ? 'asc' : 'desc'))
    } else {
      setSortKey(key)
      setSortDir(key === 'model' || key === 'engine' ? 'asc' : 'desc')
    }
  }

  return (
    <section className={styles.paperCard} data-usage-model-table="true">
      <div className={styles.cardHead}>
        <div className={styles.cardTitleBlock}>
          <h2 className={styles.cardTitle}>
            <TurningText text={t('nav.usage.detailTitle')} delayMs={115} />
          </h2>
          <p className={styles.cardSubtitle}>{t('nav.usage.detailDesc')}</p>
        </div>
      </div>
      <div className={styles.tableScroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              {COLUMNS.map((col) => {
                const active = sortKey === col.key
                return (
                  <th
                    key={col.key}
                    className={styles.th}
                    aria-sort={
                      active
                        ? sortDir === 'asc'
                          ? 'ascending'
                          : 'descending'
                        : 'none'
                    }
                  >
                    <button
                      type="button"
                      className={styles.sortBtn}
                      data-active={active ? 'true' : undefined}
                      data-sort-col={col.key}
                      onClick={() => toggleSort(col.key)}
                    >
                      <span>{t(col.labelKey)}</span>
                      {active ? (
                        <span
                          className="vela-usage-sort-arrow"
                          data-dir={sortDir}
                          aria-hidden="true"
                        >
                          <ArrowDown size={11} />
                        </span>
                      ) : null}
                    </button>
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {sorted.length === 0 ? (
              <tr>
                <td
                  colSpan={COLUMNS.length}
                  className="px-[16px] py-[18px] text-center text-[12px] text-subtle"
                >
                  {t('nav.usage.noActivity')}
                </td>
              </tr>
            ) : (
              sorted.map((row) => {
                const isAux = row.engine === 'aux'
                const iconEngine = isAux ? 'vela' : row.engine
                return (
                  <tr
                    key={`${row.engine}:${row.model}`}
                    className="transition-[background-color] duration-[110ms] ease-standard hover:bg-menu-hover last:[&>td]:border-b-0"
                    data-usage-model-row={`${row.engine}:${row.model}`}
                  >
                    <td className={styles.td}>
                      <span className={styles.modelCell}>
                        <span>{row.model}</span>
                        {isAux ? (
                          <span
                            className={`${styles.microBadge} font-mono`}
                            data-aux-pill="true"
                          >
                            aux
                          </span>
                        ) : null}
                      </span>
                    </td>
                    <td className={styles.td}>
                      <span className={styles.engineCell}>
                        <AgentIcon engine={iconEngine} size={14} />
                        <span>{engineDisplayLabel(row.engine, t)}</span>
                      </span>
                    </td>
                    <td className={styles.td}>{formatCount(row.turns)}</td>
                    <td className={styles.td}>
                      {formatCompactTokens(row.inputTokens)}
                    </td>
                    <td className={styles.td}>
                      {formatCompactTokens(row.outputTokens)}
                    </td>
                    <td className={styles.td}>
                      {formatCompactTokens(row.cacheReadTokens)}
                    </td>
                    <td className={styles.td}>
                      {row.cacheWriteTokens > 0
                        ? formatCompactTokens(row.cacheWriteTokens)
                        : '—'}
                    </td>
                    <td className={styles.td}>
                      {formatPercent(row.cacheHitRate)}
                    </td>
                    <td className={styles.td} data-cost-status={row.costStatus}>
                      {row.costStatus === 'included' ? (
                        <span
                          className={styles.costIncluded}
                          title={t('nav.usage.includedTip')}
                        >
                          {t('nav.usage.included')}
                        </span>
                      ) : row.costStatus === 'unknown' ? (
                        <span
                          className={styles.costUnknown}
                          title={t('nav.usage.unknownTip')}
                        >
                          —
                        </span>
                      ) : (
                        <span className="font-semibold text-ink">
                          {formatCostUsd(row.costUsd)}
                        </span>
                      )}
                    </td>
                  </tr>
                )
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  )
}
