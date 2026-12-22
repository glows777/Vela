/**
 * Data & Visualization primitives: `Table` (sortable + searchable), `Diff`
 * (word/line Diff | Original | Revised), and `Steps`. (`Chart` lives in
 * `primitive-chart.tsx`.)
 */

import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  Search,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { I18nFormatters } from '../../shared/i18n/index.ts'
import type { VelaUiPropValue } from '../../shared/intelligent-ui/types.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import {
  readArray,
  readBoolean,
  readDisplayString,
  readFiniteNumber,
  readHandler,
  readRecord,
  readString,
  type VelaUiDispatch,
  type VelaUiProps,
} from './tokens.ts'

// ============================================================================
// Table (sortable + searchable)
// ============================================================================

interface NormalizedColumn {
  id: string
  key: string
  label: string
  align: 'left' | 'center' | 'right'
  sortable: boolean
  mono: boolean
}

function normalizeColumns(
  rawCols: readonly VelaUiPropValue[],
  tableSortable: boolean,
): NormalizedColumn[] {
  const cols: NormalizedColumn[] = []
  for (let i = 0; i < rawCols.length; i++) {
    const item = rawCols[i]
    if (typeof item === 'string') {
      cols.push({
        id: `col:${i}:${item}`,
        key: item,
        label: item,
        align: 'left',
        sortable: tableSortable,
        mono: false,
      })
      continue
    }
    const rec = readRecord(item)
    const key = readString(rec?.key)
    if (!key) continue
    const alignRaw = readString(rec?.align)
    const align =
      alignRaw === 'right' || alignRaw === 'center' ? alignRaw : 'left'
    cols.push({
      id: `col:${i}:${key}`,
      key,
      label: readString(rec?.label) ?? key,
      align,
      sortable: readBoolean(rec?.sortable, tableSortable),
      mono: readBoolean(rec?.mono, false),
    })
  }
  return cols
}

function readCell(
  row: VelaUiPropValue,
  col: NormalizedColumn,
  colIdx: number,
): VelaUiPropValue {
  if (Array.isArray(row)) {
    return (row[colIdx] as VelaUiPropValue | undefined) ?? null
  }
  const rec = readRecord(row)
  if (!rec) return null
  if (col.key in rec) return rec[col.key] ?? null
  if (col.label in rec) return rec[col.label] ?? null
  return null
}

function compareCells(
  a: VelaUiPropValue,
  b: VelaUiPropValue,
  fmt: I18nFormatters,
): number {
  if (typeof a === 'number' && typeof b === 'number') {
    return a - b
  }
  const sa = readDisplayString(a) ?? ''
  const sb = readDisplayString(b) ?? ''
  return fmt.compare(sa, sb)
}

