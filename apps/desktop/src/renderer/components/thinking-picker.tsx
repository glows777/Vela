import { ChevronDown } from 'lucide-react'
import { type Ref, useEffect, useId, useRef, useState } from 'react'
import { THINKING_LEVELS } from '../../shared/bridge.ts'
import type { EngineChoice } from '../../shared/engine.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { vela } from '../vela.ts'
import { styles } from './engine-picker-styles.ts'
import { levelName, levelsFor, ThinkingSlider } from './thinking-slider.tsx'

const stepWidth = 36
const meterLevels = [...THINKING_LEVELS, 'max']

function position(
  levels: readonly string[],
  value: string | undefined,
  distance: number,
) {
  let start = levels.indexOf(value ?? '')
  if (start < 0) start = Math.max(0, levels.indexOf('medium'))
  return Math.min(levels.length - 1, Math.max(0, start + distance / stepWidth))
}

export function ThinkingPicker({
  triggerRef,
  driver,
  model,
  sessionId,
  value,
  onChange,
  disabled,
}: {
  triggerRef?: Ref<HTMLButtonElement>
  driver: string
  model?: string
  sessionId?: string
  value: EngineChoice
  onChange: (choice: EngineChoice) => void | Promise<void>
  disabled?: boolean
}) {
  const { locale, t } = useI18n()
  const id = useId()
  const pop = useRef<HTMLDialogElement>(null)
  const request = useRef<Promise<readonly string[]> | null>(null)
  const gesture = useRef<{ id: number; x: number; wasOpen: boolean } | null>(
    null,
  )
  const dragged = useRef(false)
  const [open, setOpen] = useState(false)
  const [levels, setLevels] = useState<readonly string[]>()
  const [distance, setDistance] = useState<number>()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const scrub =
    levels && levels.length > 1 && distance !== undefined
      ? position(levels, value.thinkingLevel, distance)
      : undefined
  const shown =
    scrub === undefined ? value.thinkingLevel : levels?.[Math.round(scrub)]
  const meter = levels?.length ? levels : meterLevels
  const index = meter.indexOf(shown ?? '')

  useEffect(() => {
    if (!open) return
    const dismiss = () => pop.current?.hidePopover()
    window.addEventListener('blur', dismiss)
    return () => window.removeEventListener('blur', dismiss)
  }, [open])

  function show(button: HTMLButtonElement) {
    const dialog = pop.current!
    if (dialog.matches(':popover-open')) return
    dialog.showPopover({ source: button })
    setOpen(true)
    setLevels(undefined)
    setError('')
    const pending = vela.driverModels(driver, sessionId).then(
      (rows) => levelsFor(rows, driver, model),
      (err) => {
        if (request.current === pending) setError(errorMessage(err))
        return []
      },
    )
    request.current = pending
    void pending.then((rows) => {
      if (request.current === pending) setLevels(rows)
    })
  }

  async function save(level: string, close = false) {
    const dialog = pop.current
    if (disabled || saving || !dialog?.matches(':popover-open')) return
    setError('')
    setSaving(true)
    try {
      if (level !== value.thinkingLevel)
        await onChange({ ...value, driver, thinkingLevel: level })
      if (close) dialog.hidePopover()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  function cancel() {
    gesture.current = null
    setDistance(undefined)
  }
  const shownLabel = shown
    ? levelName(shown, locale)
    : t('common.status.default')
  return (
    <>
      <button
        type="button"
        ref={triggerRef}
        aria-label={t('chat.thinking.levelAria')}
        aria-description={shownLabel}
        title={t('chat.thinking.title', { level: shownLabel })}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={id}
        popoverTarget={id}
        data-default={shown ? undefined : 'true'}
        className={styles.thinkingTrigger}
        disabled={disabled || saving}
        onClick={(e) => {
          e.preventDefault()
          if (e.detail && dragged.current) return
          if (open) pop.current?.hidePopover()
          else show(e.currentTarget)
        }}
        onPointerDown={(e) => {
          if (!e.isPrimary || e.button !== 0) return
          dragged.current = false
          gesture.current = { id: e.pointerId, x: e.clientX, wasOpen: open }
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={(e) => {
          const start = gesture.current
          if (
            !start ||
            start.id !== e.pointerId ||
            !e.currentTarget.hasPointerCapture(e.pointerId)
          )
            return
          const dx = e.clientX - start.x
          if (!dragged.current && Math.abs(dx) < 5) return
          dragged.current = true
          show(e.currentTarget)
          setDistance(dx)
        }}
        onPointerCancel={cancel}
        onPointerUp={async (e) => {
          const start = gesture.current
          if (!start || !dragged.current || start.id !== e.pointerId) return
          const dx = e.clientX - start.x
          // A fast drag can finish before discovery. Dismissal invalidates the gesture.
          const rows = await request.current
          if (gesture.current !== start || !rows) return
          cancel()
          if (rows.length < 2) return
          const next = Math.round(position(rows, value.thinkingLevel, dx))
          await save(rows[next], !start.wasOpen)
        }}
      >
        <span aria-hidden="true" className={styles.meter}>
          {meter.map((item, i, all) => (
            <i
              key={item}
              style={{
                height: 3 + (8 * i) / Math.max(1, all.length - 1),
                opacity: shown && shown !== 'off' && i <= index ? 1 : 0.28,
                transform:
                  shown && shown !== 'off' && i === index
                    ? 'scaleY(1.12)'
                    : 'scaleY(1)',
              }}
            />
          ))}
        </span>
        {shown ? levelName(shown, locale) : t('chat.thinking.label')}
        <ChevronDown size={12} aria-hidden="true" className={styles.chevron} />
      </button>
      <dialog
        popover="auto"
        id={id}
        ref={pop}
        aria-label={t('chat.thinking.levelAria')}
        className={`${styles.popover} ${styles.above} ${styles.quick}`}
        onKeyDownCapture={(e) => {
          if (e.key === 'Escape') cancel()
        }}
        onToggle={(e) => {
          if (e.newState === 'closed') {
            request.current = null
            setOpen(false)
            cancel()
          }
        }}
      >
        {error && <p role="alert">{error}</p>}
        {!levels && !error && <p role="status">{t('chat.thinking.loading')}</p>}
        {open && levels && (!error || levels.length > 0) && (
          <ThinkingSlider
            quick
            disabled={disabled || saving}
            levels={levels}
            value={value.thinkingLevel}
            scrub={scrub}
            onChange={save}
          />
        )}
      </dialog>
    </>
  )
}
