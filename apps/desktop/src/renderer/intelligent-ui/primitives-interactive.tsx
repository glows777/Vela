/**
 * Interaction & Decision native Vela Intelligent UI primitives:
 * `Tabs` (`tabs | segmented`), `Slider`, `Toggle`, `Input`, `Select`,
 * `Choice` (single/multi decision cards), and `Button` (`primary | secondary | ghost`).
 */

import { Check } from 'lucide-react'
import { type KeyboardEvent, type ReactNode, useId, useState } from 'react'
import { useI18n } from '../i18n.tsx'
import { Button as VelaNativeButton } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { type SelectOption, Select as VelaNativeSelect } from '../ui/select.tsx'
import {
  BADGE_TONE_CLASS,
  readArray,
  readBoolean,
  readDisplayString,
  readFiniteNumber,
  readHandler,
  readRecord,
  readString,
  readTone,
  type VelaUiDispatch,
  type VelaUiProps,
} from './tokens.ts'

// ============================================================================
// Optimistic Controlled Value (prevents async-IPC snap-back & IME disruption)
// ============================================================================

function useOptimisticControlledValue<T>(
  controlled: T | undefined,
  fallback: T,
): readonly [T, (next: T) => void] {
  const [uncontrolled, setUncontrolled] = useState<T>(fallback)
  const [optimistic, setOptimistic] = useState<{
    hasDraft: boolean
    draft: T
    syncedControlled: T | undefined
    pendingEchoes: readonly T[]
  }>({
    hasDraft: false,
    draft: fallback,
    syncedControlled: controlled,
    pendingEchoes: [],
  })

  let effective = optimistic
  if (
    controlled !== undefined &&
    !Object.is(controlled, optimistic.syncedControlled)
  ) {
    const echoIdx = optimistic.pendingEchoes.findIndex((val) =>
      Object.is(val, controlled),
    )
    if (echoIdx >= 0) {
      const remaining = optimistic.pendingEchoes.slice(echoIdx + 1)
      effective = {
        hasDraft: remaining.length > 0,
        draft: remaining.length > 0 ? optimistic.draft : controlled,
        syncedControlled: controlled,
        pendingEchoes: remaining,
      }
    } else {
      effective = {
        hasDraft: false,
        draft: controlled,
        syncedControlled: controlled,
        pendingEchoes: [],
      }
    }
    setOptimistic(effective)
  }

  const current =
    controlled === undefined
      ? uncontrolled
      : effective.hasDraft
        ? effective.draft
        : controlled

  const commit = (next: T) => {
    if (controlled === undefined) {
      setUncontrolled(next)
      return
    }
    setOptimistic((prev) => ({
      hasDraft: true,
      draft: next,
      syncedControlled: controlled,
      pendingEchoes: [...prev.pendingEchoes.slice(-31), next],
    }))
  }

  return [current, commit] as const
}

// ============================================================================
// Tabs (`tabs | segmented`)
// ============================================================================

interface NormalizedTab {
  id: string
  label: string
  disabled: boolean
}

