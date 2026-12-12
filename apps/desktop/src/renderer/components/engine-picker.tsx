import { Check, ChevronsUpDown } from 'lucide-react'
import { type Ref, useEffect, useId, useRef, useState } from 'react'
import {
  type EngineAvailability,
  type EngineChoice,
  type EngineModels,
  engines,
} from '../../shared/engine.ts'
import { useStore } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { vela } from '../vela.ts'
import styles from './engine-picker.module.css'
import { ThinkingPicker } from './thinking-picker.tsx'
import { levelsFor, ThinkingSlider } from './thinking-slider.tsx'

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
  const popover = useRef<HTMLDialogElement>(null)
  const id = useId()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(value)
  const [catalog, setCatalog] = useState<EngineAvailability[]>()
  const [choices, setChoices] = useState<EngineModels>()
  const [catalogError, setCatalogError] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const driver = draft.driver ?? inheritDriver
  const current = value.driver ?? inheritDriver
  const docker = environment && environment !== 'local'
  const reason = (engine: string) => {
    if (docker && engine !== 'vela') return 'Requires a local workspace'
    const entry = catalog?.find((item) => item.id === engine)
    if (catalog && !entry?.available)
      return entry?.reason ?? 'Engine unavailable'
  }
  const available = Boolean(catalog && !reason(driver))
  useEffect(() => {
    if (!open) return
    let active = true
    setCatalogError('')
    void vela
      .listDrivers()
      .then((rows) => {
        if (active) setCatalog(rows)
      })
      .catch((e) => {
        if (active) setCatalogError(String(e))
      })
    return () => {
      active = false
    }
  }, [open])
  useEffect(() => {
    let active = true
    setChoices(undefined)
    setError('')
    if (open && available)
      void vela
        .driverModels(driver, sessionId)
        .then((rows) => {
          if (active) setChoices(rows)
        })
        .catch((e) => {
          if (active) setError(String(e))
        })
    return () => {
      active = false
    }
  }, [open, available, driver, sessionId])
  const choose = async (next: EngineChoice) => {
    if (saving) return
    setSaving(true)
    try {
      await onChange(next)
      popover.current?.hidePopover()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }
  const name = engines.find((e) => e.value === current)?.label ?? current
  const settings = useStore().settings
  const model = (choice: EngineChoice, engine: string) =>
    choice.model ?? (engine === 'vela' ? settings?.model : undefined)
  const levels = choices ? levelsFor(choices, driver, model(draft, driver)) : []
  const handoff = driver !== current ? handoffLabel : undefined
  return (
    <>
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
            disabled={
              disabled || saving || Boolean(docker && current !== 'vela')
            }
            onChange={onChange}
          />
        )}
      </span>
      <dialog
        ref={popover}
        id={id}
        popover="auto"
        aria-label={label}
        className={`${styles.popover} ${compact ? styles.above : ''}`}
        onToggle={(e) => {
          const shown = e.newState === 'open'
          setOpen(shown)
          if (shown) {
            setDraft(value)
            setError('')
            setCatalog(undefined)
          }
        }}
      >
        <MacSegmented
          label="Engine"
          value={driver}
          options={engines.map((e) => ({
            ...e,
            disabled: !catalog || Boolean(reason(e.value)),
            title: reason(e.value),
          }))}
          onChange={(driver) => {
            setDraft({ driver })
            setChoices(undefined)
          }}
          disabled={saving}
        />
        {inheritLabel && (
          <button
            className={styles.option}
            type="button"
            disabled={saving}
            onClick={() => void choose({})}
          >
            {inheritLabel}
          </button>
        )}
        {catalogError || error ? (
          <p role="alert">{catalogError || error}</p>
        ) : !catalog || (available && !choices) ? (
          <p role="status">Loading choices…</p>
        ) : reason(driver) ? (
          <p>{reason(driver)}</p>
        ) : null}
        {choices && (
          <>
            <div className={styles.heading}>Model</div>
            <fieldset className={styles.list} aria-label="Model">
              {[
                ...(!handoffLabel || handoff
                  ? [{ id: '', name: 'Engine default' }]
                  : []),
                ...choices.models,
              ].map((m) => (
                <button
                  type="button"
                  key={m.id}
                  className={styles.option}
                  disabled={saving}
                  aria-pressed={(draft.model ?? '') === m.id}
                  onClick={() =>
                    setDraft({
                      ...draft,
                      driver,
                      model: m.id || undefined,
                      thinkingLevel: undefined,
                    })
                  }
                >
                  {m.name}
                  {(draft.model ?? '') === m.id && <Check size={13} />}
                </button>
              ))}
            </fieldset>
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
          <Button
            size="sm"
            type="button"
            disabled={disabled || saving || !available || !choices}
            onClick={() => void choose({ ...draft, driver })}
          >
            {handoff || 'Apply'}
          </Button>
        </footer>
      </dialog>
    </>
  )
}
