import { Check, ChevronsUpDown } from 'lucide-react'
import { type Ref, useEffect, useId, useRef, useState } from 'react'
import {
  type EngineAvailability,
  type EngineChoice,
  type EngineModels,
  engines,
} from '../../shared/engine.ts'
import { errorMessage } from '../errors.ts'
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
  const nameOf = (id: string) =>
    engines.find((e) => e.value === id)?.label ?? id
  const issues: string[] = []
  if (catalog && !available) {
    if (restricted)
      issues.push(
        `${nameOf(driver)} requires a local workspace. Choose Vela for Docker.`,
      )
    else
      issues.push(
        selected?.reason ??
          `${nameOf(driver)} is unavailable on the daemon host. Check its installation or choose another engine.`,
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
      `${draft.model} is no longer listed by ${nameOf(driver)}. Choose a model or retry.`,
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
        if (!active) return
        // Older daemons give every absent executable an installation hint.
        setCatalog(
          rows.map((row) =>
            row.reason &&
            /^(Executable .* is unavailable\.|Detected .*\. Install @agentclientprotocol\/)/.test(
              row.reason,
            )
              ? { ...row, reason: undefined }
              : row,
          ),
        )
      })
      .catch((e) => {
        if (active) setCatalogError(errorMessage(e))
      })
    return () => {
      active = false
    }
  }, [open, catalog, catalogError])
  useEffect(() => {
    let active = true
    setChoices(undefined)
    setError('')
    if (open && available) {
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
    try {
      await onChange(next)
      popover.current?.hidePopover()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }
  const name = nameOf(current)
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
            drafts.current.clear()
            setDraft(value)
            reload()
          }
        }}
      >
        {catalog && visible.length > 1 && (
          <MacSegmented
            label="Engine"
            value={driver}
            options={visible.map((e) => ({
              ...e,
              disabled:
                !installed(e.value) || Boolean(docker && e.value !== 'vela'),
            }))}
            onChange={(next) => {
              drafts.current.set(driver, draft)
              setDraft(drafts.current.get(next) ?? { driver: next })
              setChoices(undefined)
              setError('')
            }}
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
            <div className={styles.heading}>Model</div>
            {/* biome-ignore lint/a11y/useSemanticElements: Electron clips the last model when a fieldset shrinks in a flex column. */}
            <div className={styles.list} role="group" aria-label="Model">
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
            </div>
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
        </footer>
      </dialog>
    </>
  )
}