export function VelaTabs({
  props,
  onDispatch,
}: {
  props: VelaUiProps
  onDispatch: VelaUiDispatch
}) {
  const { t } = useI18n()
  const rawItems = readArray(props.items ?? props.options)
  const items: NormalizedTab[] = []
  const seenTabIds = new Set<string>()
  for (const item of rawItems) {
    if (typeof item === 'string') {
      if (!item.trim() || seenTabIds.has(item)) continue
      seenTabIds.add(item)
      items.push({ id: item, label: item, disabled: false })
      continue
    }
    const rec = readRecord(item)
    const id = readString(rec?.id) ?? readString(rec?.value)
    if (!id || seenTabIds.has(id)) continue
    seenTabIds.add(id)
    items.push({
      id,
      label: readString(rec?.label) ?? id,
      disabled: readBoolean(rec?.disabled, false),
    })
  }

  const variant = readString(props.variant) === 'tabs' ? 'tabs' : 'segmented'
  const label = readString(props.label) ?? t('artifacts.iui.tabs.defaultLabel')
  const controlled = readString(props.value)
  const onChange = readHandler(props.onChange)
  const firstEnabledId = items.find((item) => !item.disabled)?.id
  const [uncontrolled, setUncontrolled] = useState(
    () =>
      readString(props.defaultValue) ?? firstEnabledId ?? items[0]?.id ?? '',
  )
  const activeId = controlled ?? uncontrolled
  const activeItem = items.find((item) => item.id === activeId)
  const focusableId =
    activeItem && !activeItem.disabled ? activeItem.id : firstEnabledId

  const selectTab = (id: string) => {
    if (controlled === undefined) setUncontrolled(id)
    if (onChange) onDispatch(onChange.__velaHandler, [id])
  }

  const handleKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    const enabled = items
      .map((item, i) => ({ item, i }))
      .filter(({ item }) => !item.disabled)
    if (enabled.length === 0) return
    const pos = enabled.findIndex(({ i }) => i === index)
    let nextPos = -1
    if (event.key === 'ArrowRight') nextPos = (pos + 1) % enabled.length
    else if (event.key === 'ArrowLeft')
      nextPos = (pos - 1 + enabled.length) % enabled.length
    else if (event.key === 'Home') nextPos = 0
    else if (event.key === 'End') nextPos = enabled.length - 1
    else return

    event.preventDefault()
    const target = enabled[nextPos]
    if (target) {
      selectTab(target.item.id)
      const tabButtons =
        event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
          '[role="tab"]',
        )
      tabButtons?.[target.i]?.focus()
    }
  }

  return (
    <div
      data-vela-ui="Tabs"
      data-variant={variant}
      role="tablist"
      aria-label={label}
      className={cn(
        'min-w-0 select-none',
        variant === 'segmented'
          ? 'inline-flex flex-wrap items-center gap-0.5 self-start rounded-[9px] border border-hairline bg-fill-quiet p-[2.5px]'
          : 'flex flex-wrap items-center gap-1 border-b border-hairline',
      )}
    >
      {items.map((item, idx) => {
        const selected = item.id === activeId
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={selected}
            disabled={item.disabled}
            tabIndex={item.id === focusableId ? 0 : -1}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            onClick={() => selectTab(item.id)}
            className={cn(
              'cursor-default border-0 text-[12px] whitespace-nowrap transition-[background-color,color,border-color] duration-micro ease-standard disabled:opacity-45',
              variant === 'segmented'
                ? cn(
                    'rounded-[6.5px] px-2.5 py-1 leading-none',
                    selected
                      ? 'bg-paper font-semibold text-ink shadow-tab'
                      : 'bg-transparent font-medium text-muted hover:not-disabled:text-ink',
                  )
                : cn(
                    '-mb-px border-b-2 bg-transparent px-2.5 py-1.5 leading-none',
                    selected
                      ? 'border-ink font-semibold text-ink'
                      : 'border-transparent font-medium text-muted hover:not-disabled:text-ink',
                  ),
            )}
          >
            {item.label}
          </button>
        )
      })}
    </div>
  )
}

// ============================================================================
// Slider
// ============================================================================

export function VelaSlider({
  props,
  onDispatch,
}: {
  props: VelaUiProps
  onDispatch: VelaUiDispatch
}) {
  const { t } = useI18n()
  const inputId = useId()
  const label = readString(props.label)
  const rawMin = readFiniteNumber(props.min) ?? 0
  const rawMax = readFiniteNumber(props.max) ?? 100
  const min = Math.min(rawMin, rawMax)
  const max = Math.max(rawMin, rawMax)
  const rawStep = readFiniteNumber(props.step) ?? 1
  const step = rawStep > 0 ? rawStep : 1
  const unit = readString(props.unit) ?? ''
  const disabled = readBoolean(props.disabled, false)
  const controlled = readFiniteNumber(props.value)
  const onChange = readHandler(props.onChange)

  const [rawCurrent, commitValue] = useOptimisticControlledValue(
    controlled,
    Math.max(min, Math.min(max, controlled ?? min)),
  )
  const current = Math.max(min, Math.min(max, rawCurrent))

  return (
    <div data-vela-ui="Slider" className="flex min-w-0 flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2">
        {label ? (
          <label
            htmlFor={inputId}
            className="text-[12.5px] font-medium text-ink"
          >
            {label}
          </label>
        ) : (
          <span />
        )}
        <span className="font-mono text-[12px] font-semibold text-ink tabular-nums">
          {current}
          {unit}
        </span>
      </div>
      <input
        id={inputId}
        type="range"
        className="vela-iui-range"
        aria-label={label ?? t('artifacts.iui.slider.defaultLabel')}
        min={min}
        max={max}
        step={step}
        value={current}
        disabled={disabled}
        onChange={(event) => {
          const next = Number(event.target.value)
          if (!Number.isFinite(next)) return
          commitValue(next)
          if (onChange) onDispatch(onChange.__velaHandler, [next])
        }}
      />
    </div>
  )
}

