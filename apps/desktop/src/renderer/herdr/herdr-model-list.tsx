/**
 * Searchable model option list with sliding hover pill and keyboard navigation
 * for `herdr-model-picker.tsx`.
 */

import { Search, X } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { type RefObject, useEffect } from 'react'
import type { HerdrModelChoice } from '../../shared/herdr-model.ts'
import {
  ModelListHoverPill,
  ModelOptionCheck,
  useModelListMetrics,
} from '../components/model-list-primitives.tsx'
import { levelName } from '../components/thinking-slider.tsx'
import { velaMotion } from '../ui/motion.ts'
import { pickerStyles as styles } from './herdr-model-picker-styles.ts'

function formatEffortTag(efforts: readonly string[]): string {
  return efforts.length === 1
    ? levelName(efforts[0]!)
    : `${efforts.length} efforts`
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
        <span>Model</span>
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
            aria-label="Filter models"
            placeholder="Filter models…"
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
                  aria-label="Clear filter"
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
          aria-label="Model choices"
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
                  ? formatEffortTag(choice.efforts)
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
                  ? `No models match “${trimmedQuery}”.`
                  : 'No models available.'}
              </div>
            )}
          </div>
        </div>
      </motion.div>
    </>
  )
}