export function VelaTable({ props }: { props: VelaUiProps }) {
  const { t, fmt } = useI18n()
  const tableSortable = readBoolean(props.sortable, false)
  const searchable = readBoolean(props.searchable, false)
  const title = readString(props.title)
  const emptyText =
    readString(props.emptyText) ?? t('artifacts.iui.table.empty')

  const columns = useMemo(
    () => normalizeColumns(readArray(props.columns), tableSortable),
    [props.columns, tableSortable],
  )
  const rawRows = useMemo(() => readArray(props.rows), [props.rows])

  const [query, setQuery] = useState('')
  const [sortState, setSortState] = useState<{
    colIndex: number
    dir: 'asc' | 'desc'
  } | null>(null)

  const visibleRows = useMemo(() => {
    const q = query.trim().toLowerCase()
    const indexed = rawRows.map((row, idx) => ({ row, idx }))
    const filtered = q
      ? indexed.filter(({ row }) =>
          columns.some((col, colIdx) => {
            const text = readDisplayString(readCell(row, col, colIdx)) ?? ''
            return text.toLowerCase().includes(q)
          }),
        )
      : indexed

    if (!sortState || sortState.colIndex >= columns.length) {
      return filtered
    }
    const col = columns[sortState.colIndex]!
    const factor = sortState.dir === 'asc' ? 1 : -1
    return [...filtered].sort((a, b) => {
      const cmp = compareCells(
        readCell(a.row, col, sortState.colIndex),
        readCell(b.row, col, sortState.colIndex),
        fmt,
      )
      return cmp !== 0 ? cmp * factor : a.idx - b.idx
    })
  }, [rawRows, columns, query, sortState, fmt])

  const toggleSort = (colIndex: number) => {
    setSortState((prev) => {
      if (!prev || prev.colIndex !== colIndex) {
        return { colIndex, dir: 'asc' }
      }
      if (prev.dir === 'asc') {
        return { colIndex, dir: 'desc' }
      }
      return null
    })
  }

  return (
    <div
      data-vela-ui="Table"
      className="min-w-0 overflow-hidden rounded-paper border border-paper-edge bg-paper"
    >
      {title || searchable ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline bg-surface-subtle px-3 py-2">
          {title ? (
            <span className="text-[length:calc(var(--vela-chat-text-size)-0.5px)] font-semibold tracking-[-0.012em] text-ink">
              {title}
            </span>
          ) : (
            <span className="text-[11.5px] text-subtle tabular-nums">
              {t('artifacts.iui.table.rowCount', { count: visibleRows.length })}
            </span>
          )}
          {searchable ? (
            <label className="relative inline-flex items-center">
              <Search
                size={12}
                aria-hidden="true"
                className="pointer-events-none absolute left-2.5 text-subtle"
              />
              <input
                type="search"
                aria-label={t('artifacts.iui.table.filterAria')}
                value={query}
                placeholder={t('artifacts.iui.table.filterPlaceholder')}
                onChange={(e) => setQuery(e.target.value)}
                className="w-[180px] rounded-control border border-paper-edge bg-paper py-1 pr-2.5 pl-7 text-[12px] text-ink select-text cursor-text placeholder:text-subtle focus-visible:border-border-strong focus-visible:outline-2 focus-visible:outline-focus-ring"
              />
            </label>
          ) : null}
        </div>
      ) : null}

      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-[length:calc(var(--vela-chat-text-size)-1.5px)]">
          <thead>
            <tr>
              {columns.map((col, colIdx) => {
                const activeSort =
                  sortState?.colIndex === colIdx ? sortState.dir : undefined
                const alignClass =
                  col.align === 'right'
                    ? 'text-right'
                    : col.align === 'center'
                      ? 'text-center'
                      : 'text-left'
                return (
                  <th
                    key={col.id}
                    scope="col"
                    aria-sort={
                      activeSort === 'asc'
                        ? 'ascending'
                        : activeSort === 'desc'
                          ? 'descending'
                          : col.sortable
                            ? 'none'
                            : undefined
                    }
                    className={cn(
                      'border-b border-hairline px-3 py-2 text-[11.5px] font-semibold whitespace-nowrap text-muted select-none',
                      alignClass,
                    )}
                  >
                    {col.sortable ? (
                      <button
                        type="button"
                        onClick={() => toggleSort(colIdx)}
                        className="inline-flex items-center gap-1 border-0 bg-transparent p-0 font-inherit text-inherit cursor-default transition-colors duration-micro ease-standard hover:text-ink"
                      >
                        <span>{col.label}</span>
                        {activeSort === 'asc' ? (
                          <ArrowUp size={11} aria-hidden="true" />
                        ) : activeSort === 'desc' ? (
                          <ArrowDown size={11} aria-hidden="true" />
                        ) : (
                          <ArrowUpDown
                            size={11}
                            aria-hidden="true"
                            className="opacity-45"
                          />
                        )}
                      </button>
                    ) : (
                      col.label
                    )}
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {visibleRows.length === 0 ? (
              <tr>
                <td
                  colSpan={Math.max(1, columns.length)}
                  className="px-3 py-5 text-center text-[length:var(--vela-text-xs)] text-subtle"
                >
                  {emptyText}
                </td>
              </tr>
            ) : (
              visibleRows.map(({ row, idx }) => (
                <tr key={`row-${idx}`} className="last:[&>td]:border-b-0">
                  {columns.map((col, colIdx) => {
                    const text =
                      readDisplayString(readCell(row, col, colIdx)) ?? ''
                    const alignClass =
                      col.align === 'right'
                        ? 'text-right'
                        : col.align === 'center'
                          ? 'text-center'
                          : 'text-left'
                    return (
                      <td
                        key={`${idx}-${col.id}`}
                        className={cn(
                          'border-b border-hairline px-3 py-2 text-ink tabular-nums select-text',
                          alignClass,
                          col.mono && 'font-mono text-[12px]',
                        )}
                      >
                        {text}
                      </td>
                    )
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// ============================================================================
// Diff (word & line diff with Diff | Original | Revised modes)
// ============================================================================

type DiffMode = 'diff' | 'original' | 'revised'
type DiffOp = { id: string; kind: 'same' | 'del' | 'add'; text: string }

const MAX_LCS_CELLS = 40_000

function computeLcsDiff(a: readonly string[], b: readonly string[]): DiffOp[] {
  const n = a.length
  const m = b.length
  if (n === 0 && m === 0) return []
  if (n === 0) return [{ id: 'op-0', kind: 'add', text: b.join('') }]
  if (m === 0) return [{ id: 'op-0', kind: 'del', text: a.join('') }]
  if (n * m > MAX_LCS_CELLS) {
    return [
      { id: 'op-0', kind: 'del', text: a.join('') },
      { id: 'op-1', kind: 'add', text: b.join('') },
    ]
  }

  const stride = m + 1
  const dp = new Uint32Array((n + 1) * stride)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1
      } else {
        const down = dp[(i + 1) * stride + j]!
        const right = dp[i * stride + (j + 1)]!
        dp[i * stride + j] = down >= right ? down : right
      }
    }
  }

  const ops: DiffOp[] = []
  let i = 0
  let j = 0
  const push = (kind: DiffOp['kind'], text: string) => {
    const prev = ops[ops.length - 1]
    if (prev && prev.kind === kind) {
      prev.text += text
    } else {
      ops.push({ id: `op-${ops.length}`, kind, text })
    }
  }

  while (i < n && j < m) {
    if (a[i] === b[j]) {
      push('same', a[i]!)
      i++
      j++
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
      push('del', a[i]!)
      i++
    } else {
      push('add', b[j]!)
      j++
    }
  }
  while (i < n) {
    push('del', a[i]!)
    i++
  }
  while (j < m) {
    push('add', b[j]!)
    j++
  }
  return ops
}

function computeLineDiff(before: string, after: string): DiffOp[] {
  const aLines = before.split('\n').map((line) => `${line}\n`)
  const bLines = after.split('\n').map((line) => `${line}\n`)
  const raw = computeLcsDiff(aLines, bLines)
  const out: DiffOp[] = []
  for (const op of raw) {
    const lines = op.text.endsWith('\n')
      ? op.text.slice(0, -1).split('\n')
      : op.text.split('\n')
    for (const line of lines) {
      out.push({ id: `line-${out.length}`, kind: op.kind, text: line })
    }
  }
  return out
}

function readDiffMode(value: unknown): DiffMode | undefined {
  return value === 'diff' || value === 'original' || value === 'revised'
    ? value
    : undefined
}

export function VelaDiff({
  props,
  onDispatch,
}: {
  props: VelaUiProps
  onDispatch: VelaUiDispatch
}) {
  const { t } = useI18n()
  const before = readString(props.before) ?? ''
  const after = readString(props.after) ?? ''
  const controlledMode = readDiffMode(props.mode)
  const onModeChange = readHandler(props.onModeChange)
  const showControls = readBoolean(props.controls, true)
  const title = readString(props.title)
  const granularityRaw = readString(props.granularity)
  const granularity: 'word' | 'line' =
    granularityRaw === 'word' || granularityRaw === 'line'
      ? granularityRaw
      : before.includes('\n') || after.includes('\n')
        ? 'line'
        : 'word'

  const [localMode, setLocalMode] = useState<DiffMode>(controlledMode ?? 'diff')

  useEffect(() => {
    if (controlledMode) setLocalMode(controlledMode)
  }, [controlledMode])

  const activeMode = onModeChange && controlledMode ? controlledMode : localMode

  const wordOps = useMemo(() => {
    if (activeMode !== 'diff' || granularity !== 'word') return []
    const a = before.split(/(\s+)/).filter((part) => part.length > 0)
    const b = after.split(/(\s+)/).filter((part) => part.length > 0)
    return computeLcsDiff(a, b)
  }, [activeMode, granularity, before, after])

  const lineOps = useMemo(() => {
    if (activeMode !== 'diff' || granularity !== 'line') return []
    return computeLineDiff(before, after)
  }, [activeMode, granularity, before, after])

  const selectMode = (next: DiffMode) => {
    setLocalMode(next)
    if (onModeChange) {
      onDispatch(onModeChange.__velaHandler, [next])
    }
  }

  return (
    <div
      data-vela-ui="Diff"
      data-diff-mode={activeMode}
      data-granularity={granularity}
      className="flex min-w-0 flex-col gap-2.5"
    >
      {title || showControls ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {title ? (
            <span className="text-[length:calc(var(--vela-chat-text-size)-0.5px)] font-semibold text-ink">
              {title}
            </span>
          ) : (
            <span />
          )}
          {showControls ? (
            <div
              role="tablist"
              aria-label={t('artifacts.iui.diff.viewModeAria')}
              className="inline-flex items-center gap-0.5 rounded-[9px] border border-hairline bg-fill-quiet p-[2.5px] select-none"
            >
              {(
                [
                  { id: 'diff', label: t('artifacts.iui.diff.modeDiff') },
                  {
                    id: 'original',
                    label: t('artifacts.iui.diff.modeOriginal'),
                  },
                  { id: 'revised', label: t('artifacts.iui.diff.modeRevised') },
                ] as const
              ).map((m) => {
                const active = activeMode === m.id
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => selectMode(m.id)}
                    className={cn(
                      'rounded-[6.5px] border-0 px-2.5 py-1 text-[11.5px] leading-none cursor-default transition-[background-color,color] duration-micro ease-standard',
                      active
                        ? 'bg-paper font-semibold text-ink shadow-tab'
                        : 'bg-transparent font-medium text-muted hover:text-ink',
                    )}
                  >
                    {m.label}
                  </button>
                )
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {activeMode === 'original' ? (
        <div
          className={cn(
            'select-text text-[length:calc(var(--vela-chat-text-size)-0.5px)] leading-[1.65] text-ink',
            granularity === 'line'
              ? 'overflow-x-auto rounded-inner border border-hairline bg-code px-3 py-2.5 font-mono text-[12px] whitespace-pre'
              : 'whitespace-pre-wrap',
          )}
        >
          {before}
        </div>
      ) : activeMode === 'revised' ? (
        <div
          className={cn(
            'select-text text-[length:calc(var(--vela-chat-text-size)-0.5px)] leading-[1.65] text-ink',
            granularity === 'line'
              ? 'overflow-x-auto rounded-inner border border-hairline bg-code px-3 py-2.5 font-mono text-[12px] whitespace-pre'
              : 'whitespace-pre-wrap',
          )}
        >
          {after}
        </div>
      ) : granularity === 'word' ? (
        <div className="select-text whitespace-pre-wrap text-[length:calc(var(--vela-chat-text-size)-0.5px)] leading-[1.7] text-ink">
          {wordOps.map((op) =>
            op.kind === 'del' ? (
              <del
                key={op.id}
                className="rounded-[4px] bg-accent-soft px-1 py-px text-accent-ink line-through"
              >
                {op.text}
              </del>
            ) : op.kind === 'add' ? (
              <ins
                key={op.id}
                className="rounded-[4px] bg-live-soft px-1 py-px font-medium text-done no-underline"
              >
                {op.text}
              </ins>
            ) : (
              <span key={op.id}>{op.text}</span>
            ),
          )}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-inner border border-hairline bg-code font-mono text-[12px] leading-[1.55] select-text">
          {lineOps.map((op) => (
            <div
              key={op.id}
              className={cn(
                'flex gap-2 px-3 py-0.5 whitespace-pre',
                op.kind === 'del' && 'bg-accent-soft text-accent-ink',
                op.kind === 'add' && 'bg-live-soft text-done',
                op.kind === 'same' && 'text-ink',
              )}
            >
              <span className="w-3 flex-none select-none opacity-70">
                {op.kind === 'del' ? '-' : op.kind === 'add' ? '+' : ' '}
              </span>
              <span>{op.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ============================================================================
// Steps
// ============================================================================

interface NormalizedStep {
  id: string
  index: number
  title: string
  description?: string
  status?: 'pending' | 'active' | 'done' | 'error'
}

export function VelaSteps({
  props,
  onDispatch,
}: {
  props: VelaUiProps
  onDispatch: VelaUiDispatch
}) {
  const { t } = useI18n()
  const rawItems = readArray(props.items)
  const activeIndex = Math.round(
    readFiniteNumber(props.activeIndex) ?? readFiniteNumber(props.active) ?? 0,
  )
  const onSelect = readHandler(props.onSelect)
  const orientation =
    readString(props.orientation) === 'vertical' ? 'vertical' : 'horizontal'

  const items: NormalizedStep[] = []
  for (const item of rawItems) {
    const index = items.length
    if (typeof item === 'string') {
      items.push({ id: `step:${index}:${item}`, index, title: item })
      continue
    }
    const rec = readRecord(item)
    const title = readString(rec?.title)
    if (!title) continue
    const statusRaw = readString(rec?.status)
    const status =
      statusRaw === 'pending' ||
      statusRaw === 'active' ||
      statusRaw === 'done' ||
      statusRaw === 'error'
        ? statusRaw
        : undefined
    items.push({
      id: `step:${index}:${title}`,
      index,
      title,
      description: readString(rec?.description),
      status,
    })
  }

  const colsClass =
    orientation === 'vertical'
      ? 'grid-cols-1'
      : items.length <= 2
        ? 'grid-cols-1 sm:grid-cols-2'
        : items.length === 3
          ? 'grid-cols-1 sm:grid-cols-3'
          : 'grid-cols-2 md:grid-cols-4'

  return (
    <ol
      data-vela-ui="Steps"
      className={cn('m-0 grid min-w-0 list-none gap-1.5 p-0', colsClass)}
    >
      {items.map((item) => {
        const isCurrent =
          item.status === 'active' ||
          (item.status === undefined && item.index === activeIndex)
        const isDone = item.status === 'done'
        const isError = item.status === 'error'
        const stepLabel = t('artifacts.iui.steps.stepLabel', {
          number: String(item.index + 1).padStart(2, '0'),
        })
        const cardClasses = cn(
          'flex h-full w-full min-w-0 flex-col gap-0.5 rounded-inner border px-2.5 py-2 text-left transition-[border-color,background-color,color] duration-micro ease-standard',
          isCurrent
            ? 'border-ink bg-selected text-on-selected'
            : isError
              ? 'border-need-ring bg-need-soft text-accent-ink'
              : 'border-hairline bg-paper text-muted',
          onSelect && !isCurrent && 'hover:border-border-strong hover:text-ink',
        )

        const content = (
          <>
            <span className="inline-flex items-center gap-1 font-mono text-[10px] text-subtle">
              {isDone ? (
                <Check size={10} className="text-done" aria-hidden="true" />
              ) : isError ? (
                <AlertCircle
                  size={10}
                  className="text-accent-ink"
                  aria-hidden="true"
                />
              ) : null}
              <span>{stepLabel}</span>
            </span>
            <span className="text-[12px] leading-[1.3] font-semibold">
              {item.title}
            </span>
            {item.description ? (
              <span className="text-[11px] leading-[1.35] text-subtle">
                {item.description}
              </span>
            ) : null}
          </>
        )

        return (
          <li
            key={item.id}
            aria-current={isCurrent ? 'step' : undefined}
            className="min-w-0"
          >
            {onSelect ? (
              <button
                type="button"
                onClick={() => onDispatch(onSelect.__velaHandler, [item.index])}
                className={cn(cardClasses, 'cursor-default')}
              >
                {content}
              </button>
            ) : (
              <div className={cardClasses}>{content}</div>
            )}
          </li>
        )
      })}
    </ol>
  )
}