// ============================================================================
// Toggle
// ============================================================================

export function VelaToggle({
  props,
  onDispatch,
}: {
  props: VelaUiProps
  onDispatch: VelaUiDispatch
}) {
  const { t } = useI18n()
  const toggleId = useId()
  const label = readString(props.label) ?? ''
  const description = readString(props.description)
  const disabled = readBoolean(props.disabled, false)
  const controlled =
    typeof props.checked === 'boolean' ? props.checked : undefined
  const onChange = readHandler(props.onChange)
  const [localChecked, setLocalChecked] = useState(controlled ?? false)
  const isChecked = controlled ?? localChecked

  const flip = () => {
    if (disabled) return
    const next = !isChecked
    if (controlled === undefined) setLocalChecked(next)
    if (onChange) onDispatch(onChange.__velaHandler, [next])
  }

  return (
    <div
      data-vela-ui="Toggle"
      className="flex min-w-0 items-center justify-between gap-3"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <label
          htmlFor={toggleId}
          className={cn(
            'text-[12.5px] font-medium text-ink cursor-default',
            disabled && 'opacity-50',
          )}
        >
          {label}
        </label>
        {description ? (
          <span className="text-[11.5px] text-subtle">{description}</span>
        ) : null}
      </div>
      <button
        id={toggleId}
        type="button"
        role="switch"
        aria-checked={isChecked}
        aria-label={label || t('artifacts.iui.toggle.defaultLabel')}
        disabled={disabled}
        onClick={flip}
        className={cn(
          'relative inline-flex h-[19px] w-[34px] flex-none items-center rounded-[var(--vela-radius-pill)] border-0 p-[2px] cursor-default transition-colors duration-fast ease-standard disabled:opacity-45 motion-reduce:transition-none',
          isChecked ? 'bg-button' : 'bg-switch-track',
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            'block size-[15px] rounded-full shadow-[0_1px_2px_rgba(0,0,0,0.22)] transition-transform duration-fast ease-standard motion-reduce:transition-none',
            isChecked
              ? 'translate-x-[15px] bg-on-button'
              : 'translate-x-0 bg-paper',
          )}
        />
      </button>
    </div>
  )
}

// ============================================================================
// Input
// ============================================================================

export function VelaInput({
  props,
  onDispatch,
}: {
  props: VelaUiProps
  onDispatch: VelaUiDispatch
}) {
  const { t } = useI18n()
  const inputId = useId()
  const label = readString(props.label)
  const placeholder = readString(props.placeholder)
  const disabled = readBoolean(props.disabled, false)
  const typeRaw = readString(props.type)
  const inputType: 'text' | 'number' | 'search' =
    typeRaw === 'number' || typeRaw === 'search' ? typeRaw : 'text'
  const controlled = readDisplayString(props.value)
  const onChange = readHandler(props.onChange)
  const onSubmit = readHandler(props.onSubmit)
  const [current, commitValue] = useOptimisticControlledValue(
    controlled,
    controlled ?? '',
  )

  return (
    <div data-vela-ui="Input" className="flex min-w-0 flex-col gap-1">
      {label ? (
        <label htmlFor={inputId} className="text-[12px] font-medium text-muted">
          {label}
        </label>
      ) : null}
      <input
        id={inputId}
        type={inputType}
        aria-label={
          label ?? placeholder ?? t('artifacts.iui.input.defaultLabel')
        }
        value={current}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => {
          const next = event.target.value
          commitValue(next)
          if (onChange) onDispatch(onChange.__velaHandler, [next])
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && onSubmit) {
            event.preventDefault()
            onDispatch(onSubmit.__velaHandler, [current])
          }
        }}
        className="min-h-[30px] w-full rounded-md border border-paper-edge bg-paper px-2.5 py-1 text-[length:var(--vela-text-sm)] text-ink select-text cursor-text placeholder:text-subtle focus-visible:border-border-strong focus-visible:outline-2 focus-visible:outline-focus-ring disabled:opacity-50"
      />
    </div>
  )
}

// ============================================================================
// Select (reuses canonical Vela macOS warm popover Select)
// ============================================================================

