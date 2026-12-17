import { useEffect, useRef, useState } from 'react'
import type {
  ForkCheckout,
  SessionBranchInfo,
} from '../../shared/session-branching.ts'
import { seedComposerDraft } from '../components/composer-drafts.ts'
import { errorMessage, refreshLocalSessions } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { Collapsible } from '../ui/collapsible.tsx'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { vela } from '../vela.ts'
import { styles } from './branching-styles.ts'

export function ForkDialog({
  id,
  initial,
  info,
  blocked,
  close,
  openSession,
}: {
  id: string
  initial: string | undefined
  info: SessionBranchInfo
  blocked: boolean
  close: () => void
  openSession?: (id: string) => void
}) {
  const [selected, select] = useState<string | undefined>(
    initial ?? (info.canClone ? '' : undefined),
  )
  const [preview, setPreview] = useState<ForkCheckout | null>()
  const [notice, setNotice] = useState('')
  const [working, setWorking] = useState(false)
  const submitting = useRef(false)
  useEffect(() => {
    let current = true
    void vela.forkPreview(id).then(
      (value) => {
        if (current) setPreview(value)
      },
      (cause) => {
        if (current) setNotice(errorMessage(cause))
      },
    )
    return () => {
      current = false
    }
  }, [id])
  const eligible = info.entries.filter((row) => row.forkPosition)
  const chosen = eligible.find((row) => row.id === selected)
  const tip = selected === ''
  async function submit() {
    if (
      submitting.current ||
      blocked ||
      preview === undefined ||
      !(tip ? info.canClone : chosen)
    )
      return
    setWorking(true)
    submitting.current = true
    try {
      const res = await vela.branchAction(id, {
        kind: 'fork',
        entryId: tip ? undefined : selected,
        position: chosen?.forkPosition,
        expectedCheckout: preview,
      })
      if (!res.sessionId || res.cancelled) {
        setNotice('Fork cancelled.')
        return
      }
      if (res.selectedText)
        seedComposerDraft(`session:${res.sessionId}`, res.selectedText)
      const child = res.sessionId
      close()
      await refreshLocalSessions()
      openSession?.(child)
    } catch (cause) {
      setNotice(errorMessage(cause))
      setPreview(undefined)
      try {
        setPreview(await vela.forkPreview(id))
      } catch (error) {
        setNotice(errorMessage(error))
      }
    } finally {
      submitting.current = false
      setWorking(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !working) close()
      }}
    >
      <DialogContent
        title="Fork to new session"
        description="Choose where the new session starts."
      >
        <div className={styles.choices}>
          {info.canClone && (
            <Button
              variant="secondary"
              aria-pressed={tip}
              onClick={() => select('')}
            >
              Current tip
            </Button>
          )}
          {eligible.map((row) => (
            <button
              type="button"
              aria-pressed={selected === row.id}
              key={row.id}
              onClick={() => select(row.id)}
            >
              <small>
                {row.forkPosition === 'at' ? 'Through' : 'Before'} {row.role}{' '}
                message
              </small>
              <span>{row.text}</span>
            </button>
          ))}
        </div>
        {preview && (
          <p>
            A separate worktree starts at{' '}
            <code>{preview.head.slice(0, 12)}</code>. Uncommitted changes stay
            in the original.
            {preview.changedPaths.length > 0 &&
              ` Changed paths: ${preview.changedPaths.join(', ')}`}
          </p>
        )}
        <Collapsible open={Boolean(notice)} animateOnMount>
          {notice ? <p role="alert">{notice}</p> : null}
        </Collapsible>
        <Button
          disabled={
            working ||
            blocked ||
            preview === undefined ||
            !(tip ? info.canClone : chosen)
          }
          onClick={() => void submit()}
        >
          Fork
        </Button>
      </DialogContent>
    </Dialog>
  )
}
