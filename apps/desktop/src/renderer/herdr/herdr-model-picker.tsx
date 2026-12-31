/**
 * Refined Paper & Ink live Model / Effort / Mode toolbar controls for `HerdrChatView`.
 * Reuses Vela's `<ThinkingSlider>`, `<MacSegmented>`, `<Select>`, `<Button>`, and
 * native `<dialog popover="auto">` primitives, with graceful read-only fallback.
 */

import { ChevronDown, ChevronsUpDown, Loader2 } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal, flushSync } from 'react-dom'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { ThinkingSlider } from '../components/thinking-slider.tsx'
import { computeQuickPopoverCaretX } from '../components/thinking-slider-layout.ts'
import { useI18n } from '../i18n.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { Select } from '../ui/select.tsx'
import {
  HerdrModelClosedError,
  HerdrModelFooter,
  HerdrQuickEffortFooter,
  useHerdrModelContinue,
} from './herdr-model-footer.tsx'
import {
  activeHerdrMeterIndex as activeMeterIndex,
  HERDR_MODEL_ENGINE_TITLES as ENGINE_TITLES,
  HerdrModelList,
  handleHerdrModelListKeyDown,
  localizeHerdrEffort,
  HERDR_MODEL_METER_BARS as METER_BARS,
} from './herdr-model-list.tsx'
import { pickerStyles as styles } from './herdr-model-picker-styles.ts'
import {
  filterHerdrModels,
  type HerdrModelApi,
  useHerdrModel,
} from './use-herdr-model.ts'

const SEARCH_THRESHOLD = 6
const QUICK_EFFORT_ERROR_MIN_WIDTH = 280
const SPINNER_ICON = (
  <Loader2
    size={12}
    className={styles.spinner}
    aria-hidden="true"
    data-herdr-model-spinner="true"
  />
)

export type HerdrModelControlHandle = {
  openModel: () => boolean
  openModelForContinue: () => boolean
  openEffort: () => boolean
  openMode: () => boolean
  cycleMode: () => boolean
}

export type HerdrModelControlProps = {
  terminal: HerdrTerminal
  transcriptModel?: string
  transcriptEffort?: string
  transcriptMode?: string
  fallbackLabel: string
  fallbackClassName: string
  /** Optional custom read-only fallback node (e.g. brand `<AgentIcon />` chip). */
  fallback?: ReactNode
  onOpenTerminal?: () => void
  /** Optional callback to send `"Continue"` after switching models and settling. */
  onContinue?: () => Promise<boolean>
  /** Override settlement pause before sending `"Continue"` (defaults to 600ms). */
  continueSettleMs?: number
  /** Optional portal host outside the Composer toolbar so model errors render full-width without wrapping Send. */
  errorContainer?: Element | null
  controlRef?: Ref<HerdrModelControlHandle>
  api?: Partial<HerdrModelApi>
}

