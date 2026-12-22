import { useEffect, useRef, useState } from 'react'
import type { Session } from '../../shared/bridge.ts'
import { Input } from '../components/field.tsx'
import { useI18n } from '../i18n.tsx'
import { errorMessage, renameSession } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx'
import { styles } from './workspace-settings-styles.ts'

/** Compact warm modal for renaming a standalone Workspace session or Quick chat. */
export function RenameSessionDialog({
  open,
  session,
  onOpenChange,
}: {
  open: boolean
  session?: Session
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  const lastSessionRef = useRef<Session | undefined>(session)
  if (session) lastSessionRef.current = session
  const active = session ?? lastSessionRef.current

  const sessionId = session?.sessionId
  const sessionTaskRef = useRef(session?.task ?? '')
  sessionTaskRef.current = session?.task ?? ''

  const inputRef = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open || !sessionId) return
    setName(sessionTaskRef.current)
    setError('')
    setPending(false)
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => cancelAnimationFrame(id)
  }, [open, sessionId])

  if (!active) return null

  const trimmed = name.trim()

  const handleSubmit = async () => {
    if (pending) return
    if (!trimmed) {
      setError(t('nav.renameSession.emptyError'))
      return
    }
    if (trimmed === active.task) {
      onOpenChange(false)
      return
    }
    setPending(true)
    setError('')
    try {
      await renameSession(active.sessionId, trimmed)
      onOpenChange(false)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={t('nav.renameSession.title')}
        description={
          active.location?.cwd
            ? t('nav.renameSession.descWorkspace')
            : t('nav.renameSession.descQuick')
        }
      >
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault()
            void handleSubmit()
          }}
        >
          <div className={styles.card}>
            <div className={styles.row}>
              <label className={styles.label} htmlFor="rename-session-input">
                {t('nav.renameSession.label')}
              </label>
              <div className={styles.control}>
                <Input
                  ref={inputRef}
                  id="rename-session-input"
                  value={name}
                  disabled={pending}
                  placeholder={t('common.session.new')}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
            </div>
          </div>

          {error ? (
            <p className={styles.error} role="alert">
              {error}
            </p>
          ) : null}

          <div className={styles.actions}>
            <span className={styles.actionGroup} />
            <div className={styles.actionGroup}>
              <DialogClose asChild>
                <Button type="button" variant="secondary" disabled={pending}>
                  {t('common.action.cancel')}
                </Button>
              </DialogClose>
              <Button
                type="submit"
                variant="primary"
                disabled={pending || !trimmed}
              >
                {pending ? t('common.action.saving') : t('common.action.save')}
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
