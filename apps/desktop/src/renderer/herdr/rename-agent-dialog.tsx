/** Warm 420px modal dialog for renaming a Herdr agent or terminal (`vela.title` + `herdr-app do pane.rename`). */

import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import { Field, Input } from '../components/field.tsx'
import { errorMessage } from '../errors.ts'
import { styles as formStyles } from '../frame/new-project-styles.ts'
import { Button } from '../ui/button.tsx'
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx'
import { getHerdrBridge } from './herdr-store.ts'

export function RenameAgentDialog({
  open,
  terminal,
  initialTitle,
  onOpenChange,
}: {
  open: boolean
  terminal: HerdrTerminal | null
  initialTitle: string
  onOpenChange: (open: boolean) => void
}) {
  const inputId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const initialTitleRef = useRef(initialTitle)
  initialTitleRef.current = initialTitle
  const initializedAddrRef = useRef<string | null>(null)
  const [value, setValue] = useState(initialTitle)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const targetAddress = terminal?.address ?? null

  useEffect(() => {
    if (!open || !targetAddress) {
      initializedAddrRef.current = null
      return
    }
    if (initializedAddrRef.current === targetAddress) return
    initializedAddrRef.current = targetAddress
    setValue(initialTitleRef.current)
    setPending(false)
    setError('')
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => cancelAnimationFrame(frame)
  }, [open, targetAddress])

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!terminal || pending) return
    const bridge = getHerdrBridge()
    if (!bridge) {
      setError('Herdr integration is unavailable.')
      return
    }
    setPending(true)
    setError('')
    try {
      await bridge.rename(terminal.address, value)
      onOpenChange(false)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open={open && terminal !== null} onOpenChange={onOpenChange}>
      <DialogContent
        title="Rename agent"
        description={
          terminal ? `Update display title for ${terminal.address}.` : undefined
        }
        className="w-[min(420px,calc(100vw-32px))]"
      >
        <form
          className={formStyles.form}
          onSubmit={(e) => void handleSubmit(e)}
        >
          <Field
            label="Title"
            htmlFor={inputId}
            note="Leave blank to restore automatic title."
            error={error || undefined}
          >
            <Input
              ref={inputRef}
              id={inputId}
              type="text"
              maxLength={120}
              value={value}
              disabled={pending}
              placeholder="Automatic title"
              onChange={(event) => {
                setValue(event.target.value)
                if (error) setError('')
              }}
            />
          </Field>
          <div className={formStyles.actions}>
            <DialogClose asChild>
              <Button type="button" variant="secondary" disabled={pending}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" variant="primary" disabled={pending}>
              {pending ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