export function HerdrModelControl({
  terminal,
  transcriptModel,
  transcriptEffort,
  transcriptMode,
  fallbackLabel,
  fallbackClassName,
  fallback,
  onOpenTerminal,
  onContinue,
  continueSettleMs,
  errorContainer,
  controlRef,
  api,
}: HerdrModelControlProps) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const model = useHerdrModel(
    terminal,
    { model: transcriptModel, effort: transcriptEffort, mode: transcriptMode },
    api,
  )
  const modelPopId = useId()
  const effortPopId = useId()
  const modelPopRef = useRef<HTMLDialogElement>(null)
  const effortPopRef = useRef<HTMLDialogElement>(null)
  const modelTriggerRef = useRef<HTMLButtonElement>(null)
  const effortTriggerRef = useRef<HTMLButtonElement>(null)
  const modeTriggerRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const quickSliderWidthRef = useRef<number | null>(null)

  const [modelOpen, setModelOpen] = useState(false)
  const [effortOpen, setEffortOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(-1)

  const hasModelError = Boolean(model.error)

  const syncQuickPopover = useCallback(
    (idealSliderWidth?: number) => {
      if (idealSliderWidth !== undefined) {
        quickSliderWidthRef.current = idealSliderWidth
      }
      const dialog = effortPopRef.current
      if (!dialog?.matches(':popover-open')) return

      const sliderWidth = quickSliderWidthRef.current
      if (sliderWidth !== null) {
        const cs = getComputedStyle(dialog)
        const chromeX =
          (Number.parseFloat(cs.paddingLeft) || 0) +
          (Number.parseFloat(cs.paddingRight) || 0) +
          (Number.parseFloat(cs.borderLeftWidth) || 0) +
          (Number.parseFloat(cs.borderRightWidth) || 0)
        const minWidth = hasModelError ? QUICK_EFFORT_ERROR_MIN_WIDTH : 0
        const targetSize = `${Math.ceil(Math.max(sliderWidth + chromeX, minWidth))}px`
        if (
          dialog.style.getPropertyValue('--vela-picker-size') !== targetSize
        ) {
          dialog.style.setProperty('--vela-picker-size', targetSize)
        }
      }

      const trigger = effortTriggerRef.current
      if (!trigger) return
      const trigRect = trigger.getBoundingClientRect()
      const trigCenter = trigRect.left + trigRect.width / 2
      const popWidth = dialog.offsetWidth
      const popRect = dialog.getBoundingClientRect()
      const isScaled = popWidth > 0 && Math.abs(popRect.width - popWidth) >= 0.5
      let popLeft = popRect.left
      if (isScaled && popWidth > 0) {
        const viewportW =
          document.documentElement.clientWidth || window.innerWidth
        popLeft =
          dialog.offsetParent === null && dialog.offsetLeft > 0
            ? dialog.offsetLeft
            : Math.max(
                10,
                Math.min(viewportW - popWidth - 10, trigCenter - popWidth / 2),
              )
      }
      const caretX = computeQuickPopoverCaretX(
        trigCenter,
        popLeft,
        popWidth || popRect.width,
      )
      if (caretX !== null) {
        const caretVal = `${caretX}px`
        if (
          dialog.style.getPropertyValue('--vela-picker-caret-x') !== caretVal
        ) {
          dialog.style.setProperty('--vela-picker-caret-x', caretVal)
        }
      }
    },
    [hasModelError],
  )

  const state = model.state
  const canSwitchModel = state?.capabilities.model === 'live'
  const isTerminalOnlyModel = state?.capabilities.model === 'terminal_only'
  const canSwitchEffort =
    state?.capabilities.effort === 'live' && model.activeEfforts.length > 1
  const canSwitchMode =
    state?.capabilities.mode === 'live' && (state?.modes.length ?? 0) > 1
  const hasSearch =
    canSwitchModel && (state?.models.length ?? 0) > SEARCH_THRESHOLD

  const filteredModels = useMemo(
    () => (state ? filterHerdrModels(state.models, query) : []),
    [state, query],
  )
  const modeOptions = useMemo(
    () =>
      state ? state.modes.map((m) => ({ value: m.id, label: m.label })) : [],
    [state],
  )

  const allUnsupported =
    state !== null &&
    state.capabilities.model === 'unsupported' &&
    state.capabilities.effort === 'unsupported' &&
    state.capabilities.mode === 'unsupported' &&
    !model.error
  const showControl = model.supported && model.via !== null && !allUnsupported
  const scopeKey = `${terminal.address}\0${model.via ?? ''}`
  const continueCtrl = useHerdrModelContinue({
    scopeKey,
    turn: terminal.turn,
    onContinue,
    settleDelayMs: continueSettleMs,
  })

  useEffect(() => {
    void scopeKey
    modelPopRef.current?.hidePopover()
    effortPopRef.current?.hidePopover()
    setModelOpen(false)
    setEffortOpen(false)
    setQuery('')
    setActiveIndex(-1)
  }, [scopeKey])

  useEffect(() => {
    if (!canSwitchEffort) {
      effortPopRef.current?.hidePopover()
      setEffortOpen(false)
    }
  }, [canSwitchEffort])

  useEffect(() => {
    if (!showControl) {
      modelPopRef.current?.hidePopover()
      effortPopRef.current?.hidePopover()
      setModelOpen(false)
      setEffortOpen(false)
    }
  }, [showControl])

  useEffect(() => {
    if (!effortOpen || !canSwitchEffort) return
    const dismiss = () => effortPopRef.current?.hidePopover()
    const onResize = () => syncQuickPopover()
    const dialog = effortPopRef.current
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target === dialog && event.propertyName === 'transform') {
        syncQuickPopover()
      }
    }
    const ro =
      dialog && typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => syncQuickPopover())
        : null
    if (dialog) {
      ro?.observe(dialog)
      dialog.addEventListener('transitionend', onTransitionEnd)
    }
    window.addEventListener('blur', dismiss)
    window.addEventListener('resize', onResize)
    return () => {
      ro?.disconnect()
      dialog?.removeEventListener('transitionend', onTransitionEnd)
      window.removeEventListener('blur', dismiss)
      window.removeEventListener('resize', onResize)
    }
  }, [effortOpen, canSwitchEffort, syncQuickPopover])

  useLayoutEffect(() => {
    if (effortOpen && canSwitchEffort) syncQuickPopover()
  }, [effortOpen, canSwitchEffort, syncQuickPopover])

  const busy = model.changing !== null

  useImperativeHandle(
    controlRef,
    () => ({
      openModel: () => {
        if (!showControl || !model.via || busy || !modelTriggerRef.current)
          return false
        continueCtrl.setContinueAfterPick(false)
        modelTriggerRef.current.click()
        return true
      },
      openModelForContinue: () => {
        if (!showControl || !model.via || busy || !modelTriggerRef.current)
          return false
        continueCtrl.setContinueAfterPick(true)
        modelTriggerRef.current.click()
        return true
      },
      openEffort: () => {
        if (!showControl || !canSwitchEffort || busy) return false
        const btn = effortTriggerRef.current
        if (!btn) return false
        btn.click()
        return true
      },
      openMode: () => {
        if (!showControl || !canSwitchMode || busy || !modeTriggerRef.current)
          return false
        modeTriggerRef.current.focus()
        modeTriggerRef.current.click()
        return true
      },
      cycleMode: () => {
        if (!showControl || !canSwitchMode || !state || busy) return false
        if (state.modes.length < 2) return false
        const currentId = model.current.mode ?? state.modes[0]!.id
        const idx = state.modes.findIndex((m) => m.id === currentId)
        const next = state.modes[(idx + 1) % state.modes.length]!
        if (next.id === model.current.mode) return false
        void model.applyChange({ kind: 'mode', mode: next.id })
        return true
      },
    }),
    [
      showControl,
      model.via,
      model.current.mode,
      model.applyChange,
      continueCtrl.setContinueAfterPick,
      busy,
      canSwitchEffort,
      canSwitchMode,
      state,
    ],
  )

  if (!showControl || !model.via) {
    if (fallback !== undefined) return <>{fallback}</>
    return (
      <span className={fallbackClassName} title={fallbackLabel}>
        {fallbackLabel}
      </span>
    )
  }

  const engineTitle = ENGINE_TITLES[model.via]
  const matchedModel = state?.models.find((m) => m.id === model.current.model)
  const modelLabel = matchedModel?.label ?? model.current.model ?? engineTitle
  const displayedEffort =
    model.current.effort ??
    (model.activeDefaultEffort &&
    model.activeEfforts.includes(model.activeDefaultEffort)
      ? model.activeDefaultEffort
      : null)
  const meterIdx = activeMeterIndex(model.activeEfforts, displayedEffort)
  const matchedMode = state?.modes.find((m) => m.id === model.current.mode)
  const activeModeLabel =
    matchedMode?.label ?? state?.modes[0]?.label ?? t('herdr.model.mode')

  const handleOpenTerminal = () => {
    modelPopRef.current?.hidePopover()
    effortPopRef.current?.hidePopover()
    onOpenTerminal?.()
  }

  const handleModelSelect = async (modelId: string, forceContinue = false) => {
    if (busy || !canSwitchModel) return
    const shouldContinue = forceContinue || continueCtrl.continueAfterPick
    if (modelId === model.current.model) {
      modelPopRef.current?.hidePopover()
      if (shouldContinue) {
        continueCtrl.setContinueAfterPick(false)
        continueCtrl.scheduleContinue(0)
      }
      return
    }
    const ok = await model.applyChange({ kind: 'model', model: modelId })
    if (ok) {
      continueCtrl.markSwitched()
      modelPopRef.current?.hidePopover()
      if (shouldContinue) {
        continueCtrl.setContinueAfterPick(false)
        continueCtrl.scheduleContinue()
      }
    }
  }

  const handleSwitchAndContinue = () => {
    if (!onContinue || busy || continueCtrl.continuing) return
    if (continueCtrl.switchedThisTurn && !continueCtrl.continueAfterPick) {
      modelPopRef.current?.hidePopover()
      continueCtrl.scheduleContinue()
      return
    }
    continueCtrl.setContinueAfterPick((armed) => !armed)
  }

  const handleEffortSelect = async (level: string, close?: boolean) => {
    if (busy || !canSwitchEffort) return
    if (level === model.current.effort) {
      if (close) effortPopRef.current?.hidePopover()
      return
    }
    const ok = await model.applyChange({ kind: 'effort', effort: level })
    if (ok) effortPopRef.current?.hidePopover()
  }

  const handleRetryInModelPopover = async () => {
    const failedKind = model.lastFailedKind
    const ok = await model.retry()
    if (ok && failedKind === 'model') {
      continueCtrl.markSwitched()
      modelPopRef.current?.hidePopover()
      if (continueCtrl.continueAfterPick) {
        continueCtrl.setContinueAfterPick(false)
        continueCtrl.scheduleContinue()
      }
    }
  }

  const handleRetryInEffortPopover = async () => {
    const ok = await model.retry()
    if (ok) effortPopRef.current?.hidePopover()
  }

  const handleModelDialogKeyDown = (
    event: ReactKeyboardEvent<HTMLDialogElement>,
  ) => {
    if (event.nativeEvent.isComposing || event.key === 'Process') return
    const targetEl = event.target instanceof Element ? event.target : null
    if (event.key === 'Escape' && query && targetEl === searchRef.current) {
      event.preventDefault()
      event.stopPropagation()
      setQuery('')
      setActiveIndex(-1)
      return
    }
    if (!canSwitchModel) return
    handleHerdrModelListKeyDown(event, {
      filteredModels,
      activeIndex,
      hasSearch,
      dialogEl: modelPopRef.current,
      searchEl: searchRef.current,
      listEl: listRef.current,
      onActiveIndexChange: setActiveIndex,
      onSelect: (id) => void handleModelSelect(id),
    })
  }

  const canOfferContinue = Boolean(
    canSwitchModel &&
      onContinue &&
      ((state?.models.length ?? 0) > 1 || continueCtrl.switchedThisTurn),
  )
  const showFooter = Boolean(
    state?.persistsDefault ||
      isTerminalOnlyModel ||
      model.error ||
      canOfferContinue,
  )
  const usePortalError = Boolean(errorContainer)
  const closedErrorNode =
    model.error && !modelOpen && !effortOpen ? (
      <HerdrModelClosedError
        code={model.error.code}
        message={model.error.message}
        retryable={model.error.retryable}
        busy={busy}
        usePortal={usePortalError}
        onRetry={() => void model.retry()}
        onOpenTerminal={onOpenTerminal ? handleOpenTerminal : undefined}
        onDismiss={model.dismissError}
      />
    ) : null

  return (
    <span className={styles.root} data-herdr-model-control={model.via}>
      <span className={styles.triggerGroup}>
        <button
          ref={modelTriggerRef}
          type="button"
          aria-label={t('herdr.model.heading')}
          aria-haspopup="dialog"
          aria-expanded={modelOpen}
          popoverTarget={modelPopId}
          disabled={busy}
          title={`${engineTitle} · ${modelLabel}`}
          className={styles.trigger}
        >
          {model.showSpinner && model.changing === 'model' ? (
            SPINNER_ICON
          ) : (
            <AgentIcon engine={model.via} size={13} />
          )}
          <span>{modelLabel}</span>
          <ChevronsUpDown size={12} aria-hidden="true" />
        </button>

        {canSwitchEffort ? (
          <>
            <span aria-hidden="true" className={styles.dot}>
              ·
            </span>
            <button
              ref={effortTriggerRef}
              type="button"
              aria-label={t('herdr.model.reasoningEffort')}
              aria-haspopup="dialog"
              aria-expanded={effortOpen}
              aria-controls={effortPopId}
              popoverTarget={effortPopId}
              disabled={busy}
              title={
                displayedEffort
                  ? t('herdr.model.effortTitle', {
                      effort: localizeHerdrEffort(displayedEffort, t),
                    })
                  : t('herdr.model.effortDefaultTitle')
              }
              className={styles.effortTrigger}
            >
              {model.showSpinner && model.changing === 'effort' ? (
                SPINNER_ICON
              ) : (
                <span aria-hidden="true" className={styles.meter}>
                  {METER_BARS.map((bar, idx) => (
                    <i
                      key={bar}
                      style={{
                        height: 3 + (8 * idx) / (METER_BARS.length - 1),
                        opacity: idx <= meterIdx ? 1 : 0.28,
                        transform:
                          idx === meterIdx ? 'scaleY(1.12)' : 'scaleY(1)',
                      }}
                    />
                  ))}
                </span>
              )}
              <span>
                {displayedEffort
                  ? localizeHerdrEffort(displayedEffort, t)
                  : t('herdr.model.effortButton')}
              </span>
              <ChevronDown
                size={12}
                aria-hidden="true"
                className={styles.chevron}
              />
            </button>
          </>
        ) : null}

        {canSwitchMode && state ? (
          <>
            <span aria-hidden="true" className={styles.dot}>
              ·
            </span>
            <span className={styles.modeWrap}>
              {model.showSpinner && model.changing === 'mode'
                ? SPINNER_ICON
                : null}
              <Select
                triggerRef={modeTriggerRef}
                compact
                dropUp
                label={t('herdr.model.mode')}
                value={model.current.mode ?? state.modes[0]!.id}
                displayLabel={activeModeLabel}
                options={modeOptions}
                disabled={busy}
                className={styles.modeSelect}
                onChange={(nextMode) => {
                  if (nextMode !== model.current.mode)
                    void model.applyChange({ kind: 'mode', mode: nextMode })
                }}
              />
            </span>
          </>
        ) : null}

        <dialog
          ref={modelPopRef}
          id={modelPopId}
          popover="auto"
          aria-label={t('herdr.model.heading')}
          className={`${styles.popover} ${styles.above}`}
          onKeyDown={handleModelDialogKeyDown}
          onBeforeToggle={(event) => {
            if (event.newState !== 'open') return
            flushSync(() => {
              setQuery('')
              setActiveIndex(-1)
            })
          }}
          onToggle={(event) => {
            const opened = event.newState === 'open'
            setModelOpen(opened)
            if (opened) model.refresh()
            else continueCtrl.setContinueAfterPick(false)
          }}
        >
          {modelOpen && model.error ? (
            <p
              role="alert"
              className={styles.alert}
              data-herdr-model-error={model.error.code}
            >
              {model.error.message}
            </p>
          ) : null}
          {!state && model.loading && !model.error ? (
            <p role="status">{t('herdr.model.loading')}</p>
          ) : null}
          {state && canSwitchModel ? (
            <HerdrModelList
              open={modelOpen}
              models={filteredModels}
              totalCount={state.models.length}
              selectedId={model.current.model}
              hasSearch={hasSearch}
              query={query}
              onQueryChange={setQuery}
              activeIndex={activeIndex}
              onActiveIndexChange={setActiveIndex}
              disabled={busy}
              reduced={reduced}
              searchRef={searchRef}
              listRef={listRef}
              onSelect={(id) => void handleModelSelect(id)}
            />
          ) : null}
          {state && isTerminalOnlyModel ? (
            <>
              <div className={styles.heading}>
                <span>{t('herdr.model.heading')}</span>
                <span className={styles.headingCount}>{modelLabel}</span>
              </div>
              <p className={styles.terminalHint}>
                {state.terminalHint ||
                  t('herdr.model.terminalOnlyHint', { engine: engineTitle })}
              </p>
            </>
          ) : null}
          {state && canSwitchEffort ? (
            <ThinkingSlider
              key={`${state.via}:${model.current.model ?? ''}`}
              levels={model.activeEfforts}
              value={displayedEffort ?? undefined}
              disabled={busy}
              onChange={(level) => {
                if (level !== model.current.effort)
                  void model.applyChange({ kind: 'effort', effort: level })
              }}
            />
          ) : null}
          {state && canSwitchMode ? (
            <div className={styles.sectionGap}>
              <div className={styles.heading}>
                <span>{t('herdr.model.mode')}</span>
              </div>
              <MacSegmented
                label={t('herdr.model.mode')}
                value={model.current.mode ?? state.modes[0]!.id}
                options={modeOptions}
                fullWidth={state.modes.length <= 3}
                className={
                  state.modes.length > 3 ? styles.modeSegmented : undefined
                }
                disabled={busy}
                onChange={(nextMode) => {
                  if (nextMode !== model.current.mode)
                    void model.applyChange({ kind: 'mode', mode: nextMode })
                }}
              />
            </div>
          ) : null}
          {showFooter ? (
            <HerdrModelFooter
              engineTitle={engineTitle}
              displayedEffort={displayedEffort}
              persistsDefault={Boolean(state?.persistsDefault)}
              isTerminalOnlyModel={isTerminalOnlyModel}
              canSwitchModel={canSwitchModel}
              hasError={Boolean(model.error)}
              retryableError={Boolean(model.error?.retryable)}
              busy={busy}
              continuing={continueCtrl.continuing}
              continueAfterPick={continueCtrl.continueAfterPick}
              canOfferContinue={canOfferContinue}
              onRetry={() => void handleRetryInModelPopover()}
              onOpenTerminal={onOpenTerminal ? handleOpenTerminal : undefined}
              onSwitchAndContinue={
                canOfferContinue ? handleSwitchAndContinue : undefined
              }
            />
          ) : null}
        </dialog>

        {canSwitchEffort ? (
          <dialog
            ref={effortPopRef}
            id={effortPopId}
            popover="auto"
            aria-label={t('herdr.model.reasoningEffort')}
            className={`${styles.popover} ${styles.above} ${styles.quick}`}
            onToggle={(event) => {
              const opened = event.newState === 'open'
              setEffortOpen(opened)
              if (opened) model.refresh()
            }}
          >
            {effortOpen && model.error ? (
              <p
                role="alert"
                className={styles.alert}
                data-herdr-model-error={model.error.code}
              >
                {model.error.message}
              </p>
            ) : null}
            {effortOpen ? (
              <ThinkingSlider
                quick
                disabled={busy}
                levels={model.activeEfforts}
                value={displayedEffort ?? undefined}
                onIdealWidthChange={syncQuickPopover}
                onChange={(level, close) =>
                  void handleEffortSelect(level, close)
                }
              />
            ) : null}
            {effortOpen && model.error ? (
              <HerdrQuickEffortFooter
                retryable={model.error.retryable}
                busy={busy}
                onRetry={() => void handleRetryInEffortPopover()}
                onOpenTerminal={onOpenTerminal ? handleOpenTerminal : undefined}
              />
            ) : null}
          </dialog>
        ) : null}
      </span>

      {closedErrorNode
        ? errorContainer
          ? createPortal(closedErrorNode, errorContainer)
          : closedErrorNode
        : null}
    </span>
  )
}
