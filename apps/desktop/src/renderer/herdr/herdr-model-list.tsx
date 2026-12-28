/**
 * Searchable model option list with sliding hover pill and keyboard navigation
 * for `herdr-model-picker.tsx`.
 */

import { Search, X } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useEffect,
} from 'react'
import type {
  HerdrModelChoice,
  HerdrModelVia,
} from '../../shared/herdr-model.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import {
  ModelListHoverPill,
  ModelOptionCheck,
  useModelListMetrics,
} from '../components/model-list-primitives.tsx'
import { levelName } from '../components/thinking-slider.tsx'
import { useI18n } from '../i18n.tsx'
import { velaMotion } from '../ui/motion.ts'
import { pickerStyles as styles } from './herdr-model-picker-styles.ts'

export const HERDR_MODEL_ENGINE_TITLES: Readonly<
  Record<HerdrModelVia, string>
> = {
  claude: 'Claude',
  agy: 'Antigravity',
  pi: 'pi',
  codex: 'Codex',
  vela: 'Vela',
}

export const HERDR_MODEL_METER_BARS = [0, 1, 2, 3, 4] as const

export function activeHerdrMeterIndex(
  efforts: readonly string[],
  current: string | null,
): number {
  if (!current || current === 'off') return -1
  const idx = efforts.indexOf(current)
  if (idx < 0) return -1
  const hasOff = efforts[0] === 'off'
  const activeIdx = hasOff ? idx - 1 : idx
  const activeCount = Math.max(1, efforts.length - (hasOff ? 1 : 0))
  if (activeCount <= 1) return HERDR_MODEL_METER_BARS.length - 1
  return Math.round(
    (activeIdx / (activeCount - 1)) * (HERDR_MODEL_METER_BARS.length - 1),
  )
}

export function localizeHerdrEffort(level: string, t: TranslateFn): string {
  switch (level.toLowerCase()) {
    case 'off':
      return t('herdr.model.effort.off')
    case 'minimal':
      return t('herdr.model.effort.minimal')
    case 'low':
      return t('herdr.model.effort.low')
    case 'medium':
      return t('herdr.model.effort.medium')
    case 'high':
      return t('herdr.model.effort.high')
    case 'xhigh':
      return t('herdr.model.effort.xhigh')
    case 'max':
      return t('herdr.model.effort.max')
    default:
      return levelName(level)
  }
}

function formatEffortTag(efforts: readonly string[], t: TranslateFn): string {
  return efforts.length === 1
    ? localizeHerdrEffort(efforts[0]!, t)
    : t('herdr.model.effortCount', { count: efforts.length })
}

/** Shared keyboard navigation (`ArrowDown` / `ArrowUp` / `Enter`) for `<dialog>` model pickers hosting `HerdrModelList`. */
export function handleHerdrModelListKeyDown(
  event: ReactKeyboardEvent<HTMLDialogElement>,
  {
    filteredModels,
    activeIndex,
    hasSearch,
    dialogEl,
    searchEl,
    listEl,
    onActiveIndexChange,
    onSelect,
  }: {
    filteredModels: readonly HerdrModelChoice[]
    activeIndex: number
    hasSearch: boolean
    dialogEl: HTMLDialogElement | null
    searchEl: HTMLInputElement | null
    listEl: HTMLDivElement | null
    onActiveIndexChange: (next: number) => void
    onSelect: (modelId: string) => void
  },
): void {
  if (filteredModels.length === 0) return
  const targetEl = event.target instanceof Element ? event.target : null
  const isSearchTarget = targetEl === searchEl
  const focusedIndexAttr = targetEl?.getAttribute('data-model-index')
  const focusedIndex =
    focusedIndexAttr !== null && focusedIndexAttr !== undefined
      ? Number(focusedIndexAttr)
      : -1
  const isDialogTarget = targetEl === dialogEl
  const clampedActive =
    activeIndex >= 0 && activeIndex < filteredModels.length ? activeIndex : -1
  const baseIndex = focusedIndex >= 0 ? focusedIndex : clampedActive

  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (!isSearchTarget && !isDialogTarget && focusedIndex < 0) return
    event.preventDefault()
    const next =
      event.key === 'ArrowDown'
        ? (baseIndex + 1) % filteredModels.length
        : baseIndex <= 0
          ? filteredModels.length - 1
          : baseIndex - 1
    onActiveIndexChange(next)
    const btn = listEl?.querySelector<HTMLButtonElement>(
      `[data-model-index="${next}"]`,
    )
    btn?.scrollIntoView({ block: 'nearest' })
    if (!hasSearch) btn?.focus({ preventScroll: true })
  } else if (event.key === 'Enter' && isSearchTarget) {
    event.preventDefault()
    const picked =
      clampedActive >= 0 ? filteredModels[clampedActive] : filteredModels[0]
    if (picked) onSelect(picked.id)
  }
}