export function VelaSelect({
  props,
  onDispatch,
}: {
  props: VelaUiProps
  onDispatch: VelaUiDispatch
}) {
  const { t } = useI18n()
  const selectId = useId()
  const label = readString(props.label)
  const placeholder = readString(props.placeholder)
  const disabled = readBoolean(props.disabled, false)
  const controlled = readString(props.value)
  const onChange = readHandler(props.onChange)

  const options: SelectOption<string>[] = []
  const disabledLabels = new Map<string, string>()
  for (const item of readArray(props.options)) {
    if (typeof item === 'string') {
      options.push({ value: item, label: item })
      continue
    }
    const rec = readRecord(item)
    const value = readString(rec?.value)
    if (!value) continue
    const optLabel = readString(rec?.label) ?? value
    if (readBoolean(rec?.disabled, false)) {
      disabledLabels.set(value, optLabel)
      continue
    }
    options.push({
      value,
      label: optLabel,
    })
  }

  const [localVal, setLocalVal] = useState(
    () => controlled ?? options[0]?.value ?? '',
  )
  const current = controlled ?? localVal
  const hasSelection = options.some((opt) => opt.value === current)
  const fallbackLabel =
    disabledLabels.get(current) ?? placeholder ?? t('common.action.choose')

  return (
    <div data-vela-ui="Select" className="flex min-w-0 flex-col gap-1">
      {label ? (
        <label
          htmlFor={selectId}
          className="text-[12px] font-medium text-muted"
        >
          {label}
        </label>
      ) : null}
      <VelaNativeSelect
        id={selectId}
        label={label ?? placeholder ?? t('artifacts.iui.select.defaultLabel')}
        value={current}
        options={options}
        disabled={disabled}
        displayLabel={hasSelection ? undefined : fallbackLabel}
        onChange={(next) => {
          if (disabledLabels.has(next)) return
          if (controlled === undefined) setLocalVal(next)
          if (onChange) onDispatch(onChange.__velaHandler, [next])
        }}
      />
    </div>
  )
}

// ============================================================================
// Choice (single / multi decision cards)
// ============================================================================

interface NormalizedChoice {
  id: string
  label: string
  description?: string
  badge?: string
  badgeTone: ReturnType<typeof readTone>
  disabled: boolean
}

