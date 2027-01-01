/**
 * One-shot remote macOS lock-screen unlock dialog.
 *
 * Security invariants:
 * - Password lives strictly in transient local React state and is cleared
 *   immediately on submit, dialog close, and unmount.
 * - Sent once over `window.vela.remoteScreen.send(sid, { type: 'unlock', password })`
 *   and never persisted, cached, or echoed in error messages.
 */

import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import { Field, Input } from '../components/field.tsx'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import type { RemoteScreenUnlockFeedback } from './use-remote-screen-session.ts'

export function RemoteScreenUnlockDialog({
  open,
  hostName,
  feedback,
  onOpenChange,
  onSubmitPassword,
}: {
  open: boolean
  hostName: string
  feedback: RemoteScreenUnlockFeedback | null
  onOpenChange: (open: boolean) => void
  onSubmitPassword: (password: string) => Promise<void>
}) {
  const { t } = useI18n()
  const inputId = useId()
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [lastHandledSeq, setLastHandledSeq] = useState<number>(
    feedback?.seq ?? 0,
  )
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      setPassword('')
    }
  }, [])

  useEffect(() => {
    if (!open) {
      setPassword('')
      setSubmitting(false)
      setErrorText(null)
    }
  }, [open])

  useEffect(() => {
    if (!feedback || feedback.seq === lastHandledSeq) return
    setLastHandledSeq(feedback.seq)
    setSubmitting(false)
    if (feedback.status === 'unlocked' || feedback.status === 'not_locked') {
      setPassword('')
      setErrorText(null)
      onOpenChange(false)
      return
    }
    if (feedback.status === 'still_locked') {
      setErrorText(t('projects.remoteScreen.unlockStillLocked'))
      return
    }
    setErrorText(
      t('projects.remoteScreen.unlockFailed', {
        detail: feedback.message || feedback.status,
      }),
    )
  }, [feedback, lastHandledSeq, onOpenChange, t])

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (submitting || password.length === 0) return
    const secret = password
    setPassword('')
    setErrorText(null)
    setSubmitting(true)
    void onSubmitPassword(secret).catch((cause) => {
      if (!mountedRef.current) return
      setSubmitting(false)
      const rawDetail = cause instanceof Error ? cause.message : String(cause)
      const safeDetail =
        secret.length > 0 && rawDetail.includes(secret)
          ? rawDetail.split(secret).join('[REDACTED]')
          : rawDetail
      setErrorText(
        t('projects.remoteScreen.unlockFailed', { detail: safeDetail }),
      )
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={t('projects.remoteScreen.unlockTitle')}
        description={t('projects.remoteScreen.unlockDesc', { host: hostName })}
        data-remote-screen-unlock-dialog="true"
      >
        <form
          className="flex flex-col gap-3.5"
          onSubmit={handleSubmit}
          autoComplete="off"
        >
          <Field
            label={t('projects.remoteScreen.unlockPasswordLabel')}
            htmlFor={inputId}
          >
            <Input
              id={inputId}
              type="password"
              value={password}
              disabled={submitting}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              placeholder={t('projects.remoteScreen.unlockPasswordPlaceholder')}
              onChange={(event) => {
                setPassword(event.target.value)
                if (errorText) setErrorText(null)
              }}
            />
          </Field>

          {errorText ? (
            <p
              className="m-0 rounded-[8px] bg-accent-soft px-3 py-2 text-[length:var(--vela-text-xs)] leading-[1.45] text-accent-ink"
              role="alert"
              data-remote-screen-unlock-error="true"
            >
              {errorText}
            </p>
          ) : null}

          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              {t('common.action.cancel')}
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              loading={submitting}
              disabled={submitting || password.length === 0}
            >
              {submitting
                ? t('projects.remoteScreen.unlockSubmitting')
                : t('projects.remoteScreen.unlockSubmit')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