export function HerdrModelList({
  open,
  models,
  totalCount,
  selectedId,
  hasSearch,
  query,
  onQueryChange,
  activeIndex,
  onActiveIndexChange,
  disabled,
  reduced,
  searchRef,
  listRef,
  onSelect,
}: {
  open: boolean
  models: readonly HerdrModelChoice[]
  totalCount: number
  selectedId: string | null
  hasSearch: boolean
  query: string
  onQueryChange: (next: string) => void
  activeIndex: number
  onActiveIndexChange: (next: number) => void
  disabled: boolean
  reduced: boolean
  searchRef: RefObject<HTMLInputElement | null>
  listRef: RefObject<HTMLDivElement | null>
  onSelect: (modelId: string) => void
}) {
  const { t } = useI18n()
  const trimmedQuery = query.trim()
  const { listInnerRef, hoverRect, listHeight, scrollEdge, syncScrollEdge } =
    useModelListMetrics({
      open,
      listRef,
      activeIndex,
      itemCount: models.length,
    })

  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => {
      const selectedBtn = listRef.current?.querySelector<HTMLButtonElement>(
        'button[aria-pressed="true"]',
      )
      selectedBtn?.scrollIntoView({ block: 'center' })
      syncScrollEdge()
      const dialog = listRef.current?.closest('dialog')
      const active = document.activeElement
      if (dialog && active && active !== dialog && dialog.contains(active)) {
        return
      }
      if (hasSearch) {
        searchRef.current?.focus({ preventScroll: true })
      } else {
        ;(
          selectedBtn ??
          listRef.current?.querySelector<HTMLButtonElement>(
            '[data-model-index="0"]',
          )
        )?.focus({ preventScroll: true })
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [open, hasSearch, listRef, searchRef, syncScrollEdge])

  return (
    <>
      <div className={styles.heading}>
        <span>{t('herdr.model.heading')}</span>
        {totalCount > 0 ? (
          <span className={styles.headingCount}>
            {trimmedQuery ? `${models.length} / ${totalCount}` : totalCount}
          </span>
        ) : null}
      </div>
      {hasSearch ? (
        <div className={styles.searchWrap}>
          <Search size={13} className={styles.searchIcon} aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            className={styles.searchInput}
            aria-label={t('herdr.model.filterAria')}
            placeholder={t('herdr.model.filterPlaceholder')}
            value={query}
            disabled={disabled}
            onChange={(event) => {
              onQueryChange(event.currentTarget.value)
              onActiveIndexChange(-1)
            }}
          />
          <span className={styles.searchClearSlot}>
            <AnimatePresence initial={false}>
              {query ? (
                <motion.button
                  key="clear"
                  type="button"
                  className={styles.searchClear}
                  aria-label={t('herdr.model.clearFilter')}
                  initial={
                    reduced ? { opacity: 0 } : { opacity: 0, scale: 0.72 }
                  }
                  animate={{ opacity: 1, scale: 1 }}
                  exit={
                    reduced
                      ? { opacity: 0, transition: velaMotion.instant }
                      : {
                          opacity: 0,
                          scale: 0.72,
                          transition: { duration: 0.1 },
                        }
                  }
                  transition={
                    reduced ? velaMotion.instant : velaMotion.spring.snappy
                  }
                  onClick={() => {
                    onQueryChange('')
                    onActiveIndexChange(-1)
                    searchRef.current?.focus()
                  }}
                >
                  <X size={10} strokeWidth={2.5} aria-hidden="true" />
                </motion.button>
              ) : null}
            </AnimatePresence>
          </span>
        </div>
      ) : null}
      <motion.div
        className={styles.listFrame}
        initial={false}
        animate={listHeight ? { height: listHeight } : undefined}
        transition={reduced ? velaMotion.instant : velaMotion.spring.smooth}
      >
        {/* biome-ignore lint/a11y/useSemanticElements: Electron clips the last option when a fieldset shrinks in a flex column. */}
        <div
          ref={listRef}
          className={styles.list}
          role="group"
          aria-label={t('herdr.model.choicesAria')}
          data-at-top={scrollEdge.top ? 'true' : undefined}
          data-at-bottom={scrollEdge.bottom ? 'true' : undefined}
          onScroll={syncScrollEdge}
          onPointerLeave={() => onActiveIndexChange(-1)}
        >
          <ModelListHoverPill
            hoverRect={hoverRect}
            reduced={reduced}
            className={styles.hoverPill}
          />
          <div ref={listInnerRef}>
            {models.length > 0 ? (
              models.map((choice, idx) => {
                const isSelected = selectedId === choice.id
                const effortTag = choice.efforts?.length
                  ? formatEffortTag(choice.efforts, t)
                  : undefined
                return (
                  <button
                    key={choice.id}
                    type="button"
                    data-model-index={idx}
                    data-active={activeIndex === idx ? 'true' : undefined}
                    className={styles.option}
                    disabled={disabled}
                    aria-pressed={isSelected}
                    onPointerEnter={() => onActiveIndexChange(idx)}
                    onFocus={() => onActiveIndexChange(idx)}
                    onClick={() => onSelect(choice.id)}
                  >
                    <span className={styles.optionName}>{choice.label}</span>
                    {effortTag || isSelected ? (
                      <span className={styles.optionMeta}>
                        {effortTag ? (
                          <span className={styles.effortTag}>{effortTag}</span>
                        ) : null}
                        {isSelected ? (
                          <ModelOptionCheck
                            reduced={reduced}
                            className={styles.optionCheck}
                          />
                        ) : null}
                      </span>
                    ) : null}
                  </button>
                )
              })
            ) : (
              <div className={styles.empty} role="status">
                {trimmedQuery
                  ? t('herdr.model.noMatch', { query: trimmedQuery })
                  : t('herdr.model.noneAvailable')}
              </div>
            )}
          </div>
        </div>
      </motion.div>
    </>
  )
}
