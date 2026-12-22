import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import { Field, Input } from '../components/field.tsx'
import { errorMessage } from '../errors.ts'
import { styles as formStyles } from '../frame/new-project-styles.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx'

/**
 * Shared 420px single-field rename modal (`RenameAgentDialog`, `RenameSpaceDialog`,
 * and `RenameMachineDialog`) owning target-scoped draft state, focus/select, and submit errors.
 */
export function RenameFieldDialog({
  open,
  targetKey,
  initialValue,
  autoSelect = false,
  title,
  description,
  fieldLabel,
  fieldNote,
  placeholder,
  maxLength = 120,
  autoComplete,
  spellCheck,
  useLoadingButton = false,
  onOpenChange,
  onSave,
}: {
  open: boolean
  targetKey: string | null
  initialValue: string
  autoSelect?: boolean
  title: string
  description?: string
  fieldLabel: string
  fieldNote: string
  placeholder: string
  maxLength?: number
  autoComplete?: string
  spellCheck?: boolean
  useLoadingButton?: boolean
  onOpenChange: (open: boolean) => void
  onSave: (value: string) => Promise<boolean | undefined>
}) {
  const { t } = useI18n()
  const inputId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const initialRef = useRef(initialValue)
  initialRef.current = initialValue
  const activeKey = open ? targetKey : null
  const [trackedKey, setTrackedKey] = useState<string | null>(activeKey)
  const [value, setValue] = useState(initialValue)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  if (trackedKey !== activeKey) {
    setTrackedKey(activeKey)
    if (activeKey !== null) {
      setValue(initialValue)
      setPending(false)
      setError('')
    }
  }

  useEffect(() => {
    if (!autoSelect || activeKey === null) return
    setValue(initialRef.current)
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => cancelAnimationFrame(frame)
  }, [autoSelect, activeKey])

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (activeKey === null || pending) return
    setPending(true)
    setError('')
    try {
      const outcome = await onSave(value)
      if (outcome !== false) onOpenChange(false)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={title}
        description={description}
        className="w-[min(420px,calc(100vw-32px))]"
      >
        <form
          className={formStyles.form}
          onSubmit={(event) => void handleSubmit(event)}
        >
          <Field
            label={fieldLabel}
            htmlFor={inputId}
            note={fieldNote}
            error={error || undefined}
          >
            <Input
              ref={inputRef}
              id={inputId}
              type="text"
              maxLength={maxLength}
              value={value}
              disabled={pending}
              placeholder={placeholder}
              autoComplete={autoComplete}
              spellCheck={spellCheck}
              onChange={(event) => {
                setValue(event.target.value)
                if (error) setError('')
              }}
            />
          </Field>
          <div className={formStyles.actions}>
            <DialogClose asChild>
              <Button type="button" variant="secondary" disabled={pending}>
                {t('common.action.cancel')}
              </Button>
            </DialogClose>
            {useLoadingButton ? (
              <Button type="submit" variant="primary" loading={pending}>
                {t('common.action.save')}
              </Button>
            ) : (
              <Button type="submit" variant="primary" disabled={pending}>
                {pending ? t('herdr.rename.saving') : t('common.action.save')}
              </Button>
            )}
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