export function VelaChoice({
  props,
  onDispatch,
}: {
  props: VelaUiProps
  onDispatch: VelaUiDispatch
}) {
  const { t } = useI18n()
  const groupName = useId()
  const title = readString(props.title)
  const multiple = readBoolean(props.multiple, false)
  const groupDisabled = readBoolean(props.disabled, false)
  const onChange = readHandler(props.onChange)

  const options: NormalizedChoice[] = []
  const seenChoiceIds = new Set<string>()
  for (const item of readArray(props.options ?? props.items)) {
    if (typeof item === 'string') {
      if (!item.trim() || seenChoiceIds.has(item)) continue
      seenChoiceIds.add(item)
      options.push({
        id: item,
        label: item,
        badgeTone: 'positive',
        disabled: false,
      })
      continue
    }
    const rec = readRecord(item)
    const id = readString(rec?.id) ?? readString(rec?.value)
    if (!id || seenChoiceIds.has(id)) continue
    seenChoiceIds.add(id)
    options.push({
      id,
      label: readString(rec?.label) ?? id,
      description: readString(rec?.description) ?? readString(rec?.desc),
      badge: readString(rec?.badge),
      badgeTone: readTone(rec?.badgeTone, 'positive'),
      disabled: readBoolean(rec?.disabled, false),
    })
  }

  const controlledMulti =
    multiple && Array.isArray(props.value)
      ? props.value.filter((v): v is string => typeof v === 'string')
      : undefined
  const controlledSingle = !multiple ? readString(props.value) : undefined

  const defaultMulti =
    multiple && Array.isArray(props.defaultValue)
      ? props.defaultValue.filter((v): v is string => typeof v === 'string')
      : undefined
  const defaultSingle = !multiple ? readString(props.defaultValue) : undefined

  const [localSingle, setLocalSingle] = useState(
    controlledSingle ?? defaultSingle ?? '',
  )
  const [localMulti, setLocalMulti] = useState<string[]>(
    controlledMulti ?? defaultMulti ?? [],
  )

  const selectedSet = new Set<string>(
    multiple
      ? (controlledMulti ?? localMulti)
      : controlledSingle !== undefined
        ? [controlledSingle]
        : localSingle
          ? [localSingle]
          : [],
  )

  const choose = (id: string) => {
    if (multiple) {
      const next = new Set(selectedSet)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      const list = Array.from(next)
      if (controlledMulti === undefined) setLocalMulti(list)
      if (onChange) onDispatch(onChange.__velaHandler, [list])
      return
    }
    if (controlledSingle === undefined) setLocalSingle(id)
    if (onChange) onDispatch(onChange.__velaHandler, [id])
  }

  const renderOption = (opt: NormalizedChoice) => {
    const checked = selectedSet.has(opt.id)
    const optDisabled = groupDisabled || opt.disabled
    return (
      <label
        key={opt.id}
        data-choice-checked={checked ? 'true' : 'false'}
        className={cn(
          'relative flex w-full items-start gap-2.5 rounded-inner border px-3 py-2.5 text-left cursor-default transition-[border-color,background-color] duration-micro ease-standard has-[>input:focus-visible]:outline-2 has-[>input:focus-visible]:outline-focus-ring',
          checked
            ? 'border-ink bg-selected text-on-selected'
            : 'border-hairline bg-paper text-ink hover:border-border-strong hover:bg-surface-subtle',
          optDisabled && 'pointer-events-none opacity-45',
        )}
      >
        <input
          type={multiple ? 'checkbox' : 'radio'}
          name={multiple ? undefined : groupName}
          value={opt.id}
          checked={checked}
          disabled={optDisabled}
          onChange={() => choose(opt.id)}
          className="pointer-events-none absolute m-0 size-px opacity-0"
        />
        <span
          aria-hidden="true"
          className={cn(
            'mt-0.5 grid size-[15px] flex-none place-items-center border-[1.5px]',
            multiple ? 'rounded-[4px]' : 'rounded-full',
            checked
              ? 'border-ink bg-button text-on-button'
              : 'border-border-strong bg-transparent',
          )}
        >
          {checked ? (
            multiple ? (
              <Check size={10} strokeWidth={2.8} />
            ) : (
              <span className="block size-[5px] rounded-full bg-on-button" />
            )
          ) : null}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex flex-wrap items-center gap-[7px] text-[13px] font-semibold">
            <span>{opt.label}</span>
            {opt.badge ? (
              <span
                className={cn(
                  'inline-flex items-center rounded-[var(--vela-radius-pill)] px-2 py-0.5 text-[10.5px] leading-[1.3] font-semibold',
                  BADGE_TONE_CLASS[opt.badgeTone],
                )}
              >
                {opt.badge}
              </span>
            ) : null}
          </span>
          {opt.description ? (
            <span className="text-[12px] leading-[1.4] text-muted">
              {opt.description}
            </span>
          ) : null}
        </span>
      </label>
    )
  }

  const listNode = (
    <fieldset
      aria-label={title ?? t('artifacts.iui.choice.defaultLabel')}
      className="m-0 flex min-w-0 flex-col gap-1.5 border-0 p-0"
    >
      {options.map(renderOption)}
    </fieldset>
  )

  if (!title) {
    return (
      <div data-vela-ui="Choice" data-multiple={multiple ? 'true' : 'false'}>
        {listNode}
      </div>
    )
  }

  return (
    <section
      data-vela-ui="Choice"
      data-multiple={multiple ? 'true' : 'false'}
      className="min-w-0 rounded-sidebar border border-paper-edge bg-paper px-[15px] py-[13px] shadow-paper"
    >
      <header className="mb-2.5">
        <h4 className="m-0 text-[length:calc(var(--vela-chat-text-size)-0.5px)] font-semibold tracking-[-0.012em] text-ink">
          {title}
        </h4>
      </header>
      {listNode}
    </section>
  )
}

// ============================================================================
// Button (`primary | secondary | ghost`, reuses canonical Vela Button)
// ============================================================================

export function VelaButton({
  props,
  children,
  onDispatch,
}: {
  props: VelaUiProps
  children: ReactNode
  onDispatch: VelaUiDispatch
}) {
  const variantRaw = readString(props.variant)
  const variant: 'primary' | 'secondary' | 'ghost' =
    variantRaw === 'primary' ||
    variantRaw === 'secondary' ||
    variantRaw === 'ghost'
      ? variantRaw
      : 'secondary'
  const sizeRaw = readString(props.size)
  const size: 'sm' | 'md' | 'lg' =
    sizeRaw === 'sm' || sizeRaw === 'md' || sizeRaw === 'lg' ? sizeRaw : 'md'
  const disabled = readBoolean(props.disabled, false)
  const onClick = readHandler(props.onClick)
  const content = children ?? readString(props.label)

  return (
    <VelaNativeButton
      data-vela-ui="Button"
      data-variant={variant}
      variant={variant}
      size={size}
      disabled={disabled}
      onClick={
        onClick ? () => onDispatch(onClick.__velaHandler, []) : undefined
      }
    >
      {content}
    </VelaNativeButton>
  )
}
