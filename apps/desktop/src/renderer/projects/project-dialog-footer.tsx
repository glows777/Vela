/**
 * Shared form footer & submit hook for Projects v2 dialogs (keeps all modal
 * forms visually consistent in Vela Mono style with zero duplicated boilerplate).
 */

import { useCallback, useState } from 'react'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { DialogClose, useDialogPresence } from '../ui/dialog.tsx'

/**
 * Retains the last non-null modal payload while `useDialogPresence` runs the
 * `125ms` `[data-state="closed"]` CSS exit transition, clearing the snapshot
 * immediately once unmounted.
 */
export function useRetainedDialogPresence<T>(value: T | null, exitMs = 125) {
  const [retained, setRetained] = useState<T | null>(value)
  if (value !== null && value !== retained) {
    setRetained(value)
  }
  const open = value !== null
  const { present, contentRef } = useDialogPresence(open, exitMs)
  if (!open && !present && retained !== null) {
    setRetained(null)
  }
  return {
    open,
    present,
    activeValue: value ?? (present ? retained : null),
    contentRef,
  }
}

export function useProjectDialogAsync(onSuccess?: () => void) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  const reset = useCallback(() => {
    setPending(false)
    setError('')
  }, [])

  const run = useCallback(
    async <T,>(task: () => Promise<T>): Promise<T | undefined> => {
      if (pending) return undefined
      setPending(true)
      setError('')
      try {
        const result = await task()
        onSuccess?.()
        return result
      } catch (cause) {
        setError(errorMessage(cause))
        return undefined
      } finally {
        setPending(false)
      }
    },
    [pending, onSuccess],
  )

  return { pending, error, setError, reset, run }
}

export function ProjectFormDialogFooter({
  error,
  pending,
  submitDisabled,
  submitLabel,
  submitDataAttr,
}: {
  error: string
  pending: boolean
  submitDisabled: boolean
  submitLabel: string
  submitDataAttr?: Record<string, string>
}) {
  const { t } = useI18n()
  return (
    <>
      {error ? (
        <p className="m-0 text-[12px] text-accent-ink" role="alert">
          {error}
        </p>
      ) : null}

      <footer className="flex justify-end gap-2 pt-1">
        <DialogClose asChild>
          <Button type="button" variant="secondary">
            {t('common.action.cancel')}
          </Button>
        </DialogClose>
        <Button
          type="submit"
          loading={pending}
          disabled={submitDisabled || pending}
          {...submitDataAttr}
        >
          {submitLabel}
        </Button>
      </footer>
    </>
  )
}
