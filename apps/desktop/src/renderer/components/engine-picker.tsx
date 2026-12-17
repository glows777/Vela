import { Check, ChevronsUpDown, Search, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  type Ref,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import { flushSync } from 'react-dom'
import {
  type EngineAvailability,
  type EngineChoice,
  type EngineModels,
  engineLabel,
  engines,
  filterEngineModels,
  preserveCompatibleThinking,
} from '../../shared/engine.ts'
import { errorMessage } from '../errors.ts'
import { useStoreSelector } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { velaMotion } from '../ui/motion.ts'
import { vela } from '../vela.ts'
import { styles } from './engine-picker-styles.ts'
import { ThinkingPicker } from './thinking-picker.tsx'
import { levelName, levelsFor, ThinkingSlider } from './thinking-slider.tsx'

function splitModelLabel(name: string): { primary: string; provider?: string } {
  const sep = name.lastIndexOf(' · ')
  if (sep <= 0 || sep + 3 >= name.length) return { primary: name }
  return { primary: name.slice(0, sep), provider: name.slice(sep + 3) }
}

export function EnginePicker({
  label,
  value,
  sessionId,
  environment,
  onChange,
  inheritLabel,
  inheritDriver = 'vela',
  handoffLabel,
  disabled,
  compact,
  triggerRef,
  thinkingRef,
}: {
  label: string
  value: EngineChoice
  sessionId?: string
  environment?: string
  onChange: (choice: EngineChoice) => Promise<void> | void
  inheritLabel?: string
  inheritDriver?: string
  handoffLabel?: string
  disabled?: boolean
  compact?: boolean
  triggerRef?: Ref<HTMLButtonElement>
  thinkingRef?: Ref<HTMLButtonElement>
}) {
  const reduced = useReducedMotion() ?? false
  const popover = useRef<HTMLDialogElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listInnerRef = useRef<HTMLDivElement>(null)
  const id = useId()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(value)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(-1)
  const [hoverRect, setHoverRect] = useState<{
    top: number
    height: number
  } | null>(null)
  const [listHeight, setListHeight] = useState<number>()
  const [scrollEdge, setScrollEdge] = useState({ top: true, bottom: true })
  const drafts = useRef(new Map<string, EngineChoice>())
  const refreshDriver = useRef<string | undefined>(undefined)
  const [catalog, setCatalog] = useState<EngineAvailability[]>()
  const [choices, setChoices] = useState<EngineModels>()
  const [catalogError, setCatalogError] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const driver = draft.driver ?? inheritDriver
  const current = value.driver ?? inheritDriver
  const docker = environment && environment !== 'local'
  const installed = (id: string) =>
    catalog?.find((entry) => entry.id === id)?.available
  const visible = engines.filter(
    ({ value }) =>
      value === 'vela' ||
      value === driver ||
      value === current ||
      (!docker && installed(value)),
  )
  const selected = catalog?.find((entry) => entry.id === driver)
  const restricted = docker && driver !== 'vela'
  const available = selected?.available && !restricted
  const issues: string[] = []
  if (catalog && !available) {
    if (restricted)
      issues.push(
        `${engineLabel(driver)} requires a local workspace. Choose Vela for Docker.`,
      )
    else
      issues.push(
        selected?.reason ??
          `${engineLabel(driver)} is unavailable on the daemon host. Check its installation or choose another engine.`,
      )
  } else if (!docker && driver === 'vela') {
    for (const entry of catalog ?? []) {
      if (!entry.available && entry.reason) issues.push(entry.reason)
    }
  }
  const missingModel = Boolean(
    choices &&
      draft.model &&
      !choices.models.some((item) => item.id === draft.model),
  )
  if (missingModel)
    issues.push(
      `${draft.model} is no longer listed by ${engineLabel(driver)}. Choose a model or retry.`,
    )
  const reload = (refresh = false) => {
    refreshDriver.current = refresh ? driver : undefined
    setCatalog(undefined)
    setChoices(undefined)
    setCatalogError('')
    setError('')
  }
  useEffect(() => {
    if (!open || catalog || catalogError) return
    let active = true
    void vela
      .listDrivers()
      .then((rows) => {
        if (active) setCatalog(rows)
      })
      .catch((e) => {
        if (active) setCatalogError(errorMessage(e))
      })
    return () => {
      active = false
    }
  }, [open, catalog, catalogError])
  useEffect(() => {
    if (!open) return
    let active = true
    setChoices(undefined)
    setError('')
    if (available) {
      const refresh = refreshDriver.current === driver
      refreshDriver.current = undefined
      void vela
        .driverModels(driver, sessionId, refresh)
        .then((rows) => {
          if (active) setChoices(rows)
        })
        .catch((e) => {
          if (active) setError(errorMessage(e))
        })
    }
    return () => {
      active = false
    }
  }, [open, available, driver, sessionId])
  const choose = async (next: EngineChoice) => {
    if (saving) return
    setSaving(true)
    setError('')
    try {
      await onChange(next)
      popover.current?.hidePopover()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }
  const name = engineLabel(current)
  const settingsModel = useStoreSelector((state) => state.settings?.model)
  const model = (choice: EngineChoice, engine: string) =>
    choice.model ?? (engine === 'vela' ? settingsModel : undefined)
  const levels = choices ? levelsFor(choices, driver, model(draft, driver)) : []
  const handoff = driver !== current ? handoffLabel : undefined
  const instantApply = Boolean(compact && !handoff)
  const trimmedQuery = query.trim().toLowerCase()
  const showDefaultOption =
    (!handoffLabel || Boolean(handoff)) &&
    (!trimmedQuery || 'engine default'.includes(trimmedQuery))
  const filteredModels = choices
    ? filterEngineModels(choices.models, query)
    : []
  const modelRows = [
    ...(showDefaultOption ? [{ id: '', name: 'Engine default' }] : []),
    ...filteredModels,
  ]
  const matchingOtherEngines = trimmedQuery
    ? visible.filter(
        (engine) =>
          engine.value !== driver &&
          installed(engine.value) &&
          !(docker && engine.value !== 'vela') &&
          (engine.label.toLowerCase().includes(trimmedQuery) ||
            engine.value.toLowerCase().includes(trimmedQuery)),
      )
    : []
  const switchDriver = (next: string) => {
    drafts.current.set(driver, draft)
    setDraft(drafts.current.get(next) ?? { driver: next })
    setQuery('')
    setActiveIndex(-1)
    setHoverRect(null)
    setListHeight(undefined)
    setChoices(undefined)
    setError('')
  }
  const syncScrollEdge = useCallback(() => {
    const el = listRef.current
    if (!el) return
    const top = el.scrollTop <= 2
    const bottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 2
    setScrollEdge((prev) =>
      prev.top === top && prev.bottom === bottom ? prev : { top, bottom },
    )
  }, [])
  useEffect(() => {
    if (!open || !choices) return
    const inner = listInnerRef.current
    if (!inner) return
    const measure = () => {
      const next = Math.min(124, Math.max(37, inner.offsetHeight + 8))
      setListHeight((prev) => (prev === next ? prev : next))
      syncScrollEdge()
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(inner)
    return () => observer.disconnect()
  }, [open, choices, syncScrollEdge])
  useEffect(() => {
    if (!open || !choices) return
    const frame = requestAnimationFrame(() => {
      listRef.current
        ?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
        ?.scrollIntoView({ block: 'center' })
      syncScrollEdge()
    })
    return () => cancelAnimationFrame(frame)
  }, [open, choices, syncScrollEdge])
  useEffect(() => {
    const el = listRef.current
    if (!el || activeIndex < 0) {
      setHoverRect(null)
      return
    }
    const target = el.querySelector<HTMLButtonElement>(
      `[data-model-index="${activeIndex}"]`,
    )
    if (!target || target.getAttribute('aria-pressed') === 'true') {
      setHoverRect(null)
      return
    }
    setHoverRect({ top: target.offsetTop, height: target.offsetHeight })
  }, [activeIndex])
  const selectModel = (modelId: string) => {
    if (!choices) return
    const nextModel = modelId || undefined
    const nextLevels = levelsFor(
      choices,
      driver,
      nextModel ?? (driver === 'vela' ? settingsModel : undefined),
    )
    const nextChoice: EngineChoice = {
      ...draft,
      driver,
      model: nextModel,
      thinkingLevel: preserveCompatibleThinking(
        draft.thinkingLevel,
        nextLevels,
      ),
    }
    setDraft(nextChoice)
    if (instantApply) void choose(nextChoice)
  }
  return (
    <span className={styles.triggerGroup}>
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        popoverTarget={id}
        disabled={disabled}
        className={styles.trigger}
      >
        <span>
          {!value.driver && inheritLabel && !value.model
            ? inheritLabel
            : [name, value.model].filter(Boolean).join(' · ')}
        </span>
        <ChevronsUpDown size={12} />
      </button>
      {compact && (
        <ThinkingPicker
          key={JSON.stringify([
            sessionId,
            current,
            model(value, current),
            environment,
          ])}
          triggerRef={thinkingRef}
          driver={current}
          model={model(value, current)}
          value={value}
          sessionId={sessionId}
          disabled={disabled || saving || Boolean(docker && current !== 'vela')}
          onChange={onChange}
        />
      )}
      <dialog
        ref={popover}
        id={id}
        popover="auto"
        aria-label={label}
        className={`${styles.popover} ${compact ? styles.above : ''}`}
        onBeforeToggle={(e) => {
          if (e.newState !== 'open') return
          // Clear stale choices synchronously before :popover-open flips so reopening
          // never paints or matches the previous open's model list while reload() runs.
          flushSync(() => {
            drafts.current.clear()
            setDraft(value)
            setQuery('')
            setActiveIndex(-1)
            setHoverRect(null)
            setListHeight(undefined)
            reload()
          })
        }}
        onToggle={(e) => {
          setOpen(e.newState === 'open')
        }}
      >
        {catalog && visible.length > 1 && (
          <MacSegmented
            fullWidth
            label="Engine"
            value={driver}
            options={visible.map((e) => ({
              ...e,
              disabled:
                !installed(e.value) || Boolean(docker && e.value !== 'vela'),
            }))}
            onChange={switchDriver}
            disabled={saving}
          />
        )}
        {inheritLabel && (
          <button
            className={styles.option}
            type="button"
            disabled={saving || Boolean(docker && inheritDriver !== 'vela')}
            onClick={() => void choose({})}
          >
            {inheritLabel}
          </button>
        )}
        {issues.length > 0 && (
          <div className={styles.issues}>
            {issues.map((issue) => (
              <p role="alert" key={issue}>
                {issue}
              </p>
            ))}
          </div>
        )}
        {catalogError || error ? (
          <p role="alert">{catalogError || error}</p>
        ) : !catalog || (available && !choices) ? (
          <p role="status">Loading choices…</p>
        ) : null}
        {choices && (
          <>
            <div className={styles.heading}>
              <span>Model</span>
              {choices.models.length > 0 && (
                <span className={styles.headingCount}>
                  {trimmedQuery
                    ? `${filteredModels.length} / ${choices.models.length}`
                    : choices.models.length}
                </span>
              )}
            </div>
            {choices.models.length > 0 && (
              <div className={styles.searchWrap}>
                <Search
                  size={13}
                  className={styles.searchIcon}
                  aria-hidden="true"
                />
                <input
                  ref={searchRef}
                  type="search"
                  className={styles.searchInput}
                  aria-label="Filter models"
                  placeholder="Filter engines or models…"
                  value={query}
                  disabled={saving}
                  onChange={(event) => {
                    setQuery(event.currentTarget.value)
                    setActiveIndex(-1)
                  }}
                  onKeyDown={(event) => {
                    if (
                      event.nativeEvent.isComposing ||
                      event.key === 'Process'
                    ) {
                      return
                    }
                    if (event.key === 'ArrowDown' && modelRows.length > 0) {
                      event.preventDefault()
                      const next = (activeIndex + 1) % modelRows.length
                      setActiveIndex(next)
                      listRef.current
                        ?.querySelector<HTMLButtonElement>(
                          `[data-model-index="${next}"]`,
                        )
                        ?.scrollIntoView({ block: 'nearest' })
                    } else if (
                      event.key === 'ArrowUp' &&
                      modelRows.length > 0
                    ) {
                      event.preventDefault()
                      const next =
                        activeIndex <= 0
                          ? modelRows.length - 1
                          : activeIndex - 1
                      setActiveIndex(next)
                      listRef.current
                        ?.querySelector<HTMLButtonElement>(
                          `[data-model-index="${next}"]`,
                        )
                        ?.scrollIntoView({ block: 'nearest' })
                    } else if (event.key === 'Escape' && query) {
                      event.preventDefault()
                      event.stopPropagation()
                      setQuery('')
                      setActiveIndex(-1)
                    } else if (event.key === 'Enter' && modelRows.length > 0) {
                      event.preventDefault()
                      const target =
                        activeIndex >= 0 && modelRows[activeIndex]
                          ? modelRows[activeIndex]
                          : modelRows[0]!
                      selectModel(target.id)
                    }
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
                          reduced
                            ? { opacity: 0 }
                            : { opacity: 0, scale: 0.72, filter: 'blur(2px)' }
                        }
                        animate={{
                          opacity: 1,
                          scale: 1,
                          filter: 'blur(0px)',
                          pointerEvents: 'unset',
                        }}
                        exit={
                          reduced
                            ? { opacity: 0, transition: velaMotion.instant }
                            : {
                                opacity: 0,
                                scale: 0.72,
                                filter: 'blur(2px)',
                                pointerEvents: 'none',
                                transition: { duration: 0.1 },
                              }
                        }
                        whileTap={reduced ? undefined : { scale: 0.9 }}
                        transition={
                          reduced
                            ? velaMotion.instant
                            : velaMotion.spring.snappy
                        }
                        onClick={() => {
                          setQuery('')
                          setActiveIndex(-1)
                          searchRef.current?.focus()
                        }}
                      >
                        <X size={10} strokeWidth={2.5} aria-hidden="true" />
                      </motion.button>
                    ) : null}
                  </AnimatePresence>
                </span>
              </div>
            )}
            <motion.div
              className={styles.listFrame}
              initial={false}
              animate={listHeight ? { height: listHeight } : undefined}
              transition={
                reduced ? velaMotion.instant : velaMotion.spring.smooth
              }
            >
              {/* biome-ignore lint/a11y/useSemanticElements: Electron clips the last model when a fieldset shrinks in a flex column. */}
              <div
                ref={listRef}
                className={styles.list}
                role="group"
                aria-label="Model"
                data-at-top={scrollEdge.top ? 'true' : undefined}
                data-at-bottom={scrollEdge.bottom ? 'true' : undefined}
                onScroll={syncScrollEdge}
                onPointerLeave={() => setActiveIndex(-1)}
              >
                <AnimatePresence>
                  {hoverRect ? (
                    <motion.span
                      key="hover-pill"
                      aria-hidden="true"
                      className={styles.hoverPill}
                      initial={
                        reduced
                          ? { opacity: 1 }
                          : {
                              opacity: 0,
                              y: hoverRect.top,
                              height: hoverRect.height,
                            }
                      }
                      animate={{
                        opacity: 1,
                        y: hoverRect.top,
                        height: hoverRect.height,
                      }}
                      exit={{ opacity: 0, transition: { duration: 0.1 } }}
                      transition={
                        reduced ? velaMotion.instant : velaMotion.spring.snappy
                      }
                    />
                  ) : null}
                </AnimatePresence>
                <div ref={listInnerRef}>
                  {modelRows.length > 0 ? (
                    modelRows.map((m, idx) => {
                      const isSelected = (draft.model ?? '') === m.id
                      const { primary, provider } = splitModelLabel(m.name)
                      return (
                        <button
                          type="button"
                          key={m.id}
                          data-model-index={idx}
                          className={styles.option}
                          disabled={saving}
                          aria-pressed={isSelected}
                          onPointerEnter={() => setActiveIndex(idx)}
                          onClick={() => selectModel(m.id)}
                        >
                          <span className={styles.optionName}>{primary}</span>
                          {provider || isSelected ? (
                            <span className={styles.optionMeta}>
                              {provider ? (
                                <>
                                  <span className="sr-only"> · </span>
                                  <span className={styles.optionProvider}>
                                    {provider}
                                  </span>
                                </>
                              ) : null}
                              {isSelected ? (
                                <motion.span
                                  className={styles.optionCheck}
                                  initial={
                                    reduced
                                      ? false
                                      : { opacity: 0, scale: 0.55 }
                                  }
                                  animate={{ opacity: 1, scale: 1 }}
                                  transition={
                                    reduced
                                      ? velaMotion.instant
                                      : velaMotion.spring.snappy
                                  }
                                >
                                  <Check size={13} aria-hidden="true" />
                                </motion.span>
                              ) : null}
                            </span>
                          ) : null}
                        </button>
                      )
                    })
                  ) : (
                    <>
                      <div className={styles.empty} role="status">
                        No models match “{query.trim()}”.
                      </div>
                      {matchingOtherEngines.map((engine) => (
                        <button
                          key={engine.value}
                          type="button"
                          className={styles.option}
                          disabled={saving}
                          onClick={() => switchDriver(engine.value)}
                        >
                          Switch to {engine.label}
                        </button>
                      ))}
                    </>
                  )}
                </div>
              </div>
            </motion.div>
            <ThinkingSlider
              key={JSON.stringify([driver, draft.model])}
              levels={levels}
              value={draft.thinkingLevel}
              disabled={saving || disabled}
              onChange={(thinkingLevel) =>
                setDraft({ ...draft, driver, thinkingLevel })
              }
            />
          </>
        )}
        <footer>
          <span className={styles.footSummary}>
            <b>{engineLabel(driver)}</b>
            {draft.thinkingLevel ? ` · ${levelName(draft.thinkingLevel)}` : ''}
          </span>
          <div className={styles.footActions}>
            {(catalogError || error || (!restricted && issues.length > 0)) && (
              <Button
                size="sm"
                variant="secondary"
                disabled={saving}
                onClick={() => reload(true)}
              >
                Retry
              </Button>
            )}
            <Button
              size="sm"
              type="button"
              disabled={
                disabled || saving || !available || !choices || missingModel
              }
              onClick={() => void choose({ ...draft, driver })}
            >
              {handoff || 'Apply'}
            </Button>
          </div>
        </footer>
      </dialog>
    </span>
  )
}
